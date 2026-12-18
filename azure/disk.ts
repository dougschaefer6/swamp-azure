import { z } from "npm:zod@4.3.6";
import {
  convergeCreate,
  declaredTags,
  firstNonUpdatable,
  tagSetArgs,
} from "./_converge_create.ts";
import { deletionResource, idempotentDelete } from "./_rg_scoped.ts";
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

// Raw managed disk record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const DiskSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    sku: z.record(z.string(), z.unknown())
      .optional(),
    diskSizeGb: z.number().optional(),
    diskState: z.string().optional(),
    osType: z.string().optional().nullable(),
    managedBy: z.string().optional().nullable(),
    timeCreated: z.string().optional(),
    provisioningState: z.string().optional(),
    zones: z.array(z.string()).optional(),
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
  name: z.string().describe("Disk name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Disk name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const ListOrphanedArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to scan across subscription."),
});

const CreateArgs = z.object({
  name: z.string().describe("Disk name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region"),
  sizeGb: z.number().describe("Disk size in GB"),
  sku: z
    .enum([
      "Premium_LRS",
      "StandardSSD_LRS",
      "Standard_LRS",
      "UltraSSD_LRS",
      "Premium_ZRS",
      "StandardSSD_ZRS",
    ])
    .optional()
    .describe(
      "Disk SKU. Default StandardSSD_LRS on create; compared with an existing disk only when supplied, so a bare re-run never plans a downgrade.",
    ),
  zone: z.string().optional().describe("Availability zone (1, 2, or 3)"),
  osType: z
    .enum(["Linux", "Windows"])
    .optional()
    .describe("OS type (for OS disks)"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "Needed (with dryRun false) only when a disk of this name already exists and differs from the requested location, size, SKU, zone, OS type or tags: create would change it in place.",
    ),
});

const DeleteArgs = z.object({
  name: z.string().describe("Disk name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * The one instance name for managed disk: resource group plus name, because the
 * name is only unique within a resource group (a subscription-wide list
 * would otherwise overwrite same-named managed disks from different groups).
 */
function diskInstanceName(resourceGroup: unknown, ...names: string[]): string {
  return sanitizeInstanceName(
    [String(resourceGroup ?? ""), ...names].join("--"),
  );
}

/**
 * `@dougschaefer/azure-disk` model — Azure managed-disk lifecycle,
 * wrapping the `az disk` CLI. list enumerates managed disks across a
 * subscription or resource group with SKU, size, state, OS type, and
 * the resource currently attached via managedBy. get and sync return
 * or refresh a single disk. listOrphaned filters for disks with no
 * managedBy attachment — the primary cost-cleanup target after VM
 * teardowns. create provisions a new managed disk (empty, from
 * snapshot, or from another disk) with chosen SKU, zones, and size.
 * delete removes a disk. Useful for the post-VM-delete cleanup
 * pattern where NIC, OS disk, and public IP are intentionally left
 * behind by `az vm delete`.
 */
export const model = {
  type: "@dougschaefer/azure-disk",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "create reads the disk first: an identical disk sends nothing and a read error other than not found stops the method. Only declared tag keys are compared. An existing disk is never re-created: a larger size, a different SKU or a differing declared tag is changed with disk update (confirm true); a smaller size, another location, zone or OS type is refused. delete reads first and writes a deletion record (deleted or alreadyAbsent); Deleted is logged only when a disk existed. " +
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. globalArguments unchanged, so stored attributes carry over as-is. " +
        "Instance names are now <resourceGroup>--<disk> (lowercased) for list, listOrphaned, get, sync and create, so same-named disks in different resource groups no longer overwrite each other; read existing data under the new names after the next list or get. " +
        "Dry-run plannedChange records are now named with the resource group (method-<rg>-<name>), so same-named dry runs in different resource groups no longer overwrite each other. sku no longer carries a schema default: StandardSSD_LRS is applied on create only, and an existing disk is compared on its SKU only when sku is supplied, so a bare re-run against a Premium disk converges instead of planning a downgrade.",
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
    deletion: deletionResource,
    disk: {
      description: "Azure managed disk",
      schema: DiskSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all managed disks in a resource group (or all in the subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["disk", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const disks =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} managed disks", {
          count: disks.length,
        });

        const handles = [];
        for (const disk of disks) {
          const handle = await context.writeResource(
            "disk",
            diskInstanceName(disk.resourceGroup, disk.name as string),
            disk,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single managed disk.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("get: reading {target}", { target: args.name });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const disk = await az(
          ["disk", "show", "--name", args.name, "--resource-group", rg],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "disk",
          diskInstanceName(rg, args.name),
          disk,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a managed disk without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const disk = await az(
          ["disk", "show", "--name", args.name, "--resource-group", rg],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "disk",
          diskInstanceName(rg, args.name),
          disk,
        );
        context.logger.info("Synced managed disk {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    listOrphaned: {
      description:
        "List managed disks that are not attached to any VM (diskState is Unattached).",
      arguments: ListOrphanedArgs,
      execute: async (
        args: z.infer<typeof ListOrphanedArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["disk", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const disks =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        const orphaned = disks.filter(
          (d) => d.diskState === "Unattached" || !d.managedBy,
        );

        context.logger.info(
          "Found {orphaned} orphaned disks out of {total} total",
          { orphaned: orphaned.length, total: disks.length },
        );

        const handles = [];
        for (const disk of orphaned) {
          const handle = await context.writeResource(
            "disk",
            diskInstanceName(disk.resourceGroup, disk.name as string),
            disk,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    create: {
      description:
        "Create a managed disk. dryRun defaults true (plan only); pass dryRun false to apply.",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "disk",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--size-gb",
          args.sizeGb.toString(),
          "--sku",
          args.sku ?? "StandardSSD_LRS",
        ];

        if (args.zone) cmdArgs.push("--zone", args.zone);
        if (args.osType) cmdArgs.push("--os-type", args.osType);
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = () =>
          az(
            ["disk", "show", "--name", args.name, "--resource-group", rg],
            g.subscriptionId,
            azOpts(context),
          );
        const { dataHandles } = await convergeCreate(context, args, {
          method: "create",
          target: `${rg}/${args.name}`,
          what: `Disk ${rg}/${args.name}`,
          read: async () => (await show()) as Record<string, unknown> | null,
          desired: {
            location: args.location.replace(/\s+/g, ""),
            sizeGb: args.sizeGb,
            sku: args.sku,
            zone: args.zone,
            osType: args.osType,
            tags: declaredTags(args.tags),
          },
          compare: {
            view: (c) => ({
              location: String(c.location ?? "").replace(/\s+/g, ""),
              sizeGb: c.diskSizeGb ?? c.diskSizeGB,
              sku: (c.sku as { name?: string } | undefined)?.name,
              zone: Array.isArray(c.zones) ? c.zones[0] : undefined,
              osType: c.osType,
              tags: c.tags ?? {},
            }),
          },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          childConfig:
            "its encryption, network access and performance settings and its VM attachment",
          applyDiff: (diff, current) => {
            const bad = firstNonUpdatable(diff, ["sizeGb", "sku", "tags."]);
            if (bad) {
              return {
                refuse: `${bad} cannot be changed on an existing disk`,
              };
            }
            const curSize = Number(
              current.diskSizeGb ?? current.diskSizeGB ?? 0,
            );
            if (
              diff.some((d) => d.path === "sizeGb") && args.sizeGb < curSize
            ) {
              return {
                refuse:
                  `a managed disk cannot shrink (${curSize} GB -> ${args.sizeGb} GB)`,
              };
            }
            const upd = [
              "disk",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
            ];
            if (diff.some((d) => d.path === "sizeGb")) {
              upd.push("--size-gb", String(args.sizeGb));
            }
            if (diff.some((d) => d.path === "sku")) {
              upd.push("--sku", args.sku!);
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
              "disk",
              diskInstanceName(rg, args.name),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    delete: {
      description:
        "Delete a managed disk. Disk must be unattached. dryRun defaults true; a live delete needs dryRun false AND confirm true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "disk.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "disk",
          "delete",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--yes",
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
          resourceType: "disk",
          target: args.name,
          resourceGroup: rg,
          instanceName: diskInstanceName(rg, args.name),
          // Read first: az disk delete succeeds on an absent disk, so the
          // show decides whether anything was actually deleted.
          run: async () => {
            await az(
              ["disk", "show", "--name", args.name, "--resource-group", rg],
              g.subscriptionId,
              azOpts(context),
            );
            await az(cmdArgs, g.subscriptionId, azOpts(context));
          },
        });
      },
    },
  },
};
