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
import { lastSegment, normLocation, skuName } from "./_resource_view.ts";

/**
 * The VNet name and public IP name a live Bastion host is bound to, read from
 * its first IP configuration (`subnet.id` is
 * `.../virtualNetworks/<vnet>/subnets/AzureBastionSubnet`).
 */
function bastionBinding(
  c: Record<string, unknown>,
): { vnet?: string; publicIp?: string } {
  const ipc = (c.ipConfigurations as Array<Record<string, unknown>> | undefined)
    ?.[0];
  const subnetId = (ipc?.subnet as { id?: string } | undefined)?.id;
  const pipId = (ipc?.publicIPAddress as { id?: string } | undefined)?.id;
  const m = subnetId ? /\/virtualNetworks\/([^/]+)/i.exec(subnetId) : null;
  return { vnet: m?.[1]?.toLowerCase(), publicIp: lastSegment(pipId) };
}

/** A raw ARM record read back from `az ... show`. */
type Rec = Record<string, unknown>;

// Raw Bastion host record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const BastionSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    sku: z.record(z.string(), z.unknown()).optional(),
    dnsName: z.string().optional(),
    ipConfigurations: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    enableTunneling: z.boolean().optional(),
    enableShareableLink: z.boolean().optional(),
    enableIpConnect: z.boolean().optional(),
    enableFileCopy: z.boolean().optional(),
    scaleUnits: z.number().optional(),
    provisioningState: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

const ListArgs = z.object({});

const GetArgs = z.object({
  name: z.string().describe("Bastion host name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Bastion host name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("Bastion host name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region"),
  vnetName: z
    .string()
    .describe("VNet name (must have AzureBastionSubnet)"),
  publicIpAddress: z
    .string()
    .describe("Public IP name or ID for the Bastion"),
  sku: z
    .enum(["Basic", "Standard"])
    .optional()
    .describe(
      "Bastion SKU. Basic on create when omitted; compared with an existing bastion only when passed.",
    ),
  enableTunneling: z
    .boolean()
    .optional()
    .describe("Enable native client tunneling (Standard SKU only)"),
  scaleUnits: z
    .number()
    .optional()
    .describe("Scale units (2-50, Standard SKU only)"),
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
  name: z.string().describe("Bastion host name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * `@dougschaefer/azure-bastion` model — Azure Bastion host lifecycle,
 * wrapping the `az network bastion` CLI. list enumerates Bastion hosts
 * across a subscription or resource group with SKU (Basic, Standard,
 * Premium, Developer), DNS name, IP configuration, and tunneling/
 * shareable-link/IP-connect/file-copy capability flags. get and sync
 * return or refresh a single Bastion. create provisions a Bastion
 * tied to an AzureBastionSubnet with the chosen SKU and scale units.
 * delete tears one down. Bastion is the jump-host plane for VM SSH
 * and RDP, so changes here affect how operators reach every VM in the
 * networks it serves.
 */
export const model = {
  type: "@dougschaefer/azure-bastion",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Create never re-sends the full create PUT for an existing resource that differs. Only the differing declared fields are changed, with bastion update (SKU, tunneling, scale units, tags), so its IP configuration; the VNet and public IP are now compared too stay untouched; a live update needs confirm: true. A difference in a field that cannot change in place (such as location) is refused: a dry run records the refusal with zero calls and a live run throws before sending anything. Declared tags are compared key by key; undeclared tags are ignored. " +
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. Live deletes are idempotent: a missing target is recorded as alreadyAbsent in a deletion record. " +
        "Instance names are now <resourceGroup>--<name> (child records <resourceGroup>--<parent>--<child>), so same-named resources in different resource groups no longer overwrite each other; records under the old name-only instance names stop being refreshed. " +
        "globalArguments unchanged, so stored attributes carry over as-is. " +
        "create now reads first (create is a create-or-update PUT): a matching resource is left alone with no write, a differing one is planned with its current state and the diff and needs confirm: true to change live, and a read error other than not-found fails the run before anything is sent. " +
        "Sku no longer has a schema default: Basic is applied only when creating, and an existing bastion is compared on SKU only when sku is passed. A SKU change uses the update shorthand --sku name=<sku>.",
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
    bastion: {
      description: "Azure Bastion host for secure VM access",
      schema: BastionSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deletion: deletionResource,
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description: "List all Bastion hosts in the subscription.",
      arguments: ListArgs,
      execute: async (
        _args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "bastion.list" });
        const g = context.globalArgs;
        const bastions = (await az(
          ["network", "bastion", "list"],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} Bastion hosts", {
          count: bastions.length,
        });

        const handles = [];
        for (const b of bastions) {
          const handle = await context.writeResource(
            "bastion",
            rgScopedName(resourceGroupOf(b), b.name as string),
            b,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single Bastion host.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "bastion.get" });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const b = await az(
          [
            "network",
            "bastion",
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
          "bastion",
          rgScopedName(rg, args.name),
          b,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a Bastion host without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "bastion.sync" });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const b = await az(
          [
            "network",
            "bastion",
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
          "bastion",
          rgScopedName(rg, args.name),
          b,
        );
        context.logger.info("Synced Bastion host {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create a Bastion host. Requires a VNet with an AzureBastionSubnet. Reads first: an existing resource that matches is left alone, one that differs has only its differing declared fields changed with a targeted update (needs confirm: true); a field that cannot be updated in place is refused rather than re-sending the create. dryRun defaults true (plan only).",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "bastion.create" });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "bastion",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--vnet-name",
          args.vnetName,
          "--public-ip-address",
          args.publicIpAddress,
          "--sku",
          args.sku ?? "Basic",
        ];

        if (args.enableTunneling) {
          cmdArgs.push("--enable-tunneling", "true");
        }
        if (args.scaleUnits) {
          cmdArgs.push("--scale-units", args.scaleUnits.toString());
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = [
          "network",
          "bastion",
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
          what: `Bastion host ${rg}/${args.name}`,
          read,
          desired: {
            location: normLocation(args.location),
            vnet: args.vnetName.toLowerCase(),
            publicIp: lastSegment(args.publicIpAddress),
            sku: args.sku,
            enableTunneling: args.enableTunneling,
            scaleUnits: args.scaleUnits,
            tags: declaredTags(args.tags),
          },
          compare: {
            view: (c) => ({
              location: normLocation(c.location),
              ...bastionBinding(c),
              sku: skuName(c.sku),
              enableTunneling: c.enableTunneling ?? false,
              scaleUnits: c.scaleUnits,
              tags: c.tags ?? {},
            }),
          },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          // SKU, tunneling, scale units and tags change with `bastion
          // update`; the region, VNet and public IP binding cannot change in
          // place.
          applyDiff: (diff) => {
            const bad = firstNonUpdatable(diff, [
              "sku",
              "enableTunneling",
              "scaleUnits",
              "tags.",
            ]);
            if (bad) {
              return { refuse: `${bad} cannot change without a full PUT` };
            }
            const changed = new Set(diff.map((d) => d.path));
            const upd = [
              "network",
              "bastion",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
            ];
            // `bastion update --sku` takes shorthand syntax (`name=<sku>`), unlike
            // `bastion create --sku <sku>`.
            if (changed.has("sku")) upd.push("--sku", `name=${args.sku}`);
            if (changed.has("enableTunneling")) {
              upd.push("--enable-tunneling", String(args.enableTunneling));
            }
            if (changed.has("scaleUnits") && args.scaleUnits !== undefined) {
              upd.push("--scale-units", String(args.scaleUnits));
            }
            upd.push(...tagSetArgs(diff));
            return {
              calls: [azCall(upd, g.subscriptionId)],
              write: () => az(upd, g.subscriptionId, azOpts(context)),
            };
          },
          childConfig: "its IP configuration (VNet and public IP binding)",
          reread: read,
          persist: (record) =>
            context.writeResource(
              "bastion",
              rgScopedName(rg, args.name),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    delete: {
      description:
        "Delete a Bastion host. dryRun defaults true (plan only); a live delete also needs confirm: true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "bastion.delete" });
        requireConfirm(args, "bastion.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "bastion",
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
          resourceType: "Bastion host",
          target: args.name,
          resourceGroup: rg,
          instanceName: rgScopedName(rg, args.name),
          run: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
        });
      },
    },
  },
};
