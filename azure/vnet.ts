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
  plannedChangeResource,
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

/** Comparable reference: a full id whole (lower-cased), a name as last segment. */
function refForm(arg: string, curId: unknown): string | undefined {
  if (typeof curId !== "string" || curId === "") return undefined;
  return arg.includes("/")
    ? curId.toLowerCase()
    : curId.split("/").filter(Boolean).pop()?.toLowerCase();
}

// Raw Azure subnet record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.

/** Last path segment of an ARM id (or a bare name), lower-cased. */
function lastSegment(idOrName: string): string {
  const parts = idOrName.split("/").filter(Boolean);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

/**
 * The target recorded on a plannedChange: resource group first, so dry runs
 * against same-named resources in different groups never share a plan.
 */
function planTarget(rg: string, target: string): string {
  return `${rg}/${target}`;
}

const SubnetSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    addressPrefix: z.string().optional(),
    addressPrefixes: z.array(z.string()).optional(),
    networkSecurityGroup: z
      .record(z.string(), z.unknown())
      .optional()
      .nullable(),
    routeTable: z.record(z.string(), z.unknown()).optional().nullable(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

// Raw Azure virtual network record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const VnetSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    addressSpace: z.record(z.string(), z.unknown()),
    subnets: z.array(z.record(z.string(), z.unknown())).optional(),
    tags: z.record(z.string(), z.string()).optional(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

// Raw Azure virtual network peering record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const PeeringSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    peeringState: z.string(),
    remoteVirtualNetwork: z.record(z.string(), z.unknown()),
    allowVirtualNetworkAccess: z.boolean().optional(),
    allowForwardedTraffic: z.boolean().optional(),
    allowGatewayTransit: z.boolean().optional(),
    useRemoteGateways: z.boolean().optional(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

/**
 * The one instance name of a VNet record: resource group + VNet name, so
 * same-named VNets in different resource groups never overwrite each other.
 * Subnet and peering records extend it with their own name.
 */
function vnetInstance(rg: string, vnetName: string, child?: string): string {
  return sanitizeInstanceName(
    child === undefined ? `${rg}--${vnetName}` : `${rg}--${vnetName}--${child}`,
  );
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
  name: z.string().describe("VNet name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("VNet name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("VNet name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region, e.g. eastus2"),
  addressPrefixes: z
    .array(z.string())
    .describe("Address space CIDR blocks, e.g. ['10.0.0.0/16']"),
  subnetName: z
    .string()
    .optional()
    .describe("Default subnet name to create with the VNet"),
  subnetPrefix: z
    .string()
    .optional()
    .describe("Default subnet CIDR, e.g. '10.0.0.0/24'"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Needed for a live run only when the object already exists and a declared field differs; only those fields are changed in place with the update verb. Differences that cannot change in place are refused.",
  ),
});

const DeleteArgs = z.object({
  name: z.string().describe("VNet name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListSubnetsArgs = z.object({
  vnetName: z.string().describe("VNet name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const GetSubnetArgs = z.object({
  vnetName: z.string().describe("VNet name"),
  subnetName: z.string().describe("Subnet name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateSubnetArgs = z.object({
  vnetName: z.string().describe("VNet name"),
  subnetName: z.string().describe("Subnet name"),
  addressPrefix: z
    .string()
    .describe("Subnet CIDR, e.g. '10.0.1.0/24'"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  nsgName: z
    .string()
    .optional()
    .describe("Network security group to associate"),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Needed for a live run only when the object already exists and a declared field differs; only those fields are changed in place with the update verb. Differences that cannot change in place are refused.",
  ),
});

const UpdateSubnetArgs = z.object({
  vnetName: z.string().describe("VNet name"),
  subnetName: z.string().describe("Subnet name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  nsgName: z
    .string()
    .optional()
    .describe(
      "Network security group to associate (empty string to detach)",
    ),
  routeTableName: z
    .string()
    .optional()
    .describe("Route table to associate (empty string to detach)"),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    'Needed (with dryRun false) when nsgName or routeTableName is "" (detach), which removes that protection or routing from the subnet, or when it names a different NSG or route table than the one already attached (replace). Attaching to a subnet with none attached needs no confirm.',
  ),
});

const DeleteSubnetArgs = z.object({
  vnetName: z.string().describe("VNet name"),
  subnetName: z.string().describe("Subnet name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListPeeringsArgs = z.object({
  vnetName: z.string().describe("VNet name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreatePeeringArgs = z.object({
  vnetName: z.string().describe("Local VNet name"),
  peeringName: z.string().describe("Peering connection name"),
  remoteVnetId: z
    .string()
    .describe("Full resource ID of the remote VNet"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  allowVnetAccess: z
    .boolean()
    .optional()
    .describe("Allow access to the remote VNet (default: true)"),
  allowForwardedTraffic: z
    .boolean()
    .optional()
    .describe("Allow forwarded traffic from the remote VNet"),
  allowGatewayTransit: z
    .boolean()
    .optional()
    .describe("Allow gateway transit"),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Needed for a live run only when the object already exists and a declared field differs; only those fields are changed in place with the update verb. Differences that cannot change in place are refused.",
  ),
});

const DeletePeeringArgs = z.object({
  vnetName: z.string().describe("VNet name"),
  peeringName: z.string().describe("Peering connection name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * `@dougschaefer/azure-vnet` model — Virtual Network, subnet, and
 * peering management, wrapping the `az network vnet` CLI. VNet
 * methods (list, get, sync, create, delete) cover the VirtualNetwork
 * resource with its address space, subnet list, and tags. Subnet
 * methods (listSubnets, getSubnet, createSubnet, updateSubnet,
 * deleteSubnet) manage the subnets inside a VNet including address
 * prefix, attached NSG, and route table. Peering methods
 * (listPeerings, createPeering, deletePeering) wire VNets together
 * with the four standard flags — allowVirtualNetworkAccess,
 * allowForwardedTraffic, allowGatewayTransit, useRemoteGateways —
 * that determine hub-and-spoke transit and gateway-sharing
 * behavior. Mutations affect live east-west reachability across the
 * topology and can break dependent peerings — verify before
 * changing a VNet that other networks peer with.
 */
export const model = {
  type: "@dougschaefer/azure-vnet",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "updateSubnet compares a full NSG or route-table resource id whole (case-insensitively), and a bare name against the attached object in the subnet's own resource group, so a same-named object from another resource group counts as a replacement and needs confirm. " +
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live, and deleting a VNet, subnet or peering that is already gone succeeds. " +
        "Instance names now include the resource group: vnet records are <resourceGroup>--<vnet>, subnet records <resourceGroup>--<vnet>--<subnet>, peering records <resourceGroup>--<vnet>--<peering>, so same-named VNets in different resource groups no longer overwrite each other; readers of the old names must switch. " +
        "updateSubnet reads the subnet first and needs confirm to replace an attached NSG or route table with a different one, as well as to detach one. " +
        "plannedChange targets now start with the resource group (<resourceGroup>/<name>), so dry runs against same-named objects in different groups keep separate plans. " +
        "create, createSubnet and createPeering read first: a matching object is left alone and nothing is sent; one that differs is never re-created. Only the differing declared fields change in place (vnet update --set for tags; " +
        "subnet update for the address prefix or NSG, which never touches the route table, service endpoints or delegations; peering update --set for the access flags), and that needs confirm: true. " +
        "A difference no update can apply (location, address space, a default subnet, a peering's remote VNet) is refused, because re-sending the create would reset subnets, peerings or the subnet's route table. A live create now re-reads the object and records that. " +
        "globalArguments unchanged, so stored attributes carry over as-is.",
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
    vnet: {
      description: "Azure virtual network",
      schema: VnetSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    subnet: {
      description: "Azure subnet within a virtual network",
      schema: SubnetSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    peering: {
      description: "Virtual network peering connection",
      schema: PeeringSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all VNets in a resource group (or all in the subscription if no resource group specified).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["network", "vnet", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        context.logger.info("Listing VNets in {scope}", {
          scope: rg ?? "the subscription",
        });
        const vnets =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} VNets", { count: vnets.length });

        const handles = [];
        for (const vnet of vnets) {
          const handle = await context.writeResource(
            "vnet",
            vnetInstance(
              String(vnet.resourceGroup ?? rg ?? ""),
              String(vnet.name),
            ),
            vnet,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single VNet by name.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const vnet = await az(
          [
            "network",
            "vnet",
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
          "vnet",
          vnetInstance(rg, args.name),
          vnet,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a VNet and its subnets without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const vnet = await az(
          [
            "network",
            "vnet",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        context.logger.info("Synced VNet {name}", { name: args.name });
        const handle = await context.writeResource(
          "vnet",
          vnetInstance(rg, args.name),
          vnet,
        );
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create a virtual network. dryRun defaults true (plan only).",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vnet",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--address-prefixes",
          ...args.addressPrefixes,
        ];

        if (args.subnetName) {
          cmdArgs.push("--subnet-name", args.subnetName);
        }
        if (args.subnetPrefix) {
          cmdArgs.push("--subnet-prefix", args.subnetPrefix);
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = [
          "network",
          "vnet",
          "show",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        // `vnet create` is a PUT: re-sent over an existing VNet it would
        // reset the address space and drop subnets and peerings it does not
        // carry. Converge instead; only declared tags change in place.
        return await convergeCreate(context, {
          method: "create",
          target: planTarget(rg, args.name),
          what: `VNet ${rg}/${args.name}`,
          args,
          subscriptionId: g.subscriptionId,
          read: () => az(show, g.subscriptionId, azOpts(context)),
          desired: {
            location: normRegion(args.location),
            addressPrefixes: args.addressPrefixes,
            subnet: args.subnetName && args.subnetPrefix
              ? { [args.subnetName]: args.subnetPrefix }
              : undefined,
            tags: declaredTags(args.tags),
          },
          view: (cur) => {
            const subnets = (cur.subnets ?? []) as Array<
              Record<string, unknown>
            >;
            return {
              location: normRegion(cur.location),
              addressPrefixes:
                (cur.addressSpace as Record<string, unknown> | undefined)
                  ?.addressPrefixes,
              subnet: Object.fromEntries(
                subnets.map((sn) => [
                  String(sn.name),
                  sn.addressPrefix ??
                    (sn.addressPrefixes as unknown[] | undefined)?.[0],
                ]),
              ),
              tags: cur.tags ?? {},
            };
          },
          createArgs: cmdArgs,
          updateArgsFor: (diff) => {
            const bad = firstNonUpdatable(diff, ["tags."]);
            if (bad) {
              return {
                refuse: `${bad} cannot change in place${
                  bad.startsWith("subnet") ? " (use createSubnet)" : ""
                }`,
              };
            }
            return [
              "network",
              "vnet",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
              ...tagSetArgs(diff),
            ];
          },
          childConfig: "its address space, subnets and peerings",
          record: (vnet) =>
            context.writeResource("vnet", vnetInstance(rg, args.name), vnet),
        });
      },
    },

    delete: {
      description:
        "Delete a virtual network. dryRun defaults true (plan only); a live delete also needs confirm: true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "vnet.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vnet",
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
        context.logger.info("Deleting VNet {name}", { name: args.name });
        if (!(await azDelete(cmdArgs, g.subscriptionId, context))) {
          context.logger.info(
            "VNet {name} was already absent; nothing to delete",
            { name: args.name },
          );
          return { dataHandles: [] };
        }

        context.logger.info("Deleted VNet {name}", { name: args.name });
        return { dataHandles: [] };
      },
    },

    // --- Subnet operations ---

    listSubnets: {
      description: "List all subnets in a VNet.",
      arguments: ListSubnetsArgs,
      execute: async (
        args: z.infer<typeof ListSubnetsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const subnets = (await az(
          [
            "network",
            "vnet",
            "subnet",
            "list",
            "--vnet-name",
            args.vnetName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} subnets in {vnet}", {
          count: subnets.length,
          vnet: args.vnetName,
        });

        const handles = [];
        for (const subnet of subnets) {
          const instanceName = vnetInstance(
            rg,
            args.vnetName,
            String(subnet.name),
          );
          const handle = await context.writeResource(
            "subnet",
            instanceName,
            subnet,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getSubnet: {
      description: "Get a single subnet.",
      arguments: GetSubnetArgs,
      execute: async (
        args: z.infer<typeof GetSubnetArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const subnet = await az(
          [
            "network",
            "vnet",
            "subnet",
            "show",
            "--vnet-name",
            args.vnetName,
            "--name",
            args.subnetName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const instanceName = vnetInstance(rg, args.vnetName, args.subnetName);
        const handle = await context.writeResource(
          "subnet",
          instanceName,
          subnet,
        );
        return { dataHandles: [handle] };
      },
    },

    createSubnet: {
      description:
        "Create a subnet in a VNet. dryRun defaults true (plan only).",
      arguments: CreateSubnetArgs,
      execute: async (
        args: z.infer<typeof CreateSubnetArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vnet",
          "subnet",
          "create",
          "--vnet-name",
          args.vnetName,
          "--name",
          args.subnetName,
          "--address-prefixes",
          args.addressPrefix,
          "--resource-group",
          rg,
        ];

        if (args.nsgName) {
          cmdArgs.push("--network-security-group", args.nsgName);
        }

        const show = [
          "network",
          "vnet",
          "subnet",
          "show",
          "--vnet-name",
          args.vnetName,
          "--name",
          args.subnetName,
          "--resource-group",
          rg,
        ];
        // `subnet create` is a PUT that carries only the prefix and the NSG:
        // re-sent over an existing subnet it would detach its route table,
        // service endpoints and delegations. Converge instead, and change
        // only the declared differing fields with `subnet update` (which
        // never touches the route table or anything undeclared).
        return await convergeCreate(context, {
          method: "createSubnet",
          target: planTarget(rg, `${args.vnetName}--${args.subnetName}`),
          what: `subnet ${rg}/${args.vnetName}/${args.subnetName}`,
          args,
          subscriptionId: g.subscriptionId,
          read: () => az(show, g.subscriptionId, azOpts(context)),
          desired: {
            addressPrefix: args.addressPrefix,
            nsg: args.nsgName
              ? (args.nsgName.includes("/")
                ? args.nsgName.toLowerCase()
                : args.nsgName.toLowerCase())
              : undefined,
          },
          view: (cur) => ({
            addressPrefix: cur.addressPrefix ??
              (cur.addressPrefixes as unknown[] | undefined)?.[0],
            nsg: args.nsgName
              ? refForm(
                args.nsgName,
                (cur.networkSecurityGroup as
                  | Record<string, unknown>
                  | undefined)?.id,
              )
              : undefined,
          }),
          createArgs: cmdArgs,
          updateArgsFor: (diff) => {
            const out = [
              "network",
              "vnet",
              "subnet",
              "update",
              "--vnet-name",
              args.vnetName,
              "--name",
              args.subnetName,
              "--resource-group",
              rg,
            ];
            for (const d of diff) {
              if (d.path === "addressPrefix") {
                out.push("--address-prefixes", args.addressPrefix);
              } else if (d.path === "nsg") {
                out.push("--network-security-group", args.nsgName!);
              } else return { refuse: `${d.path} cannot change in place` };
            }
            return out;
          },
          childConfig:
            "its route table, service endpoints, delegations and other associations",
          record: (subnet) =>
            context.writeResource(
              "subnet",
              vnetInstance(rg, args.vnetName, args.subnetName),
              subnet,
            ),
        });
      },
    },

    updateSubnet: {
      description:
        'Update a subnet — attach or detach NSG or route table. dryRun defaults true (plan only). Detaching (passing "") also needs confirm true to run live, and so does replacing an attached NSG or route table with a different one (the subnet is read first to tell).',
      arguments: UpdateSubnetArgs,
      execute: async (
        args: z.infer<typeof UpdateSubnetArgs>,
        context: AzureMethodContext,
      ) => {
        const detaches = args.nsgName === "" || args.routeTableName === "";
        if (detaches) requireConfirm(args, "vnet.updateSubnet detach");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vnet",
          "subnet",
          "update",
          "--vnet-name",
          args.vnetName,
          "--name",
          args.subnetName,
          "--resource-group",
          rg,
        ];

        if (args.nsgName !== undefined) {
          cmdArgs.push(
            "--network-security-group",
            args.nsgName || "",
          );
        }
        if (args.routeTableName !== undefined) {
          cmdArgs.push("--route-table", args.routeTableName || "");
        }

        // Attaching a non-empty NSG or route table: read the subnet first, so
        // replacing one that is already attached (which swaps the rules the
        // subnet's traffic is held to) needs confirm like a detach does.
        let current: Record<string, unknown> | undefined;
        const replaces: string[] = [];
        if (args.nsgName || args.routeTableName) {
          current = (await az(
            [
              "network",
              "vnet",
              "subnet",
              "show",
              "--vnet-name",
              args.vnetName,
              "--name",
              args.subnetName,
              "--resource-group",
              rg,
            ],
            g.subscriptionId,
            azOpts(context),
          )) as
            | Record<string, unknown>
            | undefined ?? undefined;
          const attached = (key: string): string | undefined => {
            const v = current?.[key] as { id?: unknown } | null | undefined;
            return typeof v?.id === "string" ? v.id : undefined;
          };
          // A full resource id is compared whole (case-insensitively), so a
          // same-named NSG or route table in another resource group counts as
          // a replacement. A bare name is resolved by az in the subnet's own
          // resource group, so it matches only an attached object of that
          // name in that group.
          const differs = (have: string | undefined, want: string) => {
            if (have === undefined) return false;
            if (want.includes("/")) {
              return have.toLowerCase() !== want.toLowerCase();
            }
            const haveRg = /\/resourcegroups\/([^/]+)\//i.exec(have)?.[1];
            return lastSegment(have).toLowerCase() !== want.toLowerCase() ||
              (haveRg !== undefined &&
                haveRg.toLowerCase() !== rg.toLowerCase());
          };
          if (
            args.nsgName &&
            differs(attached("networkSecurityGroup"), args.nsgName)
          ) replaces.push("network security group");
          if (
            args.routeTableName &&
            differs(attached("routeTable"), args.routeTableName)
          ) replaces.push("route table");
        }
        if (replaces.length > 0) {
          requireConfirm(
            args,
            `vnet.updateSubnet replacing the attached ${
              replaces.join(" and ")
            }`,
          );
        }

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "updateSubnet",
            target: planTarget(rg, `${args.vnetName}--${args.subnetName}`),
            destructive: detaches || replaces.length > 0,
            calls: [azCall(cmdArgs, g.subscriptionId)],
            ...(current === undefined ? {} : { current }),
            ...(replaces.length > 0
              ? { note: `Replaces the attached ${replaces.join(" and ")}.` }
              : {}),
          });
        }

        const subnet = await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info("Updated subnet {subnet} in {vnet}", {
          subnet: args.subnetName,
          vnet: args.vnetName,
        });

        const instanceName = vnetInstance(rg, args.vnetName, args.subnetName);
        const handle = await context.writeResource(
          "subnet",
          instanceName,
          subnet,
        );
        return { dataHandles: [handle] };
      },
    },

    deleteSubnet: {
      description:
        "Delete a subnet from a VNet. dryRun defaults true (plan only); a live delete also needs confirm: true.",
      arguments: DeleteSubnetArgs,
      execute: async (
        args: z.infer<typeof DeleteSubnetArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "vnet.deleteSubnet");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vnet",
          "subnet",
          "delete",
          "--vnet-name",
          args.vnetName,
          "--name",
          args.subnetName,
          "--resource-group",
          rg,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteSubnet",
            target: planTarget(rg, `${args.vnetName}--${args.subnetName}`),
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        context.logger.info("Deleting subnet {subnet} from {vnet}", {
          subnet: args.subnetName,
          vnet: args.vnetName,
        });
        if (!(await azDelete(cmdArgs, g.subscriptionId, context))) {
          context.logger.info(
            "Subnet {subnet} was already absent from {vnet}; nothing to delete",
            { subnet: args.subnetName, vnet: args.vnetName },
          );
          return { dataHandles: [] };
        }

        context.logger.info("Deleted subnet {subnet} from {vnet}", {
          subnet: args.subnetName,
          vnet: args.vnetName,
        });

        return { dataHandles: [] };
      },
    },

    // --- Peering operations ---

    listPeerings: {
      description: "List all peering connections for a VNet.",
      arguments: ListPeeringsArgs,
      execute: async (
        args: z.infer<typeof ListPeeringsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const peerings = (await az(
          [
            "network",
            "vnet",
            "peering",
            "list",
            "--vnet-name",
            args.vnetName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} peerings for {vnet}", {
          count: peerings.length,
          vnet: args.vnetName,
        });

        const handles = [];
        for (const peering of peerings) {
          const instanceName = vnetInstance(
            rg,
            args.vnetName,
            String(peering.name),
          );
          const handle = await context.writeResource(
            "peering",
            instanceName,
            peering,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    createPeering: {
      description:
        "Create a VNet peering connection. Creates one direction only — you need to create the reverse peering on the remote VNet separately. dryRun defaults true (plan only).",
      arguments: CreatePeeringArgs,
      execute: async (
        args: z.infer<typeof CreatePeeringArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vnet",
          "peering",
          "create",
          "--vnet-name",
          args.vnetName,
          "--name",
          args.peeringName,
          "--remote-vnet",
          args.remoteVnetId,
          "--resource-group",
          rg,
        ];

        if (args.allowVnetAccess !== undefined) {
          cmdArgs.push(
            "--allow-vnet-access",
            args.allowVnetAccess.toString(),
          );
        }
        if (args.allowForwardedTraffic !== undefined) {
          cmdArgs.push(
            "--allow-forwarded-traffic",
            args.allowForwardedTraffic.toString(),
          );
        }
        if (args.allowGatewayTransit !== undefined) {
          cmdArgs.push(
            "--allow-gateway-transit",
            args.allowGatewayTransit.toString(),
          );
        }

        const show = [
          "network",
          "vnet",
          "peering",
          "show",
          "--vnet-name",
          args.vnetName,
          "--name",
          args.peeringName,
          "--resource-group",
          rg,
        ];
        const flags: Record<string, string> = {
          allowVirtualNetworkAccess: "allowVirtualNetworkAccess",
          allowForwardedTraffic: "allowForwardedTraffic",
          allowGatewayTransit: "allowGatewayTransit",
        };
        return await convergeCreate(context, {
          method: "createPeering",
          target: planTarget(rg, `${args.vnetName}--${args.peeringName}`),
          what: `peering ${rg}/${args.vnetName}/${args.peeringName}`,
          args,
          subscriptionId: g.subscriptionId,
          read: () => az(show, g.subscriptionId, azOpts(context)),
          desired: {
            remoteVnetId: args.remoteVnetId.toLowerCase(),
            allowVirtualNetworkAccess: args.allowVnetAccess,
            allowForwardedTraffic: args.allowForwardedTraffic,
            allowGatewayTransit: args.allowGatewayTransit,
          },
          view: (cur) => ({
            remoteVnetId: String(
              (cur.remoteVirtualNetwork as Record<string, unknown> | undefined)
                ?.id ?? "",
            ).toLowerCase(),
            allowVirtualNetworkAccess: cur.allowVirtualNetworkAccess,
            allowForwardedTraffic: cur.allowForwardedTraffic,
            allowGatewayTransit: cur.allowGatewayTransit,
          }),
          createArgs: cmdArgs,
          // The access flags change in place with `peering update --set`;
          // a different remote VNet is a different peering and is refused.
          updateArgsFor: (diff) => {
            const bad = firstNonUpdatable(diff, Object.keys(flags));
            if (bad) return { refuse: `${bad} cannot change in place` };
            return [
              "network",
              "vnet",
              "peering",
              "update",
              "--vnet-name",
              args.vnetName,
              "--name",
              args.peeringName,
              "--resource-group",
              rg,
              ...diff.flatMap((d) => [
                "--set",
                `${flags[d.path]}=${String(d.desired)}`,
              ]),
            ];
          },
          childConfig: "the peering's sync state and remote address space",
          record: (peering) =>
            context.writeResource(
              "peering",
              vnetInstance(rg, args.vnetName, args.peeringName),
              peering,
            ),
        });
      },
    },

    deletePeering: {
      description:
        "Delete a VNet peering connection. dryRun defaults true (plan only); a live delete also needs confirm: true.",
      arguments: DeletePeeringArgs,
      execute: async (
        args: z.infer<typeof DeletePeeringArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "vnet.deletePeering");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "vnet",
          "peering",
          "delete",
          "--vnet-name",
          args.vnetName,
          "--name",
          args.peeringName,
          "--resource-group",
          rg,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deletePeering",
            target: planTarget(rg, `${args.vnetName}--${args.peeringName}`),
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        context.logger.info("Deleting peering {name} from {vnet}", {
          name: args.peeringName,
          vnet: args.vnetName,
        });
        if (!(await azDelete(cmdArgs, g.subscriptionId, context))) {
          context.logger.info(
            "Peering {name} was already absent from {vnet}; nothing to delete",
            { name: args.peeringName, vnet: args.vnetName },
          );
          return { dataHandles: [] };
        }

        context.logger.info("Deleted peering {name} from {vnet}", {
          name: args.peeringName,
          vnet: args.vnetName,
        });

        return { dataHandles: [] };
      },
    },
  },
};
