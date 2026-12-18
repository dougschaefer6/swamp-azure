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
import {
  convergeCreate,
  declaredTags,
  firstNonUpdatable,
  tagSetArgs,
} from "./_converge_create.ts";
import { normLocation } from "./_resource_view.ts";

/** A raw ARM record read back from `az ... show`. */
type Rec = Record<string, unknown>;

// Raw private endpoint record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const PrivateEndpointSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    privateLinkServiceConnections: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    manualPrivateLinkServiceConnections: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    subnet: z.record(z.string(), z.unknown()).optional().nullable(),
    customDnsConfigs: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    networkInterfaces: z.array(z.record(z.string(), z.unknown())).optional(),
    provisioningState: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

// Raw private DNS zone record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const PrivateDnsZoneSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    resourceGroup: z.string(),
    numberOfRecordSets: z.number().optional(),
    numberOfVirtualNetworkLinks: z.number().optional(),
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
  name: z.string().describe("Private endpoint name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Private endpoint name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("Private endpoint name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region"),
  vnetName: z.string().describe("VNet containing the subnet"),
  subnetName: z.string().describe("Subnet for the private endpoint NIC"),
  privateLinkResourceId: z
    .string()
    .describe(
      "Resource ID of the target service (SQL server, storage account, Key Vault, etc.)",
    ),
  groupIds: z
    .array(z.string())
    .describe(
      "Sub-resource group IDs, e.g. ['sqlServer'], ['blob'], ['vault']",
    ),
  connectionName: z
    .string()
    .optional()
    .describe("Private link service connection name"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Needed for a live run only when a resource of this name already exists and differs from the declared settings (the differing fields are sent as a targeted update; a field that only a full PUT could change is refused). A matching resource is left alone without it.",
  ),
});

const DeleteArgs = z.object({
  name: z.string().describe("Private endpoint name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListPrivateDnsZonesArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

/**
 * `@dougschaefer/azure-private-endpoint` model — private-endpoint and
 * private-DNS-zone management, wrapping the `az network
 * private-endpoint` and `az network private-dns` CLIs. list, get,
 * sync, create, delete cover private endpoints with their
 * privateLinkServiceConnections (auto and manual approval),
 * containing subnet, custom DNS configurations, and the implicit NIC
 * Azure provisions. listPrivateDnsZones enumerates the privateDnsZone
 * resources commonly paired with private endpoints to make the
 * subresource FQDN resolve to the private IP. Private endpoints are
 * the right way to expose Storage, SQL, Key Vault, and PaaS services
 * inside a virtual network without exposing public endpoints — use
 * this model to inventory the existing wiring and to provision new
 * endpoints during workload onboarding.
 */
export const model = {
  type: "@dougschaefer/azure-private-endpoint",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Create never re-sends the full create PUT for an existing resource that differs. Only the differing declared fields are changed, with private-endpoint update (tags only), so its private link connection, IP configurations and DNS zone group stay untouched; a live update needs confirm: true. A difference in a field that cannot change in place (such as location) is refused: a dry run records the refusal with zero calls and a live run throws before sending anything. Declared tags are compared key by key; undeclared tags are ignored. " +
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. Live deletes are idempotent: a missing target is recorded as alreadyAbsent in a deletion record. " +
        "Instance names are now <resourceGroup>--<name> (child records <resourceGroup>--<parent>--<child>), so same-named resources in different resource groups no longer overwrite each other; records under the old name-only instance names stop being refreshed. " +
        "globalArguments unchanged, so stored attributes carry over as-is. " +
        "create now reads first (create is a create-or-update PUT): a matching resource is left alone with no write, a differing one is planned with its current state and the diff and needs confirm: true to change live, and a read error other than not-found fails the run before anything is sent.",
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
    privateEndpoint: {
      description: "Azure Private Endpoint for Private Link connections",
      schema: PrivateEndpointSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    privateDnsZone: {
      description: "Private DNS zone for private endpoint resolution",
      schema: PrivateDnsZoneSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deletion: deletionResource,
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all private endpoints in a resource group (or all in the subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "private_endpoint.list",
        });
        const g = context.globalArgs;
        const cmdArgs = ["network", "private-endpoint", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const endpoints =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} private endpoints", {
          count: endpoints.length,
        });

        const handles = [];
        for (const ep of endpoints) {
          const handle = await context.writeResource(
            "privateEndpoint",
            rgScopedName(resourceGroupOf(ep, rg), ep.name as string),
            ep,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single private endpoint.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "private_endpoint.get",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const ep = await az(
          [
            "network",
            "private-endpoint",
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
          "privateEndpoint",
          rgScopedName(rg, args.name),
          ep,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a private endpoint without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "private_endpoint.sync",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const ep = await az(
          [
            "network",
            "private-endpoint",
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
          "privateEndpoint",
          rgScopedName(rg, args.name),
          ep,
        );
        context.logger.info("Synced private endpoint {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create a private endpoint for a Private Link-enabled service. Reads first: an existing resource that matches is left alone, one that differs has only its differing declared fields changed with a targeted update (needs confirm: true); a field that cannot be updated in place is refused rather than re-sending the create. dryRun defaults true (plan only).",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "private_endpoint.create",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const connName = args.connectionName || `${args.name}-conn`;

        const cmdArgs = [
          "network",
          "private-endpoint",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--vnet-name",
          args.vnetName,
          "--subnet",
          args.subnetName,
          "--private-connection-resource-id",
          args.privateLinkResourceId,
          "--group-ids",
          ...args.groupIds,
          "--connection-name",
          connName,
        ];

        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = [
          "network",
          "private-endpoint",
          "show",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        const read = () =>
          az(show, g.subscriptionId, azOpts(context)) as Promise<
            Rec | null
          >;
        const { dataHandles } = await convergeCreate<Rec>(context, args, {
          method: "create",
          target: `${rg}/${args.name}`,
          what: `Private endpoint ${rg}/${args.name}`,
          read,
          desired: {
            location: normLocation(args.location),
            subnet: `${args.vnetName}/subnets/${args.subnetName}`,
            privateLinkResourceId: args.privateLinkResourceId,
            groupIds: args.groupIds,
            tags: declaredTags(args.tags),
          },
          compare: {
            view: (c) => {
              const subnetId = String((c.subnet as Rec | undefined)?.id ?? "");
              const m = /virtualNetworks\/([^/]+)\/subnets\/([^/]+)/i.exec(
                subnetId,
              );
              const conn = [
                ...((c.privateLinkServiceConnections ?? []) as Rec[]),
                ...((c.manualPrivateLinkServiceConnections ?? []) as Rec[]),
              ][0] ?? {};
              const props = (conn.properties ?? {}) as Rec;
              return {
                location: normLocation(c.location),
                subnet: m ? `${m[1]}/subnets/${m[2]}` : subnetId,
                privateLinkResourceId: conn.privateLinkServiceId ??
                  props.privateLinkServiceId,
                groupIds: conn.groupIds ?? props.groupIds ?? [],
                tags: c.tags ?? {},
              };
            },
          },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          // Only tags change with `private-endpoint update`; the subnet,
          // target resource and group ids are fixed at creation.
          applyDiff: (diff) => {
            const bad = firstNonUpdatable(diff, ["tags."]);
            if (bad) {
              return { refuse: `${bad} cannot change without a full PUT` };
            }
            const upd = [
              "network",
              "private-endpoint",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
            ];
            upd.push(...tagSetArgs(diff));
            return {
              calls: [azCall(upd, g.subscriptionId)],
              write: () => az(upd, g.subscriptionId, azOpts(context)),
            };
          },
          childConfig:
            "its private link service connection, IP configurations and private DNS zone group",
          reread: read,
          persist: (record) =>
            context.writeResource(
              "privateEndpoint",
              rgScopedName(rg, args.name),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    delete: {
      description:
        "Delete a private endpoint. dryRun defaults true (plan only); a live delete also needs confirm: true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "private_endpoint.delete",
        });
        requireConfirm(args, "private_endpoint.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "private-endpoint",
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
          resourceType: "private endpoint",
          target: args.name,
          resourceGroup: rg,
          instanceName: rgScopedName(rg, args.name),
          run: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
        });
      },
    },

    listPrivateDnsZones: {
      description: "List all private DNS zones in a resource group.",
      arguments: ListPrivateDnsZonesArgs,
      execute: async (
        args: z.infer<typeof ListPrivateDnsZonesArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "private_endpoint.listPrivateDnsZones",
        });
        const g = context.globalArgs;
        const cmdArgs = ["network", "private-dns", "zone", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const zones =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} private DNS zones", {
          count: zones.length,
        });

        const handles = [];
        for (const zone of zones) {
          const handle = await context.writeResource(
            "privateDnsZone",
            rgScopedName(resourceGroupOf(zone, rg), zone.name as string),
            zone,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },
  },
};
