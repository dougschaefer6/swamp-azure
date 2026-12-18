import { z } from "npm:zod@4.3.6";
import {
  az,
  azCall,
  azOpts,
  type AzureCheckContext,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  ConfirmArg,
  DryRunArg,
  isAzNotFound,
  plannedChangeResource,
  requireConfirm,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";

// Raw Azure Policy record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
/** True when `s` parses as a JSON object (not null, not an array). */
function isJsonObject(s: string): boolean {
  try {
    const v = JSON.parse(s);
    return v !== null && typeof v === "object" && !Array.isArray(v);
  } catch {
    return false;
  }
}

const AssignmentSchema = z
  .object({
    id: z.string().optional(),
    name: z.string(),
    displayName: z.string().nullish(),
    scope: z.string().nullish(),
    policyDefinitionId: z.string().nullish(),
    enforcementMode: z.string().nullish(),
    description: z.string().nullish(),
  })
  .passthrough();

// Raw Azure Policy record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const DefinitionSchema = z
  .object({
    name: z.string(),
    displayName: z.string().nullish(),
    policyType: z.string().nullish(),
    mode: z.string().nullish(),
    description: z.string().nullish(),
  })
  .passthrough();

// Raw Azure Policy record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const SetDefinitionSchema = z
  .object({
    name: z.string(),
    displayName: z.string().nullish(),
    policyType: z.string().nullish(),
    description: z.string().nullish(),
  })
  .passthrough();

// Raw Azure Policy record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const ComplianceSummarySchema = z
  .object({
    results: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const ListAssignmentsArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group to scope the listing to"),
  scope: z.string().optional().describe("Explicit ARM scope id"),
});

const GetAssignmentArgs = z.object({
  name: z.string().describe("Assignment name"),
  scope: z.string().optional().describe("Explicit ARM scope id"),
});

const CreateAssignmentArgs = z.object({
  name: z.string().describe("Assignment name"),
  policy: z
    .string()
    .optional()
    .describe("Policy definition name or id"),
  policySetDefinition: z
    .string()
    .optional()
    .describe("Initiative (set definition) name or id"),
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group scope; omit to use the subscription"),
  scope: z.string().optional().describe("Explicit ARM scope id"),
  displayName: z.string().optional().describe("Friendly display name"),
  enforcementMode: z
    .enum(["Default", "DoNotEnforce"])
    .optional()
    .describe("Default enforces; DoNotEnforce audits without blocking"),
  params: z
    .string()
    .refine(isJsonObject, "params must be a JSON object")
    .optional()
    .describe(
      "Policy parameters as a JSON object string. A file path is refused: az reads a dict-typed value that names an existing file and can echo its contents in an error.",
    ),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Required (with dryRun false) when enforcementMode is DoNotEnforce: on an existing assignment that switches enforcement off. Not needed otherwise.",
  ),
});

/**
 * The one instance name for an assignment: its scope (resource group,
 * management group, or "subscription") plus its name, parsed from the ARM id.
 * Assignment names are unique only per scope, so a name alone can collide.
 */
function assignmentInstanceName(
  a: Record<string, unknown> | null | undefined,
  fallbackName: string,
): string {
  const id = String(a?.id ?? "");
  const scope = /\/resourceGroups\/([^/]+)/i.exec(id)?.[1] ??
    /\/managementGroups\/([^/]+)/i.exec(id)?.[1] ??
    "subscription";
  return sanitizeInstanceName(
    `${scope}--${(a?.name as string | undefined) ?? fallbackName}`,
  );
}

/**
 * The scope part of a plan target: the explicit scope id, else the resource
 * group, else "subscription". Assignment names are unique only per scope, so
 * same-named plans at different scopes must not share a target.
 */
function planScope(
  args: { scope?: string; resourceGroup?: string },
  g: { resourceGroup?: string },
): string {
  if (args.scope) return args.scope;
  const rg = args.resourceGroup || g.resourceGroup;
  return rg ? `resourceGroups/${rg}` : "subscription";
}

const DeleteAssignmentArgs = z.object({
  name: z.string().describe("Assignment name"),
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group scope of the assignment"),
  scope: z.string().optional().describe("Explicit ARM scope id"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListDefinitionsArgs = z.object({
  customOnly: z
    .boolean()
    .optional()
    .describe("Return only Custom policy definitions"),
});

const GetDefinitionArgs = z.object({
  name: z.string().describe("Policy definition name"),
});

const ListSetDefinitionsArgs = z.object({
  customOnly: z
    .boolean()
    .optional()
    .describe("Return only Custom initiatives"),
});

const SummarizeComplianceArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group to summarize; omit for the subscription"),
});

/**
 * `@dougschaefer/azure-policy` model — Azure Policy governance,
 * wrapping the `az policy` CLI. listAssignments and getAssignment
 * read policy and initiative assignments at the subscription or a
 * resource group; createAssignment and deleteAssignment manage the
 * assignment lifecycle. listDefinitions and listSetDefinitions
 * enumerate policy and initiative (policy set) definitions — both
 * accept a `customOnly` filter because the built-in catalog runs to
 * hundreds of entries — and getDefinition reads one by name.
 * summarizeCompliance rolls up the compliance state across an
 * assignment scope via Policy Insights. Assignment mutations change
 * governance enforcement — a new assignment in Deny mode can block
 * resource operations — so verify scope and definition first.
 */
export const model = {
  type: "@dougschaefer/azure-policy",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. createAssignment with enforcementMode DoNotEnforce now also needs confirm: true. " +
        "Assignment instances are keyed <scope>--<name> (resource group, management group or 'subscription'; was <name>), so same-named assignments at different scopes no longer overwrite each other. globalArguments unchanged, so stored attributes carry over as-is. " +
        "createAssignment and deleteAssignment plan targets now include the scope (<scope>/<name>), matching the scoped assignment records.",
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
        "No change to methods or resource data. Every az call now refuses an argument az would read as an @file reference (a value starting with '@', or with '@' right after its first '='); such a value used to make az read a local file into the request. createAssignment now accepts params only as a JSON object: az read a dict-typed value naming an existing file as that file.",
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
    assignment: {
      description: "Azure Policy assignment",
      schema: AssignmentSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    definition: {
      description: "Azure Policy definition",
      schema: DefinitionSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    setDefinition: {
      description: "Azure Policy initiative (set definition)",
      schema: SetDefinitionSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    complianceSummary: {
      description: "Policy compliance summary for a scope",
      schema: ComplianceSummarySchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    listAssignments: {
      description:
        "List policy assignments at the subscription or a resource group.",
      arguments: ListAssignmentsArgs,
      execute: async (
        args: z.infer<typeof ListAssignmentsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["policy", "assignment", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);
        if (args.scope) cmdArgs.push("--scope", args.scope);

        context.logger.info("Listing policy assignments in {scope}", {
          scope: args.scope ?? rg ?? "subscription",
        });
        const assignments =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} policy assignments", {
          count: assignments.length,
        });

        const handles = [];
        for (const a of assignments) {
          const handle = await context.writeResource(
            "assignment",
            assignmentInstanceName(a, a.name as string),
            a,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getAssignment: {
      description: "Get a single policy assignment by name.",
      arguments: GetAssignmentArgs,
      execute: async (
        args: z.infer<typeof GetAssignmentArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["policy", "assignment", "show", "--name", args.name];
        if (args.scope) cmdArgs.push("--scope", args.scope);

        context.logger.info("Getting policy assignment {name}", {
          name: args.name,
        });
        const assignment =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Record<
            string,
            unknown
          >;
        const handle = await context.writeResource(
          "assignment",
          assignmentInstanceName(assignment, args.name),
          assignment,
        );
        return { dataHandles: [handle] };
      },
    },

    createAssignment: {
      description:
        "Assign a policy or initiative at a scope (idempotent upsert by name). dryRun defaults true (plan only). enforcementMode DoNotEnforce turns enforcement off (on an existing assignment, immediately), so a live run with it also needs confirm: true.",
      arguments: CreateAssignmentArgs,
      execute: async (
        args: z.infer<typeof CreateAssignmentArgs>,
        context: AzureMethodContext,
      ) => {
        const reducesEnforcement = args.enforcementMode === "DoNotEnforce";
        if (reducesEnforcement) {
          requireConfirm(
            args,
            `createAssignment ${args.name} with DoNotEnforce`,
          );
        }
        const g = context.globalArgs;
        context.logger.info("createAssignment {name}", { name: args.name });
        if (!args.policy && !args.policySetDefinition) {
          throw new Error(
            "Provide either policy or policySetDefinition to assign",
          );
        }
        const cmdArgs = ["policy", "assignment", "create", "--name", args.name];
        if (args.policy) cmdArgs.push("--policy", args.policy);
        if (args.policySetDefinition) {
          cmdArgs.push("--policy-set-definition", args.policySetDefinition);
        }
        if (args.scope) {
          cmdArgs.push("--scope", args.scope);
        } else {
          const rg = args.resourceGroup || g.resourceGroup;
          if (rg) cmdArgs.push("--resource-group", rg);
        }
        if (args.displayName) cmdArgs.push("--display-name", args.displayName);
        if (args.enforcementMode) {
          cmdArgs.push("--enforcement-mode", args.enforcementMode);
        }
        if (args.params) cmdArgs.push("--params", args.params);

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "createAssignment",
            target: `${planScope(args, g)}/${args.name}`,
            destructive: reducesEnforcement,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        const assignment =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Record<
            string,
            unknown
          >;

        context.logger.info("Created policy assignment {name}", {
          name: args.name,
        });

        const handle = await context.writeResource(
          "assignment",
          assignmentInstanceName(assignment, args.name),
          assignment,
        );
        return { dataHandles: [handle] };
      },
    },

    deleteAssignment: {
      description:
        "Remove a policy assignment by name. dryRun defaults true; a live delete also needs confirm: true.",
      arguments: DeleteAssignmentArgs,
      execute: async (
        args: z.infer<typeof DeleteAssignmentArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "policy.deleteAssignment");
        const g = context.globalArgs;
        context.logger.info("deleteAssignment {name}", { name: args.name });
        const cmdArgs = ["policy", "assignment", "delete", "--name", args.name];
        if (args.scope) {
          cmdArgs.push("--scope", args.scope);
        } else {
          const rg = args.resourceGroup || g.resourceGroup;
          if (rg) cmdArgs.push("--resource-group", rg);
        }
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteAssignment",
            target: `${planScope(args, g)}/${args.name}`,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        try {
          await az(cmdArgs, g.subscriptionId, azOpts(context));
          context.logger.info("Deleted policy assignment {name}", {
            name: args.name,
          });
        } catch (err) {
          if (isAzNotFound(err)) {
            context.logger.info("Policy assignment {name} already absent", {
              name: args.name,
            });
          } else {
            throw err;
          }
        }
        return { dataHandles: [] };
      },
    },

    listDefinitions: {
      description:
        "List policy definitions. Use customOnly to skip the large built-in catalog.",
      arguments: ListDefinitionsArgs,
      execute: async (
        args: z.infer<typeof ListDefinitionsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        let definitions = (await az(
          ["policy", "definition", "list"],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        if (args.customOnly) {
          definitions = definitions.filter((d) => d.policyType === "Custom");
        }

        context.logger.info("Found {count} policy definitions", {
          count: definitions.length,
        });

        const handles = [];
        for (const d of definitions) {
          const handle = await context.writeResource(
            "definition",
            sanitizeInstanceName(d.name as string),
            d,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getDefinition: {
      description: "Get a single policy definition by name.",
      arguments: GetDefinitionArgs,
      execute: async (
        args: z.infer<typeof GetDefinitionArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const def = (await az(
          ["policy", "definition", "show", "--name", args.name],
          g.subscriptionId,
          azOpts(context),
        )) as Record<string, unknown>;
        const handle = await context.writeResource(
          "definition",
          sanitizeInstanceName(args.name),
          def,
        );
        return { dataHandles: [handle] };
      },
    },

    listSetDefinitions: {
      description:
        "List policy initiatives (set definitions). Use customOnly to skip built-ins.",
      arguments: ListSetDefinitionsArgs,
      execute: async (
        args: z.infer<typeof ListSetDefinitionsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        let sets = (await az(
          ["policy", "set-definition", "list"],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        if (args.customOnly) {
          sets = sets.filter((s) => s.policyType === "Custom");
        }

        context.logger.info("Found {count} policy initiatives", {
          count: sets.length,
        });

        const handles = [];
        for (const s of sets) {
          const handle = await context.writeResource(
            "setDefinition",
            sanitizeInstanceName(s.name as string),
            s,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    summarizeCompliance: {
      description:
        "Summarize policy compliance state across a scope via Policy Insights.",
      arguments: SummarizeComplianceArgs,
      execute: async (
        args: z.infer<typeof SummarizeComplianceArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["policy", "state", "summarize"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const result =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Record<
            string,
            unknown
          >;
        const summary =
          ((result?.value as Array<Record<string, unknown>>)?.[0]) ?? result;

        const handle = await context.writeResource(
          "complianceSummary",
          sanitizeInstanceName(rg ?? "subscription"),
          summary,
        );
        context.logger.info("Summarized compliance for {scope}", {
          scope: rg ?? "subscription",
        });
        return { dataHandles: [handle] };
      },
    },
  },

  checks: {
    "subscription-accessible": {
      description:
        "Verify the target subscription is reachable from the active az session before changing policy assignments.",
      labels: ["live"],
      appliesTo: ["createAssignment", "deleteAssignment"],
      execute: async (context: AzureCheckContext) => {
        const g = context.globalArgs;
        try {
          await az(["account", "show"], g.subscriptionId, azOpts(context));
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [
              `Subscription ${g.subscriptionId} is not accessible from the active az session: ${
                String(err)
              }`,
            ],
          };
        }
      },
    },
  },
};
