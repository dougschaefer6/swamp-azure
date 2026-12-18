/**
 * The `api` backend: answers the az CLI's read commands from the Azure REST
 * APIs, in the shape the CLI would have returned.
 *
 * Model methods keep calling `az([...])`. When the `backend` global argument
 * is `api`, {@link az} hands the argument vector here instead of spawning the
 * CLI. A command with a route is answered with an ARM GET (paged where the
 * CLI pages) and reshaped to match the CLI's JSON, so stored records and the
 * CEL expressions that read them behave the same on either backend. A command
 * without a route fails with a message naming it, rather than quietly running
 * the CLI: a user who chose `api` may have no CLI at all.
 *
 * The routes, API versions and reshaping rules were taken from az CLI 2.88's
 * own requests (`--debug`) and checked against live resources: for every
 * routed type that exists in the test subscription, the reshaped ARM response
 * carries every field the CLI's output does. Two differences remain by
 * design. ARM fields newer than the CLI's bundled SDK appear in the API
 * output but not the CLI's (a superset, harmless to CEL), and the CLI's
 * explicit `null` fields are simply absent.
 */
import {
  type AzRunner,
  type AzureAuthArgs,
  type CloudEndpoints,
  dropCachedTokens,
  getToken,
  resolveAuthMode,
  resolveCloud,
} from "./_auth.ts";

/** Parsed `--flag value` pairs from an az argument vector. */
type Flags = Record<string, string | true>;

/** How the CLI reshapes a resource relative to ARM's JSON. */
type Shape = "raw" | "flat" | "deep";

interface Route {
  /** ARM path (no host, no query) for the parsed flags. */
  path: (f: Flags, sub: string) => string;
  /** api-version the CLI uses for this command. */
  v: string;
  /** The response is a collection: page through `value`/`nextLink`. */
  list?: boolean;
  shape: Shape;
  /** Flags this route understands (canonical long form). */
  flags: string[];
  /** Flags that must be present. */
  required?: string[];
  /** Field renames the CLI's SDK applies, as dotted paths. */
  rename?: Record<string, string>;
  /** Paths tried before `path`, each falling through on a 404. */
  altPaths?: (f: Flags, sub: string) => string[];
  /** Extra query parameters. */
  query?: (f: Flags) => Record<string, string>;
  /** Post-processing (client-side filters, show-details enrichment). */
  post?: (out: unknown, f: Flags, ctx: RouteCtx) => Promise<unknown> | unknown;
}

/** What a route's post-processor can use. */
interface RouteCtx {
  get: (path: string, v: string, list?: boolean) => Promise<unknown>;
  sub: string;
}

const ALIASES: Record<string, string> = {
  "-g": "--resource-group",
  "-n": "--name",
  "-d": "--show-details",
  "-l": "--location",
};

/** Flags that only affect CLI output formatting and are ignored here. */
const IGNORED = new Set(["--output", "--only-show-errors"]);

/** Split an az argument vector into command words and flags. */
export function parseArgs(
  args: string[],
): { cmd: string; flags: Flags } {
  const words: string[] = [];
  const flags: Flags = {};
  let i = 0;
  while (i < args.length && !args[i].startsWith("-")) words.push(args[i++]);
  while (i < args.length) {
    const raw = args[i++];
    const name = ALIASES[raw] ?? raw;
    const next = args[i];
    if (next !== undefined && !next.startsWith("-")) {
      flags[name] = next;
      i++;
    } else {
      flags[name] = true;
    }
  }
  return { cmd: words.join(" "), flags };
}

const enc = encodeURIComponent;

/** Most pages a single list read will follow before failing loudly. */
export const MAX_API_PAGES = 500;

/**
 * True when `url` is on exactly `base`'s origin (scheme, host and port), with
 * no credentials in it. A prefix test is not enough:
 * `https://management.azure.com.evil.example` and
 * `https://management.azure.com@evil.example` both start with the ARM host.
 */
export function sameOrigin(url: string, base: string): boolean {
  try {
    const u = new URL(url);
    return u.origin === new URL(base).origin && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** A caller-supplied ARM ID or scope, checked to be a path on the ARM host. */
function armIdArg(f: Flags, flag: string): string {
  const v = String(f[flag] ?? "").replace(/\/+$/, "");
  if (
    !/^\/(subscriptions|providers)\/[^/]/i.test(v) || /[?#@\\\s]/.test(v) ||
    /%2e/i.test(v) || v.split("/").some((s) => s === "." || s === "..")
  ) {
    throw new Error(
      `${flag} must be a full Azure resource ID or scope starting with /subscriptions/ or /providers/`,
    );
  }
  return v;
}
const str = (f: Flags, k: string) => {
  const v = String(f[k] ?? "");
  // "." and ".." survive encodeURIComponent and would collapse the ARM path
  // (a show becoming its parent's GET, a group list becoming subscription-wide).
  if (/^\.{1,2}$/.test(v) || /%2e/i.test(v)) {
    throw new Error(`${k}: "${v}" is not a valid resource name`);
  }
  return v;
};
const rgPath = (f: Flags, sub: string) =>
  `/subscriptions/${sub}/resourceGroups/${enc(str(f, "--resource-group"))}`;

/** list + show routes for a top-level resource type. */
function top(
  cmd: string,
  rp: string,
  v: string,
  shape: Shape,
  extra: Partial<Route> = {},
): Record<string, Route> {
  return {
    [`${cmd} list`]: {
      path: (f, sub) =>
        (f["--resource-group"] ? rgPath(f, sub) : `/subscriptions/${sub}`) +
        `/providers/${rp}`,
      v,
      list: true,
      shape,
      flags: ["--resource-group"],
      ...extra,
    },
    [`${cmd} show`]: {
      path: (f, sub) =>
        `${rgPath(f, sub)}/providers/${rp}/${enc(str(f, "--name"))}`,
      v,
      shape,
      flags: ["--resource-group", "--name"],
      required: ["--resource-group", "--name"],
      ...extra,
    },
  };
}

/** list (+ optional show) routes for a child of a resource-group resource. */
function child(
  cmd: string,
  parentFlag: string,
  parentRp: string,
  childType: string,
  v: string,
  shape: Shape,
  opts: { show?: boolean; nameFlag?: string } = {},
): Record<string, Route> {
  const base = (f: Flags, sub: string) =>
    `${rgPath(f, sub)}/providers/${parentRp}/${
      enc(str(f, parentFlag))
    }/${childType}`;
  const out: Record<string, Route> = {
    [`${cmd} list`]: {
      path: base,
      v,
      list: true,
      shape,
      flags: ["--resource-group", parentFlag],
      required: ["--resource-group", parentFlag],
    },
  };
  if (opts.show !== false) {
    const nf = opts.nameFlag ?? "--name";
    out[`${cmd} show`] = {
      path: (f, sub) => `${base(f, sub)}/${enc(str(f, nf))}`,
      v,
      shape,
      flags: ["--resource-group", parentFlag, nf],
      required: ["--resource-group", parentFlag, nf],
    };
  }
  return out;
}

const NET = "Microsoft.Network";
const VM_SHOW_API = "2025-11-01";

/** Cosmos system properties the CLI's SDK exposes without the underscore. */
const COSMOS_SYSTEM_RENAMES: Record<string, string> = {
  "resource._rid": "resource.rid",
  "resource._ts": "resource.ts",
  "resource._etag": "resource.etag",
  "resource._colls": "resource.colls",
  "resource._users": "resource.users",
  "resource._docs": "resource.docs",
  "resource._sprocs": "resource.sprocs",
  "resource._triggers": "resource.triggers",
  "resource._udfs": "resource.udfs",
  "resource._conflicts": "resource.conflicts",
};

function withRename(
  routes: Record<string, Route>,
  rename: Record<string, string>,
): Record<string, Route> {
  return Object.fromEntries(
    Object.entries(routes).map(([k, r]) => [k, { ...r, rename }]),
  );
}

/** VM `--show-details`: power state, IPs and FQDNs, as the CLI adds them. */
async function vmDetails(out: unknown, f: Flags, ctx: RouteCtx) {
  if (!f["--show-details"]) return out;
  const one = async (vm: Record<string, unknown>) => {
    const iv = await ctx.get(`${vm.id}/instanceView`, "2024-11-01") as {
      statuses?: Array<{ code?: string; displayStatus?: string }>;
    };
    const power = iv?.statuses?.find((s) => s.code?.startsWith("PowerState/"));
    const priv: string[] = [];
    const pub: string[] = [];
    const fqdns: string[] = [];
    const macs: string[] = [];
    const nics = ((vm.networkProfile as Record<string, unknown> | undefined)
      ?.networkInterfaces ?? []) as Array<{ id?: string }>;
    for (const n of nics) {
      if (!n.id) continue;
      const nic = await ctx.get(n.id, "2023-11-01") as Record<string, unknown>;
      const np = (nic?.properties ?? {}) as Record<string, unknown>;
      if (np.macAddress) macs.push(String(np.macAddress));
      for (
        const ipc of (np.ipConfigurations ?? []) as Array<
          { properties?: Record<string, unknown> }
        >
      ) {
        const p = ipc.properties ?? {};
        if (p.privateIPAddress) priv.push(String(p.privateIPAddress));
        const pipId = (p.publicIPAddress as { id?: string } | undefined)?.id;
        if (pipId) {
          const pip = await ctx.get(pipId, "2024-07-01") as {
            properties?: {
              ipAddress?: string;
              dnsSettings?: { fqdn?: string };
            };
          };
          if (pip?.properties?.ipAddress) pub.push(pip.properties.ipAddress);
          if (pip?.properties?.dnsSettings?.fqdn) {
            fqdns.push(pip.properties.dnsSettings.fqdn);
          }
        }
      }
    }
    return {
      ...vm,
      powerState: power?.displayStatus ?? null,
      privateIps: priv.join(","),
      publicIps: pub.join(","),
      fqdns: fqdns.join(","),
      macAddresses: macs.join(","),
    };
  };
  if (Array.isArray(out)) {
    // `vm list -d` re-reads each VM, so extensions under `resources` come
    // back in full rather than as bare IDs.
    const res = [];
    for (const vm of out) {
      const id = (vm as { id?: string }).id;
      const full = id
        ? addResourceGroups(toCliShape(await ctx.get(id, VM_SHOW_API), "deep"))
        : vm;
      res.push(await one(full as Record<string, unknown>));
    }
    return res;
  }
  return await one(out as Record<string, unknown>);
}

/** Every routed read command. Anything not here is CLI-only for now. */
export const ROUTES: Record<string, Route> = {
  "group list": {
    path: (_f, sub) => `/subscriptions/${sub}/resourcegroups`,
    v: "2024-11-01",
    list: true,
    shape: "raw",
    flags: [],
  },
  "group show": {
    path: (f, sub) =>
      `/subscriptions/${sub}/resourcegroups/${enc(str(f, "--name"))}`,
    v: "2024-11-01",
    shape: "raw",
    flags: ["--name"],
    required: ["--name"],
  },
  "provider list": {
    path: (_f, sub) => `/subscriptions/${sub}/providers`,
    v: "2024-11-01",
    list: true,
    shape: "raw",
    flags: [],
  },
  "provider show": {
    path: (f, sub) =>
      `/subscriptions/${sub}/providers/${enc(str(f, "--namespace"))}`,
    v: "2024-11-01",
    shape: "raw",
    flags: ["--namespace"],
    required: ["--namespace"],
  },
  "account show": {
    path: (_f, sub) => `/subscriptions/${sub}`,
    v: "2022-12-01",
    shape: "raw",
    flags: [],
    post: (o) => {
      const s = o as Record<string, unknown>;
      return {
        id: s.subscriptionId,
        name: s.displayName,
        tenantId: s.tenantId,
        state: s.state,
      };
    },
  },

  // Networking
  ...top("network vnet", `${NET}/virtualNetworks`, "2025-07-01", "deep"),
  ...child(
    "network vnet subnet",
    "--vnet-name",
    `${NET}/virtualNetworks`,
    "subnets",
    "2024-07-01",
    "flat",
  ),
  ...child(
    "network vnet peering",
    "--vnet-name",
    `${NET}/virtualNetworks`,
    "virtualNetworkPeerings",
    "2023-11-01",
    "flat",
  ),
  ...top("network nsg", `${NET}/networkSecurityGroups`, "2022-01-01", "deep"),
  ...child(
    "network nsg rule",
    "--nsg-name",
    `${NET}/networkSecurityGroups`,
    "securityRules",
    "2022-01-01",
    "flat",
  ),
  ...top("network nic", `${NET}/networkInterfaces`, "2023-11-01", "deep"),
  ...top("network public-ip", `${NET}/publicIPAddresses`, "2024-07-01", "flat"),
  ...top("network vwan", `${NET}/virtualWans`, "2022-07-01", "flat"),
  ...top("network vhub", `${NET}/virtualHubs`, "2022-05-01", "flat"),
  ...child(
    "network vhub connection",
    "--vhub-name",
    `${NET}/virtualHubs`,
    "hubVirtualNetworkConnections",
    "2022-07-01",
    "flat",
  ),
  ...top("network vpn-gateway", `${NET}/vpnGateways`, "2022-05-01", "deep"),
  ...top("network vpn-site", `${NET}/vpnSites`, "2022-07-01", "deep"),
  ...top("network firewall", `${NET}/azureFirewalls`, "2025-09-01", "flat"),
  ...top(
    "network firewall policy",
    `${NET}/firewallPolicies`,
    "2025-09-01",
    "flat",
  ),
  ...child(
    "network firewall policy rule-collection-group",
    "--policy-name",
    `${NET}/firewallPolicies`,
    "ruleCollectionGroups",
    "2022-01-01",
    "flat",
  ),
  ...top("network lb", `${NET}/loadBalancers`, "2025-07-01", "deep"),
  ...child(
    "network lb address-pool",
    "--lb-name",
    `${NET}/loadBalancers`,
    "backendAddressPools",
    "2025-07-01",
    "flat",
    { show: false },
  ),
  ...child(
    "network lb probe",
    "--lb-name",
    `${NET}/loadBalancers`,
    "probes",
    "2025-07-01",
    "flat",
    { show: false },
  ),
  ...top(
    "network private-endpoint",
    `${NET}/privateEndpoints`,
    "2025-05-01",
    "deep",
  ),
  ...top("network route-table", `${NET}/routeTables`, "2025-07-01", "deep"),
  ...child(
    "network route-table route",
    "--route-table-name",
    `${NET}/routeTables`,
    "routes",
    "2025-07-01",
    "flat",
  ),
  ...top("network nat gateway", `${NET}/natGateways`, "2024-07-01", "deep"),
  ...top("network bastion", `${NET}/bastionHosts`, "2024-01-01", "deep"),
  ...top(
    "network application-gateway",
    `${NET}/applicationGateways`,
    "2025-01-01",
    "deep",
  ),
  ...top(
    "network private-dns zone",
    `${NET}/privateDnsZones`,
    "2018-09-01",
    "flat",
  ),
  ...top("network dns zone", `${NET}/dnsZones`, "2023-07-01-preview", "flat"),
  ...child(
    "network dns record-set",
    "--zone-name",
    `${NET}/dnsZones`,
    "recordsets",
    "2023-07-01-preview",
    "flat",
    { show: false },
  ),
  "network dns record-set cname show": {
    path: (f, sub) =>
      `${rgPath(f, sub)}/providers/${NET}/dnsZones/${
        enc(str(f, "--zone-name"))
      }/CNAME/${enc(str(f, "--name"))}`,
    v: "2023-07-01-preview",
    shape: "flat",
    flags: ["--resource-group", "--zone-name", "--name"],
    required: ["--resource-group", "--zone-name", "--name"],
  },
  "network watcher list": {
    path: (_f, sub) => `/subscriptions/${sub}/providers/${NET}/networkWatchers`,
    v: "2022-01-01",
    list: true,
    shape: "flat",
    flags: [],
  },

  // Compute
  ...top("vm", "Microsoft.Compute/virtualMachines", "2024-11-01", "deep", {
    flags: ["--resource-group", "--show-details"],
    post: vmDetails,
  }),
  // The CLI reads a single VM with a newer API version than it lists with.
  "vm show": {
    ...top("vm", "Microsoft.Compute/virtualMachines", VM_SHOW_API, "deep")[
      "vm show"
    ],
    flags: ["--resource-group", "--name", "--show-details"],
    post: vmDetails,
  },
  "vm list-sizes": {
    path: (f, sub) =>
      `/subscriptions/${sub}/providers/Microsoft.Compute/locations/${
        enc(str(f, "--location"))
      }/vmSizes`,
    v: "2024-11-01",
    list: true,
    shape: "raw",
    flags: ["--location"],
    required: ["--location"],
  },
  ...top("disk", "Microsoft.Compute/disks", "2025-01-02", "flat"),
  ...top("sshkey", "Microsoft.Compute/sshPublicKeys", "2024-11-01", "flat"),

  // Storage, Key Vault, identity
  ...top(
    "storage account",
    "Microsoft.Storage/storageAccounts",
    "2025-08-01",
    "flat",
    {
      rename: {
        supportsHttpsTrafficOnly: "enableHttpsTrafficOnly",
        networkAcls: "networkRuleSet",
      },
    },
  ),
  "storage account blob-service-properties show": {
    path: (f, sub) =>
      `${rgPath(f, sub)}/providers/Microsoft.Storage/storageAccounts/${
        enc(str(f, "--account-name"))
      }/blobServices/default`,
    v: "2025-08-01",
    shape: "flat",
    flags: ["--resource-group", "--account-name"],
    required: ["--resource-group", "--account-name"],
  },
  ...top("keyvault", "Microsoft.KeyVault/vaults", "2025-05-01", "raw"),
  ...top(
    "identity",
    "Microsoft.ManagedIdentity/userAssignedIdentities",
    "2025-05-31-preview",
    "flat",
  ),
  ...child(
    "identity federated-credential",
    "--identity-name",
    "Microsoft.ManagedIdentity/userAssignedIdentities",
    "federatedIdentityCredentials",
    "2025-01-31-preview",
    "flat",
  ),

  // Data
  ...top(
    "cosmosdb",
    "Microsoft.DocumentDB/databaseAccounts",
    "2025-10-15",
    "flat",
  ),
  ...withRename(
    child(
      "cosmosdb sql database",
      "--account-name",
      "Microsoft.DocumentDB/databaseAccounts",
      "sqlDatabases",
      "2025-10-15",
      "flat",
      { show: false },
    ),
    COSMOS_SYSTEM_RENAMES,
  ),
  "cosmosdb sql container list": {
    rename: COSMOS_SYSTEM_RENAMES,
    path: (f, sub) =>
      `${rgPath(f, sub)}/providers/Microsoft.DocumentDB/databaseAccounts/${
        enc(str(f, "--account-name"))
      }/sqlDatabases/${enc(str(f, "--database-name"))}/containers`,
    v: "2025-10-15",
    list: true,
    shape: "flat",
    flags: ["--resource-group", "--account-name", "--database-name"],
    required: ["--resource-group", "--account-name", "--database-name"],
  },
  ...top(
    "postgres flexible-server",
    "Microsoft.DBforPostgreSQL/flexibleServers",
    "2026-10-01",
    "deep",
    {
      rename: { "storage.storageSizeGB": "storage.storageSizeGb" },
    },
  ),
  ...child(
    "postgres flexible-server db",
    "--server-name",
    "Microsoft.DBforPostgreSQL/flexibleServers",
    "databases",
    "2026-10-01",
    "flat",
    { show: false },
  ),
  ...child(
    "postgres flexible-server firewall-rule",
    "--server-name",
    "Microsoft.DBforPostgreSQL/flexibleServers",
    "firewallRules",
    "2026-10-01",
    "flat",
    { show: false },
  ),
  ...top("sql server", "Microsoft.Sql/servers", "2025-01-01", "flat"),
  ...child(
    "sql db",
    "--server",
    "Microsoft.Sql/servers",
    "databases",
    "2025-01-01",
    "flat",
  ),

  // Messaging, web, search, AI
  ...top(
    "servicebus namespace",
    "Microsoft.ServiceBus/namespaces",
    "2026-01-01",
    "flat",
  ),
  ...child(
    "servicebus queue",
    "--namespace-name",
    "Microsoft.ServiceBus/namespaces",
    "queues",
    "2026-01-01",
    "flat",
    { show: false },
  ),
  ...child(
    "servicebus topic",
    "--namespace-name",
    "Microsoft.ServiceBus/namespaces",
    "topics",
    "2026-01-01",
    "flat",
    { show: false },
  ),
  "servicebus topic subscription list": {
    path: (f, sub) =>
      `${rgPath(f, sub)}/providers/Microsoft.ServiceBus/namespaces/${
        enc(str(f, "--namespace-name"))
      }/topics/${enc(str(f, "--topic-name"))}/subscriptions`,
    v: "2026-01-01",
    list: true,
    shape: "flat",
    flags: ["--resource-group", "--namespace-name", "--topic-name"],
    required: ["--resource-group", "--namespace-name", "--topic-name"],
  },
  ...top("staticwebapp", "Microsoft.Web/staticSites", "2025-05-01", "flat"),
  ...child(
    "staticwebapp environment",
    "--name",
    "Microsoft.Web/staticSites",
    "builds",
    "2025-05-01",
    "flat",
    { show: false },
  ),
  ...top(
    "eventgrid topic",
    "Microsoft.EventGrid/topics",
    "2025-02-15",
    "flat",
  ),
  ...top(
    "eventgrid system-topic",
    "Microsoft.EventGrid/systemTopics",
    "2025-02-15",
    "flat",
  ),
  ...top(
    "search service",
    "Microsoft.Search/searchServices",
    "2023-11-01",
    "flat",
  ),
  ...top(
    "cognitiveservices account",
    "Microsoft.CognitiveServices/accounts",
    "2026-11-01",
    "raw",
  ),
  ...child(
    "cognitiveservices account deployment",
    "--name",
    "Microsoft.CognitiveServices/accounts",
    "deployments",
    "2026-11-01",
    "raw",
    { nameFlag: "--deployment-name" },
  ),
  "cognitiveservices model list": {
    path: (f, sub) =>
      `/subscriptions/${sub}/providers/Microsoft.CognitiveServices/locations/${
        enc(str(f, "--location"))
      }/models`,
    v: "2026-11-01",
    list: true,
    shape: "raw",
    flags: ["--location"],
    required: ["--location"],
  },
  "cognitiveservices usage list": {
    path: (f, sub) =>
      `/subscriptions/${sub}/providers/Microsoft.CognitiveServices/locations/${
        enc(str(f, "--location"))
      }/usages`,
    v: "2026-11-01",
    list: true,
    shape: "raw",
    flags: ["--location"],
    required: ["--location"],
  },

  // Backup and monitoring
  ...top(
    "backup vault",
    "Microsoft.RecoveryServices/vaults",
    "2025-08-01",
    "raw",
  ),
  "backup vault backup-properties show": {
    path: (f, sub) =>
      `${rgPath(f, sub)}/providers/Microsoft.RecoveryServices/vaults/${
        enc(str(f, "--name"))
      }/backupstorageconfig/vaultstorageconfig`,
    v: "2025-02-01",
    shape: "raw",
    flags: ["--resource-group", "--name"],
    required: ["--resource-group", "--name"],
  },
  ...child(
    "backup policy",
    "--vault-name",
    "Microsoft.RecoveryServices/vaults",
    "backupPolicies",
    "2025-02-01",
    "raw",
    { show: false },
  ),
  ...top(
    "monitor log-analytics workspace",
    "Microsoft.OperationalInsights/workspaces",
    "2025-02-01",
    "flat",
  ),
  ...top(
    "monitor action-group",
    "Microsoft.Insights/actionGroups",
    "2024-10-01-preview",
    "flat",
  ),
  ...top(
    "monitor activity-log alert",
    "Microsoft.Insights/activityLogAlerts",
    "2020-10-01",
    "flat",
  ),
  ...top(
    "monitor metrics alert",
    "Microsoft.Insights/metricAlerts",
    "2018-03-01",
    "flat",
  ),
  "monitor metrics list": {
    path: (f) =>
      `${armIdArg(f, "--resource")}/providers/Microsoft.Insights/metrics`,
    v: "2018-01-01",
    shape: "raw",
    flags: [
      "--resource",
      "--metric",
      "--interval",
      "--start-time",
      "--end-time",
      "--aggregation",
      "--filter",
    ],
    required: ["--resource"],
    query: (f) => {
      const q: Record<string, string> = { top: "10" };
      if (f["--metric"]) q.metricnames = str(f, "--metric");
      if (f["--interval"]) q.interval = str(f, "--interval");
      if (f["--aggregation"]) q.aggregation = str(f, "--aggregation");
      if (f["--filter"]) q["$filter"] = str(f, "--filter");
      if (f["--start-time"] || f["--end-time"]) {
        q.timespan = `${str(f, "--start-time")}/${str(f, "--end-time")}`;
      }
      return q;
    },
  },
  "monitor diagnostic-settings list": {
    path: (f) =>
      `${
        armIdArg(f, "--resource")
      }/providers/Microsoft.Insights/diagnosticSettings`,
    v: "2021-05-01-preview",
    list: true,
    shape: "flat",
    flags: ["--resource"],
    required: ["--resource"],
  },

  // Governance
  "policy assignment list": {
    path: (f, sub) =>
      (f["--scope"]
        ? armIdArg(f, "--scope")
        : f["--resource-group"]
        ? rgPath(f, sub)
        : `/subscriptions/${sub}`) +
      "/providers/Microsoft.Authorization/policyAssignments",
    v: "2025-11-01",
    list: true,
    shape: "flat",
    flags: ["--scope", "--resource-group", "--disable-scope-strict-match"],
    query: () => ({ "$filter": "atScope()" }),
    // Like the CLI, keep only assignments made at exactly this scope unless
    // --disable-scope-strict-match asks for inherited ones too.
    post: (out, f, ctx) => {
      if (f["--disable-scope-strict-match"]) return out;
      const scope =
        (f["--scope"]
          ? str(f, "--scope")
          : f["--resource-group"]
          ? rgPath(f, ctx.sub)
          : `/subscriptions/${ctx.sub}`).replace(/\/+$/, "").toLowerCase();
      return (out as Array<Record<string, unknown>>).filter((a) =>
        String(a.scope ?? "").replace(/\/+$/, "").toLowerCase() === scope
      );
    },
  },
  "policy assignment show": {
    path: (f, sub) =>
      (f["--scope"] ? armIdArg(f, "--scope") : `/subscriptions/${sub}`) +
      `/providers/Microsoft.Authorization/policyAssignments/${
        enc(str(f, "--name"))
      }`,
    v: "2025-11-01",
    shape: "flat",
    flags: ["--scope", "--name"],
    required: ["--name"],
  },
  "policy definition list": {
    path: (_f, sub) =>
      `/subscriptions/${sub}/providers/Microsoft.Authorization/policyDefinitions`,
    v: "2023-04-01",
    list: true,
    shape: "flat",
    flags: [],
  },
  "policy definition show": {
    path: (f, sub) =>
      `/subscriptions/${sub}/providers/Microsoft.Authorization/policyDefinitions/${
        enc(str(f, "--name"))
      }`,
    // Like the CLI: a built-in definition lives at tenant level, so try that
    // first and fall back to the subscription's custom definitions.
    altPaths: (f) => [
      `/providers/Microsoft.Authorization/policyDefinitions/${
        enc(str(f, "--name"))
      }`,
    ],
    v: "2023-04-01",
    shape: "flat",
    flags: ["--name"],
    required: ["--name"],
  },
  "policy set-definition list": {
    path: (_f, sub) =>
      `/subscriptions/${sub}/providers/Microsoft.Authorization/policySetDefinitions`,
    v: "2023-04-01",
    list: true,
    shape: "flat",
    flags: [],
  },
  "role definition list": {
    path: (_f, sub) =>
      `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions`,
    v: "2022-05-01-preview",
    list: true,
    shape: "flat",
    // ARM's properties.type ("CustomRole"/"BuiltInRole") is the CLI's roleType.
    rename: { typePropertiesType: "roleType" },
    flags: ["--custom-role-only", "--name"],
    post: (out, f) =>
      (out as Array<Record<string, unknown>>).filter((r) =>
        (!f["--custom-role-only"] || f["--custom-role-only"] === "false" ||
          r.roleType === "CustomRole") &&
        (!f["--name"] || r.roleName === f["--name"] || r.name === f["--name"])
      ),
  },
};

/**
 * Keys whose values are user-authored JSON (extension settings, template
 * parameters, policy metadata, tags). The CLI's SDK models treat them as
 * opaque, so they are never flattened or given a `resourceGroup`.
 */
const FREE_FORM = new Set([
  "tags",
  "settings",
  "protectedSettings",
  "parameters",
  "metadata",
  "policyRule",
]);

/** Move ARM `properties` up the way the CLI's SDK models do. */
export function toCliShape(o: unknown, shape: Shape, top = true): unknown {
  if (Array.isArray(o)) {
    return shape === "deep" ? o.map((x) => toCliShape(x, shape, false)) : o;
  }
  if (!o || typeof o !== "object") return o;
  const src = o as Record<string, unknown>;
  let out: Record<string, unknown> = { ...src };
  if ((shape === "flat" && top) || shape === "deep") {
    const p = out.properties;
    if (p && typeof p === "object" && !Array.isArray(p)) {
      delete out.properties;
      for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
        // The SDK renames a property that collides with a resource field.
        if (k === "type" && "type" in out) out.typePropertiesType = v;
        else if (!(k in out)) out[k] = v;
      }
    }
  }
  if (shape === "deep") {
    out = Object.fromEntries(
      Object.entries(out).map((
        [k, v],
      ) => [k, FREE_FORM.has(k) ? v : toCliShape(v, shape, false)]),
    );
  }
  return out;
}

/** Add `resourceGroup` to every object carrying a resource-group ID. */
export function addResourceGroups(o: unknown): unknown {
  if (Array.isArray(o)) return o.map(addResourceGroups);
  if (!o || typeof o !== "object") return o;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    out[k] = FREE_FORM.has(k) ? v : addResourceGroups(v);
  }
  if (typeof out.id === "string" && !("resourceGroup" in out)) {
    const m = out.id.match(/\/resourceGroups\/([^/]+)/i);
    if (m) out.resourceGroup = m[1];
  }
  return out;
}

function renameFields(o: unknown, renames: Record<string, string>): unknown {
  const one = (x: unknown) => {
    if (!x || typeof x !== "object") return x;
    const out = structuredClone(x) as Record<string, unknown>;
    for (const [from, to] of Object.entries(renames)) {
      const fp = from.split(".");
      const tp = to.split(".");
      let holder: Record<string, unknown> | undefined = out;
      for (const seg of fp.slice(0, -1)) {
        holder = holder?.[seg] as Record<string, unknown> | undefined;
      }
      const leaf = fp[fp.length - 1];
      if (holder && leaf in holder) {
        const val = holder[leaf];
        delete holder[leaf];
        holder[tp[tp.length - 1]] = val;
      }
    }
    return out;
  };
  return Array.isArray(o) ? o.map(one) : one(o);
}

/** api-versions adopted after a provider rejected the pinned one. */
const versionFallback = new Map<string, string>();

/** Forget adopted api-versions. Test-only. */
export function resetVersionFallback(): void {
  versionFallback.clear();
}

/** The api-versions ARM lists when it rejects the one that was sent. */
function supportedVersions(
  res: { status: number; data: unknown },
): string[] | undefined {
  if (res.status !== 400 && res.status !== 404) return undefined;
  const e = (res.data as { error?: { code?: string; message?: string } })
    ?.error;
  if (
    !e?.message ||
    !/^(InvalidResourceType|NoRegisteredProviderFound|InvalidApiVersionParameter|UnsupportedApiVersion|InvalidApiVersion)$/
      .test(e.code ?? "")
  ) return undefined;
  const m = e.message.match(/supported api-versions are '([^']+)'/i);
  if (!m) return undefined;
  return m[1].split(",").map((s) => s.trim()).filter((s) =>
    /^\d{4}-\d{2}-\d{2}/.test(s)
  );
}

/** Newest stable version, or the newest preview when none is stable. */
function pickVersion(versions: string[]): string | undefined {
  const sorted = [...versions].sort().reverse();
  return sorted.find((v) => /^\d{4}-\d{2}-\d{2}$/.test(v)) ?? sorted[0];
}

/** HTTP transport the backend uses; injected by `_helpers.ts`. */
export type HttpGet = (
  url: string,
  token: string,
  signal?: AbortSignal,
) => Promise<{ status: number; data: unknown; requestId?: string }>;

/** Thrown for a command or flag the api backend does not route. */
export class ApiBackendUnsupported extends Error {}

/** Thrown for a 404 from ARM; its message reads like the CLI's not-found. */
export class ApiNotFound extends Error {}

/**
 * Answer a read-only az command from the REST APIs, in the CLI's shape.
 * Throws {@link ApiBackendUnsupported} for anything without a route.
 */
export async function apiAz(
  args: string[],
  subscriptionId: string | undefined,
  auth: AzureAuthArgs,
  deps: { httpGet: HttpGet; runAz: AzRunner; signal?: AbortSignal },
): Promise<unknown> {
  const { cmd, flags } = parseArgs(args);
  if (cmd === "rest") return await restGet(flags, auth, deps);
  const route = ROUTES[cmd];
  if (!route) {
    throw new ApiBackendUnsupported(
      `az ${cmd} has no REST route on the api backend yet; set the backend global argument to "cli" for this model`,
    );
  }
  for (const k of Object.keys(flags)) {
    if (IGNORED.has(k)) continue;
    if (!route.flags.includes(k)) {
      throw new ApiBackendUnsupported(
        `az ${cmd} ${k} is not supported on the api backend; set backend to "cli" for this model`,
      );
    }
  }
  for (const k of route.required ?? []) {
    if (!flags[k]) throw new Error(`az ${cmd}: ${k} is required`);
  }
  const sub = subscriptionId ?? "";
  if (!/^[0-9A-Za-z-]{1,64}$/.test(sub)) {
    throw new Error(
      `az ${cmd}: the api backend needs a valid subscriptionId`,
    );
  }
  const cloud: CloudEndpoints = await resolveCloud(auth, deps.runAz);
  let token = await getToken("arm", auth, deps.runAz, deps.signal);
  const authMode = resolveAuthMode(auth);

  /** One GET; a 401 on a cached credential refreshes the token once. */
  const send = async (url: string) => {
    let res = await deps.httpGet(url, token, deps.signal);
    if (res.status === 401 && authMode !== "az-cli" && authMode !== "token") {
      dropCachedTokens();
      token = await getToken("arm", auth, deps.runAz, deps.signal);
      res = await deps.httpGet(url, token, deps.signal);
    }
    return res;
  };

  const get = async (
    path: string,
    v: string,
    list = false,
    extra: Record<string, string> = {},
  ) => {
    if (!path.startsWith("/")) {
      throw new Error(`${cmd}: refusing a non-path ARM target`);
    }
    const vKey = `${cloud.arm}|${cmd}|${v}`;
    let version = versionFallback.get(vKey) ?? v;
    const first = (ver: string) =>
      `${cloud.arm}${path}?${new URLSearchParams({
        "api-version": ver,
        ...extra,
      })}`;
    let url: string | undefined = first(version);
    const items: unknown[] = [];
    for (let pageNo = 0; url; pageNo++) {
      // The token only ever goes to the Resource Manager origin, including
      // on every nextLink a response hands back.
      if (!sameOrigin(url, cloud.arm)) {
        throw new Error(
          `${cmd}: refusing to send the token to a URL outside ${cloud.arm}`,
        );
      }
      if (pageNo >= MAX_API_PAGES) {
        throw new Error(
          `${cmd}: stopped after ${MAX_API_PAGES} pages; the list may be looping`,
        );
      }
      let res = await send(url);
      // A retired or unknown api-version comes back as 400 or 404 with the
      // versions the provider does accept. Take the newest stable one (else
      // the newest) and retry once, rather than failing every read of this
      // type. This must run before the 404 handling: an unsupported version
      // is not an absent resource.
      const supported = supportedVersions(res);
      if (supported && pageNo === 0 && version === v) {
        const pick = pickVersion(supported);
        if (pick && pick !== version) {
          version = pick;
          versionFallback.set(vKey, pick);
          url = first(pick);
          res = await send(url);
        }
      }
      const rid = res.requestId ? ` [request ${res.requestId}]` : "";
      if (supportedVersions(res)) {
        throw new Error(
          `${cmd}: no api-version this extension knows is accepted for this resource type in ${cloud.name}${rid}`,
        );
      }
      if (res.status === 404) {
        // Keep ARM's code: ResourceGroupNotFound / SubscriptionNotFound are a
        // wrong scope, not an absent resource (see isAzNotFound).
        const e = (res.data as { error?: { code?: string; message?: string } })
          ?.error;
        throw new ApiNotFound(
          `(${e?.code ?? "ResourceNotFound"}) ${cmd}: ${
            e?.message ?? "the resource was not found"
          }`.slice(0, 600),
        );
      }
      if (res.status < 200 || res.status >= 300) {
        const err =
          (res.data as { error?: { code?: string; message?: string } })
            ?.error;
        throw new Error(
          `${cmd} failed: HTTP ${res.status}${
            err ? ` (${err.code}) ${err.message ?? ""}` : ""
          }`.slice(0, 600) + rid,
        );
      }
      if (!list) return res.data;
      const page = res.data as { value?: unknown[]; nextLink?: string };
      items.push(...(page.value ?? []));
      url = page.nextLink;
    }
    return items;
  };

  let out: unknown;
  let found = false;
  for (const alt of route.altPaths?.(flags, sub) ?? []) {
    try {
      out = await get(alt, route.v, !!route.list, route.query?.(flags) ?? {});
      found = true;
      break;
    } catch (e) {
      if (!(e instanceof ApiNotFound)) throw e;
    }
  }
  if (!found) {
    out = await get(
      route.path(flags, sub),
      route.v,
      !!route.list,
      route.query?.(flags) ?? {},
    );
  }
  out = Array.isArray(out)
    ? out.map((x) => toCliShape(x, route.shape))
    : toCliShape(out, route.shape);
  out = addResourceGroups(out);
  if (route.rename) out = renameFields(out, route.rename);
  if (route.post) {
    out = await route.post(out, flags, {
      sub,
      get: (p, v, l) => get(p, v, l),
    });
  }
  return out;
}

/** `az rest --method get --url <ARM url>`: a plain authenticated GET. */
async function restGet(
  flags: Flags,
  auth: AzureAuthArgs,
  deps: { httpGet: HttpGet; runAz: AzRunner; signal?: AbortSignal },
): Promise<unknown> {
  const method = String(flags["--method"] ?? "get").toLowerCase();
  const url = String(flags["--url"] ?? flags["--uri"] ?? "");
  for (const k of Object.keys(flags)) {
    if (!["--method", "--url", "--uri", "--output"].includes(k)) {
      throw new ApiBackendUnsupported(
        `az rest ${k} is not supported on the api backend; set backend to "cli" for this model`,
      );
    }
  }
  if (method !== "get") {
    throw new ApiBackendUnsupported(
      `az rest --method ${method} is not supported on the api backend; set backend to "cli" for this model`,
    );
  }
  const cloud = await resolveCloud(auth, deps.runAz);
  const target = url.replace(
    /^https:\/\/management\.azure\.com(?=[/:?]|$)/i,
    cloud.arm,
  );
  if (!sameOrigin(target, cloud.arm)) {
    // The token is only ever sent to the Resource Manager host.
    throw new ApiBackendUnsupported(
      `az rest to a non-Resource Manager URL is not supported on the api backend`,
    );
  }
  const token = await getToken("arm", auth, deps.runAz, deps.signal);
  const res = await deps.httpGet(target, token, deps.signal);
  if (res.status === 404) {
    const e = (res.data as { error?: { code?: string; message?: string } })
      ?.error;
    throw new ApiNotFound(
      `(${e?.code ?? "ResourceNotFound"}) az rest: ${
        e?.message ?? "the resource was not found"
      }`.slice(0, 600),
    );
  }
  if (res.status < 200 || res.status >= 300) {
    const e = (res.data as { error?: { code?: string; message?: string } })
      ?.error;
    throw new Error(
      `az rest failed: HTTP ${res.status}${
        e ? ` (${e.code}) ${e.message ?? ""}` : ""
      }`
        .slice(0, 600),
    );
  }
  return res.data;
}

/** Whether a command has an api-backend route (for docs and tests). */
export function hasRoute(args: string[]): boolean {
  const cmd = parseArgs(args).cmd;
  return cmd in ROUTES || cmd === "rest";
}
