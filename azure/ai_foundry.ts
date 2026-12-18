import { z } from "npm:zod@4.3.6";
import {
  az,
  azCall,
  type AzOptions,
  azOpts,
  type AzureCheckContext,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  ConfirmArg,
  DryRunArg,
  isAzAlreadyExists,
  isAzNotFound,
  logWarning,
  plannedChangeResource,
  redactSecrets,
  requireConfirm,
  requireResourceGroup,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";

// Raw Azure AI Services record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const AccountSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    kind: z.string().optional(),
    location: z.string().optional(),
    resourceGroup: z.string().optional(),
    sku: z.record(z.string(), z.unknown()).optional(),
    properties: z.record(z.string(), z.unknown()).optional(),
    tags: z.record(z.string(), z.string()).nullish(),
  })
  .passthrough();

// Raw Azure AI Services record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const DeploymentSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    properties: z.record(z.string(), z.unknown()).optional(),
    sku: z.record(z.string(), z.unknown()).nullish(),
  })
  .passthrough();

// Raw Azure AI Services record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const ProjectSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string().optional(),
    properties: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

// Raw Azure AI Services record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const ConnectionSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    properties: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const CatalogSchema = z
  .object({
    location: z.string(),
    count: z.number(),
    models: z.array(z.record(z.string(), z.unknown())),
  });

const UsageSchema = z
  .object({
    location: z.string(),
    count: z.number(),
    usages: z.array(z.record(z.string(), z.unknown())),
  });

/** Summary of one project/connection list: count and whether paging was capped. */
const ListRunSchema = z.object({
  account: z.string(),
  resourceGroup: z.string(),
  kind: z.enum(["projects", "connections", "deployments"]),
  count: z.number(),
  truncated: z
    .boolean()
    .describe("True when nextLink paging stopped at the page cap"),
  complete: z
    .boolean()
    .optional()
    .describe(
      "deployments fan-out only: false when any account's listing failed",
    ),
  skipped: z
    .array(z.object({
      account: z.string(),
      resourceGroup: z.string(),
      error: z.string(),
    }))
    .optional()
    .describe("deployments fan-out only: accounts whose listing failed"),
  listedAt: z.string(),
});

/**
 * The one instance-name scheme for this model: resource group first, so a
 * subscription-wide list or fan-out never lets same-named accounts (or their
 * deployments) in different resource groups overwrite each other.
 */
function instanceName(rg: string, ...parts: string[]): string {
  return sanitizeInstanceName([rg, ...parts].join("--"));
}

/**
 * Microsoft.CognitiveServices ARM api-version for the project and connection
 * reads the CLI does not cover. 2026-11-01 is the current stable package in
 * azure-rest-api-specs; its Projects_List and AccountConnections_List
 * contracts (ProjectListResult, ConnectionPropertiesV2BasicResource
 * paginated result, nextLink paging) match 2025-06-01.
 */
const FOUNDRY_API_VERSION = "2026-11-01";
/** Safety cap on ARM nextLink pages for one list call. */
const MAX_ARM_PAGES = 50;

/**
 * GET an ARM list through `az rest`, following nextLink until exhausted or
 * until {@link MAX_ARM_PAGES} pages. `truncated` is true when the cap stopped
 * the walk with a nextLink still pending, so callers can say the list is
 * partial instead of presenting it as complete.
 */
async function armListAll(
  url: string,
  opts?: AzOptions,
): Promise<{ items: Array<Record<string, unknown>>; truncated: boolean }> {
  const items: Array<Record<string, unknown>> = [];
  let next: string | undefined = url;
  for (let page = 0; next && page < MAX_ARM_PAGES; page++) {
    const response = (await az(
      ["rest", "--method", "get", "--url", next],
      undefined,
      opts,
    )) as {
      value?: Array<Record<string, unknown>>;
      nextLink?: string | null;
    } | null;
    items.push(...(response?.value ?? []));
    next = response?.nextLink ?? undefined;
  }
  return { items, truncated: next !== undefined };
}

/** ARM path of one Cognitive Services account, with each segment encoded. */
function accountPath(
  subscriptionId: string,
  resourceGroup: string,
  accountName: string,
): string {
  return `https://management.azure.com/subscriptions/${
    encodeURIComponent(subscriptionId)
  }/resourceGroups/${
    encodeURIComponent(resourceGroup)
  }/providers/Microsoft.CognitiveServices/accounts/${
    encodeURIComponent(accountName)
  }`;
}

/**
 * True when an existing deployment already has the requested model, version,
 * format, SKU and (when given) capacity, so a create would change nothing.
 */
function deploymentMatches(
  existing: Record<string, unknown>,
  want: {
    modelName: string;
    modelVersion: string;
    modelFormat: string;
    skuName: string;
    capacity?: number;
  },
): boolean {
  const props = (existing.properties ?? {}) as Record<string, unknown>;
  const m = (props.model ?? {}) as Record<string, unknown>;
  const sku = (existing.sku ?? {}) as Record<string, unknown>;
  return m.name === want.modelName &&
    m.version === want.modelVersion &&
    m.format === want.modelFormat &&
    sku.name === want.skuName &&
    (want.capacity === undefined || sku.capacity === want.capacity);
}

const ListAccountsArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
  kind: z
    .string()
    .optional()
    .describe(
      "Filter to one account kind, e.g. AIServices (Foundry), OpenAI, Face, SpeechServices",
    ),
});

const GetAccountArgs = z.object({
  name: z.string().describe("Account name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncAccountArgs = z.object({
  name: z.string().describe("Account name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const ListDeploymentsArgs = z.object({
  accountName: z
    .string()
    .optional()
    .describe(
      "Account to list deployments for; omit to sweep all accounts in scope",
    ),
  resourceGroup: z
    .string()
    .optional()
    .describe(
      "Resource group (required when accountName is set; otherwise narrows the sweep)",
    ),
});

const CreateDeploymentArgs = z.object({
  accountName: z.string().describe("AI Services account name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  deploymentName: z.string().describe("Deployment name"),
  modelName: z.string().describe(
    "Model name as listModels reports it (the model catalogue changes; check listModels for what the account's region offers)",
  ),
  modelVersion: z
    .string()
    .describe("Model version string exactly as listModels reports it"),
  modelFormat: z
    .string()
    .default("OpenAI")
    .describe("Model format/publisher, e.g. OpenAI"),
  skuName: z
    .string()
    .default("Standard")
    .describe("Deployment SKU, e.g. Standard, GlobalStandard"),
  capacity: z
    .number()
    .optional()
    .describe("SKU capacity in thousands of TPM units"),
  dryRun: DryRunArg,
});

const DeleteDeploymentArgs = z.object({
  accountName: z.string().describe("AI Services account name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  deploymentName: z.string().describe("Deployment name to delete"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListProjectsArgs = z.object({
  accountName: z.string().describe("AI Services account name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const ListConnectionsArgs = z.object({
  accountName: z.string().describe("AI Services account name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const ListModelsArgs = z.object({
  location: z
    .string()
    .describe("Azure region to query, e.g. eastus2, centralus"),
});

const ListUsageArgs = z.object({
  location: z
    .string()
    .describe("Azure region to query, e.g. eastus2, centralus"),
});

/**
 * `@dougschaefer/azure-ai-foundry` model — Azure AI Foundry and the
 * Azure AI Services accounts it is built on, wrapping `az
 * cognitiveservices` plus the ARM REST child resources the CLI does
 * not expose yet. listAccounts enumerates AI Services / Cognitive
 * Services accounts of any kind (AIServices is a Foundry resource;
 * OpenAI, Face, SpeechServices, etc. are single-service accounts).
 * listDeployments is a fan-out: name one account or omit it to sweep
 * every account in scope in one run. createDeployment and
 * deleteDeployment manage model deployments (the unit that makes a
 * model callable — e.g. deploy a chat model at a capacity on a SKU) and are
 * idempotent. listProjects and listConnections read the Foundry
 * project and connection child resources over ARM. listModels and
 * listUsage capture the per-region model catalog and quota
 * consumption as single snapshot resources. Account keys are
 * deliberately never fetched — data-plane credentials belong in swamp
 * vaults (see `@dougschaefer/azure-face` for the data-plane pattern).
 */
export const model = {
  type: "@dougschaefer/azure-ai-foundry",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. " +
        "Instances are now keyed with the resource group first: account <rg>--<account>, deployment/project/connection <rg>--<account>--<child> (was <account> and <account>-<child>), so a subscription-wide list or fan-out never overwrites same-named objects in different groups. " +
        "listProjects/listConnections write a listRun record carrying truncated. createDeployment reads the existing deployment first and leaves an identical one untouched. " +
        "listConnections stores each connection with credential, key, token and connection-string fields redacted. A listDeployments fan-out (no accountName) records an account whose listing fails as skipped in a listRun record (kind deployments, complete false) and continues, instead of throwing after earlier writes. globalArguments unchanged, so stored attributes carry over as-is.",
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
    account: {
      description: "Azure AI Services / Cognitive Services account",
      schema: AccountSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deployment: {
      description: "Model deployment on an AI Services account",
      schema: DeploymentSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    project: {
      description: "Azure AI Foundry project (ARM child resource)",
      schema: ProjectSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    connection: {
      description: "Azure AI Foundry connection (ARM child resource)",
      schema: ConnectionSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    modelCatalog: {
      description: "Per-region snapshot of deployable models",
      schema: CatalogSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    usage: {
      description: "Per-region quota/usage snapshot",
      schema: UsageSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    listRun: {
      description:
        "Summary of one listProjects/listConnections run, including whether paging was capped",
      schema: ListRunSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    listAccounts: {
      description:
        "List AI Services / Cognitive Services accounts in the subscription or a resource group, optionally filtered by kind (e.g. AIServices, OpenAI, Face).",
      arguments: ListAccountsArgs,
      execute: async (
        args: z.infer<typeof ListAccountsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["cognitiveservices", "account", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        context.logger.info("Listing AI service accounts in {scope}", {
          scope: rg ?? "subscription",
        });
        let accounts =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;
        if (args.kind) {
          accounts = accounts.filter((a) => a.kind === args.kind);
        }

        context.logger.info("Found {count} AI service accounts", {
          count: accounts.length,
        });

        const handles = [];
        for (const a of accounts) {
          const handle = await context.writeResource(
            "account",
            instanceName(
              (a.resourceGroup as string | undefined) ?? rg ?? "unknown",
              a.name as string,
            ),
            a,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getAccount: {
      description: "Get a single AI Services account.",
      arguments: GetAccountArgs,
      execute: async (
        args: z.infer<typeof GetAccountArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const account = await az(
          [
            "cognitiveservices",
            "account",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        context.logger.info("Got AI service account {name}", {
          name: args.name,
        });
        const handle = await context.writeResource(
          "account",
          instanceName(rg, args.name),
          account,
        );
        return { dataHandles: [handle] };
      },
    },

    syncAccount: {
      description:
        "Refresh the stored state of an AI Services account without making changes.",
      arguments: SyncAccountArgs,
      execute: async (
        args: z.infer<typeof SyncAccountArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const account = await az(
          [
            "cognitiveservices",
            "account",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        context.logger.info("Synced AI service account {name}", {
          name: args.name,
        });
        const handle = await context.writeResource(
          "account",
          instanceName(rg, args.name),
          account,
        );
        return { dataHandles: [handle] };
      },
    },

    listDeployments: {
      description:
        "List model deployments. Name one account, or omit accountName to fan out across every AI Services account in the subscription/resource group in a single run.",
      arguments: ListDeploymentsArgs,
      execute: async (
        args: z.infer<typeof ListDeploymentsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const opts = azOpts(context);
        context.logger.info("Listing model deployments ({scope})", {
          scope: args.accountName ?? "all accounts in scope",
        });

        let targets: Array<{ name: string; resourceGroup: string }>;
        if (args.accountName) {
          const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
          targets = [{ name: args.accountName, resourceGroup: rg }];
        } else {
          const listArgs = ["cognitiveservices", "account", "list"];
          const rg = args.resourceGroup || g.resourceGroup;
          if (rg) listArgs.push("--resource-group", rg);
          const accounts =
            (await az(listArgs, g.subscriptionId, opts)) as Array<
              Record<string, unknown>
            >;
          targets = accounts.map((a) => ({
            name: a.name as string,
            resourceGroup: a.resourceGroup as string,
          }));
        }

        const fanOut = !args.accountName;
        const handles = [];
        const skipped: Array<
          { account: string; resourceGroup: string; error: string }
        > = [];
        let total = 0;
        for (const target of targets) {
          let deployments: Array<Record<string, unknown>>;
          try {
            deployments = (await az(
              [
                "cognitiveservices",
                "account",
                "deployment",
                "list",
                "--name",
                target.name,
                "--resource-group",
                target.resourceGroup,
              ],
              g.subscriptionId,
              opts,
            )) as Array<Record<string, unknown>>;
          } catch (err) {
            // One named account: its failure is the method's failure. In a
            // fan-out, record the account as skipped and keep going.
            if (!fanOut) throw err;
            const error = String(err instanceof Error ? err.message : err)
              .slice(0, 500);
            skipped.push({
              account: target.name,
              resourceGroup: target.resourceGroup,
              error,
            });
            logWarning(
              context.logger,
              "Deployments on {account} ({rg}) could not be listed; skipped: {error}",
              { account: target.name, rg: target.resourceGroup, error },
            );
            continue;
          }
          deployments = deployments ?? [];
          total += deployments.length;
          for (const d of deployments) {
            const handle = await context.writeResource(
              "deployment",
              instanceName(target.resourceGroup, target.name, d.name as string),
              d,
            );
            handles.push(handle);
          }
        }

        context.logger.info(
          "Found {count} model deployments across {accounts} accounts",
          { count: total, accounts: targets.length },
        );
        if (fanOut) {
          const scopeRg = args.resourceGroup || g.resourceGroup ||
            "subscription";
          handles.push(
            await context.writeResource(
              "listRun",
              instanceName(scopeRg, "all-accounts", "deployments"),
              {
                account: "all",
                resourceGroup: scopeRg,
                kind: "deployments",
                count: total,
                truncated: false,
                complete: skipped.length === 0,
                skipped,
                listedAt: new Date().toISOString(),
              },
            ),
          );
        }
        return { dataHandles: handles, complete: skipped.length === 0 };
      },
    },

    createDeployment: {
      description:
        "Deploy a model onto an AI Services account (any model and version listModels reports, on a Standard or GlobalStandard SKU). Reads the deployment first: an existing deployment that already matches model, version, format, SKU and capacity is returned untouched; one that differs is UPDATED in place to the requested settings (the create is an ARM PUT), and the log and plan say so. dryRun defaults true (plan only); pass dryRun false to apply.",
      arguments: CreateDeploymentArgs,
      execute: async (
        args: z.infer<typeof CreateDeploymentArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "cognitiveservices",
          "account",
          "deployment",
          "create",
          "--name",
          args.accountName,
          "--resource-group",
          rg,
          "--deployment-name",
          args.deploymentName,
          "--model-name",
          args.modelName,
          "--model-version",
          args.modelVersion,
          "--model-format",
          args.modelFormat,
          "--sku-name",
          args.skuName,
        ];
        if (args.capacity !== undefined) {
          cmdArgs.push("--sku-capacity", args.capacity.toString());
        }

        context.logger.info("createDeployment {deployment} on {account}", {
          deployment: args.deploymentName,
          account: args.accountName,
        });
        const opts = azOpts(context);
        const showArgs = [
          "cognitiveservices",
          "account",
          "deployment",
          "show",
          "--name",
          args.accountName,
          "--resource-group",
          rg,
          "--deployment-name",
          args.deploymentName,
        ];
        // The create is an ARM PUT: against an existing deployment it
        // changes it. Read first so an identical deployment is left alone
        // and a differing one is reported as an update, not a create.
        let existing: Record<string, unknown> | null = null;
        try {
          existing = (await az(showArgs, g.subscriptionId, opts)) as
            | Record<
              string,
              unknown
            >
            | null;
        } catch (err) {
          if (!isAzNotFound(err)) throw err;
        }
        const matches = existing !== null && deploymentMatches(existing, args);
        const target = instanceName(rg, args.accountName, args.deploymentName);

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "createDeployment",
            target,
            calls: matches ? [] : [azCall(cmdArgs, g.subscriptionId)],
            ...(existing ? { current: existing } : {}),
            note: matches
              ? "Deployment already matches the requested settings; nothing would be sent."
              : existing
              ? "Deployment exists with different settings; the PUT would UPDATE it in place."
              : "Deployment does not exist; the PUT would create it.",
          });
        }

        let deployment: Record<string, unknown>;
        if (matches && existing) {
          deployment = existing;
          context.logger.info(
            "Deployment {deployment} on {account} already matches; left unchanged",
            { deployment: args.deploymentName, account: args.accountName },
          );
        } else {
          try {
            deployment = (await az(cmdArgs, g.subscriptionId, opts)) as Record<
              string,
              unknown
            >;
          } catch (err) {
            if (!isAzAlreadyExists(err)) throw err;
            // A concurrent creator won the race: converge on what exists.
            deployment = (await az(showArgs, g.subscriptionId, opts)) as Record<
              string,
              unknown
            >;
          }
          context.logger.info(
            existing
              ? "UPDATED existing deployment {deployment} on {account} to {model} {version}"
              : "Deployed {model} {version} as {deployment} on {account}",
            {
              model: args.modelName,
              version: args.modelVersion,
              deployment: args.deploymentName,
              account: args.accountName,
            },
          );
        }

        const handle = await context.writeResource(
          "deployment",
          target,
          deployment,
        );
        return { dataHandles: [handle] };
      },
    },

    deleteDeployment: {
      description:
        "Delete a model deployment from an AI Services account. Idempotent — an already-absent deployment is not an error. dryRun defaults true; a live delete needs dryRun false AND confirm true.",
      arguments: DeleteDeploymentArgs,
      execute: async (
        args: z.infer<typeof DeleteDeploymentArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "ai_foundry.deleteDeployment");
        const g = context.globalArgs;
        context.logger.info("deleteDeployment {deployment} on {account}", {
          deployment: args.deploymentName,
          account: args.accountName,
        });
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "cognitiveservices",
          "account",
          "deployment",
          "delete",
          "--name",
          args.accountName,
          "--resource-group",
          rg,
          "--deployment-name",
          args.deploymentName,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteDeployment",
            target: instanceName(rg, args.accountName, args.deploymentName),
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        try {
          await az(cmdArgs, g.subscriptionId, azOpts(context));
          context.logger.info(
            "Deleted deployment {deployment} from {account}",
            { deployment: args.deploymentName, account: args.accountName },
          );
        } catch (err) {
          if (isAzNotFound(err)) {
            context.logger.info(
              "Deployment {deployment} already absent from {account}",
              { deployment: args.deploymentName, account: args.accountName },
            );
          } else {
            throw err;
          }
        }
        return { dataHandles: [] };
      },
    },

    listProjects: {
      description:
        "List Azure AI Foundry projects on an account (ARM child resource — only AIServices-kind accounts host projects).",
      arguments: ListProjectsArgs,
      execute: async (
        args: z.infer<typeof ListProjectsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const url = `${
          accountPath(g.subscriptionId, rg, args.accountName)
        }/projects?api-version=${FOUNDRY_API_VERSION}`;
        const { items: projects, truncated } = await armListAll(
          url,
          azOpts(context),
        );
        if (truncated) {
          logWarning(
            context.logger,
            "projects list on {account} TRUNCATED at {pages} pages; results are partial",
            { account: args.accountName, pages: MAX_ARM_PAGES },
          );
        }

        context.logger.info("Found {count} Foundry projects on {account}", {
          count: projects.length,
          account: args.accountName,
        });

        const handles = [];
        for (const p of projects) {
          const handle = await context.writeResource(
            "project",
            instanceName(rg, args.accountName, p.name as string),
            p,
          );
          handles.push(handle);
        }
        handles.push(
          await context.writeResource(
            "listRun",
            instanceName(rg, args.accountName, "projects"),
            {
              account: args.accountName,
              resourceGroup: rg,
              kind: "projects",
              count: projects.length,
              truncated,
              listedAt: new Date().toISOString(),
            },
          ),
        );
        return { dataHandles: handles, truncated };
      },
    },

    listConnections: {
      description:
        "List Azure AI Foundry connections on an account (ARM child resource). Connection secrets are never fetched — ARM returns metadata only.",
      arguments: ListConnectionsArgs,
      execute: async (
        args: z.infer<typeof ListConnectionsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const url = `${
          accountPath(g.subscriptionId, rg, args.accountName)
        }/connections?api-version=${FOUNDRY_API_VERSION}`;
        const { items: connections, truncated } = await armListAll(
          url,
          azOpts(context),
        );
        if (truncated) {
          logWarning(
            context.logger,
            "connections list on {account} TRUNCATED at {pages} pages; results are partial",
            { account: args.accountName, pages: MAX_ARM_PAGES },
          );
        }

        context.logger.info("Found {count} connections on {account}", {
          count: connections.length,
          account: args.accountName,
        });

        const handles = [];
        for (const c of connections) {
          // Connection records can carry credentials (keys, tokens,
          // connection strings): redact before storing.
          const handle = await context.writeResource(
            "connection",
            instanceName(rg, args.accountName, c.name as string),
            redactSecrets(c),
          );
          handles.push(handle);
        }
        handles.push(
          await context.writeResource(
            "listRun",
            instanceName(rg, args.accountName, "connections"),
            {
              account: args.accountName,
              resourceGroup: rg,
              kind: "connections",
              count: connections.length,
              truncated,
              listedAt: new Date().toISOString(),
            },
          ),
        );
        return { dataHandles: handles, truncated };
      },
    },

    listModels: {
      description:
        "Snapshot the deployable model catalog for a region (name, version, format, SKUs, capacities) as one modelCatalog resource.",
      arguments: ListModelsArgs,
      execute: async (
        args: z.infer<typeof ListModelsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const models = (await az(
          ["cognitiveservices", "model", "list", "--location", args.location],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} deployable models in {location}", {
          count: models.length,
          location: args.location,
        });

        const handle = await context.writeResource(
          "modelCatalog",
          sanitizeInstanceName(args.location),
          { location: args.location, count: models.length, models },
        );
        return { dataHandles: [handle] };
      },
    },

    listUsage: {
      description:
        "Snapshot AI Services quota usage for a region (current value vs. limit per model/SKU) as one usage resource.",
      arguments: ListUsageArgs,
      execute: async (
        args: z.infer<typeof ListUsageArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const usages = (await az(
          ["cognitiveservices", "usage", "list", "--location", args.location],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} usage entries in {location}", {
          count: usages.length,
          location: args.location,
        });

        const handle = await context.writeResource(
          "usage",
          sanitizeInstanceName(args.location),
          { location: args.location, count: usages.length, usages },
        );
        return { dataHandles: [handle] };
      },
    },
  },

  checks: {
    "subscription-accessible": {
      description:
        "Verify the target subscription is reachable from the active az session before changing model deployments.",
      labels: ["live"],
      appliesTo: ["createDeployment", "deleteDeployment"],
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
