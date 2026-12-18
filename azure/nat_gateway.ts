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
import { lastSegment, normLocation } from "./_resource_view.ts";

/** A raw ARM record read back from `az ... show`. */
type Rec = Record<string, unknown>;

// Raw NAT gateway record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const NatGatewaySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    sku: z.record(z.string(), z.unknown()).optional(),
    idleTimeoutInMinutes: z.number().optional(),
    publicIpAddresses: z.array(z.record(z.string(), z.unknown())).optional(),
    publicIpPrefixes: z.array(z.record(z.string(), z.unknown())).optional(),
    subnets: z.array(z.record(z.string(), z.unknown())).optional(),
    zones: z.array(z.string()).optional(),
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
  name: z.string().describe("NAT gateway name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("NAT gateway name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("NAT gateway name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region, e.g. eastus2"),
  publicIpAddresses: z
    .array(z.string())
    .optional()
    .describe("Public IP resource names or IDs to associate"),
  idleTimeout: z
    .number()
    .optional()
    .describe("Idle timeout in minutes (default 4, max 120)"),
  zone: z
    .array(z.string())
    .optional()
    .describe("Availability zones, e.g. ['1', '2', '3']"),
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
  name: z.string().describe("NAT gateway name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * `@dougschaefer/azure-nat-gateway` model — Azure NAT Gateway
 * lifecycle, wrapping the `az network nat gateway` CLI. list
 * enumerates NAT gateways across a subscription or resource group
 * with SKU, idle timeout, attached public IPs and prefixes, and the
 * subnets they front. get and sync return or refresh one NAT
 * gateway. create provisions a NAT gateway with the chosen public-IP
 * pool, idle timeout, and zone, ready to be associated with subnets.
 * delete removes it. NAT gateway changes affect outbound SNAT for
 * every workload in the attached subnets — verify dependent services
 * before swapping public-IP pools or detaching.
 */
export const model = {
  type: "@dougschaefer/azure-nat-gateway",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Create never re-sends the full create PUT for an existing resource that differs. Only the differing declared fields are changed, with nat gateway update (idle timeout, public IPs, tags), so its subnet associations stay untouched; a live update needs confirm: true. A difference in a field that cannot change in place (such as location) is refused: a dry run records the refusal with zero calls and a live run throws before sending anything. Declared tags are compared key by key; undeclared tags are ignored. " +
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
    natGateway: {
      description: "Azure NAT gateway",
      schema: NatGatewaySchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deletion: deletionResource,
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all NAT gateways in a resource group (or all in the subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "nat_gateway.list" });
        const g = context.globalArgs;
        const cmdArgs = ["network", "nat", "gateway", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const gateways =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} NAT gateways", {
          count: gateways.length,
        });

        const handles = [];
        for (const gw of gateways) {
          const handle = await context.writeResource(
            "natGateway",
            rgScopedName(resourceGroupOf(gw, rg), gw.name as string),
            gw,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single NAT gateway.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "nat_gateway.get" });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const gw = await az(
          [
            "network",
            "nat",
            "gateway",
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
          "natGateway",
          rgScopedName(rg, args.name),
          gw,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a NAT gateway without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "nat_gateway.sync" });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const gw = await az(
          [
            "network",
            "nat",
            "gateway",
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
          "natGateway",
          rgScopedName(rg, args.name),
          gw,
        );
        context.logger.info("Synced NAT gateway {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create a NAT gateway. Reads first: an existing resource that matches is left alone, one that differs has only its differing declared fields changed with a targeted update (needs confirm: true); a field that cannot be updated in place is refused rather than re-sending the create. dryRun defaults true (plan only).",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "nat_gateway.create",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "nat",
          "gateway",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
        ];

        if (args.publicIpAddresses) {
          cmdArgs.push("--public-ip-addresses", ...args.publicIpAddresses);
        }
        if (args.idleTimeout) {
          cmdArgs.push("--idle-timeout", args.idleTimeout.toString());
        }
        if (args.zone) {
          cmdArgs.push("--zone", ...args.zone);
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = [
          "network",
          "nat",
          "gateway",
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
          what: `NAT gateway ${rg}/${args.name}`,
          read,
          desired: {
            location: normLocation(args.location),
            idleTimeoutInMinutes: args.idleTimeout,
            zones: args.zone,
            publicIpAddresses: args.publicIpAddresses?.map(lastSegment),
            tags: declaredTags(args.tags),
          },
          compare: {
            view: (c) => ({
              location: normLocation(c.location),
              idleTimeoutInMinutes: c.idleTimeoutInMinutes,
              zones: c.zones ?? [],
              publicIpAddresses: ((c.publicIpAddresses ?? []) as Rec[]).map(
                (p) => lastSegment(p.id),
              ),
              tags: c.tags ?? {},
            }),
          },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          // Idle timeout, public IPs and tags change with `nat gateway
          // update`; the region and zones are fixed at creation.
          applyDiff: (diff) => {
            const bad = firstNonUpdatable(diff, [
              "idleTimeoutInMinutes",
              "publicIpAddresses",
              "tags.",
            ]);
            if (bad) {
              return { refuse: `${bad} cannot change without a full PUT` };
            }
            const changed = new Set(diff.map((d) => d.path));
            const upd = [
              "network",
              "nat",
              "gateway",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
            ];
            if (changed.has("idleTimeoutInMinutes")) {
              upd.push("--idle-timeout", String(args.idleTimeout));
            }
            if (changed.has("publicIpAddresses")) {
              upd.push(
                "--public-ip-addresses",
                ...(args.publicIpAddresses ?? []),
              );
            }
            upd.push(...tagSetArgs(diff));
            return {
              calls: [azCall(upd, g.subscriptionId)],
              write: () => az(upd, g.subscriptionId, azOpts(context)),
            };
          },
          childConfig: "its subnet associations",
          reread: read,
          persist: (record) =>
            context.writeResource(
              "natGateway",
              rgScopedName(rg, args.name),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    delete: {
      description:
        "Delete a NAT gateway. dryRun defaults true (plan only); a live delete also needs confirm: true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "nat_gateway.delete",
        });
        requireConfirm(args, "nat_gateway.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "nat",
          "gateway",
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
          resourceType: "NAT gateway",
          target: args.name,
          resourceGroup: rg,
          instanceName: rgScopedName(rg, args.name),
          run: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
        });
      },
    },
  },
};
