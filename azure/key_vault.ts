import { z } from "npm:zod@4.3.6";
import {
  convergeCreate,
  declaredTags,
  firstNonUpdatable,
  tagSetArgs,
} from "./_converge_create.ts";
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
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";
import { deletionResource, idempotentDelete } from "./_rg_scoped.ts";

// Raw Key Vault record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
// Instance names stay the bare vault name: Key Vault names are globally
// unique, so two vaults can never share one.
const KeyVaultSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    properties: z.record(z.string(), z.unknown()).optional(),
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
  name: z.string().describe("Key Vault name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Key Vault name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z
    .string()
    .describe("Key Vault name (3-24 chars, globally unique)"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region, e.g. eastus2"),
  sku: z
    .enum(["standard", "premium"])
    .optional()
    .describe(
      "SKU: standard or premium (premium supports HSM keys). Default standard on create; compared with an existing vault only when supplied, so a bare re-run never plans a downgrade from premium.",
    ),
  enableRbac: z
    .boolean()
    .optional()
    .describe(
      "Enable RBAC authorization (recommended over access policies)",
    ),
  enablePurgeProtection: z
    .boolean()
    .optional()
    .describe(
      "Enable purge protection. IRREVERSIBLE once enabled: a live run with this set also needs confirm true.",
    ),
  retentionDays: z
    .number()
    .optional()
    .describe("Soft delete retention days (7-90, default 90)"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Needed (with dryRun false) when enablePurgeProtection is true, which cannot be undone, or when a vault of this name already exists and differs from the requested SKU, RBAC mode, retention or tags (create would change it in place).",
  ),
});

const DeleteArgs = z.object({
  name: z.string().describe("Key Vault name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * `@dougschaefer/azure-key-vault` model — Azure Key Vault lifecycle
 * at the vault-resource level, wrapping the `az keyvault` CLI. list
 * enumerates vaults across a subscription or resource group with
 * SKU, tenant, RBAC vs access-policy mode, network ACLs, and soft-
 * delete/purge-protection settings. get and sync return or refresh
 * one vault. create provisions a new vault with the chosen access
 * model (RBAC or access policies), SKU, soft-delete retention,
 * optional purge protection (irreversible, so it needs confirm), and
 * tags; network rules are not set by this model. delete soft-deletes
 * the vault (subject to purge protection). Secret, key, and
 * certificate content management is out of scope here: use a swamp
 * vault provider for secrets, or extend this model with explicit
 * secret methods.
 */
export const model = {
  type: "@dougschaefer/azure-key-vault",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "create reads the vault first: an identical vault sends nothing (with purge protection already on, no confirm is needed) and a read error other than not found stops the method. Only declared tag keys are compared. An existing vault is never re-created, so its access policies and network ACLs are kept: a different SKU, RBAC mode, purge protection or declared tag is changed with keyvault update (confirm true); a different location or soft-delete retention is refused. A new vault with purge protection still needs confirm. The create plan target is now <rg>/<name>. " +
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. Live deletes are idempotent: a missing target is recorded as alreadyAbsent in a deletion record. globalArguments unchanged, so stored attributes carry over as-is." +
        " create with enablePurgeProtection (irreversible) now needs confirm true on a live run. The unused enableSoftDelete argument is removed (soft delete is always on and az no longer accepts the flag); a caller still passing it is ignored. sku no longer carries a schema default: standard is applied on create only, and an existing vault is compared on its SKU only when sku is supplied, so a bare re-run against a premium vault converges instead of planning a downgrade.",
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
    keyVault: {
      description: "Azure Key Vault",
      schema: KeyVaultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deletion: deletionResource,
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all Key Vaults in a resource group (or all in the subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "key_vault.list" });
        const g = context.globalArgs;
        const cmdArgs = ["keyvault", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const vaults =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} Key Vaults", {
          count: vaults.length,
        });

        const handles = [];
        for (const vault of vaults) {
          const handle = await context.writeResource(
            "keyVault",
            sanitizeInstanceName(vault.name as string),
            vault,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single Key Vault.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "key_vault.get" });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const vault = await az(
          [
            "keyvault",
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
          "keyVault",
          sanitizeInstanceName(args.name),
          vault,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a Key Vault without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "key_vault.sync" });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const vault = await az(
          [
            "keyvault",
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
          "keyVault",
          sanitizeInstanceName(args.name),
          vault,
        );
        context.logger.info("Synced Key Vault {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create a Key Vault. dryRun defaults true (plan only); pass dryRun false to apply. enablePurgeProtection is irreversible, so a live run with it also needs confirm true.",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "key_vault.create" });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "keyvault",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--sku",
          args.sku ?? "standard",
        ];

        if (args.enableRbac !== undefined) {
          cmdArgs.push(
            "--enable-rbac-authorization",
            args.enableRbac.toString(),
          );
        }
        if (args.enablePurgeProtection) {
          // Purge protection can never be turned off again. The confirm is
          // checked after the read (in write/applyDiff), so a matching
          // existing vault converges without one.
          cmdArgs.push("--enable-purge-protection", "true");
        }
        if (args.retentionDays) {
          cmdArgs.push("--retention-days", args.retentionDays.toString());
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = () =>
          az(
            ["keyvault", "show", "--name", args.name, "--resource-group", rg],
            g.subscriptionId,
            azOpts(context),
          );
        const { dataHandles } = await convergeCreate(context, args, {
          method: "create",
          target: `${rg}/${args.name}`,
          what: `Key Vault ${args.name}`,
          read: async () => (await show()) as Record<string, unknown> | null,
          desired: {
            location: args.location.replace(/\s+/g, ""),
            sku: args.sku,
            enableRbac: args.enableRbac,
            enablePurgeProtection: args.enablePurgeProtection || undefined,
            retentionDays: args.retentionDays,
            tags: declaredTags(args.tags),
          },
          compare: {
            view: (c) => {
              const p = (c.properties ?? {}) as Record<string, unknown>;
              return {
                location: String(c.location ?? "").replace(/\s+/g, ""),
                sku: (p.sku as { name?: string } | undefined)?.name,
                enableRbac: p.enableRbacAuthorization ?? false,
                enablePurgeProtection: p.enablePurgeProtection ?? false,
                retentionDays: p.softDeleteRetentionInDays,
                tags: c.tags ?? {},
              };
            },
          },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => {
            if (args.enablePurgeProtection) {
              requireConfirm(
                args,
                `key_vault.create enabling purge protection on ${args.name} (irreversible)`,
              );
            }
            return az(cmdArgs, g.subscriptionId, azOpts(context));
          },
          childConfig:
            "its access policies, network ACLs, private endpoint connections and secrets configuration",
          applyDiff: (diff) => {
            const bad = firstNonUpdatable(diff, [
              "sku",
              "enableRbac",
              "enablePurgeProtection",
              "tags.",
            ]);
            if (bad) {
              return {
                refuse: `${bad} cannot be changed on an existing vault (${
                  bad === "retentionDays"
                    ? "soft-delete retention is fixed at creation"
                    : "location is fixed"
                })`,
              };
            }
            const upd = [
              "keyvault",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
            ];
            for (const d of diff) {
              if (d.path === "sku") {
                upd.push("--set", `properties.sku.name=${args.sku}`);
              } else if (d.path === "enableRbac") {
                upd.push(
                  "--enable-rbac-authorization",
                  String(args.enableRbac),
                );
              } else if (d.path === "enablePurgeProtection") {
                upd.push("--enable-purge-protection", "true");
              }
            }
            upd.push(...tagSetArgs(diff));
            return {
              calls: [azCall(upd, g.subscriptionId)],
              write: () => az(upd, g.subscriptionId, azOpts(context)),
            };
          },
          reread: show,
          persist: (record) =>
            context.writeResource(
              "keyVault",
              sanitizeInstanceName(args.name),
              record,
            ),
          ...(args.enablePurgeProtection
            ? {
              irreversible:
                "Enables purge protection, which is irreversible; a live run needs dryRun false and confirm true.",
            }
            : {}),
        });
        return { dataHandles };
      },
    },

    delete: {
      description:
        "Delete a Key Vault. If soft delete is enabled, the vault enters a deleted state and can be recovered. dryRun defaults true; a live delete needs dryRun false AND confirm true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "key_vault.delete" });
        requireConfirm(args, "key_vault.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "keyvault",
          "delete",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "delete",
            target: args.name,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        return await idempotentDelete(context, {
          resourceType: "Key Vault",
          target: args.name,
          resourceGroup: rg,
          instanceName: sanitizeInstanceName(args.name),
          run: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
        });
      },
    },
  },
};
