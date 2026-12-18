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

// Raw route-table route record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const RouteSchema = z
  .object({
    name: z.string(),
    addressPrefix: z.string(),
    nextHopType: z.string(),
    nextHopIpAddress: z.string().optional().nullable(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

// Raw route-table record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const RouteTableSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    routes: z.array(z.record(z.string(), z.unknown())).optional(),
    subnets: z.array(z.record(z.string(), z.unknown())).optional(),
    disableBgpRoutePropagation: z.boolean().optional(),
    tags: z.record(z.string(), z.string()).optional(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("Route table name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Route table name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("Route table name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region, e.g. eastus2"),
  disableBgpRoutePropagation: z
    .boolean()
    .optional()
    .describe(
      "Disable BGP route propagation (true for forced tunneling scenarios)",
    ),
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
  name: z.string().describe("Route table name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListRoutesArgs = z.object({
  routeTableName: z.string().describe("Route table name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateRouteArgs = z.object({
  routeTableName: z.string().describe("Route table name"),
  routeName: z.string().describe("Route name"),
  addressPrefix: z
    .string()
    .describe("Destination CIDR, e.g. '0.0.0.0/0' or '10.1.0.0/16'"),
  nextHopType: z
    .enum([
      "VirtualAppliance",
      "VnetLocal",
      "Internet",
      "VirtualNetworkGateway",
      "None",
    ])
    .describe("Next hop type"),
  nextHopIpAddress: z
    .string()
    .optional()
    .describe(
      "Next hop IP address (required when nextHopType is VirtualAppliance)",
    ),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Needed for a live run only when a route of this name already exists with a different prefix or next hop; the change is sent as a route update. A matching route is left alone without it.",
  ),
});

const UpdateRouteArgs = z.object({
  routeTableName: z.string().describe("Route table name"),
  routeName: z.string().describe("Route name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  addressPrefix: z
    .string()
    .optional()
    .describe("New destination CIDR"),
  nextHopType: z
    .enum([
      "VirtualAppliance",
      "VnetLocal",
      "Internet",
      "VirtualNetworkGateway",
      "None",
    ])
    .optional()
    .describe("New next hop type"),
  nextHopIpAddress: z
    .string()
    .optional()
    .describe("New next hop IP (required for VirtualAppliance)"),
  dryRun: DryRunArg,
});

const DeleteRouteArgs = z.object({
  routeTableName: z.string().describe("Route table name"),
  routeName: z.string().describe("Route name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * `@dougschaefer/azure-route-table` model — User-defined route (UDR)
 * table and route management, wrapping the `az network route-table`
 * CLI. Route-table-level methods (list, get, sync, create, delete)
 * cover the route table itself with its associated subnets and BGP-
 * propagation flag. Route methods (listRoutes, createRoute,
 * updateRoute, deleteRoute) operate on the individual UDR entries
 * including address prefix, next-hop type (Internet, VnetLocal,
 * VirtualAppliance, VirtualNetworkGateway, None), and next-hop IP.
 * In a hub-and-spoke network, route tables are the usual lever for
 * forcing spoke traffic through a central firewall — changes
 * affect live routing immediately and can cause black-holes if a
 * next-hop appliance is unhealthy.
 */
export const model = {
  type: "@dougschaefer/azure-route-table",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "createRoute now reads the route first: a matching route is left alone, one with a different prefix or next hop is changed with route update and needs confirm: true. " +
        "Create never re-sends the full create PUT for an existing resource that differs. Only the differing declared fields are changed, with route-table update, so its routes and subnet associations stay untouched; a live update needs confirm: true. A difference in a field that cannot change in place (such as location) is refused: a dry run records the refusal with zero calls and a live run throws before sending anything. Declared tags are compared key by key; undeclared tags are ignored. " +
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live, are idempotent (a missing target is recorded as alreadyAbsent in a deletion record). " +
        "Instance names are now <resourceGroup>--<name> for route tables and <resourceGroup>--<table>--<route> for routes, so same-named tables in different resource groups no longer overwrite each other; records under the old name-only instance names stop being refreshed. " +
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
    routeTable: {
      description: "Azure route table",
      schema: RouteTableSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    route: {
      description: "Individual route within a route table",
      schema: RouteSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deletion: deletionResource,
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all route tables in a resource group (or all in the subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "route_table.list" });
        const g = context.globalArgs;
        const cmdArgs = ["network", "route-table", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const tables =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} route tables", {
          count: tables.length,
        });

        const handles = [];
        for (const table of tables) {
          const handle = await context.writeResource(
            "routeTable",
            rgScopedName(resourceGroupOf(table, rg), table.name as string),
            table,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single route table with all its routes.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "route_table.get" });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const table = await az(
          [
            "network",
            "route-table",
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
          "routeTable",
          rgScopedName(rg, args.name),
          table,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a route table without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "route_table.sync" });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const table = await az(
          [
            "network",
            "route-table",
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
          "routeTable",
          rgScopedName(rg, args.name),
          table,
        );
        context.logger.info("Synced route table {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create a route table. Reads first: an existing resource that matches is left alone, one that differs has only its differing declared fields changed with a targeted update (needs confirm: true); a field that cannot be updated in place is refused rather than re-sending the create. dryRun defaults true (plan only).",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "route_table.create",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "route-table",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
        ];

        if (args.disableBgpRoutePropagation) {
          cmdArgs.push("--disable-bgp-route-propagation", "true");
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = [
          "network",
          "route-table",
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
          what: `Route table ${rg}/${args.name}`,
          read,
          desired: {
            location: normLocation(args.location),
            disableBgpRoutePropagation: args.disableBgpRoutePropagation,
            tags: declaredTags(args.tags),
          },
          compare: {
            view: (c) => ({
              location: normLocation(c.location),
              disableBgpRoutePropagation: c.disableBgpRoutePropagation ?? false,
              tags: c.tags ?? {},
            }),
          },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          // A differing table is changed with `route-table update`, which
          // carries only the differing fields; its routes are untouched.
          applyDiff: (diff) => {
            const bad = firstNonUpdatable(diff, [
              "disableBgpRoutePropagation",
              "tags.",
            ]);
            if (bad) {
              return { refuse: `${bad} cannot change without a full PUT` };
            }
            const upd = [
              "network",
              "route-table",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
            ];
            if (diff.some((d) => d.path === "disableBgpRoutePropagation")) {
              upd.push(
                "--disable-bgp-route-propagation",
                String(args.disableBgpRoutePropagation),
              );
            }
            upd.push(...tagSetArgs(diff));
            return {
              calls: [azCall(upd, g.subscriptionId)],
              write: () => az(upd, g.subscriptionId, azOpts(context)),
            };
          },
          childConfig: "its routes and subnet associations",
          reread: read,
          persist: (record) =>
            context.writeResource(
              "routeTable",
              rgScopedName(rg, args.name),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    delete: {
      description:
        "Delete a route table. dryRun defaults true (plan only); a live delete also needs confirm: true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "route_table.delete",
        });
        requireConfirm(args, "route_table.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "route-table",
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
          resourceType: "route table",
          target: args.name,
          resourceGroup: rg,
          instanceName: rgScopedName(rg, args.name),
          run: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
        });
      },
    },

    // --- Route operations ---

    listRoutes: {
      description: "List all routes in a route table.",
      arguments: ListRoutesArgs,
      execute: async (
        args: z.infer<typeof ListRoutesArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "route_table.listRoutes",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const routes = (await az(
          [
            "network",
            "route-table",
            "route",
            "list",
            "--route-table-name",
            args.routeTableName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} routes in {table}", {
          count: routes.length,
          table: args.routeTableName,
        });

        const handles = [];
        for (const route of routes) {
          const handle = await context.writeResource(
            "route",
            rgScopedName(rg, args.routeTableName, route.name as string),
            route,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    createRoute: {
      description:
        "Create a route in a route table. Reads first: a matching route is left alone; one with a different prefix or next hop is changed with a route update (needs confirm: true). dryRun defaults true (plan only).",
      arguments: CreateRouteArgs,
      execute: async (
        args: z.infer<typeof CreateRouteArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "route_table.createRoute",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "route-table",
          "route",
          "create",
          "--route-table-name",
          args.routeTableName,
          "--name",
          args.routeName,
          "--address-prefix",
          args.addressPrefix,
          "--next-hop-type",
          args.nextHopType,
          "--resource-group",
          rg,
        ];

        if (args.nextHopIpAddress) {
          cmdArgs.push("--next-hop-ip-address", args.nextHopIpAddress);
        }

        const show = [
          "network",
          "route-table",
          "route",
          "show",
          "--route-table-name",
          args.routeTableName,
          "--name",
          args.routeName,
          "--resource-group",
          rg,
        ];
        const read = () =>
          az(show, g.subscriptionId, azOpts(context)) as Promise<
            Rec | null
          >;
        const { dataHandles } = await convergeCreate<Rec>(context, args, {
          method: "createRoute",
          target: `${rg}/${args.routeTableName}/${args.routeName}`,
          what: `Route ${args.routeName} in ${rg}/${args.routeTableName}`,
          read,
          desired: {
            addressPrefix: args.addressPrefix,
            nextHopType: args.nextHopType,
            nextHopIpAddress: args.nextHopIpAddress,
          },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          // Every declared route field is updatable in place.
          applyDiff: (diff) => {
            const upd = [
              "network",
              "route-table",
              "route",
              "update",
              "--route-table-name",
              args.routeTableName,
              "--name",
              args.routeName,
              "--resource-group",
              rg,
            ];
            const changed = new Set(diff.map((d) => d.path));
            if (changed.has("addressPrefix")) {
              upd.push("--address-prefix", args.addressPrefix);
            }
            if (changed.has("nextHopType")) {
              upd.push("--next-hop-type", args.nextHopType);
            }
            if (changed.has("nextHopIpAddress") && args.nextHopIpAddress) {
              upd.push("--next-hop-ip-address", args.nextHopIpAddress);
            }
            return {
              calls: [azCall(upd, g.subscriptionId)],
              write: () => az(upd, g.subscriptionId, azOpts(context)),
            };
          },
          reread: read,
          persist: (record) =>
            context.writeResource(
              "route",
              rgScopedName(rg, args.routeTableName, args.routeName),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    updateRoute: {
      description:
        "Update an existing route in a route table. dryRun defaults true (plan only).",
      arguments: UpdateRouteArgs,
      execute: async (
        args: z.infer<typeof UpdateRouteArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "route_table.updateRoute",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "route-table",
          "route",
          "update",
          "--route-table-name",
          args.routeTableName,
          "--name",
          args.routeName,
          "--resource-group",
          rg,
        ];

        if (args.addressPrefix) {
          cmdArgs.push("--address-prefix", args.addressPrefix);
        }
        if (args.nextHopType) {
          cmdArgs.push("--next-hop-type", args.nextHopType);
        }
        if (args.nextHopIpAddress) {
          cmdArgs.push("--next-hop-ip-address", args.nextHopIpAddress);
        }

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "updateRoute",
            target: `${rg}/${args.routeTableName}/${args.routeName}`,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        const route = await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info("Updated route {route} in {table}", {
          route: args.routeName,
          table: args.routeTableName,
        });

        const handle = await context.writeResource(
          "route",
          rgScopedName(rg, args.routeTableName, args.routeName),
          route,
        );
        return { dataHandles: [handle] };
      },
    },

    deleteRoute: {
      description:
        "Delete a route from a route table. dryRun defaults true (plan only); a live delete also needs confirm: true.",
      arguments: DeleteRouteArgs,
      execute: async (
        args: z.infer<typeof DeleteRouteArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "route_table.deleteRoute",
        });
        requireConfirm(args, "route_table.deleteRoute");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "route-table",
          "route",
          "delete",
          "--route-table-name",
          args.routeTableName,
          "--name",
          args.routeName,
          "--resource-group",
          rg,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteRoute",
            target: `${rg}/${args.routeTableName}/${args.routeName}`,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        return await idempotentDelete(context, {
          resourceType: "route",
          target: `${args.routeTableName}/${args.routeName}`,
          resourceGroup: rg,
          instanceName: rgScopedName(rg, args.routeTableName, args.routeName),
          run: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
        });
      },
    },
  },
};
