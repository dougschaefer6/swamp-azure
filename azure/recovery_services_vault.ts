import { z } from "npm:zod@4.3.6";
import {
  az,
  azCall,
  azOpts,
  type AzureGlobalArgs,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  DryRunArg,
  isAzAlreadyExists,
  isAzNotFound,
  logWarning,
  plannedChangeResource,
  requireConfirm,
  requireResourceGroup,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";

// Raw Recovery Services vault record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const RecoveryServicesVaultSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    sku: z.record(z.string(), z.unknown()).optional().nullable(),
    properties: z.record(z.string(), z.unknown()).optional(),
    storageModelType: z.string().optional(),
    storageType: z.string().optional(),
    storageTypeState: z.string().optional(),
    crossRegionRestoreFlag: z.boolean().optional(),
    tags: z.record(z.string(), z.string()).optional().nullable(),
  })
  .passthrough();

// Raw backup item record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const BackupItemSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    properties: z.record(z.string(), z.unknown()).optional().nullable(),
  })
  .passthrough();

// Raw backup policy record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const BackupPolicySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    properties: z.record(z.string(), z.unknown()).optional().nullable(),
  })
  .passthrough();

const ProtectionResultSchema = z
  .object({
    vaultName: z.string(),
    resourceGroup: z.string(),
    policyName: z.string(),
    requested: z.number(),
    enrolled: z.array(z.string()),
    alreadyProtected: z.array(z.string()),
    failed: z.array(
      z.object({ vm: z.string(), error: z.string() }),
    ),
  });

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("Vault name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Vault name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const ListBackupItemsArgs = z.object({
  vaultName: z
    .string()
    .optional()
    .describe("Vault name. Omit to cover every vault in scope."),
  resourceGroup: z
    .string()
    .optional()
    .describe(
      "Resource group. Omit with vaultName omitted to sweep the subscription.",
    ),
});

const ListPoliciesArgs = z.object({
  vaultName: z.string().describe("Vault name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

/**
 * The single instance name of a vault record or a record under a vault:
 * `<rg>--<vault>` and `<rg>--<vault>--<child>`, so same-named vaults (and
 * same-named items in different vaults) never overwrite each other.
 */
export function vaultInstanceName(
  rg: string,
  vault: string,
  child?: string,
): string {
  return sanitizeInstanceName(
    [rg, vault, child].filter((p) => p !== undefined && p !== "").join("--"),
  );
}

const CreateArgs = z.object({
  name: z.string().describe("Vault name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region, e.g. centralus"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  immutabilityState: z
    .enum(["Disabled", "Unlocked", "Locked"])
    .optional()
    .describe(
      "Immutability. Unlocked is reversible; Locked is PERMANENT and cannot be undone.",
    ),
  publicNetworkAccess: z
    .enum(["Enable", "Disable"])
    .optional()
    .describe(
      "Public network access. Disable only when a private endpoint is in place.",
    ),
  dryRun: DryRunArg,
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "Required (with dryRun false) for immutabilityState Locked (IRREVERSIBLE), and for immutabilityState Disabled when it would turn immutability off on an existing vault (read first). Not needed otherwise.",
    ),
});

const SetBackupPropertiesArgs = z.object({
  name: z.string().describe("Vault name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  backupStorageRedundancy: z
    .enum(["LocallyRedundant", "GeoRedundant", "ZoneRedundant"])
    .optional()
    .describe(
      "Storage redundancy. Immutable once the first item is protected.",
    ),
  crossRegionRestore: z
    .boolean()
    .optional()
    .describe("Cross-region restore. Requires GeoRedundant storage."),
  softDeleteState: z
    .enum(["AlwaysOn", "Enable", "Disable"])
    .optional()
    .describe("Soft delete. AlwaysOn is PERMANENT and cannot be undone."),
  softDeleteRetentionDays: z
    .number()
    .int()
    .optional()
    .describe("Soft-delete retention in days (14-180)."),
  dryRun: DryRunArg,
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "Required (with dryRun false) for softDeleteState AlwaysOn (IRREVERSIBLE), for softDeleteState Disable (removes protection against deleted backups), and for a softDeleteRetentionDays shorter than the vault's current retention (read first). Not needed otherwise.",
    ),
});

const EnableProtectionArgs = z.object({
  vaultName: z.string().describe("Vault name"),
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group of the VAULT"),
  vms: z
    .array(z.string())
    .min(1)
    .describe(
      "VM names or full resource ids. Names are resolved against vmResourceGroup.",
    ),
  vmResourceGroup: z
    .string()
    .optional()
    .describe(
      "Resource group holding the VMs when they are given by name. Defaults to the vault's.",
    ),
  policyName: z
    .string()
    .default("DefaultPolicy")
    .describe("Backup policy to protect under"),
  excludeAllDataDisks: z
    .boolean()
    .optional()
    .describe("Back up the OS disk only"),
  dryRun: DryRunArg,
});

/**
 * `@dougschaefer/azure-recovery-services-vault` model — Azure Recovery
 * Services (backup) vaults, wrapping the `az backup` CLI. The read side
 * enumerates vaults across a resource group or the whole subscription,
 * returns or refreshes one vault enriched with its backup storage
 * redundancy configuration so `storageModelType` / `storageType` (LRS,
 * GeoRedundant, ZoneRedundant, …) surface alongside the core attributes,
 * and lists the backup policies and protected items registered with a
 * vault. The write side creates a vault idempotently, sets the
 * vault-level backup properties that have to be configured before the
 * first item is protected (storage redundancy, cross-region restore,
 * soft-delete state and retention), and enrolls virtual machines into
 * protection. Enrollment is a fan-out: one call takes every VM, resolves
 * each to a full resource id so vaults and VMs in different resource
 * groups work, and reports enrolled, already-protected and failed
 * separately rather than aborting the batch on the first failure.
 * Restore, disable-protection and item deletion are deliberately out of
 * scope — recovery is a decision a human makes with a change record, not
 * something a workflow should be able to trigger.
 */
export const model = {
  type: "@dougschaefer/azure-recovery-services-vault",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. " +
        "The irreversible settings (create with immutabilityState Locked, setBackupProperties with softDeleteState AlwaysOn) also need confirm: true to run live, as do setBackupProperties with softDeleteState Disable or a shorter softDeleteRetentionDays than the vault has, and create with immutabilityState Disabled on an existing vault whose immutability is on (both read first). " +
        "If the current soft-delete retention cannot be read, a requested retention counts as a reduction and needs confirm; any other error from that read (authorization, throttling) stops the method before it writes anything. " +
        "enableProtection counts a VM as already protected only when this vault holds its backup item; a VM protected by another vault is now a failure. " +
        "Instance names now carry the resource group: vault <rg>--<vault>, backupItem <rg>--<vault>--<item>, backupPolicy <rg>--<vault>--<policy>, protectionResult <rg>--<vault>--enrollment; plannedChange targets are <rg>/<vault>. globalArguments unchanged, so stored attributes carry over as-is.",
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
    vault: {
      description: "Azure Recovery Services (backup) vault",
      schema: RecoveryServicesVaultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    backupItem: {
      description: "A protected (backup) item registered with a vault",
      schema: BackupItemSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    backupPolicy: {
      description: "A backup policy (schedule + retention) defined in a vault",
      schema: BackupPolicySchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    protectionResult: {
      description:
        "Outcome of one fan-out protection enrollment — enrolled, already protected, and failed VMs",
      schema: ProtectionResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all Recovery Services vaults in a resource group (or all in the subscription if no resource group specified).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["backup", "vault", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const vaults =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} Recovery Services vaults", {
          count: vaults.length,
        });

        const handles = [];
        for (const vault of vaults) {
          const handle = await context.writeResource(
            "vault",
            vaultInstanceName(String(vault.resourceGroup), String(vault.name)),
            vault,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description:
        "Get a single Recovery Services vault, enriched with its backup storage redundancy configuration.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const vault = (await az(
          [
            "backup",
            "vault",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Record<string, unknown>;

        const enriched = await enrichWithStorage(
          vault,
          args.name,
          rg,
          g,
          context,
        );
        const handle = await context.writeResource(
          "vault",
          vaultInstanceName(rg, args.name),
          enriched,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a Recovery Services vault, including its backup storage redundancy configuration, without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const vault = (await az(
          [
            "backup",
            "vault",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Record<string, unknown>;

        const enriched = await enrichWithStorage(
          vault,
          args.name,
          rg,
          g,
          context,
        );
        context.logger.info("Synced Recovery Services vault {name}", {
          name: args.name,
        });
        const handle = await context.writeResource(
          "vault",
          vaultInstanceName(rg, args.name),
          enriched,
        );
        return { dataHandles: [handle] };
      },
    },

    listBackupItems: {
      description:
        "List protected (backup) items (read-only). Omit vaultName to fan out across every vault in the resource group, or the whole subscription — which is what lets an audit ask 'is this VM backed up anywhere?' without knowing the vault names.",
      arguments: ListBackupItemsArgs,
      execute: async (
        args: z.infer<typeof ListBackupItemsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = args.resourceGroup || g.resourceGroup;

        const targets: Array<{ name: string; rg: string }> = [];
        if (args.vaultName) {
          targets.push({
            name: args.vaultName,
            rg: requireResourceGroup(args.resourceGroup, g.resourceGroup),
          });
        } else {
          const listArgs = ["backup", "vault", "list"];
          if (rg) listArgs.push("--resource-group", rg);
          const vaults =
            (await az(listArgs, g.subscriptionId, azOpts(context))) as Array<
              Record<string, unknown>
            >;
          for (const v of vaults) {
            targets.push({
              name: v.name as string,
              rg: v.resourceGroup as string,
            });
          }
          context.logger.info("Sweeping {count} vault(s) for backup items", {
            count: targets.length,
          });
        }

        const handles = [];
        for (const target of targets) {
          const items = (await az(
            [
              "backup",
              "item",
              "list",
              "--vault-name",
              target.name,
              "--resource-group",
              target.rg,
            ],
            g.subscriptionId,
            azOpts(context),
          )) as Array<Record<string, unknown>>;

          context.logger.info("Found {count} backup items in {vault}", {
            count: items.length,
            vault: target.name,
          });

          for (const item of items) {
            const handle = await context.writeResource(
              "backupItem",
              vaultInstanceName(target.rg, target.name, String(item.name)),
              { ...item, vaultName: target.name },
            );
            handles.push(handle);
          }
        }
        return { dataHandles: handles };
      },
    },

    listPolicies: {
      description:
        "List the backup policies (schedule + retention) defined in a vault (read-only).",
      arguments: ListPoliciesArgs,
      execute: async (
        args: z.infer<typeof ListPoliciesArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const policies = (await az(
          [
            "backup",
            "policy",
            "list",
            "--vault-name",
            args.vaultName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} backup policies in {vault}", {
          count: policies.length,
          vault: args.vaultName,
        });

        const handles = [];
        for (const policy of policies) {
          const handle = await context.writeResource(
            "backupPolicy",
            vaultInstanceName(rg, args.vaultName, String(policy.name)),
            policy,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    create: {
      description:
        "Create a Recovery Services vault (idempotent — converges on an existing vault of the same name). dryRun defaults true (plan only); pass dryRun false to apply.",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "backup",
          "vault",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
        ];

        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }
        if (args.immutabilityState) {
          cmdArgs.push("--immutability-state", args.immutabilityState);
        }
        if (args.publicNetworkAccess) {
          cmdArgs.push("--public-network-access", args.publicNetworkAccess);
        }

        // Locked immutability can never be turned off again: treat it like a
        // destructive change and require explicit confirmation to run live.
        const irreversible = args.immutabilityState === "Locked";
        if (irreversible) {
          requireConfirm(
            args,
            "recovery_services_vault.create with immutabilityState Locked (PERMANENT)",
          );
        }

        // Converging an existing vault with immutabilityState Disabled turns
        // immutability off: read the vault first and require confirm if so.
        let disablesImmutability = false;
        let existing: Record<string, unknown> | null = null;
        if (args.immutabilityState === "Disabled") {
          existing = await showVault(args.name, rg, g, context);
          const state = immutabilityStateOf(existing);
          disablesImmutability = !!state && state !== "Disabled";
          if (disablesImmutability) {
            requireConfirm(
              args,
              `recovery_services_vault.create with immutabilityState Disabled on ${args.name} (currently ${state})`,
            );
          }
        }

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "create",
            target: `${rg}/${args.name}`,
            destructive: irreversible || disablesImmutability,
            calls: [azCall(cmdArgs, g.subscriptionId)],
            ...(existing ? { current: existing } : {}),
            note: irreversible
              ? "immutabilityState Locked is permanent; a live run needs dryRun false and confirm true"
              : disablesImmutability
              ? "turns immutability off on an existing vault; a live run needs dryRun false and confirm true"
              : undefined,
          });
        }
        try {
          await az(cmdArgs, g.subscriptionId, azOpts(context));
          context.logger.info(
            "Created Recovery Services vault {name} in {loc}",
            {
              name: args.name,
              loc: args.location,
            },
          );
        } catch (err) {
          if (!isAzAlreadyExists(err)) throw err;
          context.logger.info(
            "Recovery Services vault {name} already exists — converging",
            { name: args.name },
          );
        }

        const vault = (await az(
          [
            "backup",
            "vault",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Record<string, unknown>;

        const enriched = await enrichWithStorage(
          vault,
          args.name,
          rg,
          g,
          context,
        );
        const handle = await context.writeResource(
          "vault",
          vaultInstanceName(rg, args.name),
          enriched,
        );
        return { dataHandles: [handle] };
      },
    },

    setBackupProperties: {
      description:
        "Set vault-level backup properties — storage redundancy, cross-region restore, and soft delete. Storage redundancy can only be changed while the vault has NO protected items, so run this before enableProtection. dryRun defaults true (plan only); pass dryRun false to apply.",
      arguments: SetBackupPropertiesArgs,
      execute: async (
        args: z.infer<typeof SetBackupPropertiesArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);

        if (
          !args.backupStorageRedundancy &&
          args.crossRegionRestore === undefined &&
          !args.softDeleteState &&
          args.softDeleteRetentionDays === undefined
        ) {
          throw new Error(
            "setBackupProperties needs at least one property to set — pass backupStorageRedundancy, crossRegionRestore, softDeleteState or softDeleteRetentionDays",
          );
        }

        // AlwaysOn soft delete can never be turned off again; Disable removes
        // the protection against deleted backups; a shorter retention purges
        // sooner. Each needs explicit confirmation to run live.
        const irreversible = args.softDeleteState === "AlwaysOn";
        const reductions: string[] = [];
        if (irreversible) {
          reductions.push("softDeleteState AlwaysOn (PERMANENT)");
        }
        if (args.softDeleteState === "Disable") {
          reductions.push("softDeleteState Disable");
        }
        let currentRetention: number | undefined;
        if (args.softDeleteRetentionDays !== undefined) {
          currentRetention = await softDeleteRetentionOf(
            args.name,
            rg,
            g,
            context,
          );
          if (currentRetention === undefined) {
            // Fail closed: a retention that cannot be read is treated as a
            // possible reduction, so the change needs confirm.
            reductions.push(
              `softDeleteRetentionDays ${args.softDeleteRetentionDays} (current retention unreadable)`,
            );
          } else if (args.softDeleteRetentionDays < currentRetention) {
            reductions.push(
              `softDeleteRetentionDays ${args.softDeleteRetentionDays} (currently ${currentRetention})`,
            );
          }
        }
        const destructive = reductions.length > 0;
        if (destructive) {
          requireConfirm(
            args,
            `recovery_services_vault.setBackupProperties with ${
              reductions.join(", ")
            }`,
          );
        }

        const base = [
          "backup",
          "vault",
          "backup-properties",
          "set",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];

        // Redundancy and soft delete MUST be separate invocations. When any
        // soft-delete flag is present, `az backup vault backup-properties set`
        // takes a different code path and prints "--backup-storage-redundancy …
        // will be ignored if provided" — so a combined call silently leaves the
        // redundancy unset while reporting success. Splitting is not tidiness.
        let storageArgs: string[] | undefined;
        if (
          args.backupStorageRedundancy || args.crossRegionRestore !== undefined
        ) {
          storageArgs = [...base];
          if (args.backupStorageRedundancy) {
            storageArgs.push(
              "--backup-storage-redundancy",
              args.backupStorageRedundancy,
            );
          }
          if (args.crossRegionRestore !== undefined) {
            storageArgs.push(
              "--cross-region-restore-flag",
              args.crossRegionRestore ? "True" : "False",
            );
          }
        }

        let softArgs: string[] | undefined;
        if (
          args.softDeleteState || args.softDeleteRetentionDays !== undefined
        ) {
          softArgs = [...base];
          if (args.softDeleteState) {
            softArgs.push("--soft-delete-feature-state", args.softDeleteState);
          }
          if (args.softDeleteRetentionDays !== undefined) {
            softArgs.push(
              "--soft-delete-duration",
              String(args.softDeleteRetentionDays),
            );
          }
        }

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "setBackupProperties",
            target: `${rg}/${args.name}`,
            destructive,
            note: destructive
              ? `${
                reductions.join(", ")
              }: a live run needs dryRun false and confirm true${
                irreversible ? " (AlwaysOn is permanent)" : ""
              }`
              : undefined,
            calls: [storageArgs, softArgs]
              .filter((a): a is string[] => a !== undefined)
              .map((a) => azCall(a, g.subscriptionId)),
          });
        }

        if (storageArgs) {
          await az(storageArgs, g.subscriptionId, azOpts(context));
          context.logger.info("Set storage properties on vault {name}", {
            name: args.name,
          });
        }

        if (softArgs) {
          try {
            await az(softArgs, g.subscriptionId, azOpts(context));
            context.logger.info("Set soft-delete properties on vault {name}", {
              name: args.name,
            });
          } catch (err) {
            // Vaults created recently have soft delete managed by the Vault API
            // rather than the backup API, and the backup API then refuses to
            // touch it. That state is AlwaysOn — strictly stronger than anything
            // this method could ask for — so treating it as fatal would block
            // enrollment over a property that is already at its safest setting.
            if (!isSoftDeleteOwnedByVaultApi(err)) throw err;
            context.logger.info(
              "Soft delete on {name} is managed by the Vault API and already at its strongest setting — leaving it alone",
              { name: args.name },
            );
          }
        }

        const vault = (await az(
          [
            "backup",
            "vault",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Record<string, unknown>;

        const enriched = await enrichWithStorage(
          vault,
          args.name,
          rg,
          g,
          context,
        );
        const handle = await context.writeResource(
          "vault",
          vaultInstanceName(rg, args.name),
          enriched,
        );
        return { dataHandles: [handle] };
      },
    },

    enableProtection: {
      description:
        "Enroll one or more virtual machines into vault protection under a backup policy. Fan-out: every VM is handled in a single execution, already-protected VMs are treated as success, and a failure on one VM does not abandon the rest. dryRun defaults true: VM names are resolved (reads only) and the enrollment calls are planned, not sent; pass dryRun false to enroll.",
      arguments: EnableProtectionArgs,
      execute: async (
        args: z.infer<typeof EnableProtectionArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const vmRg = args.vmResourceGroup || rg;

        const enrolled: string[] = [];
        const alreadyProtected: string[] = [];
        const failed: Array<{ vm: string; error: string }> = [];

        const enableArgs = (vmId: string): string[] => {
          const cmdArgs = [
            "backup",
            "protection",
            "enable-for-vm",
            "--vault-name",
            args.vaultName,
            "--resource-group",
            rg,
            "--policy-name",
            args.policyName,
            "--vm",
            vmId,
          ];
          if (args.excludeAllDataDisks) {
            cmdArgs.push("--exclude-all-data-disks", "true");
          }
          return cmdArgs;
        };

        if (args.dryRun) {
          // Resolving a VM id is a read; the enrollment itself is only planned.
          const calls = [];
          const unresolved: string[] = [];
          for (const vm of args.vms) {
            try {
              const vmId = await resolveVmId(vm, vmRg, g, context);
              calls.push(azCall(enableArgs(vmId), g.subscriptionId));
            } catch (err) {
              unresolved.push(`${vm}: ${String(err)}`);
            }
          }
          return await writePlannedChange(context, {
            method: "enableProtection",
            target: `${rg}/${args.vaultName}--enrollment`,
            calls,
            ...(unresolved.length
              ? { note: `Could not resolve: ${unresolved.join("; ")}` }
              : {}),
          });
        }

        for (const vm of args.vms) {
          try {
            const vmId = await resolveVmId(vm, vmRg, g, context);
            const cmdArgs = enableArgs(vmId);
            await az(cmdArgs, g.subscriptionId, azOpts(context));
            enrolled.push(vm);
            context.logger.info("Enrolled {vm} into {vault}/{policy}", {
              vm,
              vault: args.vaultName,
              policy: args.policyName,
            });
          } catch (err) {
            if (
              isAlreadyProtected(err) &&
              await protectedByThisVault(
                vm,
                vmRg,
                rg,
                args.vaultName,
                g,
                context,
              )
            ) {
              alreadyProtected.push(vm);
              context.logger.info(
                "{vm} is already protected by {vault} — leaving as is",
                { vm, vault: args.vaultName },
              );
            } else if (isAlreadyProtected(err)) {
              failed.push({
                vm,
                error:
                  `already protected, but not by vault ${args.vaultName} (another vault holds it): ${
                    String(err)
                  }`,
              });
              logWarning(
                context.logger,
                "{vm} is protected by another vault, not {vault}",
                { vm, vault: args.vaultName },
              );
            } else {
              failed.push({ vm, error: String(err) });
              context.logger.info("Could not enroll {vm}: {err}", {
                vm,
                err: String(err),
              });
            }
          }
        }

        const result = {
          vaultName: args.vaultName,
          resourceGroup: rg,
          policyName: args.policyName,
          requested: args.vms.length,
          enrolled,
          alreadyProtected,
          failed,
        };
        const handle = await context.writeResource(
          "protectionResult",
          vaultInstanceName(rg, args.vaultName, "enrollment"),
          result,
        );

        context.logger.info(
          "Enrollment complete: {enrolled} enrolled, {already} already protected, {failed} failed",
          {
            enrolled: enrolled.length,
            already: alreadyProtected.length,
            failed: failed.length,
          },
        );

        // The receipt is written before this throws, so a partial batch is
        // still inspectable in the data model rather than lost with the error.
        if (failed.length > 0) {
          throw new Error(
            `Protection enrollment failed for ${failed.length} of ${args.vms.length} VMs: ${
              failed.map((f) => f.vm).join(", ")
            }`,
          );
        }

        return { dataHandles: [handle] };
      },
    },
  },
};

/**
 * Resolve a VM name to its full ARM resource id, passing through anything
 * that already is one. `az backup protection enable-for-vm` accepts a bare
 * name only when the VM shares the vault's resource group, so resolving up
 * front is what lets a central vault protect VMs anywhere in the
 * subscription.
 */
async function resolveVmId(
  vm: string,
  vmResourceGroup: string,
  g: AzureGlobalArgs,
  context: AzureMethodContext,
): Promise<string> {
  if (vm.startsWith("/subscriptions/")) return vm;
  const shown = (await az(
    ["vm", "show", "--name", vm, "--resource-group", vmResourceGroup],
    g.subscriptionId,
    azOpts(context),
  )) as Record<string, unknown> | null;
  const id = shown?.id as string | undefined;
  if (!id) {
    throw new Error(
      `Could not resolve VM ${vm} in resource group ${vmResourceGroup}`,
    );
  }
  context.logger.info("Resolved {vm} to {id}", { vm, id });
  return id;
}

/**
 * Classify a `backup-properties set` failure as "soft delete on this vault is
 * owned by the Vault API". Azure returns this when the property was last written
 * through the newer vault API, which permanently hands ownership over; the state
 * it leaves behind is AlwaysOn, so there is nothing to remediate.
 */
function isSoftDeleteOwnedByVaultApi(err: unknown): boolean {
  const msg = String(err).toLowerCase();
  return (
    msg.includes("bmsusererrorsoftdeleteusevaultapi") ||
    (msg.includes("soft delete") && msg.includes("cannot be modified")) ||
    (msg.includes("soft delete") && msg.includes("vault api"))
  );
}

/**
 * Classify an `enable-for-vm` failure as "this VM is already protected".
 * Azure phrases this several ways and none of them match the generic
 * already-exists heuristic, so enrollment would otherwise report a
 * correctly-protected VM as a failure and fail an idempotent re-run.
 */
function isAlreadyProtected(err: unknown): boolean {
  const msg = String(err).toLowerCase();
  return (
    msg.includes("already protected") ||
    msg.includes("already backed up") ||
    msg.includes("already has a backup") ||
    msg.includes("alreadyprotected")
  );
}

/**
 * Whether the vault itself holds a backup item for this VM. "Already
 * protected" from enable-for-vm does not say BY WHICH vault: a VM protected
 * by another vault returns the same family of errors and must not be counted
 * as enrolled here.
 */
async function protectedByThisVault(
  vm: string,
  vmResourceGroup: string,
  vaultRg: string,
  vaultName: string,
  g: AzureGlobalArgs,
  context: AzureMethodContext,
): Promise<boolean> {
  try {
    const vmId = (await resolveVmId(vm, vmResourceGroup, g, context))
      .toLowerCase();
    const vmName = vmId.split("/").pop() ?? "";
    const items = (await az(
      [
        "backup",
        "item",
        "list",
        "--vault-name",
        vaultName,
        "--resource-group",
        vaultRg,
        "--backup-management-type",
        "AzureIaasVM",
      ],
      g.subscriptionId,
      azOpts(context),
    )) as Array<Record<string, unknown>> | null;
    return (items ?? []).some((item) => {
      const p = (item.properties ?? {}) as Record<string, unknown>;
      const source = String(p.virtualMachineId ?? p.sourceResourceId ?? "")
        .toLowerCase();
      return source
        ? source === vmId
        : String(p.friendlyName ?? "").toLowerCase() === vmName;
    });
  } catch (err) {
    logWarning(
      context.logger,
      "Could not verify which vault protects {vm}: {err}",
      { vm, err: String(err) },
    );
    return false;
  }
}

/** Read a vault, or null when it does not exist. */
async function showVault(
  name: string,
  rg: string,
  g: AzureGlobalArgs,
  context: AzureMethodContext,
): Promise<Record<string, unknown> | null> {
  try {
    return (await az(
      ["backup", "vault", "show", "--name", name, "--resource-group", rg],
      g.subscriptionId,
      azOpts(context),
    )) as Record<string, unknown> | null;
  } catch (err) {
    if (isAzNotFound(err)) return null;
    throw err;
  }
}

/** A vault's immutability state (Disabled / Unlocked / Locked), if set. */
function immutabilityStateOf(
  vault: Record<string, unknown> | null,
): string | undefined {
  const props = (vault?.properties ?? {}) as Record<string, unknown>;
  const sec = (props.securitySettings ?? {}) as Record<string, unknown>;
  const imm = (sec.immutabilitySettings ?? {}) as Record<string, unknown>;
  return typeof imm.state === "string" ? imm.state : undefined;
}

/**
 * The vault's current soft-delete retention in days, from
 * `backup-properties show`. Returns undefined when the properties are not
 * found or carry no retention value (the caller treats that as a possible
 * reduction). Any other read error (authorization, throttling) is rethrown,
 * so the shorter-retention gate never fails open.
 */
async function softDeleteRetentionOf(
  name: string,
  rg: string,
  g: AzureGlobalArgs,
  context: AzureMethodContext,
): Promise<number | undefined> {
  let props: Array<Record<string, unknown>> | Record<string, unknown> | null;
  try {
    props = (await az(
      [
        "backup",
        "vault",
        "backup-properties",
        "show",
        "--name",
        name,
        "--resource-group",
        rg,
      ],
      g.subscriptionId,
      azOpts(context),
    )) as Array<Record<string, unknown>> | Record<string, unknown> | null;
  } catch (err) {
    if (!isAzNotFound(err)) throw err;
    logWarning(
      context.logger,
      "The backup properties of {name} were not found; treating the retention change as a reduction",
      { name },
    );
    return undefined;
  }
  const entries = Array.isArray(props) ? props : props ? [props] : [];
  for (const e of entries) {
    const p = (e.properties as Record<string, unknown>) ?? e;
    const days = p.softDeleteRetentionPeriodInDays;
    if (typeof days === "number") return days;
  }
  logWarning(
    context.logger,
    "The soft-delete retention of {name} could not be read; treating the change as a reduction",
    { name },
  );
  return undefined;
}

/**
 * Merge the vault's backup storage redundancy configuration (from
 * `az backup vault backup-properties show`) into the vault object as
 * top-level `storageModelType` / `storageType` / … attributes. Storage
 * properties are informational; if the lookup fails the vault is
 * returned unmodified rather than failing the read.
 */
async function enrichWithStorage(
  vault: Record<string, unknown>,
  name: string,
  rg: string,
  g: AzureGlobalArgs,
  context: AzureMethodContext,
) {
  try {
    const props = (await az(
      [
        "backup",
        "vault",
        "backup-properties",
        "show",
        "--name",
        name,
        "--resource-group",
        rg,
      ],
      g.subscriptionId,
      azOpts(context),
    )) as Array<Record<string, unknown>> | Record<string, unknown> | null;

    const first = Array.isArray(props) ? props[0] : props;
    const p = (first?.properties as Record<string, unknown>) || first;
    if (p) {
      return {
        ...vault,
        storageModelType: p.storageModelType,
        storageType: p.storageType,
        storageTypeState: p.storageTypeState,
        crossRegionRestoreFlag: p.crossRegionRestoreFlag,
      };
    }
  } catch (err) {
    context.logger.info(
      "Could not read backup storage properties for {name}: {err}",
      { name, err: String(err) },
    );
  }
  return vault;
}
