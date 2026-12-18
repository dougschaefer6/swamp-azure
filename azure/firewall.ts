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

/**
 * Comparable form of a resource reference: a full ARM id compares whole
 * (case-insensitively), a bare name compares against the id's last segment.
 * `arg` decides the form for both sides.
 */
function refView(arg: string | undefined, curId: unknown): string | undefined {
  if (typeof curId !== "string" || curId === "") return undefined;
  if (arg?.includes("/")) return curId.toLowerCase();
  return curId.split("/").filter(Boolean).pop()?.toLowerCase();
}

function refDesired(arg: string | undefined): string | undefined {
  if (arg === undefined) return undefined;
  return arg.includes("/")
    ? arg.toLowerCase()
    : arg.split("/").pop()?.toLowerCase();
}

/** The VNet name in a subnet id (`.../virtualNetworks/<vnet>/subnets/...`). */
function vnetOfSubnetId(id: unknown): string | undefined {
  if (typeof id !== "string") return undefined;
  const m = /\/virtualNetworks\/([^/]+)\//i.exec(id);
  return m ? m[1].toLowerCase() : undefined;
}

/** `--flag value` pairs for the differing fields named in `flags`. */
function flagArgs(
  diff: Array<{ path: string; desired: unknown }>,
  flags: Record<string, string>,
): string[] {
  return diff
    .filter((d) => flags[d.path])
    .flatMap((d) => [flags[d.path], String(d.desired)]);
}

// Raw Azure Firewall policy rule collection group record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.

/**
 * The target recorded on a plannedChange: resource group first, so dry runs
 * against same-named resources in different groups never share a plan.
 */
function planTarget(rg: string, target: string): string {
  return `${rg}/${target}`;
}

const RuleCollectionGroupSchema = z
  .object({
    id: z.string().optional(),
    name: z.string(),
    priority: z.number().optional(),
    ruleCollections: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

// Raw Azure Firewall record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const FirewallSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    sku: z.record(z.string(), z.unknown()).optional(),
    firewallPolicy: z.record(z.string(), z.unknown()).optional().nullable(),
    ipConfigurations: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    threatIntelMode: z.string().optional(),
    provisioningState: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

// Raw Azure Firewall policy record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const FirewallPolicySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    sku: z.record(z.string(), z.unknown()).optional(),
    threatIntelMode: z.string().optional(),
    dnsSettings: z.record(z.string(), z.unknown()).optional(),
    provisioningState: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

/**
 * The one instance name of every firewall-model record: resource group +
 * object kind + name (`<rg>--firewall--<n>`, `<rg>--policy--<n>`, rule
 * collection groups `<rg>--policy--<policy>--rcg--<group>`), so same-named
 * objects in different resource groups, or a firewall and a policy that share
 * a name, never overwrite each other.
 */
function fwInstance(
  rg: unknown,
  kind: "firewall" | "policy",
  ...names: unknown[]
): string {
  return sanitizeInstanceName(
    [rg, kind, ...names].map((n) => String(n)).join("--"),
  );
}

/**
 * Run an `az ...` removal, treating an already-absent target as success.
 * Returns true when something was removed, false when it was already gone. A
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
  name: z.string().describe("Firewall name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Firewall name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("Firewall name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region"),
  vnetName: z.string().describe(
    "VNet name (must have AzureFirewallSubnet)",
  ),
  publicIpAddress: z
    .string()
    .describe("Public IP name or ID for the firewall"),
  skuTier: z
    .enum(["Standard", "Premium"])
    .optional()
    .describe(
      "Firewall SKU tier. Standard on create when omitted; compared with an existing firewall only when passed. Basic is not offered: a Basic firewall needs a separate management IP configuration (AzureFirewallManagementSubnet and a second public IP), which this model does not create.",
    ),
  firewallPolicy: z
    .string()
    .optional()
    .describe("Firewall policy name or ID to associate"),
  threatIntelMode: z
    .enum(["Alert", "Deny", "Off"])
    .optional()
    .describe("Threat intelligence mode"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: z.boolean().default(false).describe(
    "Needed for a live run only when the object already exists and differs from the declared state (the change is applied in place). Default false refuses that change before any write.",
  ),
});

const DeleteArgs = z.object({
  name: z.string().describe("Firewall name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListPoliciesArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetPolicyArgs = z.object({
  name: z.string().describe("Firewall policy name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncPolicyArgs = z.object({
  name: z.string().describe("Firewall policy name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const ListRuleCollectionGroupsArgs = z.object({
  policyName: z.string().describe("Firewall policy name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const GetRuleCollectionGroupArgs = z.object({
  name: z.string().describe("Rule collection group name"),
  policyName: z.string().describe("Firewall policy name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateRuleCollectionGroupArgs = z.object({
  name: z.string().describe("Rule collection group name"),
  policyName: z.string().describe("Firewall policy name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  priority: z.number().describe(
    "Priority (100-65000, lower = higher priority)",
  ),
  dryRun: DryRunArg,
  confirm: z.boolean().default(false).describe(
    "Needed for a live run only when the object already exists and differs from the declared state (the change is applied in place). Default false refuses that change before any write.",
  ),
});

const DeleteRuleCollectionGroupArgs = z.object({
  name: z.string().describe("Rule collection group name"),
  policyName: z.string().describe("Firewall policy name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/** Name of the inert seed rule addFilterCollection creates and removes. */
const FILTER_PLACEHOLDER_RULE = "placeholder";

const AddFilterCollectionArgs = z.object({
  rcgName: z.string().describe("Rule collection group name"),
  policyName: z.string().describe("Firewall policy name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  collectionName: z.string().describe("New rule collection name"),
  collectionPriority: z.number().describe(
    "Collection priority (100-65000)",
  ),
  actionType: z.enum(["Allow", "Deny"]).describe("Filter action"),
  dryRun: DryRunArg,
});

const AddNatCollectionArgs = z.object({
  rcgName: z.string().describe("Rule collection group name"),
  policyName: z.string().describe("Firewall policy name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  collectionName: z.string().describe("New NAT collection name"),
  collectionPriority: z.number().describe(
    "Collection priority (100-65000)",
  ),
  ruleName: z.string().describe("First DNAT rule name"),
  sourceAddresses: z.array(z.string()).describe(
    "Source IP(s) or * for any",
  ),
  destinationAddresses: z.array(z.string()).describe(
    "Firewall public IP(s) to match",
  ),
  destinationPorts: z.array(z.string()).describe(
    "External port(s) to match",
  ),
  translatedAddress: z.string().describe("Internal IP to forward to"),
  translatedPort: z.string().describe("Internal port to forward to"),
  ipProtocols: z.array(z.enum(["TCP", "UDP"])).default(["TCP"]).describe(
    "Protocols",
  ),
  dryRun: DryRunArg,
});

const AddRuleArgs = z.object({
  rcgName: z.string().describe("Rule collection group name"),
  policyName: z.string().describe("Firewall policy name"),
  collectionName: z.string().describe("Existing rule collection name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  ruleType: z.enum(["NatRule", "NetworkRule", "ApplicationRule"])
    .describe("Rule type"),
  ruleName: z.string().describe("Rule name"),
  sourceAddresses: z.array(z.string()).describe(
    "Source IP(s), CIDR(s), or * for any",
  ),
  destinationAddresses: z.array(z.string()).optional().describe(
    "Destination IP(s) or CIDR(s)",
  ),
  destinationPorts: z.array(z.string()).optional().describe(
    "Destination port(s)",
  ),
  ipProtocols: z.array(z.string()).optional().describe(
    "Protocols: TCP, UDP, Any, ICMP",
  ),
  translatedAddress: z.string().optional().describe(
    "DNAT translated internal IP (NatRule only)",
  ),
  translatedPort: z.string().optional().describe(
    "DNAT translated internal port (NatRule only)",
  ),
  targetFqdns: z.array(z.string()).optional().describe(
    "Target FQDNs (ApplicationRule only)",
  ),
  protocols: z.array(z.string()).optional().describe(
    "App protocols, e.g. Http=80 Https=443 (ApplicationRule only)",
  ),
  description: z.string().optional().describe("Rule description"),
  dryRun: DryRunArg,
});

const RemoveRuleArgs = z.object({
  rcgName: z.string().describe("Rule collection group name"),
  policyName: z.string().describe("Firewall policy name"),
  collectionName: z.string().describe("Rule collection name"),
  ruleName: z.string().describe("Rule name to remove"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const RemoveCollectionArgs = z.object({
  rcgName: z.string().describe("Rule collection group name"),
  policyName: z.string().describe("Firewall policy name"),
  collectionName: z.string().describe("Rule collection name to remove"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const CreatePolicyArgs = z.object({
  name: z.string().describe("Policy name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region"),
  skuTier: z
    .enum(["Basic", "Standard", "Premium"])
    .optional()
    .describe(
      "Policy SKU tier. Standard on create when omitted; compared with an existing policy only when passed.",
    ),
  threatIntelMode: z
    .enum(["Alert", "Deny", "Off"])
    .optional()
    .describe("Threat intelligence mode"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: z.boolean().default(false).describe(
    "Needed for a live run only when the object already exists and differs from the declared state (the change is applied in place). Default false refuses that change before any write.",
  ),
});

/**
 * `@dougschaefer/azure-firewall` model — Azure Firewall instance,
 * policy, and rule-collection management, wrapping the `az network
 * firewall` CLI. Firewall instance methods (list, get, sync, create,
 * delete) cover the AzureFirewall resource itself with its SKU,
 * tier, IP configurations, threat-intel mode, and attached policy.
 * Policy methods (listPolicies, getPolicy, syncPolicy, createPolicy)
 * manage standalone FirewallPolicy objects. Rule-collection-group
 * CRUD (listRuleCollectionGroups, getRuleCollectionGroup,
 * createRuleCollectionGroup, deleteRuleCollectionGroup) organizes
 * priority-ordered collections inside a policy. Granular helpers
 * (addFilterCollection, addNatCollection, addRule, removeRule,
 * removeCollection) avoid the full PATCH-payload pattern that the
 * raw CLI forces, which matters when one rule or collection must
 * change without rewriting the rest of a live policy. Mutations are
 * traffic-affecting — coordinate with change windows.
 */
export const model = {
  type: "@dougschaefer/azure-firewall",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live, and deleting or removing a firewall, rule collection group, collection or rule that is already gone succeeds. " +
        "Creates read first (create, createPolicy, createRuleCollectionGroup). An object that already matches is left alone and nothing is sent. " +
        "One that differs is never re-created: only the differing declared fields are changed with the object's update verb (firewall update for threat-intel mode, policy association and tags; firewall policy update for threat-intel mode and tags; " +
        "rule-collection-group update for the priority, which keeps every rule collection), and that needs confirm: true. A difference no update can apply (location, tier, VNet, public IP) is refused. The plan records the current state and the diff. " +
        "create also compares the associated firewall policy, the VNet and the public IP, so a firewall attached elsewhere is not reported as matching. Declared tags are compared key by key; tags you did not declare are ignored. " +
        "Instance names carry the resource group and a kind segment: <resourceGroup>--firewall--<name>, <resourceGroup>--policy--<name>, rule collection groups <resourceGroup>--policy--<policy>--rcg--<group>; readers of the old names must switch. " +
        "plannedChange targets start with the resource group (<resourceGroup>/<name>), so dry runs against same-named objects in different groups keep separate plans. " +
        "globalArguments unchanged, so stored attributes carry over as-is. " +
        "create passes --conf-name <name>-ipconfig, so the firewall gets its IP configuration (VNet subnet and public IP) and a second run reads back as unchanged. skuTier on create and createPolicy no longer has a schema default: Standard is applied only when creating, and an existing firewall or policy is compared on tier only when skuTier is passed, so a bare re-run never plans a tier change. " +
        "A firewall created by an earlier version without --conf-name has no IP configuration, so re-running create against it reads as differing on VNet and public IP and is refused (re-sending the create would reset it); attach its IP configuration deliberately or recreate it. " +
        "create no longer accepts skuTier Basic: a Basic firewall needs a management IP configuration that this model does not create (createPolicy still accepts Basic).",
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
    firewall: {
      description: "Azure Firewall instance",
      schema: FirewallSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    policy: {
      description: "Azure Firewall policy",
      schema: FirewallPolicySchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    ruleCollectionGroup: {
      description: "Firewall policy rule collection group",
      schema: RuleCollectionGroupSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all Azure Firewalls in a resource group (or all in the subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["network", "firewall", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const firewalls =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} firewalls", {
          count: firewalls.length,
        });

        const handles = [];
        for (const fw of firewalls) {
          const handle = await context.writeResource(
            "firewall",
            fwInstance(fw.resourceGroup ?? rg, "firewall", fw.name),
            fw,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single Azure Firewall.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const fw = await az(
          [
            "network",
            "firewall",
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
          "firewall",
          fwInstance(rg, "firewall", args.name),
          fw,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of an Azure Firewall without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const fw = await az(
          [
            "network",
            "firewall",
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
          "firewall",
          fwInstance(rg, "firewall", args.name),
          fw,
        );
        context.logger.info("Synced Azure Firewall {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create an Azure Firewall. Requires a VNet with an AzureFirewallSubnet. dryRun defaults true (plan only).",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "firewall",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--vnet-name",
          args.vnetName,
          // Without --conf-name, az creates the firewall with no IP
          // configuration, so --vnet-name/--public-ip are not applied.
          "--conf-name",
          `${args.name}-ipconfig`,
          "--public-ip",
          args.publicIpAddress,
          "--sku",
          "AZFW_VNet",
          "--tier",
          args.skuTier ?? "Standard",
        ];

        if (args.firewallPolicy) {
          cmdArgs.push("--firewall-policy", args.firewallPolicy);
        }
        if (args.threatIntelMode) {
          cmdArgs.push("--threat-intel-mode", args.threatIntelMode);
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = [
          "network",
          "firewall",
          "show",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        return await convergeCreate(context, {
          method: "create",
          target: planTarget(rg, args.name),
          what: `Azure Firewall ${rg}/${args.name}`,
          args,
          subscriptionId: g.subscriptionId,
          read: () => az(show, g.subscriptionId, azOpts(context)),
          desired: {
            location: normRegion(args.location),
            tier: args.skuTier,
            threatIntelMode: args.threatIntelMode,
            firewallPolicy: refDesired(args.firewallPolicy),
            vnet: args.vnetName.toLowerCase(),
            publicIp: refDesired(args.publicIpAddress),
            tags: declaredTags(args.tags),
          },
          view: (cur) => {
            const ipcs = (cur.ipConfigurations ?? []) as Array<
              Record<string, Record<string, unknown> | undefined>
            >;
            const pips = ipcs.map((c) =>
              refView(args.publicIpAddress, c.publicIPAddress?.id)
            );
            const wanted = refDesired(args.publicIpAddress);
            return {
              location: normRegion(cur.location),
              tier: (cur.sku as Record<string, unknown> | undefined)?.tier,
              threatIntelMode: cur.threatIntelMode,
              firewallPolicy: refView(
                args.firewallPolicy,
                (cur.firewallPolicy as Record<string, unknown> | undefined)
                  ?.id,
              ),
              vnet: ipcs.map((c) => vnetOfSubnetId(c.subnet?.id)).find(
                Boolean,
              ),
              publicIp: pips.includes(wanted) ? wanted : pips[0],
              tags: cur.tags ?? {},
            };
          },
          createArgs: cmdArgs,
          // Threat-intel mode, the policy association and declared tags are
          // changed in place with `firewall update`; location, tier, VNet and
          // public IP would need the firewall's ipConfigurations rebuilt.
          updateArgsFor: (diff) => {
            const bad = firstNonUpdatable(diff, [
              "threatIntelMode",
              "firewallPolicy",
              "tags.",
            ]);
            if (bad) return { refuse: `${bad} cannot change in place` };
            return [
              "network",
              "firewall",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
              ...flagArgs(diff, { threatIntelMode: "--threat-intel-mode" }),
              ...(diff.some((d) => d.path === "firewallPolicy")
                ? ["--firewall-policy", args.firewallPolicy!]
                : []),
              ...tagSetArgs(diff),
            ];
          },
          childConfig:
            "its ipConfigurations, management IP configuration and rule associations",
          record: (fw) =>
            context.writeResource(
              "firewall",
              fwInstance(rg, "firewall", args.name),
              fw,
            ),
        });
      },
    },

    delete: {
      description:
        "Delete an Azure Firewall. dryRun defaults true; a live removal also needs confirm: true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "firewall.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "firewall",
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

        if (!(await azDelete(cmdArgs, g.subscriptionId, context))) {
          context.logger.info(
            "Azure Firewall {name} was already absent; nothing to remove",
            { name: args.name },
          );
          return { dataHandles: [] };
        }

        context.logger.info("Deleted Azure Firewall {name}", {
          name: args.name,
        });
        return { dataHandles: [] };
      },
    },

    // --- Firewall Policy operations ---

    listPolicies: {
      description: "List all firewall policies in a resource group.",
      arguments: ListPoliciesArgs,
      execute: async (
        args: z.infer<typeof ListPoliciesArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["network", "firewall", "policy", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const policies =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} firewall policies", {
          count: policies.length,
        });

        const handles = [];
        for (const policy of policies) {
          const handle = await context.writeResource(
            "policy",
            fwInstance(policy.resourceGroup ?? rg, "policy", policy.name),
            policy,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getPolicy: {
      description: "Get a single firewall policy.",
      arguments: GetPolicyArgs,
      execute: async (
        args: z.infer<typeof GetPolicyArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const policy = await az(
          [
            "network",
            "firewall",
            "policy",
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
          "policy",
          fwInstance(rg, "policy", args.name),
          policy,
        );
        return { dataHandles: [handle] };
      },
    },

    syncPolicy: {
      description:
        "Refresh the stored state of a firewall policy without making changes.",
      arguments: SyncPolicyArgs,
      execute: async (
        args: z.infer<typeof SyncPolicyArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const policy = await az(
          [
            "network",
            "firewall",
            "policy",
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
          "policy",
          fwInstance(rg, "policy", args.name),
          policy,
        );
        context.logger.info("Synced firewall policy {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    listRuleCollectionGroups: {
      description: "List all rule collection groups in a firewall policy.",
      arguments: ListRuleCollectionGroupsArgs,
      execute: async (
        args: z.infer<typeof ListRuleCollectionGroupsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const groups = (await az(
          [
            "network",
            "firewall",
            "policy",
            "rule-collection-group",
            "list",
            "--policy-name",
            args.policyName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info(
          "Found {count} rule collection groups in policy {policy}",
          { count: groups.length, policy: args.policyName },
        );

        const handles = [];
        for (const group of groups) {
          const instanceName = fwInstance(
            rg,
            "policy",
            args.policyName,
            "rcg",
            group.name,
          );
          const handle = await context.writeResource(
            "ruleCollectionGroup",
            instanceName,
            group,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getRuleCollectionGroup: {
      description: "Get a single rule collection group from a firewall policy.",
      arguments: GetRuleCollectionGroupArgs,
      execute: async (
        args: z.infer<typeof GetRuleCollectionGroupArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const group = await az(
          [
            "network",
            "firewall",
            "policy",
            "rule-collection-group",
            "show",
            "--name",
            args.name,
            "--policy-name",
            args.policyName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const instanceName = fwInstance(
          rg,
          "policy",
          args.policyName,
          "rcg",
          args.name,
        );
        const handle = await context.writeResource(
          "ruleCollectionGroup",
          instanceName,
          group,
        );
        return { dataHandles: [handle] };
      },
    },

    createRuleCollectionGroup: {
      description:
        "Create a rule collection group in a firewall policy. dryRun defaults true (plan only).",
      arguments: CreateRuleCollectionGroupArgs,
      execute: async (
        args: z.infer<typeof CreateRuleCollectionGroupArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "firewall",
          "policy",
          "rule-collection-group",
          "create",
          "--name",
          args.name,
          "--policy-name",
          args.policyName,
          "--resource-group",
          rg,
          "--priority",
          String(args.priority),
        ];
        const show = [
          "network",
          "firewall",
          "policy",
          "rule-collection-group",
          "show",
          "--name",
          args.name,
          "--policy-name",
          args.policyName,
          "--resource-group",
          rg,
        ];
        // An existing group is never re-created: `create` is an ARM PUT that
        // carries only the priority, so it would replace the group's rule
        // collections with none. A differing priority is changed with
        // `update`, which keeps every collection, and needs confirm.
        const updateArgs = [
          "network",
          "firewall",
          "policy",
          "rule-collection-group",
          "update",
          "--name",
          args.name,
          "--policy-name",
          args.policyName,
          "--resource-group",
          rg,
          "--priority",
          String(args.priority),
        ];
        return await convergeCreate(context, {
          method: "createRuleCollectionGroup",
          target: planTarget(rg, `${args.policyName}--${args.name}`),
          what:
            `rule collection group ${args.name} in policy ${rg}/${args.policyName}`,
          args,
          subscriptionId: g.subscriptionId,
          read: () => az(show, g.subscriptionId, azOpts(context)),
          desired: { priority: args.priority },
          createArgs: cmdArgs,
          updateArgsFor: () => updateArgs,
          childConfig: "its rule collections",
          record: (group) =>
            context.writeResource(
              "ruleCollectionGroup",
              fwInstance(rg, "policy", args.policyName, "rcg", args.name),
              group,
            ),
        });
      },
    },

    deleteRuleCollectionGroup: {
      description:
        "Delete a rule collection group from a firewall policy. dryRun defaults true; a live removal also needs confirm: true.",
      arguments: DeleteRuleCollectionGroupArgs,
      execute: async (
        args: z.infer<typeof DeleteRuleCollectionGroupArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "firewall.deleteRuleCollectionGroup");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "firewall",
          "policy",
          "rule-collection-group",
          "delete",
          "--name",
          args.name,
          "--policy-name",
          args.policyName,
          "--resource-group",
          rg,
          "--yes",
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteRuleCollectionGroup",
            target: planTarget(rg, `${args.policyName}--${args.name}`),
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        if (!(await azDelete(cmdArgs, g.subscriptionId, context))) {
          context.logger.info(
            "Rule collection group {name} in policy {policy} was already absent; nothing to remove",
            { name: args.name, policy: args.policyName },
          );
          return { dataHandles: [] };
        }

        context.logger.info(
          "Deleted rule collection group {name} from policy {policy}",
          { name: args.name, policy: args.policyName },
        );
        return { dataHandles: [] };
      },
    },

    addFilterCollection: {
      description:
        "Add a filter rule collection (network or application rules) to an existing rule collection group. dryRun defaults true (plan only).",
      arguments: AddFilterCollectionArgs,
      execute: async (
        args: z.infer<typeof AddFilterCollectionArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const addArgs = [
          "network",
          "firewall",
          "policy",
          "rule-collection-group",
          "collection",
          "add-filter-collection",
          "--rcg-name",
          args.rcgName,
          "--policy-name",
          args.policyName,
          "--resource-group",
          rg,
          "--name",
          args.collectionName,
          "--collection-priority",
          String(args.collectionPriority),
          "--action",
          args.actionType,
          "--rule-type",
          "NetworkRule",
          "--rule-name",
          FILTER_PLACEHOLDER_RULE,
          // The CLI cannot create an empty collection, so it is seeded with
          // one rule and that rule is removed below. The seed is inert: it
          // matches only RFC 5737 documentation addresses, which never
          // carry real traffic, so even in an Allow collection it opens
          // nothing if the removal fails.
          "--source-addresses",
          "192.0.2.1",
          "--dest-addr",
          "198.51.100.1",
          "--destination-ports",
          "1",
          "--ip-protocols",
          "UDP",
        ];
        const removeSeedArgs = [
          "network",
          "firewall",
          "policy",
          "rule-collection-group",
          "collection",
          "rule",
          "remove",
          "--rcg-name",
          args.rcgName,
          "--policy-name",
          args.policyName,
          "--resource-group",
          rg,
          "--collection-name",
          args.collectionName,
          "--name",
          FILTER_PLACEHOLDER_RULE,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "addFilterCollection",
            target: planTarget(
              rg,
              `${args.policyName}--${args.rcgName}--${args.collectionName}`,
            ),
            note:
              "The CLI cannot create an empty collection: the live run adds it with an inert RFC 5737 seed rule, then removes that rule (rolling back the collection if the removal fails).",
            calls: [
              azCall(addArgs, g.subscriptionId),
              azCall(removeSeedArgs, g.subscriptionId),
            ],
          });
        }

        await az(
          addArgs,
          g.subscriptionId,
          azOpts(context),
        );

        // Remove the seed rule. If that fails, roll back by removing the
        // collection just created, so no half-built collection is left in
        // the live policy, then surface the original error.
        try {
          await az(removeSeedArgs, g.subscriptionId, azOpts(context));
        } catch (err) {
          let rollback = "rolled back (collection removed)";
          try {
            await az(
              [
                "network",
                "firewall",
                "policy",
                "rule-collection-group",
                "collection",
                "remove",
                "--rcg-name",
                args.rcgName,
                "--policy-name",
                args.policyName,
                "--resource-group",
                rg,
                "--name",
                args.collectionName,
              ],
              g.subscriptionId,
              azOpts(context),
            );
          } catch (rbErr) {
            rollback =
              `rollback also failed, collection ${args.collectionName} still holds the inert seed rule ${FILTER_PLACEHOLDER_RULE}: ${
                String(rbErr)
              }`;
          }
          throw new Error(
            `Removing the seed rule from ${args.collectionName} failed; ${rollback}. Cause: ${
              String(err)
            }`,
          );
        }

        context.logger.info(
          "Created filter collection {name} in {rcg} ({action}, priority {priority})",
          {
            name: args.collectionName,
            rcg: args.rcgName,
            action: args.actionType,
            priority: args.collectionPriority,
          },
        );

        const group = await az(
          [
            "network",
            "firewall",
            "policy",
            "rule-collection-group",
            "show",
            "--name",
            args.rcgName,
            "--policy-name",
            args.policyName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const instanceName = fwInstance(
          rg,
          "policy",
          args.policyName,
          "rcg",
          args.rcgName,
        );
        const handle = await context.writeResource(
          "ruleCollectionGroup",
          instanceName,
          group,
        );
        return { dataHandles: [handle] };
      },
    },

    addNatCollection: {
      description:
        "Add a NAT (DNAT) rule collection to an existing rule collection group. dryRun defaults true (plan only).",
      arguments: AddNatCollectionArgs,
      execute: async (
        args: z.infer<typeof AddNatCollectionArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "firewall",
          "policy",
          "rule-collection-group",
          "collection",
          "add-nat-collection",
          "--rcg-name",
          args.rcgName,
          "--policy-name",
          args.policyName,
          "--resource-group",
          rg,
          "--name",
          args.collectionName,
          "--collection-priority",
          String(args.collectionPriority),
          "--action",
          "DNAT",
          "--rule-name",
          args.ruleName,
          "--source-addresses",
          ...args.sourceAddresses,
          "--dest-addr",
          ...args.destinationAddresses,
          "--destination-ports",
          ...args.destinationPorts,
          "--translated-address",
          args.translatedAddress,
          "--translated-port",
          args.translatedPort,
          "--ip-protocols",
          ...args.ipProtocols,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "addNatCollection",
            target: planTarget(
              rg,
              `${args.policyName}--${args.rcgName}--${args.collectionName}`,
            ),
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        await az(
          cmdArgs,
          g.subscriptionId,
          azOpts(context),
        );

        context.logger.info(
          "Created NAT collection {name} in {rcg} with DNAT rule {rule}",
          { name: args.collectionName, rcg: args.rcgName, rule: args.ruleName },
        );

        const group = await az(
          [
            "network",
            "firewall",
            "policy",
            "rule-collection-group",
            "show",
            "--name",
            args.rcgName,
            "--policy-name",
            args.policyName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const instanceName = fwInstance(
          rg,
          "policy",
          args.policyName,
          "rcg",
          args.rcgName,
        );
        const handle = await context.writeResource(
          "ruleCollectionGroup",
          instanceName,
          group,
        );
        return { dataHandles: [handle] };
      },
    },

    addRule: {
      description:
        "Add a rule to an existing rule collection. Supports NatRule, NetworkRule, and ApplicationRule types. dryRun defaults true (plan only).",
      arguments: AddRuleArgs,
      execute: async (
        args: z.infer<typeof AddRuleArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "firewall",
          "policy",
          "rule-collection-group",
          "collection",
          "rule",
          "add",
          "--rcg-name",
          args.rcgName,
          "--policy-name",
          args.policyName,
          "--resource-group",
          rg,
          "--collection-name",
          args.collectionName,
          "--rule-type",
          args.ruleType,
          "--name",
          args.ruleName,
          "--source-addresses",
          ...args.sourceAddresses,
        ];

        if (args.destinationAddresses) {
          cmdArgs.push("--dest-addr", ...args.destinationAddresses);
        }
        if (args.destinationPorts) {
          cmdArgs.push("--destination-ports", ...args.destinationPorts);
        }
        if (args.ipProtocols) {
          cmdArgs.push("--ip-protocols", ...args.ipProtocols);
        }
        if (args.translatedAddress) {
          cmdArgs.push("--translated-address", args.translatedAddress);
        }
        if (args.translatedPort) {
          cmdArgs.push("--translated-port", args.translatedPort);
        }
        if (args.targetFqdns) {
          cmdArgs.push("--target-fqdns", ...args.targetFqdns);
        }
        if (args.protocols) {
          cmdArgs.push("--protocols", ...args.protocols);
        }

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "addRule",
            target: planTarget(
              rg,
              `${args.policyName}--${args.rcgName}--${args.collectionName}--${args.ruleName}`,
            ),
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info(
          "Added {ruleType} {ruleName} to collection {collection} in {rcg}",
          {
            ruleType: args.ruleType,
            ruleName: args.ruleName,
            collection: args.collectionName,
            rcg: args.rcgName,
          },
        );

        const group = await az(
          [
            "network",
            "firewall",
            "policy",
            "rule-collection-group",
            "show",
            "--name",
            args.rcgName,
            "--policy-name",
            args.policyName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const instanceName = fwInstance(
          rg,
          "policy",
          args.policyName,
          "rcg",
          args.rcgName,
        );
        const handle = await context.writeResource(
          "ruleCollectionGroup",
          instanceName,
          group,
        );
        return { dataHandles: [handle] };
      },
    },

    removeRule: {
      description:
        "Remove a rule from a rule collection. dryRun defaults true; a live removal also needs confirm: true.",
      arguments: RemoveRuleArgs,
      execute: async (
        args: z.infer<typeof RemoveRuleArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "firewall.removeRule");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "firewall",
          "policy",
          "rule-collection-group",
          "collection",
          "rule",
          "remove",
          "--rcg-name",
          args.rcgName,
          "--policy-name",
          args.policyName,
          "--resource-group",
          rg,
          "--collection-name",
          args.collectionName,
          "--name",
          args.ruleName,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "removeRule",
            target: planTarget(
              rg,
              `${args.policyName}--${args.rcgName}--${args.collectionName}--${args.ruleName}`,
            ),
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        if (!(await azDelete(cmdArgs, g.subscriptionId, context))) {
          context.logger.info(
            "Rule {ruleName} in collection {collection} was already absent; nothing to remove",
            { ruleName: args.ruleName, collection: args.collectionName },
          );
        } else {
          context.logger.info(
            "Removed rule {ruleName} from collection {collection} in {rcg}",
            {
              ruleName: args.ruleName,
              collection: args.collectionName,
              rcg: args.rcgName,
            },
          );
        }

        const group = await az(
          [
            "network",
            "firewall",
            "policy",
            "rule-collection-group",
            "show",
            "--name",
            args.rcgName,
            "--policy-name",
            args.policyName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const instanceName = fwInstance(
          rg,
          "policy",
          args.policyName,
          "rcg",
          args.rcgName,
        );
        const handle = await context.writeResource(
          "ruleCollectionGroup",
          instanceName,
          group,
        );
        return { dataHandles: [handle] };
      },
    },

    removeCollection: {
      description:
        "Remove an entire rule collection from a rule collection group. dryRun defaults true; a live removal also needs confirm: true.",
      arguments: RemoveCollectionArgs,
      execute: async (
        args: z.infer<typeof RemoveCollectionArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "firewall.removeCollection");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "firewall",
          "policy",
          "rule-collection-group",
          "collection",
          "remove",
          "--rcg-name",
          args.rcgName,
          "--policy-name",
          args.policyName,
          "--resource-group",
          rg,
          "--name",
          args.collectionName,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "removeCollection",
            target: planTarget(
              rg,
              `${args.policyName}--${args.rcgName}--${args.collectionName}`,
            ),
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        if (!(await azDelete(cmdArgs, g.subscriptionId, context))) {
          context.logger.info(
            "Collection {collection} in {rcg} was already absent; nothing to remove",
            { collection: args.collectionName, rcg: args.rcgName },
          );
        } else {
          context.logger.info(
            "Removed collection {collection} from {rcg}",
            { collection: args.collectionName, rcg: args.rcgName },
          );
        }

        const group = await az(
          [
            "network",
            "firewall",
            "policy",
            "rule-collection-group",
            "show",
            "--name",
            args.rcgName,
            "--policy-name",
            args.policyName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const instanceName = fwInstance(
          rg,
          "policy",
          args.policyName,
          "rcg",
          args.rcgName,
        );
        const handle = await context.writeResource(
          "ruleCollectionGroup",
          instanceName,
          group,
        );
        return { dataHandles: [handle] };
      },
    },

    createPolicy: {
      description:
        "Create a firewall policy. dryRun defaults true (plan only).",
      arguments: CreatePolicyArgs,
      execute: async (
        args: z.infer<typeof CreatePolicyArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "firewall",
          "policy",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--sku",
          args.skuTier ?? "Standard",
        ];

        if (args.threatIntelMode) {
          cmdArgs.push("--threat-intel-mode", args.threatIntelMode);
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = [
          "network",
          "firewall",
          "policy",
          "show",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        return await convergeCreate(context, {
          method: "createPolicy",
          target: planTarget(rg, args.name),
          what: `firewall policy ${rg}/${args.name}`,
          args,
          subscriptionId: g.subscriptionId,
          read: () => az(show, g.subscriptionId, azOpts(context)),
          desired: {
            location: normRegion(args.location),
            tier: args.skuTier,
            threatIntelMode: args.threatIntelMode,
            tags: declaredTags(args.tags),
          },
          view: (cur) => ({
            location: normRegion(cur.location),
            tier: (cur.sku as Record<string, unknown> | undefined)?.tier,
            threatIntelMode: cur.threatIntelMode,
            tags: cur.tags ?? {},
          }),
          createArgs: cmdArgs,
          // Threat-intel mode and declared tags change in place with
          // `firewall policy update`; location and tier are refused.
          updateArgsFor: (diff) => {
            const bad = firstNonUpdatable(diff, ["threatIntelMode", "tags."]);
            if (bad) return { refuse: `${bad} cannot change in place` };
            return [
              "network",
              "firewall",
              "policy",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
              ...flagArgs(diff, { threatIntelMode: "--threat-intel-mode" }),
              ...tagSetArgs(diff),
            ];
          },
          childConfig:
            "its rule collection groups, DNS, TLS and intrusion-detection settings",
          record: (policy) =>
            context.writeResource(
              "policy",
              fwInstance(rg, "policy", args.name),
              policy,
            ),
        });
      },
    },
  },
};
