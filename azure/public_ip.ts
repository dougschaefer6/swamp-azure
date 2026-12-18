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
import { normLocation, skuName } from "./_resource_view.ts";

/** A raw ARM record read back from `az ... show`. */
type Rec = Record<string, unknown>;

// Raw public IP record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const PublicIpSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    publicIPAllocationMethod: z.string(),
    publicIPAddressVersion: z.string().optional(),
    ipAddress: z.string().optional().nullable(),
    sku: z.record(z.string(), z.unknown()).optional(),
    zones: z.array(z.string()).optional().nullable(),
    dnsSettings: z.record(z.string(), z.unknown()).optional().nullable(),
    ipConfiguration: z.record(z.string(), z.unknown()).optional().nullable(),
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
  name: z.string().describe("Public IP name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Public IP name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("Public IP name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region, e.g. eastus2"),
  sku: z
    .enum(["Basic", "Standard"])
    .optional()
    .describe(
      "SKU: Basic or Standard (Standard required for zones and LB Standard). Standard on create when omitted; compared with an existing IP only when passed.",
    ),
  allocation: z
    .enum(["Static", "Dynamic"])
    .optional()
    .describe(
      "Allocation method (Standard SKU requires Static). Static on create when omitted; compared with an existing IP only when passed.",
    ),
  version: z
    .enum(["IPv4", "IPv6"])
    .optional()
    .describe("IP version"),
  zone: z
    .array(z.string())
    .optional()
    .describe("Availability zones, e.g. ['1', '2', '3']"),
  dnsName: z
    .string()
    .optional()
    .describe(
      "DNS domain name label (creates <label>.<region>.cloudapp.azure.com)",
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
  name: z.string().describe("Public IP name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * `@dougschaefer/azure-public-ip` model — Public IP resource
 * lifecycle, wrapping the `az network public-ip` CLI. list enumerates
 * public IPs across a subscription or resource group with allocation
 * method (Static, Dynamic), version (IPv4, IPv6), SKU (Basic,
 * Standard), DNS settings, zones, and the resource currently
 * referencing them via ipConfiguration. get and sync return or
 * refresh one IP. create provisions a new public IP — the typical
 * input for VM NICs, Application Gateway frontends, Bastion hosts,
 * NAT gateways, and firewall frontends. delete removes a public IP.
 * Static-allocation Standard SKU IPs are the usual choice for
 * production workloads.
 */
export const model = {
  type: "@dougschaefer/azure-public-ip",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Create never re-sends the full create PUT for an existing resource that differs. Only the differing declared fields are changed, with public-ip update (SKU, allocation, DNS label, tags), so its association stay untouched; a live update needs confirm: true. A difference in a field that cannot change in place (such as location) is refused: a dry run records the refusal with zero calls and a live run throws before sending anything. Declared tags are compared key by key; undeclared tags are ignored. " +
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. Live deletes are idempotent: a missing target is recorded as alreadyAbsent in a deletion record. " +
        "Instance names are now <resourceGroup>--<name> (child records <resourceGroup>--<parent>--<child>), so same-named resources in different resource groups no longer overwrite each other; records under the old name-only instance names stop being refreshed. " +
        "globalArguments unchanged, so stored attributes carry over as-is. " +
        "create now reads first (create is a create-or-update PUT): a matching resource is left alone with no write, a differing one is planned with its current state and the diff and needs confirm: true to change live, and a read error other than not-found fails the run before anything is sent. " +
        "Sku and allocation no longer have schema defaults: Standard and Static are applied only when creating, and an existing IP is compared on them only when they are passed, so a bare re-run never plans a downgrade.",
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
    publicIp: {
      description: "Azure public IP address",
      schema: PublicIpSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deletion: deletionResource,
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all public IP addresses in a resource group (or all in the subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "public_ip.list" });
        const g = context.globalArgs;
        const cmdArgs = ["network", "public-ip", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const ips =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} public IPs", { count: ips.length });

        const handles = [];
        for (const ip of ips) {
          const handle = await context.writeResource(
            "publicIp",
            rgScopedName(resourceGroupOf(ip, rg), ip.name as string),
            ip,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single public IP address.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "public_ip.get" });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const ip = await az(
          [
            "network",
            "public-ip",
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
          "publicIp",
          rgScopedName(rg, args.name),
          ip,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a public IP address without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "public_ip.sync" });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const ip = await az(
          [
            "network",
            "public-ip",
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
          "publicIp",
          rgScopedName(rg, args.name),
          ip,
        );
        context.logger.info("Synced public IP {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create a public IP address. Reads first: an existing resource that matches is left alone, one that differs has only its differing declared fields changed with a targeted update (needs confirm: true); a field that cannot be updated in place is refused rather than re-sending the create. dryRun defaults true (plan only).",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "public_ip.create" });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "public-ip",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--sku",
          args.sku ?? "Standard",
          "--allocation-method",
          args.allocation ?? "Static",
        ];

        if (args.version) {
          cmdArgs.push("--version", args.version);
        }
        if (args.zone) {
          cmdArgs.push("--zone", ...args.zone);
        }
        if (args.dnsName) {
          cmdArgs.push("--dns-name", args.dnsName);
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = [
          "network",
          "public-ip",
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
          what: `Public IP ${rg}/${args.name}`,
          read,
          desired: {
            location: normLocation(args.location),
            sku: args.sku,
            allocation: args.allocation,
            version: args.version,
            zones: args.zone,
            dnsName: args.dnsName,
            tags: declaredTags(args.tags),
          },
          compare: {
            view: (c) => ({
              location: normLocation(c.location),
              sku: skuName(c.sku),
              allocation: c.publicIPAllocationMethod,
              version: c.publicIPAddressVersion,
              zones: c.zones ?? [],
              dnsName: (c.dnsSettings as Rec | undefined)?.domainNameLabel,
              tags: c.tags ?? {},
            }),
          },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          // SKU, allocation, DNS label and tags change with `public-ip
          // update`; the region, IP version and zones are fixed at creation.
          applyDiff: (diff) => {
            const bad = firstNonUpdatable(diff, [
              "sku",
              "allocation",
              "dnsName",
              "tags.",
            ]);
            if (bad) {
              return { refuse: `${bad} cannot change without a full PUT` };
            }
            const changed = new Set(diff.map((d) => d.path));
            const upd = [
              "network",
              "public-ip",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
            ];
            if (changed.has("sku")) {
              upd.push("--sku", String(args.sku));
            }
            if (changed.has("allocation")) {
              upd.push("--allocation-method", String(args.allocation));
            }
            if (changed.has("dnsName")) {
              upd.push("--dns-name", String(args.dnsName));
            }
            upd.push(...tagSetArgs(diff));
            return {
              calls: [azCall(upd, g.subscriptionId)],
              write: () => az(upd, g.subscriptionId, azOpts(context)),
            };
          },
          childConfig:
            "its association with the NIC, gateway or load balancer that uses it",
          reread: read,
          persist: (record) =>
            context.writeResource(
              "publicIp",
              rgScopedName(rg, args.name),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    delete: {
      description:
        "Delete a public IP address. dryRun defaults true (plan only); a live delete also needs confirm: true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", { method: "public_ip.delete" });
        requireConfirm(args, "public_ip.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "public-ip",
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
          resourceType: "public IP",
          target: args.name,
          resourceGroup: rg,
          instanceName: rgScopedName(rg, args.name),
          run: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
        });
      },
    },
  },
};
