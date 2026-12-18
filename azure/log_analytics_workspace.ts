import { z } from "npm:zod@4.3.6";
import {
  az,
  azOpts,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  requireResourceGroup,
  sanitizeInstanceName,
} from "./_helpers.ts";

// Raw Log Analytics record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const LogAnalyticsWorkspaceSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    customerId: z.string().optional(),
    provisioningState: z.string().optional(),
    retentionInDays: z.number().optional(),
    sku: z.record(z.string(), z.unknown())
      .optional(),
    workspaceCapping: z.record(z.string(), z.unknown())
      .optional(),
    tags: z.record(z.string(), z.string()).optional().nullable(),
  })
  .passthrough();

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("Workspace name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Workspace name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

/**
 * The one instance name for Log Analytics workspace: resource group plus name, because the
 * name is only unique within a resource group (a subscription-wide list
 * would otherwise overwrite same-named Log Analytics workspaces from different groups).
 */
function workspaceInstanceName(
  resourceGroup: unknown,
  ...names: string[]
): string {
  return sanitizeInstanceName(
    [String(resourceGroup ?? ""), ...names].join("--"),
  );
}

/**
 * `@dougschaefer/azure-log-analytics-workspace` model — read-only view
 * of Azure Monitor Log Analytics workspaces, wrapping the `az monitor
 * log-analytics workspace` CLI. list enumerates workspaces across a
 * resource group (or the whole subscription) and get/sync return or
 * refresh one workspace. Each workspace carries its Log Analytics
 * customer/workspace id (`customerId`), pricing SKU (`sku.name` — e.g.
 * PerGB2018, CapacityReservation), data retention window
 * (`retentionInDays`), provisioning state, and daily ingestion quota
 * (`workspaceCapping.dailyQuotaGb`, where `-1` means uncapped). This
 * model is deliberately read-only — workspace creation, retention/quota
 * changes, and data-source or table management are out of scope.
 */
export const model = {
  type: "@dougschaefer/azure-log-analytics-workspace",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "globalArguments unchanged. Instance names are now <resourceGroup>--<workspace> (lowercased) for list, get and sync, so same-named workspaces in different resource groups no longer overwrite each other; read existing data under the new names after the next list or get.",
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
    workspace: {
      description: "Azure Monitor Log Analytics workspace",
      schema: LogAnalyticsWorkspaceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    list: {
      description:
        "List all Log Analytics workspaces in a resource group (or all in the subscription if no resource group specified).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["monitor", "log-analytics", "workspace", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const workspaces =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} Log Analytics workspaces", {
          count: workspaces.length,
        });

        const handles = [];
        for (const ws of workspaces) {
          const handle = await context.writeResource(
            "workspace",
            workspaceInstanceName(ws.resourceGroup, ws.name as string),
            ws,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single Log Analytics workspace by name.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("get: reading {target}", { target: args.name });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const ws = await az(
          [
            "monitor",
            "log-analytics",
            "workspace",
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
          "workspace",
          workspaceInstanceName(rg, args.name),
          ws,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a Log Analytics workspace without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const ws = await az(
          [
            "monitor",
            "log-analytics",
            "workspace",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        context.logger.info("Synced Log Analytics workspace {name}", {
          name: args.name,
        });
        const handle = await context.writeResource(
          "workspace",
          workspaceInstanceName(rg, args.name),
          ws,
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
