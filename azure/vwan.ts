import { z } from "npm:zod@4.3.6";
import {
  az,
  azCall,
  azOpts,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  ConfirmArg,
  DryRunArg,
  isAzNotFound,
  logWarning,
  plannedChangeResource,
  redactSecrets,
  requireConfirm,
  requireResourceGroup,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";
import { convergeCreate, normRegion } from "./_net_converge.ts";
import {
  declaredTags,
  firstNonUpdatable,
  tagSetArgs,
} from "./_converge_create.ts";

/** `--flag value` pairs for the differing fields named in `flags`. */
function flagArgs(
  diff: Array<{ path: string; desired: unknown }>,
  flags: Record<string, string>,
): string[] {
  return diff.filter((d) => flags[d.path]).flatMap((d) => {
    const v = d.desired;
    return [flags[d.path], ...(Array.isArray(v) ? v.map(String) : [String(v)])];
  });
}

/** Last segment of an ARM id, lower-cased. */
function lastSegment(id: unknown): string | undefined {
  return typeof id === "string" && id !== ""
    ? id.split("/").filter(Boolean).pop()?.toLowerCase()
    : undefined;
}

// Raw Azure Virtual WAN record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.

/** Outcome of an inventory run (built by this extension; strict). */
const InventoryRunSchema = z.object({
  resourceGroup: z.string(),
  complete: z.boolean().describe(
    "False when any listing failed; see skipped.",
  ),
  skipped: z.array(z.object({ listing: z.string(), error: z.string() })),
  counts: z.object({
    vwans: z.number(),
    hubs: z.number(),
    vpnSites: z.number(),
    vpnGateways: z.number(),
  }),
  inventoriedAt: z.string(),
});
type InventoryRun = z.infer<typeof InventoryRunSchema>;

/**
 * The target recorded on a plannedChange: resource group first, so dry runs
 * against same-named resources in different groups never share a plan.
 */
function planTarget(rg: string, target: string): string {
  return `${rg}/${target}`;
}

const VwanSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    type: z.string().optional(),
    disableVpnEncryption: z.boolean().optional(),
    allowBranchToBranchTraffic: z.boolean().optional(),
    allowVnetToVnetTraffic: z.boolean().optional(),
    virtualHubs: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    vpnSites: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    tags: z.record(z.string(), z.string()).optional(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

// Raw Azure virtual hub record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const VirtualHubSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    addressPrefix: z.string().optional(),
    virtualWan: z.record(z.string(), z.unknown()).optional(),
    azureFirewall: z.record(z.string(), z.unknown())
      .optional()
      .nullable(),
    vpnGateway: z.record(z.string(), z.unknown())
      .optional()
      .nullable(),
    expressRouteGateway: z.record(z.string(), z.unknown())
      .optional()
      .nullable(),
    p2SVpnGateway: z.record(z.string(), z.unknown())
      .optional()
      .nullable(),
    virtualHubRouteTableV2s: z.array(z.record(z.string(), z.unknown()))
      .optional(),
    sku: z.string().optional(),
    routingState: z.string().optional(),
    virtualRouterAsn: z.number().optional(),
    virtualRouterAutoScaleConfiguration: z
      .record(z.string(), z.unknown())
      .optional(),
    tags: z.record(z.string(), z.string()).optional(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

// Raw Azure hub connection record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const HubConnectionSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    remoteVirtualNetwork: z.record(z.string(), z.unknown())
      .optional(),
    allowHubToRemoteVnetTransit: z.boolean().optional(),
    allowRemoteVnetToUseHubVnetGateways: z.boolean().optional(),
    enableInternetSecurity: z.boolean().optional(),
    routingConfiguration: z.record(z.string(), z.unknown()).optional(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

// Raw Azure VPN site record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const VpnSiteSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    virtualWan: z.record(z.string(), z.unknown()).optional(),
    addressSpace: z.record(z.string(), z.unknown()).optional(),
    deviceProperties: z.record(z.string(), z.unknown()).optional(),
    ipAddress: z.string().optional(),
    vpnSiteLinks: z.array(z.record(z.string(), z.unknown())).optional(),
    tags: z.record(z.string(), z.string()).optional(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

// Raw Azure VPN gateway (connection shared keys redacted before write) record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const VpnGatewaySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    virtualHub: z.record(z.string(), z.unknown()).optional(),
    bgpSettings: z.record(z.string(), z.unknown()).optional(),
    connections: z.array(z.record(z.string(), z.unknown())).optional(),
    vpnGatewayScaleUnit: z.number().optional(),
    provisioningState: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

/**
 * The one instance name of every vWAN record: resource group + object kind +
 * object name (`<rg>--vwan--<n>`, `<rg>--hub--<n>`, `<rg>--site--<n>`,
 * `<rg>--gateway--<n>`, hub connections `<rg>--hub--<hub>--conn--<c>`), so
 * same-named objects in different resource groups, or a hub that shares its
 * WAN's name, never overwrite each other. The inventory run record is
 * `<rg>--_inventory`.
 */
function vwanInstance(
  rg: unknown,
  kind: "vwan" | "hub" | "site" | "gateway",
  ...names: unknown[]
): string {
  return sanitizeInstanceName(
    [rg, kind, ...names].map((n) => String(n)).join("--"),
  );
}

/**
 * A VPN gateway record safe to persist: every secret-named field (a
 * connection's `sharedKey`, for one) is replaced by `<redacted>`.
 */
function safeGateway(gw: unknown): Record<string, unknown> {
  return redactSecrets(gw) as Record<string, unknown>;
}

/**
 * Run an `az ... delete`, treating an already-absent target as success.
 * Returns true when something was deleted, false when it was already gone. A
 * missing resource group or subscription still fails (see isAzNotFound).
 */
async function azDelete(
  cmdArgs: string[],
  subscriptionId: string,
  context: AzureMethodContext,
): Promise<boolean> {
  try {
    await az(cmdArgs, subscriptionId, azOpts(context));
    return true;
  } catch (err) {
    if (isAzNotFound(err)) return false;
    throw err;
  }
}

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("vWAN name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("vWAN name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region"),
  type: z
    .enum(["Basic", "Standard"])
    .optional()
    .describe(
      "vWAN type (Standard required for hub-to-hub, firewall, VPN). Standard on create when omitted; compared with an existing vWAN only when passed.",
    ),
  branchToBranch: z
    .boolean()
    .optional()
    .describe("Allow branch-to-branch traffic via vWAN"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: z.boolean().default(false).describe(
    "Needed for a live run only when the object already exists and differs from the declared state (it is changed in place). Default false refuses that change before any write.",
  ),
});

const DeleteArgs = z.object({
  name: z.string().describe("vWAN name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListHubsArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetHubArgs = z.object({
  name: z.string().describe("Virtual hub name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateHubArgs = z.object({
  name: z.string().describe("Virtual hub name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region"),
  vwanName: z.string().describe("Parent vWAN name"),
  addressPrefix: z
    .string()
    .describe("Hub address prefix, e.g. '10.0.0.0/24'"),
  sku: z
    .enum(["Basic", "Standard"])
    .optional()
    .describe("Hub SKU"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: z.boolean().default(false).describe(
    "Needed for a live run only when the object already exists and differs from the declared state (it is changed in place). Default false refuses that change before any write.",
  ),
});

const DeleteHubArgs = z.object({
  name: z.string().describe("Virtual hub name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListHubConnectionsArgs = z.object({
  hubName: z.string().describe("Virtual hub name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateHubConnectionArgs = z.object({
  name: z.string().describe("Connection name"),
  hubName: z.string().describe("Virtual hub name"),
  remoteVnetId: z
    .string()
    .describe("Full resource ID of the VNet to connect"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  internetSecurity: z
    .boolean()
    .optional()
    .describe(
      "Enable internet security (route internet traffic through hub firewall)",
    ),
  dryRun: DryRunArg,
  confirm: z.boolean().default(false).describe(
    "Needed for a live run only when the object already exists and differs from the declared state (it is changed in place). Default false refuses that change before any write.",
  ),
});

const DeleteHubConnectionArgs = z.object({
  name: z.string().describe("Connection name"),
  hubName: z.string().describe("Virtual hub name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListVpnSitesArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetVpnSiteArgs = z.object({
  name: z.string().describe("VPN site name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateVpnSiteArgs = z.object({
  name: z.string().describe("VPN site name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region"),
  vwanName: z.string().describe("Associated vWAN name"),
  ipAddress: z
    .string()
    .describe("Public IP address of the branch VPN device"),
  addressPrefixes: z
    .array(z.string())
    .optional()
    .describe("On-premises address prefixes behind the VPN site"),
  deviceVendor: z
    .string()
    .optional()
    .describe("VPN device vendor (e.g. Cisco, Fortinet, Palo Alto)"),
  deviceModel: z.string().optional().describe("VPN device model"),
  linkSpeedInMbps: z
    .number()
    .optional()
    .describe("Link speed in Mbps"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: z.boolean().default(false).describe(
    "Needed for a live run only when the object already exists and differs from the declared state (it is changed in place). Default false refuses that change before any write.",
  ),
});

const DeleteVpnSiteArgs = z.object({
  name: z.string().describe("VPN site name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListVpnGatewaysArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetVpnGatewayArgs = z.object({
  name: z.string().describe("VPN gateway name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SetVpnGatewayScaleUnitArgs = z.object({
  name: z.string().describe("VPN gateway name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  scaleUnit: z
    .number()
    .int()
    .min(1)
    .describe(
      "Target scale unit count (minimum 1). Each unit is 500 Mbps aggregate.",
    ),
  dryRun: DryRunArg,
  confirm: z.boolean().default(false).describe(
    "Needed for a live scale change: re-provisioning the gateway briefly drops every tunnel on it. Default false refuses the change before any write; a gateway already at the requested count needs nothing.",
  ),
});

const InventoryArgs = z.object({
  resourceGroup: z.string().optional().describe("Resource group name"),
});

/**
 * `@dougschaefer/azure-vwan` model — Virtual WAN, virtual hub, and
 * hub-connection / VPN-site / VPN-gateway management, wrapping the
 * `az network vwan`, `az network vhub`, `az network vpn-site`, and
 * `az network vpn-gateway` CLIs. Top-level VWAN methods (list, get,
 * create, delete) manage the VirtualWAN resource with its branch-to-
 * branch and VNet-to-VNet traffic flags. Hub methods (listHubs,
 * getHub, createHub, deleteHub) cover Virtual Hubs with their
 * address prefix, attached AzureFirewall, VPN/ExpressRoute gateways,
 * SKU, and routing state. Hub-connection methods (list, create,
 * delete) attach spoke VNets to a hub with the transit and security
 * flags that determine which spokes flow through the firewall. VPN-
 * site methods (list, get, create, delete) configure on-prem
 * endpoint metadata (device, address space, link properties) for
 * S2S VPN. VPN-gateway methods (listVpnGateways, getVpnGateway)
 * inspect the gateways and their tunnels, and setVpnGatewayScaleUnit
 * adjusts their provisioned throughput — the primary cost lever on a
 * vWAN S2S gateway, since scale units bill hourly whether or not the
 * tunnels carry traffic. inventory aggregates the vWAN posture for
 * audit. Shared-key material on VPN connections is redacted before
 * anything is persisted.
 */
export const model = {
  type: "@dougschaefer/azure-vwan",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live, and deleting an object that is already gone succeeds. " +
        "Creates read first (create, createHub, createHubConnection, createVpnSite). An object that already matches is left alone and nothing is sent. " +
        "One that differs is never re-created: only the differing declared fields are changed, with the object's update verb (vwan update, vhub update, vpn-site update; tags with --set), and that needs confirm: true; " +
        "a difference no update can apply (location, address prefix, the WAN a hub or site belongs to, a hub connection's remote VNet or internet security) is refused. The plan records the current state and the diff. The WAN's Basic/Standard type is read from typePropertiesType, not the ARM resource type. " +
        "Declared tags are compared key by key; tags you did not declare are ignored. " +
        "setVpnGatewayScaleUnit needs confirm: true for a live change (it drops every tunnel while the gateway re-provisions). " +
        "VPN gateway records (and the current state in a setVpnGatewayScaleUnit plan) have every secret-named field such as a connection sharedKey replaced by <redacted>. " +
        "Instance names carry the resource group and a kind segment: <resourceGroup>--vwan--<name>, <resourceGroup>--hub--<name>, <resourceGroup>--site--<name>, <resourceGroup>--gateway--<name>, hub connections <resourceGroup>--hub--<hub>--conn--<connection>; readers of the old names must switch. " +
        "inventory skips a failing listing instead of failing midway and writes an inventoryRun record named <resourceGroup>--_inventory with complete and skipped. plannedChange targets start with the resource group (<resourceGroup>/<name>), so dry runs against same-named objects in different groups keep separate plans. " +
        "globalArguments unchanged, so stored attributes carry over as-is. " +
        "type no longer has a schema default: Standard is applied only when creating, and an existing vWAN is compared on type only when type is passed, so a bare re-run never plans a type change.",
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
    vwan: {
      description: "Azure Virtual WAN",
      schema: VwanSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    virtualHub: {
      description: "Virtual hub within a vWAN",
      schema: VirtualHubSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    hubConnection: {
      description: "VNet connection to a virtual hub",
      schema: HubConnectionSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    vpnSite: {
      description: "VPN site (branch office) configuration",
      schema: VpnSiteSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    vpnGateway: {
      description: "Site-to-site VPN gateway in a virtual hub",
      schema: VpnGatewaySchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    inventoryRun: {
      description:
        "Outcome of one inventory run: whether every listing succeeded, and each one that failed.",
      schema: InventoryRunSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    // --- vWAN operations ---

    list: {
      description:
        "List all Virtual WANs in a resource group (or subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["network", "vwan", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const vwans =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} Virtual WANs", {
          count: vwans.length,
        });

        const handles = [];
        for (const vwan of vwans) {
          const handle = await context.writeResource(
            "vwan",
            vwanInstance(vwan.resourceGroup ?? rg, "vwan", vwan.name),
            vwan,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single Virtual WAN.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const vwan = await az(
          [
            "network",
            "vwan",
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
          "vwan",
          vwanInstance(rg, "vwan", args.name),
          vwan,
        );
        return { dataHandles: [handle] };
      },
    },

    create: {
      description: "Create a Virtual WAN. dryRun defaults true (plan only).",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vwan",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--type",
          args.type ?? "Standard",
        ];

        if (args.branchToBranch !== undefined) {
          cmdArgs.push(
            "--branch-to-branch-traffic",
            args.branchToBranch.toString(),
          );
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = [
          "network",
          "vwan",
          "show",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        return await convergeCreate(context, {
          method: "create",
          target: planTarget(rg, args.name),
          what: `vWAN ${rg}/${args.name}`,
          args,
          subscriptionId: g.subscriptionId,
          read: () => az(show, g.subscriptionId, azOpts(context)),
          desired: {
            location: normRegion(args.location),
            type: args.type,
            allowBranchToBranchTraffic: args.branchToBranch,
            tags: declaredTags(args.tags),
          },
          // az prints the ARM resource type ("Microsoft.Network/virtualWans")
          // as top-level `type`; the WAN's Basic/Standard type is
          // `typePropertiesType` (older CLIs: `virtualWanType`).
          view: (cur) => ({
            location: normRegion(cur.location),
            type: cur.typePropertiesType ?? cur.virtualWanType ??
              (cur.properties as Record<string, unknown> | undefined)?.type,
            allowBranchToBranchTraffic: cur.allowBranchToBranchTraffic,
            tags: cur.tags ?? {},
          }),
          createArgs: cmdArgs,
          updateArgsFor: (diff) => {
            const bad = firstNonUpdatable(diff, [
              "type",
              "allowBranchToBranchTraffic",
              "tags.",
            ]);
            if (bad) return { refuse: `${bad} cannot change in place` };
            return [
              "network",
              "vwan",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
              ...flagArgs(diff, {
                type: "--type",
                allowBranchToBranchTraffic: "--branch-to-branch-traffic",
              }),
              ...tagSetArgs(diff),
            ];
          },
          childConfig: "its hubs, VPN sites and WAN settings",
          record: (vwan) =>
            context.writeResource(
              "vwan",
              vwanInstance(rg, "vwan", args.name),
              vwan,
            ),
        });
      },
    },

    delete: {
      description:
        "Delete a Virtual WAN. dryRun defaults true; a live delete also needs confirm: true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "vwan.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vwan",
          "delete",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "delete",
            target: planTarget(rg, args.name),
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        context.logger.info("Deleting vWAN {name}", { name: args.name });
        if (!(await azDelete(cmdArgs, g.subscriptionId, context))) {
          context.logger.info(
            "vWAN {name} was already absent; nothing to delete",
            { name: args.name },
          );
          return { dataHandles: [] };
        }

        context.logger.info("Deleted vWAN {name}", { name: args.name });
        return { dataHandles: [] };
      },
    },

    // --- Virtual Hub operations ---

    listHubs: {
      description:
        "List all virtual hubs in a resource group (or subscription).",
      arguments: ListHubsArgs,
      execute: async (
        args: z.infer<typeof ListHubsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["network", "vhub", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const hubs =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} virtual hubs", {
          count: hubs.length,
        });

        const handles = [];
        for (const hub of hubs) {
          const handle = await context.writeResource(
            "virtualHub",
            vwanInstance(hub.resourceGroup ?? rg, "hub", hub.name),
            hub,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getHub: {
      description: "Get a single virtual hub.",
      arguments: GetHubArgs,
      execute: async (
        args: z.infer<typeof GetHubArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const hub = await az(
          [
            "network",
            "vhub",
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
          "virtualHub",
          vwanInstance(rg, "hub", args.name),
          hub,
        );
        return { dataHandles: [handle] };
      },
    },

    createHub: {
      description:
        "Create a virtual hub within a vWAN. dryRun defaults true (plan only).",
      arguments: CreateHubArgs,
      execute: async (
        args: z.infer<typeof CreateHubArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vhub",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--vwan",
          args.vwanName,
          "--address-prefix",
          args.addressPrefix,
        ];

        if (args.sku) {
          cmdArgs.push("--sku", args.sku);
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = [
          "network",
          "vhub",
          "show",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        return await convergeCreate(context, {
          method: "createHub",
          target: planTarget(rg, args.name),
          what: `virtual hub ${rg}/${args.name}`,
          args,
          subscriptionId: g.subscriptionId,
          read: () => az(show, g.subscriptionId, azOpts(context)),
          desired: {
            location: normRegion(args.location),
            vwan: args.vwanName,
            addressPrefix: args.addressPrefix,
            sku: args.sku,
            tags: declaredTags(args.tags),
          },
          view: (cur) => ({
            location: normRegion(cur.location),
            vwan: String(
              (cur.virtualWan as Record<string, unknown> | undefined)?.id ?? "",
            ).split("/").pop(),
            addressPrefix: cur.addressPrefix,
            sku: cur.sku,
            tags: cur.tags ?? {},
          }),
          createArgs: cmdArgs,
          // SKU and declared tags change in place with `vhub update`. The
          // address prefix, WAN and location are refused: a hub with
          // connections cannot be re-addressed or moved.
          updateArgsFor: (diff) => {
            const bad = firstNonUpdatable(diff, ["sku", "tags."]);
            if (bad) return { refuse: `${bad} cannot change in place` };
            return [
              "network",
              "vhub",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
              ...flagArgs(diff, { sku: "--sku" }),
              ...tagSetArgs(diff),
            ];
          },
          childConfig:
            "its hub connections, gateways, route tables and routing intent",
          record: (hub) =>
            context.writeResource(
              "virtualHub",
              vwanInstance(rg, "hub", args.name),
              hub,
            ),
        });
      },
    },

    deleteHub: {
      description:
        "Delete a virtual hub. dryRun defaults true; a live delete also needs confirm: true.",
      arguments: DeleteHubArgs,
      execute: async (
        args: z.infer<typeof DeleteHubArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "vwan.deleteHub");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vhub",
          "delete",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--yes",
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteHub",
            target: planTarget(rg, args.name),
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        context.logger.info("Deleting virtual hub {name}", { name: args.name });
        if (!(await azDelete(cmdArgs, g.subscriptionId, context))) {
          context.logger.info(
            "Virtual hub {name} was already absent; nothing to delete",
            { name: args.name },
          );
          return { dataHandles: [] };
        }

        context.logger.info("Deleted virtual hub {name}", { name: args.name });
        return { dataHandles: [] };
      },
    },

    // --- Hub VNet connection operations ---

    listHubConnections: {
      description: "List all VNet connections to a virtual hub.",
      arguments: ListHubConnectionsArgs,
      execute: async (
        args: z.infer<typeof ListHubConnectionsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const connections = (await az(
          [
            "network",
            "vhub",
            "connection",
            "list",
            "--vhub-name",
            args.hubName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} connections to hub {hub}", {
          count: connections.length,
          hub: args.hubName,
        });

        const handles = [];
        for (const conn of connections) {
          const instanceName = vwanInstance(
            rg,
            "hub",
            args.hubName,
            "conn",
            conn.name,
          );
          const handle = await context.writeResource(
            "hubConnection",
            instanceName,
            conn,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    createHubConnection: {
      description:
        "Connect a VNet to a virtual hub. dryRun defaults true (plan only).",
      arguments: CreateHubConnectionArgs,
      execute: async (
        args: z.infer<typeof CreateHubConnectionArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vhub",
          "connection",
          "create",
          "--name",
          args.name,
          "--vhub-name",
          args.hubName,
          "--remote-vnet",
          args.remoteVnetId,
          "--resource-group",
          rg,
        ];

        if (args.internetSecurity !== undefined) {
          cmdArgs.push(
            "--internet-security",
            args.internetSecurity.toString(),
          );
        }

        const show = [
          "network",
          "vhub",
          "connection",
          "show",
          "--name",
          args.name,
          "--vhub-name",
          args.hubName,
          "--resource-group",
          rg,
        ];
        return await convergeCreate(context, {
          method: "createHubConnection",
          target: planTarget(rg, `${args.hubName}--${args.name}`),
          what: `hub connection ${rg}/${args.hubName}/${args.name}`,
          args,
          subscriptionId: g.subscriptionId,
          read: () => az(show, g.subscriptionId, azOpts(context)),
          desired: {
            remoteVnetId: args.remoteVnetId,
            enableInternetSecurity: args.internetSecurity,
          },
          view: (cur) => ({
            remoteVnetId:
              (cur.remoteVirtualNetwork as Record<string, unknown> | undefined)
                ?.id,
            enableInternetSecurity: cur.enableInternetSecurity,
          }),
          createArgs: cmdArgs,
          // Neither the remote VNet nor internet security can be changed by
          // a targeted az update (vhub connection update has no flag for it),
          // so any difference is refused rather than re-sending the PUT.
          childConfig: "the connection's routing configuration",
          record: (conn) =>
            context.writeResource(
              "hubConnection",
              vwanInstance(rg, "hub", args.hubName, "conn", args.name),
              conn,
            ),
        });
      },
    },

    deleteHubConnection: {
      description:
        "Remove a VNet connection from a virtual hub. dryRun defaults true; a live delete also needs confirm: true.",
      arguments: DeleteHubConnectionArgs,
      execute: async (
        args: z.infer<typeof DeleteHubConnectionArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "vwan.deleteHubConnection");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vhub",
          "connection",
          "delete",
          "--name",
          args.name,
          "--vhub-name",
          args.hubName,
          "--resource-group",
          rg,
          "--yes",
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteHubConnection",
            target: planTarget(rg, `${args.hubName}--${args.name}`),
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        context.logger.info("Deleting hub connection {name}", {
          name: args.name,
        });
        if (!(await azDelete(cmdArgs, g.subscriptionId, context))) {
          context.logger.info(
            "Hub connection {name} was already absent; nothing to delete",
            { name: args.name },
          );
          return { dataHandles: [] };
        }

        context.logger.info("Removed connection {name} from hub {hub}", {
          name: args.name,
          hub: args.hubName,
        });

        return { dataHandles: [] };
      },
    },

    // --- VPN Site operations ---

    listVpnSites: {
      description: "List all VPN sites in a resource group (or subscription).",
      arguments: ListVpnSitesArgs,
      execute: async (
        args: z.infer<typeof ListVpnSitesArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["network", "vpn-site", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const sites =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} VPN sites", {
          count: sites.length,
        });

        const handles = [];
        for (const site of sites) {
          const handle = await context.writeResource(
            "vpnSite",
            vwanInstance(site.resourceGroup ?? rg, "site", site.name),
            site,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getVpnSite: {
      description: "Get a single VPN site.",
      arguments: GetVpnSiteArgs,
      execute: async (
        args: z.infer<typeof GetVpnSiteArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const site = await az(
          [
            "network",
            "vpn-site",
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
          "vpnSite",
          vwanInstance(rg, "site", args.name),
          site,
        );
        return { dataHandles: [handle] };
      },
    },

    createVpnSite: {
      description:
        "Create a VPN site (branch office) configuration. dryRun defaults true (plan only).",
      arguments: CreateVpnSiteArgs,
      execute: async (
        args: z.infer<typeof CreateVpnSiteArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vpn-site",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--virtual-wan",
          args.vwanName,
          "--ip-address",
          args.ipAddress,
        ];

        if (args.addressPrefixes) {
          cmdArgs.push("--address-prefixes", ...args.addressPrefixes);
        }
        if (args.deviceVendor) {
          cmdArgs.push("--device-vendor", args.deviceVendor);
        }
        if (args.deviceModel) {
          cmdArgs.push("--device-model", args.deviceModel);
        }
        if (args.linkSpeedInMbps) {
          cmdArgs.push("--link-speed", args.linkSpeedInMbps.toString());
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = [
          "network",
          "vpn-site",
          "show",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        return await convergeCreate(context, {
          method: "createVpnSite",
          target: planTarget(rg, args.name),
          what: `VPN site ${rg}/${args.name}`,
          args,
          subscriptionId: g.subscriptionId,
          read: () => az(show, g.subscriptionId, azOpts(context)),
          desired: {
            location: normRegion(args.location),
            vwan: lastSegment(args.vwanName),
            ipAddress: args.ipAddress,
            addressPrefixes: args.addressPrefixes,
            deviceVendor: args.deviceVendor,
            deviceModel: args.deviceModel,
            linkSpeedInMbps: args.linkSpeedInMbps,
            tags: declaredTags(args.tags),
          },
          view: (cur) => {
            const dev = (cur.deviceProperties ?? {}) as Record<string, unknown>;
            const space = (cur.addressSpace ?? {}) as Record<string, unknown>;
            const links = (cur.vpnSiteLinks ?? []) as Array<
              Record<string, unknown>
            >;
            return {
              location: normRegion(cur.location),
              vwan: lastSegment(
                (cur.virtualWan as Record<string, unknown> | undefined)?.id,
              ),
              // A site defined with links carries its address on the link.
              ipAddress: cur.ipAddress ?? links[0]?.ipAddress,
              addressPrefixes: space.addressPrefixes,
              deviceVendor: dev.deviceVendor,
              deviceModel: dev.deviceModel,
              linkSpeedInMbps: dev.linkSpeedInMbps,
              tags: cur.tags ?? {},
            };
          },
          createArgs: cmdArgs,
          updateArgsFor: (diff) => {
            const flags = {
              ipAddress: "--ip-address",
              addressPrefixes: "--address-prefixes",
              deviceVendor: "--device-vendor",
              deviceModel: "--device-model",
              linkSpeedInMbps: "--link-speed",
            };
            const bad = firstNonUpdatable(diff, [
              ...Object.keys(flags),
              "tags.",
            ]);
            if (bad) return { refuse: `${bad} cannot change in place` };
            return [
              "network",
              "vpn-site",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
              ...flagArgs(diff, flags),
              ...tagSetArgs(diff),
            ];
          },
          childConfig:
            "its VPN site links, BGP settings and gateway connections",
          record: (site) =>
            context.writeResource(
              "vpnSite",
              vwanInstance(rg, "site", args.name),
              site,
            ),
        });
      },
    },

    deleteVpnSite: {
      description:
        "Delete a VPN site. dryRun defaults true; a live delete also needs confirm: true.",
      arguments: DeleteVpnSiteArgs,
      execute: async (
        args: z.infer<typeof DeleteVpnSiteArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "vwan.deleteVpnSite");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vpn-site",
          "delete",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteVpnSite",
            target: planTarget(rg, args.name),
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        context.logger.info("Deleting vpn site {name}", { name: args.name });
        if (!(await azDelete(cmdArgs, g.subscriptionId, context))) {
          context.logger.info(
            "VPN site {name} was already absent; nothing to delete",
            { name: args.name },
          );
          return { dataHandles: [] };
        }

        context.logger.info("Deleted VPN site {name}", { name: args.name });
        return { dataHandles: [] };
      },
    },

    // --- VPN Gateway operations ---

    listVpnGateways: {
      description:
        "List all site-to-site VPN gateways in a resource group (or subscription).",
      arguments: ListVpnGatewaysArgs,
      execute: async (
        args: z.infer<typeof ListVpnGatewaysArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["network", "vpn-gateway", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const gateways =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} VPN gateways", {
          count: gateways.length,
        });

        const handles = [];
        for (const gw of gateways) {
          const handle = await context.writeResource(
            "vpnGateway",
            vwanInstance(gw.resourceGroup ?? rg, "gateway", gw.name),
            safeGateway(gw),
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getVpnGateway: {
      description: "Get a single VPN gateway.",
      arguments: GetVpnGatewayArgs,
      execute: async (
        args: z.infer<typeof GetVpnGatewayArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const gw = await az(
          [
            "network",
            "vpn-gateway",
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
          "vpnGateway",
          vwanInstance(rg, "gateway", args.name),
          safeGateway(gw),
        );
        return { dataHandles: [handle] };
      },
    },

    setVpnGatewayScaleUnit: {
      description:
        "Set the scale unit count on a site-to-site VPN gateway. Each scale unit is 500 Mbps of aggregate tunnel throughput and is billed hourly whether or not tunnels carry traffic, so this is the primary cost lever on a vWAN S2S gateway. Idempotent — a no-op when the gateway is already at the requested count. Re-provisioning briefly interrupts every tunnel on the gateway. dryRun defaults true (plan only).",
      arguments: SetVpnGatewayScaleUnitArgs,
      execute: async (
        args: z.infer<typeof SetVpnGatewayScaleUnitArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);

        const current = (await az(
          [
            "network",
            "vpn-gateway",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as { vpnGatewayScaleUnit?: number };

        if (current.vpnGatewayScaleUnit === args.scaleUnit) {
          context.logger.info(
            "VPN gateway {name} is already at {scaleUnit} scale unit(s) — no change",
            { name: args.name, scaleUnit: args.scaleUnit },
          );
          const handle = await context.writeResource(
            "vpnGateway",
            vwanInstance(rg, "gateway", args.name),
            safeGateway(current),
          );
          return { dataHandles: [handle] };
        }

        const cmdArgs = [
          "network",
          "vpn-gateway",
          "update",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--scale-unit",
          String(args.scaleUnit),
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "setVpnGatewayScaleUnit",
            target: planTarget(rg, args.name),
            current: safeGateway(current),
            destructive: true,
            note:
              "Re-provisions the gateway: every tunnel on it briefly drops. A live run needs confirm: true.",
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        if (!args.confirm) {
          throw new Error(
            `Scaling VPN gateway ${rg}/${args.name} from ${
              current.vpnGatewayScaleUnit ?? "unknown"
            } to ${args.scaleUnit} scale unit(s) drops every tunnel on it while it re-provisions: a live run needs confirm: true. Nothing was sent.`,
          );
        }

        context.logger.info(
          "Scaling VPN gateway {name} from {from} to {to} scale unit(s) — tunnels will briefly drop",
          {
            name: args.name,
            from: current.vpnGatewayScaleUnit ?? "unknown",
            to: args.scaleUnit,
          },
        );

        const updated = await az(
          cmdArgs,
          g.subscriptionId,
          azOpts(context),
        );

        context.logger.info("VPN gateway {name} now at {to} scale unit(s)", {
          name: args.name,
          to: args.scaleUnit,
        });

        const handle = await context.writeResource(
          "vpnGateway",
          vwanInstance(rg, "gateway", args.name),
          safeGateway(updated),
        );
        return { dataHandles: [handle] };
      },
    },

    // --- Full inventory ---

    inventory: {
      description:
        "Inventory the complete vWAN topology — vWAN, hubs, hub connections, VPN sites, and VPN gateways in a resource group. A listing that fails is skipped, not fatal: the inventoryRun record names it and sets complete false.",
      arguments: InventoryArgs,
      execute: async (
        args: z.infer<typeof InventoryArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);

        // Each listing that fails is recorded as skipped and the rest still
        // run, so a partial inventory is never written as a complete one.
        const skipped: Array<{ listing: string; error: string }> = [];
        const tryList = async (
          listing: string,
          cmd: string[],
        ): Promise<Array<Record<string, unknown>>> => {
          try {
            return ((await az(cmd, g.subscriptionId, azOpts(context))) as
              | Array<Record<string, unknown>>
              | null) ?? [];
          } catch (err) {
            const error = String(err instanceof Error ? err.message : err)
              .slice(0, 500);
            skipped.push({ listing, error });
            logWarning(
              context.logger,
              "vWAN inventory for {rg}: listing {listing} failed and was skipped: {error}",
              { rg, listing, error },
            );
            return [];
          }
        };

        const [vwans, hubs, vpnSites, vpnGateways] = await Promise.all([
          tryList("vwan", ["network", "vwan", "list", "--resource-group", rg]),
          tryList("vhub", ["network", "vhub", "list", "--resource-group", rg]),
          tryList("vpn-site", [
            "network",
            "vpn-site",
            "list",
            "--resource-group",
            rg,
          ]),
          tryList("vpn-gateway", [
            "network",
            "vpn-gateway",
            "list",
            "--resource-group",
            rg,
          ]),
        ]);

        const handles = [];

        for (const vwan of vwans) {
          handles.push(
            await context.writeResource(
              "vwan",
              vwanInstance(vwan.resourceGroup ?? rg, "vwan", vwan.name),
              vwan,
            ),
          );
        }

        for (const hub of hubs) {
          handles.push(
            await context.writeResource(
              "virtualHub",
              vwanInstance(hub.resourceGroup ?? rg, "hub", hub.name),
              hub,
            ),
          );

          // Fetch connections for each hub
          const connections = await tryList(
            `vhub-connection:${String(hub.name)}`,
            [
              "network",
              "vhub",
              "connection",
              "list",
              "--vhub-name",
              hub.name as string,
              "--resource-group",
              rg,
            ],
          );

          for (const conn of connections) {
            const instanceName = vwanInstance(
              rg,
              "hub",
              hub.name,
              "conn",
              conn.name,
            );
            handles.push(
              await context.writeResource(
                "hubConnection",
                instanceName,
                conn,
              ),
            );
          }
        }

        for (const site of vpnSites) {
          handles.push(
            await context.writeResource(
              "vpnSite",
              vwanInstance(site.resourceGroup ?? rg, "site", site.name),
              site,
            ),
          );
        }

        for (const gw of vpnGateways) {
          handles.push(
            await context.writeResource(
              "vpnGateway",
              vwanInstance(gw.resourceGroup ?? rg, "gateway", gw.name),
              safeGateway(gw),
            ),
          );
        }

        context.logger.info(
          "vWAN inventory for {rg}: {vwans} vWANs, {hubs} hubs, {sites} VPN sites, {gateways} VPN gateways",
          {
            rg,
            vwans: vwans.length,
            hubs: hubs.length,
            sites: vpnSites.length,
            gateways: vpnGateways.length,
          },
        );

        const run: InventoryRun = {
          resourceGroup: rg,
          complete: skipped.length === 0,
          skipped,
          counts: {
            vwans: vwans.length,
            hubs: hubs.length,
            vpnSites: vpnSites.length,
            vpnGateways: vpnGateways.length,
          },
          inventoriedAt: new Date().toISOString(),
        };
        handles.push(
          await context.writeResource(
            "inventoryRun",
            sanitizeInstanceName(`${rg}--_inventory`),
            run,
          ),
        );

        return { dataHandles: handles };
      },
    },
  },
};
