import { z } from "npm:zod@4.3.6";
import {
  az,
  azCall,
  azOpts,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  ConfirmArg,
  DryRunArg,
  plannedChangeResource,
  requireConfirm,
  requireResourceGroup,
  writePlannedChange,
} from "./_helpers.ts";
import {
  deletionResource,
  idempotentDelete,
  resourceGroupOf,
  rgScopedName,
} from "./_rg_scoped.ts";
import {
  convergeCreate,
  declaredTags,
  firstNonUpdatable,
  tagSetArgs,
} from "./_converge_create.ts";
import { lastSegment, normLocation, skuName } from "./_resource_view.ts";

/**
 * The comparable view of a live load balancer's frontend: the named frontend
 * IP configuration when one is declared, else the first one.
 */
function frontendView(
  c: Record<string, unknown>,
  name: string | undefined,
): Record<string, unknown> {
  const fes = (c.frontendIPConfigurations ?? c.frontendIpConfigurations) as
    | Array<Record<string, unknown>>
    | undefined;
  const fe =
    (name
      ? fes?.find((f) => String(f.name).toLowerCase() === name.toLowerCase())
      : fes?.[0]) ?? {};
  const subnetId = (fe.subnet as { id?: string } | undefined)?.id;
  const m = subnetId ? /\/virtualNetworks\/([^/]+)/i.exec(subnetId) : null;
  return {
    name: typeof fe.name === "string" ? fe.name : undefined,
    publicIp: lastSegment(
      (fe.publicIPAddress as { id?: string } | undefined)?.id,
    ),
    vnet: m?.[1]?.toLowerCase(),
    subnet: lastSegment(subnetId),
    privateIp: fe.privateIPAddress ?? fe.privateIpAddress,
  };
}

/** A raw ARM record read back from `az ... show`. */
type Rec = Record<string, unknown>;

// Raw load balancer record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const LoadBalancerSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    sku: z.record(z.string(), z.unknown()).optional(),
    frontendIpConfigurations: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    backendAddressPools: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    loadBalancingRules: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    probes: z.array(z.record(z.string(), z.unknown())).optional(),
    inboundNatRules: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    provisioningState: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

// Raw load balancer backend pool record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const BackendPoolSchema = z
  .object({
    id: z.string().optional(),
    name: z.string(),
    backendIpConfigurations: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    loadBalancerBackendAddresses: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

// Raw load balancer health probe record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const ProbeSchema = z
  .object({
    id: z.string().optional(),
    name: z.string(),
    protocol: z.string().optional(),
    port: z.number().optional(),
    intervalInSeconds: z.number().optional(),
    numberOfProbes: z.number().optional(),
    requestPath: z.string().optional().nullable(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("Load balancer name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Load balancer name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("Load balancer name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region"),
  sku: z
    .enum(["Basic", "Standard", "Gateway"])
    .optional()
    .describe(
      "Load balancer SKU. Standard on create when omitted; compared with an existing load balancer only when passed.",
    ),
  frontendIpName: z
    .string()
    .optional()
    .describe("Frontend IP configuration name"),
  publicIpAddress: z
    .string()
    .optional()
    .describe("Public IP name or ID (for public LB)"),
  vnetName: z
    .string()
    .optional()
    .describe("VNet name (for internal LB)"),
  subnetName: z
    .string()
    .optional()
    .describe("Subnet name (for internal LB)"),
  privateIpAddress: z
    .string()
    .optional()
    .describe("Static private IP (for internal LB)"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Needed for a live run only when a resource of this name already exists and differs from the declared settings (the differing fields are sent as a targeted update; a field that only a full PUT could change is refused). A matching resource is left alone without it.",
  ),
});

const DeleteArgs = z.object({
  name: z.string().describe("Load balancer name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListBackendPoolsArgs = z.object({
  lbName: z.string().describe("Load balancer name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const ListProbesArgs = z.object({
  lbName: z.string().describe("Load balancer name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

/**
 * `@dougschaefer/azure-load-balancer` model — Azure Load Balancer
 * resource management, wrapping the `az network lb` CLI. list, get,
 * sync, create, delete cover the LB resource itself with its SKU
 * (Basic, Standard, Gateway), frontend IP configurations, backend
 * address pools, load-balancing rules, health probes, and inbound
 * NAT rules. listBackendPools and listProbes drill into the most
 * commonly queried child collections. Targets both public and
 * internal load balancers, for example ILBs that front workloads
 * behind a firewall in a hub-and-spoke network. Outbound rules and NAT rules can be set on creation;
 * for fine-grained day-2 edits to those, use `az network lb`
 * subcommands directly until those helpers land here.
 */
export const model = {
  type: "@dougschaefer/azure-load-balancer",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Create never re-sends the full create PUT for an existing resource that differs. Only the differing declared fields are changed, with lb update (tags only), so its frontend IP configurations, backend pools, rules and probes; the declared frontend (name, public IP, VNet, subnet, private IP) is now compared too stay untouched; a live update needs confirm: true. " +
        "A difference in a field that cannot change in place (such as location) is refused: a dry run records the refusal with zero calls and a live run throws before sending anything. Declared tags are compared key by key; undeclared tags are ignored. " +
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. Live deletes are idempotent: a missing target is recorded as alreadyAbsent in a deletion record. " +
        "Instance names are now <resourceGroup>--<name> (child records <resourceGroup>--<parent>--<child>), so same-named resources in different resource groups no longer overwrite each other; records under the old name-only instance names stop being refreshed. " +
        "globalArguments unchanged, so stored attributes carry over as-is. " +
        "create now reads first (create is a create-or-update PUT): a matching resource is left alone with no write, a differing one is planned with its current state and the diff and needs confirm: true to change live, and a read error other than not-found fails the run before anything is sent. " +
        "Sku no longer has a schema default: Standard is applied only when creating, and an existing load balancer is compared on SKU only when sku is passed.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.15.1",
      description:
        "No change to this model's arguments, methods or resource data. Every az call now refuses an argument az would read as an @file reference (a value starting with '@', or with '@' right after its first '='); such a value used to make az read a local file into the request.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.17.1",
      description:
        "Adds the backend (cli or api), auth, cloud, clientId, clientSecret and accessToken global arguments (and tenantId where the model is subscription-scoped). " +
        "All are optional or defaulted, so an existing definition keeps running on the az CLI and the az login session unchanged. No change to methods' arguments or to resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    loadBalancer: {
      description: "Azure Load Balancer (L4)",
      schema: LoadBalancerSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    backendPool: {
      description: "Backend address pool",
      schema: BackendPoolSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    probe: {
      description: "Health probe",
      schema: ProbeSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deletion: deletionResource,
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all load balancers in a resource group (or all in the subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "load_balancer.list",
        });
        const g = context.globalArgs;
        const cmdArgs = ["network", "lb", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const lbs =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} load balancers", {
          count: lbs.length,
        });

        const handles = [];
        for (const lb of lbs) {
          const handle = await context.writeResource(
            "loadBalancer",
            rgScopedName(resourceGroupOf(lb, rg), lb.name as string),
            lb,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single load balancer with full configuration.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "load_balancer.get",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const lb = await az(
          [
            "network",
            "lb",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "loadBalancer",
          rgScopedName(rg, args.name),
          lb,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a load balancer without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "load_balancer.sync",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const lb = await az(
          [
            "network",
            "lb",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "loadBalancer",
          rgScopedName(rg, args.name),
          lb,
        );
        context.logger.info("Synced load balancer {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create a load balancer. Reads first: an existing resource that matches is left alone, one that differs has only its differing declared fields changed with a targeted update (needs confirm: true); a field that cannot be updated in place is refused rather than re-sending the create. dryRun defaults true (plan only).",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "load_balancer.create",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "lb",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--sku",
          args.sku ?? "Standard",
        ];

        if (args.frontendIpName) {
          cmdArgs.push("--frontend-ip-name", args.frontendIpName);
        }
        if (args.publicIpAddress) {
          cmdArgs.push("--public-ip-address", args.publicIpAddress);
        }
        if (args.vnetName) cmdArgs.push("--vnet-name", args.vnetName);
        if (args.subnetName) cmdArgs.push("--subnet", args.subnetName);
        if (args.privateIpAddress) {
          cmdArgs.push("--private-ip-address", args.privateIpAddress);
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = [
          "network",
          "lb",
          "show",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        const read = () =>
          az(show, g.subscriptionId, azOpts(context)) as Promise<
            Rec | null
          >;
        const { dataHandles } = await convergeCreate<Rec>(context, args, {
          method: "create",
          target: `${rg}/${args.name}`,
          what: `Load balancer ${rg}/${args.name}`,
          read,
          desired: {
            location: normLocation(args.location),
            sku: args.sku,
            frontend: {
              name: args.frontendIpName,
              publicIp: lastSegment(args.publicIpAddress),
              vnet: args.vnetName?.toLowerCase(),
              subnet: lastSegment(args.subnetName),
              privateIp: args.privateIpAddress,
            },
            tags: declaredTags(args.tags),
          },
          compare: {
            view: (c) => ({
              location: normLocation(c.location),
              sku: skuName(c.sku),
              frontend: frontendView(c, args.frontendIpName),
              tags: c.tags ?? {},
            }),
          },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          // Only tags change with `lb update`; the region, SKU and frontend
          // IP configuration cannot change without rebuilding the balancer.
          applyDiff: (diff) => {
            const bad = firstNonUpdatable(diff, ["tags."]);
            if (bad) {
              return { refuse: `${bad} cannot change without a full PUT` };
            }
            const upd = [
              "network",
              "lb",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
              ...tagSetArgs(diff),
            ];
            return {
              calls: [azCall(upd, g.subscriptionId)],
              write: () => az(upd, g.subscriptionId, azOpts(context)),
            };
          },
          childConfig:
            "its frontend IP configurations, backend pools, load-balancing rules, inbound NAT rules and probes",
          reread: read,
          persist: (record) =>
            context.writeResource(
              "loadBalancer",
              rgScopedName(rg, args.name),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    delete: {
      description:
        "Delete a load balancer. dryRun defaults true (plan only); a live delete also needs confirm: true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "load_balancer.delete",
        });
        requireConfirm(args, "load_balancer.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "lb",
          "delete",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "delete",
            target: `${rg}/${args.name}`,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        return await idempotentDelete(context, {
          resourceType: "load balancer",
          target: args.name,
          resourceGroup: rg,
          instanceName: rgScopedName(rg, args.name),
          run: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
        });
      },
    },

    listBackendPools: {
      description: "List backend address pools on a load balancer.",
      arguments: ListBackendPoolsArgs,
      execute: async (
        args: z.infer<typeof ListBackendPoolsArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "load_balancer.listBackendPools",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const pools = (await az(
          [
            "network",
            "lb",
            "address-pool",
            "list",
            "--lb-name",
            args.lbName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} backend pools on {lb}", {
          count: pools.length,
          lb: args.lbName,
        });

        const handles = [];
        for (const pool of pools) {
          const handle = await context.writeResource(
            "backendPool",
            rgScopedName(rg, args.lbName, pool.name as string),
            pool,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    listProbes: {
      description: "List health probes on a load balancer.",
      arguments: ListProbesArgs,
      execute: async (
        args: z.infer<typeof ListProbesArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "load_balancer.listProbes",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const probes = (await az(
          [
            "network",
            "lb",
            "probe",
            "list",
            "--lb-name",
            args.lbName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} health probes on {lb}", {
          count: probes.length,
          lb: args.lbName,
        });

        const handles = [];
        for (const probe of probes) {
          const handle = await context.writeResource(
            "probe",
            rgScopedName(rg, args.lbName, probe.name as string),
            probe,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },
  },
};
