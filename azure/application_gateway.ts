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

// Raw application gateway record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const AppGatewaySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    sku: z.record(z.string(), z.unknown()).optional(),
    frontendIpConfigurations: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    frontendPorts: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    backendAddressPools: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    backendHttpSettingsCollection: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    httpListeners: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    requestRoutingRules: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    webApplicationFirewallConfiguration: z
      .record(z.string(), z.unknown())
      .optional()
      .nullable(),
    sslCertificates: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    operationalState: z.string().optional(),
    provisioningState: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("Application gateway name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Application gateway name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const DeleteArgs = z.object({
  name: z.string().describe("Application gateway name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * `@dougschaefer/azure-application-gateway` model — inventory and
 * teardown surface for Azure Application Gateway resources, wrapping
 * the `az network application-gateway` CLI. list enumerates app
 * gateways across a subscription or resource group, materializing
 * SKU, frontend/backend pool, listener, routing-rule, and WAF
 * configuration. get returns a single gateway. sync refreshes the
 * stored attributes for drift detection. delete tears one down. Full
 * greenfield provisioning of an Application Gateway with backend
 * pools, listeners, and SSL bindings is still better suited to
 * Bicep or Terraform — this model focuses on inventory, drift
 * detection, and decommission automation.
 */
export const model = {
  type: "@dougschaefer/azure-application-gateway",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. Live deletes are idempotent: a missing target is recorded as alreadyAbsent in a deletion record. Instance names are now <resourceGroup>--<name> (child records <resourceGroup>--<parent>--<child>), so same-named resources in different resource groups no longer overwrite each other; records under the old name-only instance names stop being refreshed. globalArguments unchanged, so stored attributes carry over as-is.",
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
    appGateway: {
      description: "Azure Application Gateway (L7 load balancer)",
      schema: AppGatewaySchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deletion: deletionResource,
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all application gateways in a resource group (or subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "application_gateway.list",
        });
        const g = context.globalArgs;
        const cmdArgs = ["network", "application-gateway", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const gateways =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} application gateways", {
          count: gateways.length,
        });

        const handles = [];
        for (const gw of gateways) {
          const handle = await context.writeResource(
            "appGateway",
            rgScopedName(resourceGroupOf(gw, rg), gw.name as string),
            gw,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single application gateway.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "application_gateway.get",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const gw = await az(
          [
            "network",
            "application-gateway",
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
          "appGateway",
          rgScopedName(rg, args.name),
          gw,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of an application gateway without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "application_gateway.sync",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const gw = await az(
          [
            "network",
            "application-gateway",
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
          "appGateway",
          rgScopedName(rg, args.name),
          gw,
        );
        context.logger.info("Synced application gateway {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    delete: {
      description:
        "Delete an application gateway. dryRun defaults true (plan only); a live delete also needs confirm: true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "application_gateway.delete",
        });
        requireConfirm(args, "application_gateway.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "application-gateway",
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
          resourceType: "application gateway",
          target: args.name,
          resourceGroup: rg,
          instanceName: rgScopedName(rg, args.name),
          run: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
        });
      },
    },
  },
};
