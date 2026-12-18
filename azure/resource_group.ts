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
  plannedChangeResource,
  requireConfirm,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";
import { deletionResource, idempotentDelete } from "./_rg_scoped.ts";
import {
  convergeCreate,
  declaredTags,
  firstNonUpdatable,
  tagSetArgs,
} from "./_converge_create.ts";

// Raw resource group record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const ResourceGroupSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    tags: z.record(z.string(), z.string()).optional().nullable(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

/**
 * For a resource-group delete, a missing group IS the already-absent target
 * (the shared isAzNotFound deliberately rejects it, because for every other
 * resource a missing group means a wrong scope). A missing subscription still
 * propagates.
 */
function isGroupAbsent(err: unknown): boolean {
  const msg = String(err).toLowerCase();
  if (
    msg.includes("subscriptionnotfound") ||
    /subscription '[^']*' could not be found/.test(msg)
  ) {
    return false;
  }
  return msg.includes("resourcegroupnotfound") ||
    /resource group '[^']*' could not be found/.test(msg) ||
    isAzNotFound(err);
}

const ListArgs = z.object({});

const GetArgs = z.object({
  name: z.string().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("Resource group name"),
  location: z.string().describe("Azure region, e.g. eastus2"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: z.boolean().default(false).describe(
    "Needed (with dryRun false) only when the group already exists with different declared tags: the tags are updated in place with group update.",
  ),
});

const DeleteArgs = z.object({
  name: z.string().describe("Resource group name to delete"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * `@dougschaefer/azure-resource-group` model — Azure resource-group
 * lifecycle, wrapping the `az group` CLI. list enumerates resource
 * groups in the subscription with location, tags, and provisioning
 * state. get returns a single group. create provisions a new group
 * at the chosen region with tags. delete tears one down, which
 * cascades to every resource inside — verify the target before running
 * it against any production group. The lowest-cardinality scope below
 * subscription, used by every other azure model as the default
 * containing scope.
 */
export const model = {
  type: "@dougschaefer/azure-resource-group",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. A live delete of a group that no longer exists is recorded as alreadyAbsent in a deletion record instead of failing. create reads the group first: an existing group with the same location and matching declared tags sends nothing, a differing declared tag is changed with group update --set (confirm true), and a group in another location is refused. globalArguments unchanged, so stored attributes carry over as-is.",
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
    resourceGroup: {
      description: "Azure resource group",
      schema: ResourceGroupSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deletion: deletionResource,
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all resource groups in the subscription. Produces one resource instance per group.",
      arguments: ListArgs,
      execute: async (
        _args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "resource_group.list",
        });
        const g = context.globalArgs;
        const groups = (await az(
          ["group", "list"],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} resource groups", {
          count: groups.length,
        });

        const handles = [];
        for (const rg of groups) {
          const handle = await context.writeResource(
            "resourceGroup",
            sanitizeInstanceName(rg.name as string),
            rg,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single resource group by name.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "resource_group.get",
        });
        const g = context.globalArgs;
        const rg = await az(
          ["group", "show", "--name", args.name],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "resourceGroup",
          sanitizeInstanceName(args.name),
          rg,
        );
        return { dataHandles: [handle] };
      },
    },

    create: {
      description: "Create a resource group. dryRun defaults true (plan only).",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "resource_group.create",
        });
        const g = context.globalArgs;
        const cmdArgs = [
          "group",
          "create",
          "--name",
          args.name,
          "--location",
          args.location,
        ];

        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = async () => {
          try {
            return (await az(
              ["group", "show", "--name", args.name],
              g.subscriptionId,
              azOpts(context),
            )) as Record<string, unknown> | null;
          } catch (err) {
            // For this read the group itself is the target, so a missing
            // group means "create it" (the shared not-found check treats a
            // missing group as a wrong scope and would refuse instead).
            const msg = String(err).toLowerCase();
            if (
              msg.includes("resourcegroupnotfound") ||
              /resource group '[^']*' could not be found/.test(msg)
            ) {
              return null;
            }
            throw err;
          }
        };
        const { dataHandles } = await convergeCreate(context, args, {
          method: "create",
          target: args.name,
          what: `Resource group ${args.name}`,
          read: show,
          desired: {
            location: args.location.replace(/\s+/g, ""),
            tags: declaredTags(args.tags),
          },
          compare: {
            view: (c) => ({
              location: String(c.location ?? "").replace(/\s+/g, ""),
              tags: c.tags ?? {},
            }),
          },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          reread: show,
          childConfig: "every resource in the group",
          applyDiff: (diff) => {
            const bad = firstNonUpdatable(diff, ["tags."]);
            if (bad) {
              return {
                refuse:
                  `${bad} cannot be changed on an existing resource group`,
              };
            }
            const upd = [
              "group",
              "update",
              "--name",
              args.name,
              ...tagSetArgs(diff),
            ];
            return {
              calls: [azCall(upd, g.subscriptionId)],
              write: () => az(upd, g.subscriptionId, azOpts(context)),
            };
          },
          persist: (record) =>
            context.writeResource(
              "resourceGroup",
              sanitizeInstanceName(args.name),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    delete: {
      description:
        "Delete a resource group and all its resources. dryRun defaults true; a live delete also needs confirm: true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "resource_group.delete",
        });
        requireConfirm(args, "resource-group.delete");
        const g = context.globalArgs;
        const cmdArgs = [
          "group",
          "delete",
          "--name",
          args.name,
          "--yes",
          "--no-wait",
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "delete",
            target: args.name,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        // --no-wait: "deleted" means Azure accepted the deletion; the group
        // and its resources are torn down asynchronously.
        return await idempotentDelete(context, {
          resourceType: "resource group",
          target: args.name,
          resourceGroup: args.name,
          instanceName: sanitizeInstanceName(args.name),
          run: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          notFound: isGroupAbsent,
        });
      },
    },
  },
};
