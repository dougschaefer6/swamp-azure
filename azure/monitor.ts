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
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";

// Raw Azure Monitor metric alert record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const MetricAlertSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string().optional(),
    resourceGroup: z.string().optional(),
    description: z.string().optional(),
    severity: z.number().optional(),
    enabled: z.boolean().optional(),
    scopes: z.array(z.string()).optional(),
    criteria: z.record(z.string(), z.unknown()).optional(),
    actions: z.array(z.record(z.string(), z.unknown())).optional(),
    evaluationFrequency: z.string().optional(),
    windowSize: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

// Raw Azure Monitor activity log alert record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const ActivityLogAlertSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string().optional(),
    resourceGroup: z.string().optional(),
    description: z.string().optional(),
    enabled: z.boolean().optional(),
    scopes: z.array(z.string()).optional(),
    condition: z.record(z.string(), z.unknown()).optional(),
    actions: z.record(z.string(), z.unknown()).optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

// Raw Azure Monitor diagnostic setting record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const DiagnosticSettingSchema = z
  .object({
    id: z.string().optional(),
    name: z.string(),
    logs: z.array(z.record(z.string(), z.unknown())).optional(),
    metrics: z.array(z.record(z.string(), z.unknown())).optional(),
    workspaceId: z.string().optional().nullable(),
    storageAccountId: z.string().optional().nullable(),
    eventHubAuthorizationRuleId: z.string().optional().nullable(),
    eventHubName: z.string().optional().nullable(),
  })
  .passthrough();

// Raw Azure Monitor action group record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const ActionGroupSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string().optional(),
    resourceGroup: z.string().optional(),
    groupShortName: z.string().optional(),
    enabled: z.boolean().optional(),
    emailReceivers: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    smsReceivers: z.array(z.record(z.string(), z.unknown())).optional(),
    webhookReceivers: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

/**
 * The single instance name of a diagnostic setting (and of its plannedChange
 * target): the target resource's group and name plus the setting name, so
 * same-named settings on different resources never overwrite each other.
 */
/**
 * The single instance name of an alert or action group record:
 * `<resourceGroup>--<name>`, with the group taken from the record or its id,
 * so same-named rules in different resource groups never overwrite each other.
 */
export function monitorInstanceName(record: Record<string, unknown>): string {
  const id = typeof record.id === "string" ? record.id : "";
  const parts = id.split("/");
  const i = parts.findIndex((p) => p.toLowerCase() === "resourcegroups");
  const rg = typeof record.resourceGroup === "string" && record.resourceGroup
    ? record.resourceGroup
    : i >= 0
    ? parts[i + 1]
    : "";
  return sanitizeInstanceName(
    [rg, String(record.name)].filter(Boolean).join("--"),
  );
}

export function diagnosticSettingRef(
  resourceId: string,
  settingName: string,
): string {
  const parts = resourceId.split("/").filter(Boolean);
  const rgIndex = parts.findIndex((p) => p.toLowerCase() === "resourcegroups");
  const rg = rgIndex >= 0 ? parts[rgIndex + 1] : "";
  const resource = parts[parts.length - 1] ?? "";
  return [rg, resource, settingName].filter(Boolean).join("--");
}

const ListMetricAlertsArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const ListActivityLogAlertsArgs = z.object({});

const ListActionGroupsArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetDiagnosticSettingsArgs = z.object({
  resourceId: z
    .string()
    .describe("Full Azure resource ID to query diagnostic settings for"),
});

const SetDiagnosticSettingArgs = z.object({
  resourceId: z
    .string()
    .describe("Full Azure resource ID to enable diagnostics on"),
  workspaceId: z
    .string()
    .describe("Full resource ID of the target Log Analytics workspace"),
  name: z
    .string()
    .default("diag-to-law")
    .describe("Diagnostic setting name"),
  logCategories: z
    .array(z.string().min(1))
    .min(1)
    .describe(
      "Log categories to enable. Use `az monitor diagnostic-settings categories list` to see what a resource type supports.",
    ),
  includeMetrics: z
    .boolean()
    .default(false)
    .describe("Also ship AllMetrics to the workspace"),
  resourceSpecific: z
    .boolean()
    .default(true)
    .describe(
      "Use resource-specific (Dedicated) tables instead of AzureDiagnostics",
    ),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Needed (with dryRun false) only when a setting of this name already exists, because converging it replaces that setting in place (one create/update PUT; nothing is deleted first). A new setting needs no confirm.",
  ),
});

/**
 * `@dougschaefer/azure-monitor` model — read-side surface over Azure
 * Monitor alerts, diagnostics, and action groups, wrapping the `az
 * monitor` CLI. listMetricAlerts and listActivityLogAlerts enumerate
 * the two alert object kinds with scopes, criteria, evaluation
 * frequency, and attached action groups; listActionGroups enumerates
 * action groups. getDiagnosticSettings reads a resource's diagnostic
 * settings, and setDiagnosticSetting creates or converges one (dry run
 * by default; replacing an existing setting needs confirm). The model
 * does not create or delete alerts or action groups. Useful as the inventory backbone for compliance and
 * alert-coverage reports against subscriptions with sprawl.
 */
export const model = {
  type: "@dougschaefer/azure-monitor",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. setDiagnosticSetting now overwrites an existing setting with a single create/update PUT instead of delete-then-create. " +
        "diagnosticSetting records and setDiagnosticSetting plans are now named <resourceGroup>--<resource>--<setting> (were <setting>), so same-named settings on different resources no longer overwrite each other. " +
        "metricAlert, activityLogAlert and actionGroup records are now named <resourceGroup>--<name> (were <name>). globalArguments unchanged, so stored attributes carry over as-is.",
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
    metricAlert: {
      description: "Azure Monitor metric alert rule",
      schema: MetricAlertSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    activityLogAlert: {
      description: "Azure Monitor activity log alert",
      schema: ActivityLogAlertSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    diagnosticSetting: {
      description: "Diagnostic setting on an Azure resource",
      schema: DiagnosticSettingSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    actionGroup: {
      description: "Azure Monitor action group",
      schema: ActionGroupSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    listMetricAlerts: {
      description:
        "List all metric alert rules in a resource group (or subscription).",
      arguments: ListMetricAlertsArgs,
      execute: async (
        args: z.infer<typeof ListMetricAlertsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["monitor", "metrics", "alert", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const alerts =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} metric alerts", {
          count: alerts.length,
        });

        const handles = [];
        for (const alert of alerts) {
          const handle = await context.writeResource(
            "metricAlert",
            monitorInstanceName(alert),
            alert,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    listActivityLogAlerts: {
      description: "List all activity log alerts in the subscription.",
      arguments: ListActivityLogAlertsArgs,
      execute: async (
        _args: z.infer<typeof ListActivityLogAlertsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const alerts = (await az(
          ["monitor", "activity-log", "alert", "list"],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} activity log alerts", {
          count: alerts.length,
        });

        const handles = [];
        for (const alert of alerts) {
          const handle = await context.writeResource(
            "activityLogAlert",
            monitorInstanceName(alert),
            alert,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    listActionGroups: {
      description:
        "List all action groups in a resource group (or subscription).",
      arguments: ListActionGroupsArgs,
      execute: async (
        args: z.infer<typeof ListActionGroupsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["monitor", "action-group", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const groups =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} action groups", {
          count: groups.length,
        });

        const handles = [];
        for (const group of groups) {
          const handle = await context.writeResource(
            "actionGroup",
            monitorInstanceName(group),
            group,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getDiagnosticSettings: {
      description: "List diagnostic settings for a specific Azure resource.",
      arguments: GetDiagnosticSettingsArgs,
      execute: async (
        args: z.infer<typeof GetDiagnosticSettingsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const settings = (await az(
          [
            "monitor",
            "diagnostic-settings",
            "list",
            "--resource",
            args.resourceId,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as
          | { value?: Array<Record<string, unknown>> }
          | Array<Record<string, unknown>>;

        const settingsList = Array.isArray(settings)
          ? settings
          : settings.value || [];

        context.logger.info(
          "Found {count} diagnostic settings on {resource}",
          { count: settingsList.length, resource: args.resourceId },
        );

        const handles = [];
        for (const setting of settingsList) {
          const handle = await context.writeResource(
            "diagnosticSetting",
            sanitizeInstanceName(
              diagnosticSettingRef(args.resourceId, setting.name as string),
            ),
            setting,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    setDiagnosticSetting: {
      description:
        "Create or converge a diagnostic setting that ships a resource's logs to a Log Analytics workspace. Idempotent — an existing setting of the same name is replaced so the declared categories are exactly what ends up configured. " +
        "Prefer resourceSpecific (the default), which lands rows in per-category tables such as AZFWNetworkRule rather than the legacy catch-all AzureDiagnostics table; it ingests cheaper and queries far more cleanly. " +
        "A resource with no diagnostic setting emits nothing at all — platform metrics still exist, but there is no record of what traffic or requests it actually handled. dryRun defaults true: it reads the existing settings and plans, sending nothing. Replacing an existing setting overwrites it in place with one create/update PUT (no delete), turning off any category not declared, so that live path also needs confirm true.",
      arguments: SetDiagnosticSettingArgs,
      execute: async (
        args: z.infer<typeof SetDiagnosticSettingArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;

        const existing = (await az(
          [
            "monitor",
            "diagnostic-settings",
            "list",
            "--resource",
            args.resourceId,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as
          | { value?: Array<Record<string, unknown>> }
          | Array<
            Record<string, unknown>
          >;
        const existingList = Array.isArray(existing)
          ? existing
          : existing.value || [];

        const replacing = existingList.some((s) => s.name === args.name);
        if (replacing) {
          requireConfirm(
            args,
            `monitor.setDiagnosticSetting replacing existing setting ${args.name}`,
          );
        }
        const logs = args.logCategories.map((category: string) => ({
          category,
          enabled: true,
        }));

        const cmd = [
          "monitor",
          "diagnostic-settings",
          "create",
          "--name",
          args.name,
          "--resource",
          args.resourceId,
          "--workspace",
          args.workspaceId,
          "--logs",
          JSON.stringify(logs),
        ];
        if (args.includeMetrics) {
          cmd.push(
            "--metrics",
            JSON.stringify([{ category: "AllMetrics", enabled: true }]),
          );
        }
        if (args.resourceSpecific) {
          cmd.push("--export-to-resource-specific", "true");
        }

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "setDiagnosticSetting",
            target: diagnosticSettingRef(args.resourceId, args.name),
            destructive: replacing,
            calls: [azCall(cmd, g.subscriptionId)],
            current: replacing
              ? existingList.find((s) => s.name === args.name)
              : undefined,
            note: replacing
              ? "An existing setting of this name would be overwritten in place (create is a PUT: categories not declared are turned off); a live run needs dryRun false and confirm true"
              : undefined,
          });
        }

        if (replacing) {
          // diagnostic-settings create is an ARM PUT: it overwrites the
          // existing setting in one call, so there is never a window with no
          // setting (a delete-then-create would leave none if create failed).
          context.logger.info(
            "Overwriting existing diagnostic setting {name} in place so the declared categories are authoritative",
            { name: args.name },
          );
        }

        const created =
          (await az(cmd, g.subscriptionId, azOpts(context))) as Record<
            string,
            unknown
          >;

        context.logger.info(
          "Diagnostic setting {name} now ships {count} log category/categories from {resource} to {workspace}",
          {
            name: args.name,
            count: logs.length,
            resource: args.resourceId.split("/").pop(),
            workspace: args.workspaceId.split("/").pop(),
          },
        );
        for (const l of logs) {
          context.logger.info("  [on] {category}", { category: l.category });
        }

        const handle = await context.writeResource(
          "diagnosticSetting",
          sanitizeInstanceName(
            diagnosticSettingRef(args.resourceId, args.name),
          ),
          created,
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
