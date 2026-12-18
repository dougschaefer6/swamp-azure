import { z } from "npm:zod@4.3.6";
import {
  az,
  azOpts,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  sanitizeInstanceName,
} from "./_helpers.ts";

// Raw Static Web Apps record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const StaticWebAppSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string().optional(),
    resourceGroup: z.string().optional(),
    defaultHostname: z.string().optional(),
    repositoryUrl: z.string().nullish(),
    branch: z.string().nullish(),
    sku: z.record(z.string(), z.unknown()).optional(),
    tags: z.record(z.string(), z.string()).nullish(),
  })
  .passthrough();

// Raw Static Web Apps record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const EnvironmentSchema = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    hostname: z.string().optional(),
    buildId: z.string().nullish(),
    sourceBranch: z.string().nullish(),
    status: z.string().optional(),
  })
  .passthrough();

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("Static Web App name"),
  resourceGroup: z
    .string()
    .optional()
    .describe(
      "Resource group name. Optional — the CLI can resolve the app without it.",
    ),
});

const SyncArgs = z.object({
  name: z.string().describe("Static Web App name"),
  resourceGroup: z
    .string()
    .optional()
    .describe(
      "Resource group name. Optional — the CLI can resolve the app without it.",
    ),
});

const ListEnvironmentsArgs = z.object({
  name: z.string().describe("Static Web App name"),
  resourceGroup: z
    .string()
    .optional()
    .describe(
      "Resource group name. Optional — the CLI can resolve the app without it.",
    ),
});

/** The resource group segment of an ARM resource id, when there is one. */
function rgFromId(id: unknown): string | undefined {
  const m = /\/resourceGroups\/([^/]+)/i.exec(String(id ?? ""));
  return m ? m[1] : undefined;
}

/**
 * The one instance name for Static Web App: resource group plus name, because the
 * name is only unique within a resource group (a subscription-wide list
 * would otherwise overwrite same-named Static Web Apps from different groups).
 */
function siteInstanceName(resourceGroup: unknown, ...names: string[]): string {
  return sanitizeInstanceName(
    [String(resourceGroup ?? ""), ...names].join("--"),
  );
}

/**
 * `@dougschaefer/azure-staticwebapp` model — read-only inventory of
 * Azure Static Web Apps and their deployment environments, wrapping
 * the `az staticwebapp` CLI. list enumerates Static Web Apps across a
 * subscription or resource group; get and sync return or refresh one
 * site; listEnvironments enumerates a site's deployment environments
 * (production plus preview/staging slots). Creation is deliberately
 * excluded because real deployments are wired to a repo/CI — use the
 * portal, the SWA CLI, or IaC for that. App settings and deployment
 * tokens are secret material that never flows through model data;
 * secrets belong in swamp vaults.
 */
export const model = {
  type: "@dougschaefer/azure-staticwebapp",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "globalArguments unchanged. Instance names are now <resourceGroup>--<site> for sites and <resourceGroup>--<site>--<environment> for environments (lowercased), so same-named sites in different resource groups no longer overwrite each other; read existing data under the new names after the next list or get.",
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
    site: {
      description: "Azure Static Web App",
      schema: StaticWebAppSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    environment: {
      description: "Deployment environment of an Azure Static Web App",
      schema: EnvironmentSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    list: {
      description:
        "List Static Web Apps in a resource group (or subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["staticwebapp", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const sites =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} Static Web Apps", {
          count: sites.length,
        });

        const handles = [];
        for (const site of sites) {
          const handle = await context.writeResource(
            "site",
            siteInstanceName(
              site.resourceGroup ?? rgFromId(site.id),
              site.name as string,
            ),
            site,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single Static Web App.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("get: reading {target}", { target: args.name });
        const g = context.globalArgs;
        const cmdArgs = ["staticwebapp", "show", "--name", args.name];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const site = await az(cmdArgs, g.subscriptionId, azOpts(context));
        const handle = await context.writeResource(
          "site",
          siteInstanceName(
            (site as Record<string, unknown> | null)?.resourceGroup ??
              rgFromId((site as Record<string, unknown> | null)?.id) ?? rg,
            args.name,
          ),
          site,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a Static Web App without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["staticwebapp", "show", "--name", args.name];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const site = await az(cmdArgs, g.subscriptionId, azOpts(context));
        const handle = await context.writeResource(
          "site",
          siteInstanceName(
            (site as Record<string, unknown> | null)?.resourceGroup ??
              rgFromId((site as Record<string, unknown> | null)?.id) ?? rg,
            args.name,
          ),
          site,
        );
        context.logger.info("Synced Static Web App {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    listEnvironments: {
      description:
        "List the deployment environments of a Static Web App, including production.",
      arguments: ListEnvironmentsArgs,
      execute: async (
        args: z.infer<typeof ListEnvironmentsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = [
          "staticwebapp",
          "environment",
          "list",
          "--name",
          args.name,
        ];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const environments =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} environments on {site}", {
          count: environments.length,
          site: args.name,
        });

        const handles = [];
        for (const env of environments) {
          const envKey = (env.name ?? env.buildId ?? "default") as string;
          const handle = await context.writeResource(
            "environment",
            siteInstanceName(
              env.resourceGroup ?? rgFromId(env.id) ?? rg,
              args.name,
              envKey,
            ),
            env,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },
  },
};
