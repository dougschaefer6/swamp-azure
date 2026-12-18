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

// Raw Azure network security rule record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.

/**
 * The target recorded on a plannedChange: resource group first, so dry runs
 * against same-named resources in different groups never share a plan.
 */
function planTarget(rg: string, target: string): string {
  return `${rg}/${target}`;
}

const SecurityRuleSchema = z
  .object({
    name: z.string(),
    priority: z.number(),
    direction: z.enum(["Inbound", "Outbound"]),
    access: z.enum(["Allow", "Deny"]),
    protocol: z.string(),
    sourceAddressPrefix: z.string().optional(),
    sourceAddressPrefixes: z.array(z.string()).optional(),
    sourcePortRange: z.string().optional(),
    sourcePortRanges: z.array(z.string()).optional(),
    destinationAddressPrefix: z.string().optional(),
    destinationAddressPrefixes: z.array(z.string()).optional(),
    destinationPortRange: z.string().optional(),
    destinationPortRanges: z.array(z.string()).optional(),
    description: z.string().optional(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

// Raw Azure network security group record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const NsgSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    securityRules: z.array(z.record(z.string(), z.unknown())).optional(),
    defaultSecurityRules: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    networkInterfaces: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    subnets: z.array(z.record(z.string(), z.unknown())).optional(),
    tags: z.record(z.string(), z.string()).optional(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

const RuleSetResultSchema = z
  .object({
    nsgName: z.string(),
    resourceGroup: z.string(),
    dryRun: z.boolean(),
    pruneUndeclared: z.boolean(),
    toCreate: z.array(z.string()),
    toUpdate: z.array(z.string()),
    unchanged: z.array(z.string()),
    undeclared: z.array(z.record(z.string(), z.unknown())),
    priorityConflicts: z.array(
      z.object({
        rule: z.string(),
        direction: z.string(),
        priority: z.number(),
        heldBy: z.string(),
      }),
    ),
    applied: z.array(z.string()),
    failed: z.array(z.object({ rule: z.string(), error: z.string() })),
  });

/**
 * The one instance name of an NSG record: resource group + NSG name, so
 * same-named NSGs in different resource groups never overwrite each other.
 */
function nsgInstance(rg: string, nsgName: string): string {
  return sanitizeInstanceName(`${rg}--${nsgName}`);
}

/** The one instance name of a security-rule record. */
function ruleInstance(rg: string, nsgName: string, ruleName: string): string {
  return sanitizeInstanceName(`${rg}--${nsgName}--${ruleName}`);
}

/** The one instance name of an applyRuleSet result record. */
function ruleSetInstance(rg: string, nsgName: string): string {
  return sanitizeInstanceName(`${rg}--${nsgName}--ruleset`);
}

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("NSG name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("NSG name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("NSG name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region, e.g. eastus2"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Needed for a live run only when the NSG already exists and a declared tag differs; only those tags are updated (rules are kept).",
  ),
});

const DeleteArgs = z.object({
  name: z.string().describe("NSG name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListRulesArgs = z.object({
  nsgName: z.string().describe("NSG name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const GetRuleArgs = z.object({
  nsgName: z.string().describe("NSG name"),
  ruleName: z.string().describe("Rule name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateRuleArgs = z.object({
  nsgName: z.string().describe("NSG name"),
  ruleName: z.string().describe("Rule name"),
  priority: z
    .number()
    .describe("Priority (100-4096, lower = higher priority)"),
  direction: z
    .enum(["Inbound", "Outbound"])
    .describe("Traffic direction"),
  access: z.enum(["Allow", "Deny"]).describe("Allow or deny traffic"),
  protocol: z
    .string()
    .describe("Protocol: Tcp, Udp, Icmp, Esp, Ah, or * for any"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  sourceAddressPrefixes: z
    .array(z.string())
    .optional()
    .describe(
      "Source CIDR(s), e.g. ['10.0.0.0/24', '192.168.1.0/24']. Use '*' for any.",
    ),
  sourcePortRanges: z
    .array(z.string())
    .optional()
    .describe(
      "Source port(s), e.g. ['443', '8080-8090']. Use '*' for any.",
    ),
  destinationAddressPrefixes: z
    .array(z.string())
    .optional()
    .describe("Destination CIDR(s). Use '*' for any."),
  destinationPortRanges: z
    .array(z.string())
    .optional()
    .describe(
      "Destination port(s), e.g. ['443', '80']. Use '*' for any.",
    ),
  description: z
    .string()
    .optional()
    .describe("Rule description (max 140 chars)"),
  dryRun: DryRunArg,
  confirm: z.boolean().default(false).describe(
    "Needed for a live run only when a rule of this name already exists and differs (the rule is rewritten in place, e.g. Deny to Allow). Default false refuses that change before any write.",
  ),
});

const UpdateRuleArgs = z.object({
  nsgName: z.string().describe("NSG name"),
  ruleName: z.string().describe("Rule name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  priority: z.number().optional().describe("New priority"),
  access: z.enum(["Allow", "Deny"]).optional().describe("New access"),
  protocol: z.string().optional().describe("New protocol"),
  sourceAddressPrefixes: z
    .array(z.string())
    .optional()
    .describe("New source CIDRs"),
  sourcePortRanges: z
    .array(z.string())
    .optional()
    .describe("New source ports"),
  destinationAddressPrefixes: z
    .array(z.string())
    .optional()
    .describe("New destination CIDRs"),
  destinationPortRanges: z
    .array(z.string())
    .optional()
    .describe("New destination ports"),
  description: z.string().optional().describe("New description"),
  dryRun: DryRunArg,
});

const DeleteRuleArgs = z.object({
  nsgName: z.string().describe("NSG name"),
  ruleName: z.string().describe("Rule name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ApplyRuleSetArgs = z.object({
  nsgName: z.string().describe("NSG name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  rules: z
    .array(
      z.object({
        name: z.string(),
        priority: z.number(),
        direction: z.enum(["Inbound", "Outbound"]).default("Inbound"),
        access: z.enum(["Allow", "Deny"]).default("Allow"),
        protocol: z.string().default("*"),
        sourceAddressPrefixes: z.array(z.string()).default(["*"]),
        destinationPortRanges: z.array(z.string()).default(["*"]),
        destinationAddressPrefixes: z.array(z.string()).default(["*"]),
        sourcePortRanges: z.array(z.string()).default(["*"]),
        description: z.string().optional(),
      }),
    )
    .min(1)
    .describe("The declared rule set — the intended state of this NSG"),
  pruneUndeclared: z
    .boolean()
    .default(false)
    .describe(
      "Delete rules that are present but not declared. Off by default: an access path the declaration missed disappears the moment this is on.",
    ),
  dryRun: z
    .boolean()
    .default(true)
    .describe(
      "Plan only, change nothing. Defaults TRUE because this method rewrites a firewall.",
    ),
  confirm: ConfirmArg.describe(
    "Needed (with dryRun false) only when pruneUndeclared would delete at least one undeclared rule. Creates and updates need no confirm.",
  ),
});

/**
 * `@dougschaefer/azure-nsg` model — Network Security Group and
 * security-rule management, wrapping the `az network nsg` CLI. NSG-
 * level methods (list, get, sync, create, delete) cover the NSG
 * resource itself with its security-rule and default-security-rule
 * collections plus the NICs and subnets it's attached to. Rule
 * methods (listRules, getRule, createRule, updateRule, deleteRule)
 * operate on the individual security rules including priority,
 * direction, access (Allow/Deny), protocol, and source/destination
 * address-and-port matchers with both single-value and array forms.
 * NSG changes affect live east-west and north-south traffic
 * immediately — pair with change windows and validation against the
 * flow-log inventory.
 */
export const model = {
  type: "@dougschaefer/azure-nsg",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "createRule reads first: an existing same-named rule that matches is left alone and nothing is sent; one that differs (access, ports, prefixes, priority, description) is rewritten only with confirm: true, and the plan records its current state and the diff. A declared description of an empty string in applyRuleSet is treated as undeclared, so it no longer drifts on every run. " +
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live, and a delete of an NSG or rule that is already gone succeeds. " +
        "Instance names now include the resource group: nsg records are <resourceGroup>--<nsg>, rule records <resourceGroup>--<nsg>--<rule>, and applyRuleSet results <resourceGroup>--<nsg>--ruleset, so same-named NSGs in different resource groups no longer overwrite each other; readers of the old names must switch. " +
        "applyRuleSet's dry run also writes a plannedChange, treats a description change as drift (only when the declared rule has a description), and frees reused priorities before creating. " +
        "plannedChange targets now start with the resource group (<resourceGroup>/<name>), so dry runs against same-named objects in different groups keep separate plans. " +
        "create reads first: a matching NSG is left alone; differing declared tags are set in place with nsg update --set (needs confirm: true), and a different location is refused, because re-sending nsg create would reset its security rules. createRule changes an existing rule only with nsg rule update carrying the differing fields (needs confirm: true), never by re-sending the create. Declared tags are compared key by key; undeclared tags are ignored. globalArguments unchanged, so stored attributes carry over as-is.",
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
    nsg: {
      description: "Azure network security group",
      schema: NsgSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    rule: {
      description: "Individual security rule within an NSG",
      schema: SecurityRuleSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    ruleSetResult: {
      description:
        "Outcome of one rule-set convergence — the plan (create/update/unchanged/undeclared) and what was applied",
      schema: RuleSetResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all NSGs in a resource group (or all in the subscription if no resource group specified).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["network", "nsg", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        context.logger.info("Listing NSGs in {scope}", {
          scope: rg ?? "the subscription",
        });
        const nsgs =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} NSGs", { count: nsgs.length });

        const handles = [];
        for (const nsg of nsgs) {
          const handle = await context.writeResource(
            "nsg",
            nsgInstance(
              String(nsg.resourceGroup ?? rg ?? ""),
              String(nsg.name),
            ),
            nsg,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single NSG with all its rules.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        context.logger.info("Getting NSG {name}", { name: args.name });
        const nsg = await az(
          [
            "network",
            "nsg",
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
          "nsg",
          nsgInstance(rg, args.name),
          nsg,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of an NSG and its rules without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const nsg = await az(
          [
            "network",
            "nsg",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        context.logger.info("Synced NSG {name}", { name: args.name });
        const handle = await context.writeResource(
          "nsg",
          nsgInstance(rg, args.name),
          nsg,
        );
        return { dataHandles: [handle] };
      },
    },

    create: {
      description: "Create a network security group.",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "nsg",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
        ];

        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = [
          "network",
          "nsg",
          "show",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        // `nsg create` is a PUT carrying no rules: re-sending it over an
        // existing NSG would reset its security rules. Converge instead: a
        // matching NSG is left alone; differing declared tags are set with
        // `nsg update --set`; a different location is refused.
        return await convergeCreate(context, {
          method: "create",
          target: planTarget(rg, args.name),
          what: `NSG ${rg}/${args.name}`,
          args,
          subscriptionId: g.subscriptionId,
          read: () => az(show, g.subscriptionId, azOpts(context)),
          desired: {
            location: normRegion(args.location),
            tags: declaredTags(args.tags),
          },
          view: (cur) => ({
            location: normRegion(cur.location),
            tags: cur.tags ?? {},
          }),
          createArgs: cmdArgs,
          updateArgsFor: (diff) => {
            const bad = firstNonUpdatable(diff, ["tags."]);
            if (bad) return { refuse: `${bad} cannot change in place` };
            return [
              "network",
              "nsg",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
              ...tagSetArgs(diff),
            ];
          },
          childConfig: "its security rules and subnet/NIC associations",
          record: (nsg) =>
            context.writeResource("nsg", nsgInstance(rg, args.name), nsg),
        });
      },
    },

    delete: {
      description: "Delete a network security group.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "nsg.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "nsg",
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
        context.logger.info("Deleting NSG {name}", { name: args.name });
        if (!(await azDelete(cmdArgs, g.subscriptionId, context))) {
          context.logger.info(
            "NSG {name} was already absent; nothing to delete",
            {
              name: args.name,
            },
          );
          return { dataHandles: [] };
        }

        context.logger.info("Deleted NSG {name}", { name: args.name });
        return { dataHandles: [] };
      },
    },

    // --- Rule operations ---

    listRules: {
      description: "List all custom rules in an NSG.",
      arguments: ListRulesArgs,
      execute: async (
        args: z.infer<typeof ListRulesArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        context.logger.info("Listing rules in NSG {nsg}", {
          nsg: args.nsgName,
        });
        const rules = (await az(
          [
            "network",
            "nsg",
            "rule",
            "list",
            "--nsg-name",
            args.nsgName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} rules in NSG {nsg}", {
          count: rules.length,
          nsg: args.nsgName,
        });

        const handles = [];
        for (const rule of rules) {
          const handle = await context.writeResource(
            "rule",
            ruleInstance(rg, args.nsgName, String(rule.name)),
            rule,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getRule: {
      description: "Get a single NSG rule.",
      arguments: GetRuleArgs,
      execute: async (
        args: z.infer<typeof GetRuleArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        context.logger.info("Getting rule {rule} in NSG {nsg}", {
          rule: args.ruleName,
          nsg: args.nsgName,
        });
        const rule = await az(
          [
            "network",
            "nsg",
            "rule",
            "show",
            "--nsg-name",
            args.nsgName,
            "--name",
            args.ruleName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "rule",
          ruleInstance(rg, args.nsgName, args.ruleName),
          rule,
        );
        return { dataHandles: [handle] };
      },
    },

    createRule: {
      description: "Create a security rule in an NSG.",
      arguments: CreateRuleArgs,
      execute: async (
        args: z.infer<typeof CreateRuleArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "nsg",
          "rule",
          "create",
          "--nsg-name",
          args.nsgName,
          "--name",
          args.ruleName,
          "--priority",
          args.priority.toString(),
          "--direction",
          args.direction,
          "--access",
          args.access,
          "--protocol",
          args.protocol,
          "--resource-group",
          rg,
        ];

        if (args.sourceAddressPrefixes) {
          cmdArgs.push(
            "--source-address-prefixes",
            ...args.sourceAddressPrefixes,
          );
        }
        if (args.sourcePortRanges) {
          cmdArgs.push("--source-port-ranges", ...args.sourcePortRanges);
        }
        if (args.destinationAddressPrefixes) {
          cmdArgs.push(
            "--destination-address-prefixes",
            ...args.destinationAddressPrefixes,
          );
        }
        if (args.destinationPortRanges) {
          cmdArgs.push(
            "--destination-port-ranges",
            ...args.destinationPortRanges,
          );
        }
        if (args.description) {
          cmdArgs.push("--description", args.description);
        }

        // az network nsg rule create is a PUT: on an existing same-named rule
        // it silently rewrites it. Read first; compare what this call would
        // set, using az's own defaults for omitted ranges (source/destination
        // prefixes and source ports "*", destination ports "80").
        const show = [
          "network",
          "nsg",
          "rule",
          "show",
          "--nsg-name",
          args.nsgName,
          "--name",
          args.ruleName,
          "--resource-group",
          rg,
        ];
        return await convergeCreate(context, {
          method: "createRule",
          target: planTarget(rg, `${args.nsgName}--${args.ruleName}`),
          what: `NSG rule ${rg}/${args.nsgName}/${args.ruleName}`,
          args,
          subscriptionId: g.subscriptionId,
          read: () => az(show, g.subscriptionId, azOpts(context)),
          desired: {
            priority: args.priority,
            direction: args.direction,
            access: args.access,
            protocol: args.protocol,
            sourceAddressPrefixes: args.sourceAddressPrefixes ?? ["*"],
            sourcePortRanges: args.sourcePortRanges ?? ["*"],
            destinationAddressPrefixes: args.destinationAddressPrefixes ??
              ["*"],
            destinationPortRanges: args.destinationPortRanges ?? ["80"],
            description: args.description
              ? args.description.slice(0, 140)
              : undefined,
          },
          view: (cur) => ({
            priority: cur.priority,
            direction: cur.direction,
            access: cur.access,
            protocol: cur.protocol,
            sourceAddressPrefixes: normList(
              cur.sourceAddressPrefix,
              cur.sourceAddressPrefixes,
            ),
            sourcePortRanges: normList(
              cur.sourcePortRange,
              cur.sourcePortRanges,
            ),
            destinationAddressPrefixes: normList(
              cur.destinationAddressPrefix,
              cur.destinationAddressPrefixes,
            ),
            destinationPortRanges: normList(
              cur.destinationPortRange,
              cur.destinationPortRanges,
            ),
            description: cur.description,
          }),
          createArgs: cmdArgs,
          // A differing rule is changed with `nsg rule update`, carrying only
          // the differing fields; every field of a rule is updatable in place.
          updateArgsFor: (diff) => {
            const flags: Record<string, string> = {
              priority: "--priority",
              direction: "--direction",
              access: "--access",
              protocol: "--protocol",
              sourceAddressPrefixes: "--source-address-prefixes",
              sourcePortRanges: "--source-port-ranges",
              destinationAddressPrefixes: "--destination-address-prefixes",
              destinationPortRanges: "--destination-port-ranges",
              description: "--description",
            };
            const bad = firstNonUpdatable(diff, Object.keys(flags));
            if (bad) return { refuse: `${bad} cannot change in place` };
            return [
              "network",
              "nsg",
              "rule",
              "update",
              "--nsg-name",
              args.nsgName,
              "--name",
              args.ruleName,
              "--resource-group",
              rg,
              ...diff.flatMap((d) => {
                const v = d.desired;
                return [
                  flags[d.path],
                  ...(Array.isArray(v) ? v.map(String) : [String(v)]),
                ];
              }),
            ];
          },
          childConfig: "the rule",
          record: (rule) =>
            context.writeResource(
              "rule",
              ruleInstance(rg, args.nsgName, args.ruleName),
              rule,
            ),
        });
      },
    },

    updateRule: {
      description:
        "Update an existing security rule. Only specified fields are changed.",
      arguments: UpdateRuleArgs,
      execute: async (
        args: z.infer<typeof UpdateRuleArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "nsg",
          "rule",
          "update",
          "--nsg-name",
          args.nsgName,
          "--name",
          args.ruleName,
          "--resource-group",
          rg,
        ];

        if (args.priority !== undefined) {
          cmdArgs.push("--priority", args.priority.toString());
        }
        if (args.access) {
          cmdArgs.push("--access", args.access);
        }
        if (args.protocol) {
          cmdArgs.push("--protocol", args.protocol);
        }
        if (args.sourceAddressPrefixes) {
          cmdArgs.push(
            "--source-address-prefixes",
            ...args.sourceAddressPrefixes,
          );
        }
        if (args.sourcePortRanges) {
          cmdArgs.push("--source-port-ranges", ...args.sourcePortRanges);
        }
        if (args.destinationAddressPrefixes) {
          cmdArgs.push(
            "--destination-address-prefixes",
            ...args.destinationAddressPrefixes,
          );
        }
        if (args.destinationPortRanges) {
          cmdArgs.push(
            "--destination-port-ranges",
            ...args.destinationPortRanges,
          );
        }
        if (args.description) {
          cmdArgs.push("--description", args.description);
        }

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "updateRule",
            target: planTarget(rg, `${args.nsgName}--${args.ruleName}`),
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        const rule = await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info("Updated rule {rule} in NSG {nsg}", {
          rule: args.ruleName,
          nsg: args.nsgName,
        });

        const handle = await context.writeResource(
          "rule",
          ruleInstance(rg, args.nsgName, args.ruleName),
          rule,
        );
        return { dataHandles: [handle] };
      },
    },

    deleteRule: {
      description: "Delete a security rule from an NSG.",
      arguments: DeleteRuleArgs,
      execute: async (
        args: z.infer<typeof DeleteRuleArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "nsg.deleteRule");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "nsg",
          "rule",
          "delete",
          "--nsg-name",
          args.nsgName,
          "--name",
          args.ruleName,
          "--resource-group",
          rg,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteRule",
            target: planTarget(rg, `${args.nsgName}--${args.ruleName}`),
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        context.logger.info("Deleting rule {rule} from NSG {nsg}", {
          rule: args.ruleName,
          nsg: args.nsgName,
        });
        if (!(await azDelete(cmdArgs, g.subscriptionId, context))) {
          context.logger.info(
            "Rule {rule} was already absent from NSG {nsg}; nothing to delete",
            { rule: args.ruleName, nsg: args.nsgName },
          );
          return { dataHandles: [] };
        }

        context.logger.info("Deleted rule {rule} from NSG {nsg}", {
          rule: args.ruleName,
          nsg: args.nsgName,
        });

        return { dataHandles: [] };
      },
    },

    applyRuleSet: {
      description:
        "Converge an NSG onto a declared set of rules in ONE execution — creates what is missing, updates what differs (including the description), and reports what is present but undeclared. " +
        "A priority already held by another rule in the same direction is freed first: a declared rule moving off it is applied first, and an undeclared holder is deleted first when pruneUndeclared is on; otherwise the conflict is reported. " +
        "Plans first and only acts when dryRun is false; a dry run writes both the ruleSetResult and a plannedChange of the exact calls. When pruneUndeclared would delete rules, the live run also needs confirm true.",
      arguments: ApplyRuleSetArgs,
      execute: async (
        args: z.infer<typeof ApplyRuleSetArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        context.logger.info("Planning rule set for NSG {nsg}", {
          nsg: args.nsgName,
        });

        const existing = (await az(
          [
            "network",
            "nsg",
            "rule",
            "list",
            "--nsg-name",
            args.nsgName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        const byName = new Map<string, Record<string, unknown>>();
        for (const r of existing) {
          byName.set(String(r.name || "").toLowerCase(), r);
        }

        const toCreate: DeclaredRule[] = [];
        const toUpdate: DeclaredRule[] = [];
        const unchanged: string[] = [];
        const undeclared: Array<Record<string, unknown> & { name: string }> =
          [];
        const declaredNames = new Set(
          args.rules.map((r) => r.name.toLowerCase()),
        );

        for (const want of args.rules) {
          const have = byName.get(want.name.toLowerCase());
          if (!have) {
            toCreate.push(want);
          } else if (ruleDiffers(want, have)) {
            toUpdate.push(want);
          } else {
            unchanged.push(want.name);
          }
        }
        for (const r of existing) {
          const name = String(r.name || "");
          if (!declaredNames.has(name.toLowerCase())) {
            undeclared.push({
              name,
              priority: r.priority,
              direction: r.direction,
              access: r.access,
            });
          }
        }

        // Pruning deletes rules: refuse that live path before ANY write unless
        // confirm is also set. A run that would prune nothing is unaffected.
        if (args.pruneUndeclared && undeclared.length > 0) {
          requireConfirm(
            args,
            `nsg.applyRuleSet pruning ${undeclared.length} undeclared rule(s) from ${args.nsgName}`,
          );
        }

        const steps = orderRuleSetSteps(
          existing,
          toCreate,
          toUpdate,
          undeclared.map((u) => u.name),
          args.pruneUndeclared,
        );
        const priorityConflicts = steps.conflicts;

        context.logger.info(
          "{nsg}: {create} to create, {update} to update, {same} unchanged, {extra} undeclared{mode}",
          {
            nsg: args.nsgName,
            create: toCreate.length,
            update: toUpdate.length,
            same: unchanged.length,
            extra: undeclared.length,
            mode: args.dryRun ? " (DRY RUN — nothing applied)" : "",
          },
        );
        for (const c of priorityConflicts) {
          logWarning(
            context.logger,
            "{nsg}: rule {rule} cannot take {direction} priority {priority}, held by {heldBy}",
            { nsg: args.nsgName, ...c },
          );
        }

        const applied: string[] = [];
        const failed: Array<{ rule: string; error: string }> = [];
        const argvFor = (step: RuleSetStep): string[] =>
          step.verb === "delete"
            ? [
              "network",
              "nsg",
              "rule",
              "delete",
              "--nsg-name",
              args.nsgName,
              "--name",
              step.name,
              "--resource-group",
              rg,
            ]
            : ruleArgs(step.verb, args.nsgName, rg, step.rule!);

        if (!args.dryRun) {
          for (const step of steps.ordered) {
            try {
              await az(argvFor(step), g.subscriptionId, azOpts(context));
              const past = step.verb === "create"
                ? "created"
                : step.verb === "update"
                ? "updated"
                : "deleted";
              applied.push(`${past} ${step.name}`);
              context.logger.info("{verb} {rule} on {nsg}", {
                verb: past,
                rule: step.name,
                nsg: args.nsgName,
              });
            } catch (err) {
              failed.push({ rule: step.name, error: String(err) });
            }
          }
          for (const c of priorityConflicts) {
            failed.push({
              rule: c.rule,
              error:
                `${c.direction} priority ${c.priority} is held by ${c.heldBy}`,
            });
          }
        }

        const result = {
          nsgName: args.nsgName,
          resourceGroup: rg,
          dryRun: args.dryRun,
          pruneUndeclared: args.pruneUndeclared,
          toCreate: toCreate.map((r) => r.name),
          toUpdate: toUpdate.map((r) => r.name),
          unchanged,
          undeclared,
          priorityConflicts,
          applied,
          failed,
        };
        const handle = await context.writeResource(
          "ruleSetResult",
          ruleSetInstance(rg, args.nsgName),
          result,
        );

        if (args.dryRun) {
          const plan = await writePlannedChange(context, {
            method: "applyRuleSet",
            target: planTarget(rg, args.nsgName),
            destructive: steps.ordered.some((s) => s.verb === "delete"),
            calls: steps.ordered.map((s) =>
              azCall(argvFor(s), g.subscriptionId)
            ),
            note: priorityConflicts.length > 0
              ? `${priorityConflicts.length} declared rule(s) blocked by a priority conflict; see ruleSetResult.priorityConflicts`
              : undefined,
          });
          return { dataHandles: [handle, ...plan.dataHandles] };
        }

        // Written before raising, so a partially applied rule set is inspectable
        // rather than lost with the error.
        if (failed.length > 0) {
          logWarning(
            context.logger,
            "Rule set convergence failed for {count} rule(s) on {nsg}",
            { count: failed.length, nsg: args.nsgName },
          );
          throw new Error(
            `Rule set convergence failed for ${failed.length} rule(s) on ${args.nsgName}: ${
              failed.map((f) => f.rule).join(", ")
            }`,
          );
        }

        return { dataHandles: [handle] };
      },
    },
  },
};

/** One step of a rule-set convergence, in execution order. */
interface RuleSetStep {
  verb: "create" | "update" | "delete";
  name: string;
  rule?: DeclaredRule;
}

/** A declared rule that cannot take its priority because another rule holds it. */
interface PriorityConflict {
  rule: string;
  direction: string;
  priority: number;
  heldBy: string;
}

/**
 * Order the creates, updates and prune deletes of a rule-set convergence so a
 * reused priority never collides. Azure rejects a rule whose (direction,
 * priority) slot is held by another rule, so:
 *
 * - creates and updates run first (a declared Deny that does not exist yet is
 *   the point of the convergence, and applying it first means an interrupted
 *   run leaves the NSG more closed, never more open), but a step whose slot is
 *   held waits until the holder moves: a declared rule moving off the slot is
 *   applied before it;
 * - when the holder is undeclared and pruneUndeclared is on, the holder is
 *   deleted immediately before the step that needs its slot;
 * - a step still blocked (an undeclared holder with pruning off, or a cycle of
 *   declared rules swapping priorities) is not attempted and is returned as a
 *   conflict;
 * - the remaining prune deletes run last.
 */
function orderRuleSetSteps(
  existing: Array<Record<string, unknown>>,
  toCreate: DeclaredRule[],
  toUpdate: DeclaredRule[],
  undeclaredNames: string[],
  prune: boolean,
): { ordered: RuleSetStep[]; conflicts: PriorityConflict[] } {
  const slot = (direction: unknown, priority: unknown) =>
    `${String(direction).toLowerCase()}:${Number(priority)}`;
  // slot -> lower-cased name of the rule currently holding it
  const holder = new Map<string, string>();
  const displayName = new Map<string, string>();
  for (const r of existing) {
    const name = String(r.name || "");
    holder.set(slot(r.direction, r.priority), name.toLowerCase());
    displayName.set(name.toLowerCase(), name);
  }
  const undeclared = new Set(undeclaredNames.map((n) => n.toLowerCase()));
  const pruned = new Set<string>();
  const ordered: RuleSetStep[] = [];
  let pending: RuleSetStep[] = [
    ...toCreate.map((rule) => ({
      verb: "create" as const,
      name: rule.name,
      rule,
    })),
    ...toUpdate.map((rule) => ({
      verb: "update" as const,
      name: rule.name,
      rule,
    })),
  ];
  const release = (name: string) => {
    for (const [k, v] of holder) if (v === name) holder.delete(k);
  };

  let progressed = true;
  while (pending.length > 0 && progressed) {
    progressed = false;
    const still: RuleSetStep[] = [];
    for (const step of pending) {
      const me = step.name.toLowerCase();
      const want = slot(step.rule!.direction, step.rule!.priority);
      const held = holder.get(want);
      if (held && held !== me) {
        if (prune && undeclared.has(held) && !pruned.has(held)) {
          ordered.push({ verb: "delete", name: displayName.get(held) ?? held });
          pruned.add(held);
          release(held);
        } else {
          still.push(step);
          continue;
        }
      }
      ordered.push(step);
      release(me);
      holder.set(want, me);
      progressed = true;
    }
    pending = still;
  }

  const conflicts = pending.map((step) => {
    const held = holder.get(slot(step.rule!.direction, step.rule!.priority));
    return {
      rule: step.name,
      direction: step.rule!.direction,
      priority: step.rule!.priority,
      heldBy: displayName.get(held ?? "") ?? held ?? "",
    };
  });

  if (prune) {
    for (const name of undeclaredNames) {
      if (!pruned.has(name.toLowerCase())) {
        ordered.push({ verb: "delete", name });
      }
    }
  }
  return { ordered, conflicts };
}

/**
 * Run an `az ... delete`, treating an already-absent target as success.
 * Returns true when something was deleted, false when it was already gone.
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

/** Normalise Azure's single-or-list rule fields to a comparable sorted list. */
function normList(single: unknown, plural: unknown): string[] {
  if (Array.isArray(plural) && plural.length) {
    return plural.map((x) => String(x)).sort();
  }
  if (single !== undefined && single !== null && String(single) !== "") {
    return [String(single)];
  }
  return [];
}

/** One declared rule of an applyRuleSet call, after schema defaults. */
type DeclaredRule = z.infer<typeof ApplyRuleSetArgs>["rules"][number];

/**
 * Decide whether a live rule already matches its declaration. Azure returns
 * source and port fields as either a scalar or a list depending on how the rule
 * was written, and echoes protocol back with inconsistent casing (`TCP` for
 * rules created through the portal, `Tcp` through the CLI), so both sides are
 * normalised before comparing. Without that, every run would report drift on
 * rules that are in fact identical and rewrite them forever.
 */
function ruleDiffers(
  want: DeclaredRule,
  have: Record<string, unknown>,
): boolean {
  if (Number(have.priority) !== Number(want.priority)) return true;
  if (String(have.direction) !== want.direction) return true;
  if (String(have.access) !== want.access) return true;
  if (
    String(have.protocol).toLowerCase() !== String(want.protocol).toLowerCase()
  ) return true;
  // Compared as ruleArgs sends it: truncated to Azure's 140-character cap.
  // A declared rule with no description, or an empty one, sends no
  // --description, so the live description is left as it is and is not
  // compared (comparing it would be drift on every run that an update could
  // never clear).
  if (
    want.description !== undefined && want.description !== "" &&
    String(have.description ?? "") !==
      String(want.description).slice(0, 140)
  ) return true;

  const pairs: Array<[string[], string[]]> = [
    [
      normList(have.sourceAddressPrefix, have.sourceAddressPrefixes),
      [...want.sourceAddressPrefixes].sort(),
    ],
    [
      normList(have.destinationPortRange, have.destinationPortRanges),
      [...want.destinationPortRanges].sort(),
    ],
    [
      normList(have.destinationAddressPrefix, have.destinationAddressPrefixes),
      [...want.destinationAddressPrefixes].sort(),
    ],
    [
      normList(have.sourcePortRange, have.sourcePortRanges),
      [...want.sourcePortRanges].sort(),
    ],
  ];
  for (const [a, b] of pairs) {
    if (a.length !== b.length || a.some((x, i) => x !== b[i])) return true;
  }
  return false;
}

/** Build the `az network nsg rule create|update` argv for one declared rule. */
function ruleArgs(
  verb: string,
  nsgName: string,
  rg: string,
  want: DeclaredRule,
): string[] {
  const argv = [
    "network",
    "nsg",
    "rule",
    verb,
    "--nsg-name",
    nsgName,
    "--name",
    want.name,
    "--resource-group",
    rg,
    "--priority",
    String(want.priority),
    "--direction",
    want.direction,
    "--access",
    want.access,
    "--protocol",
    want.protocol,
    "--source-address-prefixes",
    ...want.sourceAddressPrefixes,
    "--source-port-ranges",
    ...want.sourcePortRanges,
    "--destination-address-prefixes",
    ...want.destinationAddressPrefixes,
    "--destination-port-ranges",
    ...want.destinationPortRanges,
  ];
  if (want.description) {
    // Azure caps rule descriptions at 140 characters and rejects the whole call
    // if that is exceeded, so truncate rather than fail a firewall change.
    argv.push("--description", String(want.description).slice(0, 140));
  }
  return argv;
}
