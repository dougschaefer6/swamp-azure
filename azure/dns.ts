import { z } from "npm:zod@4.3.6";
import {
  convergeCreate,
  declaredTags,
  firstNonUpdatable,
  tagSetArgs,
} from "./_converge_create.ts";
import {
  assertNoAzFileExpansion,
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
  requireResourceGroup,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";

// Raw Azure DNS zone record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const ZoneSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    resourceGroup: z.string(),
    zoneType: z.string().optional(),
    numberOfRecordSets: z.number().optional(),
    nameServers: z.array(z.string()).optional(),
    location: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

// Raw Azure DNS record-set record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const RecordSetSchema = z
  .object({
    name: z.string(),
    type: z.string(),
    ttl: z.number().optional(),
    fqdn: z.string().optional(),
    aRecords: z.array(z.record(z.string(), z.unknown())).optional(),
    aaaaRecords: z.array(z.record(z.string(), z.unknown())).optional(),
    cnameRecord: z.record(z.string(), z.unknown()).optional().nullable(),
    mxRecords: z.array(z.record(z.string(), z.unknown())).optional(),
    txtRecords: z.array(z.record(z.string(), z.unknown())).optional(),
    nsRecords: z.array(z.record(z.string(), z.unknown())).optional(),
    srvRecords: z.array(z.record(z.string(), z.unknown())).optional(),
    ptrRecords: z.array(z.record(z.string(), z.unknown())).optional(),
    soaRecord: z.record(z.string(), z.unknown()).optional().nullable(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

/** Upper bound on `az network dns zone export` (a read; it should be quick). */
const EXPORT_TIMEOUT_MS = 10 * 60_000;

const ListZonesArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetZoneArgs = z.object({
  name: z.string().describe("DNS zone name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateZoneArgs = z.object({
  name: z.string().describe("DNS zone name, e.g. example.com"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z
    .string()
    .optional()
    .describe("Azure region (default: global)"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: z.boolean().default(false).describe(
    "Needed (with dryRun false) only when the zone already exists with different declared tags: the tags are updated in place with zone update.",
  ),
});

const DeleteZoneArgs = z.object({
  name: z.string().describe("DNS zone name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const SyncZoneArgs = z.object({
  name: z.string().describe("DNS zone name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const ListRecordsArgs = z.object({
  zoneName: z.string().describe("DNS zone name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const GetRecordArgs = z.object({
  zoneName: z.string().describe("DNS zone name"),
  name: z.string().describe("Record set name (e.g. 'www', '@' for apex)"),
  recordType: z
    .enum(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "PTR", "SOA"])
    .describe("Record type"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateRecordArgs = z.object({
  zoneName: z.string().describe("DNS zone name"),
  name: z.string().describe("Record set name (e.g. 'www', '@' for apex)"),
  recordType: z
    .enum(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "PTR"])
    .describe("Record type"),
  value: z
    .string()
    .describe(
      "Record value — IP address for A/AAAA, hostname for CNAME/NS/PTR, exchange for MX, text for TXT, target for SRV",
    ),
  ttl: z
    .number()
    .optional()
    .describe("Time to live in seconds (default: 3600)"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  preference: z
    .number()
    .optional()
    .describe("MX preference/priority (default: 10)"),
  priority: z
    .number()
    .optional()
    .describe("SRV priority (default: 0)"),
  weight: z
    .number()
    .optional()
    .describe("SRV weight (default: 0)"),
  port: z
    .number()
    .optional()
    .describe("SRV port (default: 0)"),
  dryRun: DryRunArg,
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "CNAME only: needed (with dryRun false) when the record set already points at a different target or has a different TTL, because a CNAME record set holds one target and setting it replaces the old one.",
    ),
});

const DeleteRecordArgs = z.object({
  zoneName: z.string().describe("DNS zone name"),
  name: z.string().describe("Record set name"),
  recordType: z
    .enum(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "PTR"])
    .describe("Record type"),
  value: z
    .string()
    .describe("Record value to remove"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  preference: z
    .number()
    .optional()
    .describe("MX preference (required for MX removal)"),
  priority: z
    .number()
    .optional()
    .describe("SRV priority (required for SRV removal)"),
  weight: z
    .number()
    .optional()
    .describe("SRV weight (required for SRV removal)"),
  port: z
    .number()
    .optional()
    .describe("SRV port (required for SRV removal)"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const DeleteRecordSetArgs = z.object({
  zoneName: z.string().describe("DNS zone name"),
  name: z.string().describe("Record set name"),
  recordType: z
    .enum(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "PTR", "SOA"])
    .describe("Record type"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ExportZoneArgs = z.object({
  zoneName: z.string().describe("DNS zone name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

/**
 * The single instance name of a DNS record: `<rg>--<zone>` for a zone and
 * `<rg>--<zone>--<name>--<type>` for a record set, so same-named zones in
 * different resource groups never overwrite each other.
 */
export function dnsInstanceName(
  rg: string,
  zone: string,
  name?: string,
  type?: string,
): string {
  return sanitizeInstanceName(
    [rg, zone, name, type].filter((p) => p !== undefined && p !== "").join(
      "--",
    ),
  );
}

/**
 * `@dougschaefer/azure-dns` model — Azure DNS zone and record-set
 * management, wrapping the `az network dns` CLI. Zone methods
 * (listZones, getZone, createZone, deleteZone, syncZone) cover both
 * public and private DNS zones with their delegating name servers,
 * record-set counts, and metadata. Record methods (listRecords,
 * getRecord, createRecord, deleteRecord, deleteRecordSet) operate on
 * the full Azure DNS record-type matrix — A, AAAA, CNAME, MX, NS,
 * PTR, SRV, TXT, SOA — including TTL changes and full record-set
 * removal. exportZone serializes a zone to BIND-format text for
 * backup or external review. Mutations apply immediately to live
 * resolution paths, so verify before touching production zones.
 */
export const model = {
  type: "@dougschaefer/azure-dns",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "createZone reads the zone first: an existing zone with matching declared tags sends nothing, a differing declared tag is changed with zone update (confirm true), and the zone is never re-created. " +
        "createRecord for CNAME now uses record-set cname set-record (the CLI has no cname add-record) after reading the record set: the same target sends nothing, a different target or TTL needs confirm true, and a read error other than not found stops the method. When no ttl is declared, a target change passes the record set's current TTL back, so set-record (whose --ttl defaults to 3600) never resets it. " +
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. zone records are now named <rg>--<zone> and recordSet records <rg>--<zone>--<name>--<type> (were without the resource group); plannedChange targets carry the resource group. globalArguments unchanged, so stored attributes carry over as-is.",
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
    zone: {
      description: "Azure DNS zone",
      schema: ZoneSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    recordSet: {
      description: "DNS record set within a zone",
      schema: RecordSetSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    listZones: {
      description:
        "List all DNS zones in a resource group (or all in the subscription if no resource group specified).",
      arguments: ListZonesArgs,
      execute: async (
        args: z.infer<typeof ListZonesArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["network", "dns", "zone", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const zones =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} DNS zones", { count: zones.length });

        const handles = [];
        for (const zone of zones) {
          const handle = await context.writeResource(
            "zone",
            dnsInstanceName(String(zone.resourceGroup), String(zone.name)),
            zone,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getZone: {
      description: "Get a single DNS zone.",
      arguments: GetZoneArgs,
      execute: async (
        args: z.infer<typeof GetZoneArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const zone = await az(
          [
            "network",
            "dns",
            "zone",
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
          "zone",
          dnsInstanceName(rg, args.name),
          zone,
        );
        return { dataHandles: [handle] };
      },
    },

    createZone: {
      description: "Create a DNS zone. dryRun defaults true (plan only).",
      arguments: CreateZoneArgs,
      execute: async (
        args: z.infer<typeof CreateZoneArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "dns",
          "zone",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];

        if (args.location) {
          cmdArgs.push("--location", args.location);
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = () =>
          az(
            [
              "network",
              "dns",
              "zone",
              "show",
              "--name",
              args.name,
              "--resource-group",
              rg,
            ],
            g.subscriptionId,
            azOpts(context),
          );
        const { dataHandles } = await convergeCreate(context, args, {
          method: "createZone",
          target: `${rg}/${args.name}`,
          what: `DNS zone ${rg}/${args.name}`,
          read: async () => (await show()) as Record<string, unknown> | null,
          // DNS zones are global resources: only the declared tags are
          // compared.
          desired: { tags: declaredTags(args.tags) },
          compare: { view: (c) => ({ tags: c.tags ?? {} }) },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          reread: show,
          childConfig: "every record set in the zone",
          applyDiff: (diff) => {
            const bad = firstNonUpdatable(diff, ["tags."]);
            if (bad) {
              return { refuse: `${bad} cannot be changed on an existing zone` };
            }
            const upd = [
              "network",
              "dns",
              "zone",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
              ...tagSetArgs(diff),
            ];
            return {
              calls: [azCall(upd, g.subscriptionId)],
              write: () => az(upd, g.subscriptionId, azOpts(context)),
            };
          },
          persist: (record) =>
            context.writeResource(
              "zone",
              dnsInstanceName(rg, args.name),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    deleteZone: {
      description:
        "Delete a DNS zone. dryRun defaults true; a live delete also needs confirm: true.",
      arguments: DeleteZoneArgs,
      execute: async (
        args: z.infer<typeof DeleteZoneArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "dns.deleteZone");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "dns",
          "zone",
          "delete",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--yes",
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteZone",
            target: `${rg}/${args.name}`,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        try {
          await az(cmdArgs, g.subscriptionId, azOpts(context));
        } catch (err) {
          if (!isAzNotFound(err)) throw err;
          context.logger.info("DNS zone {name} is already absent", {
            name: args.name,
          });
          return { dataHandles: [] };
        }

        context.logger.info("Deleted DNS zone {name}", { name: args.name });
        return { dataHandles: [] };
      },
    },

    syncZone: {
      description: "Refresh stored state for a DNS zone.",
      arguments: SyncZoneArgs,
      execute: async (
        args: z.infer<typeof SyncZoneArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const zone = await az(
          [
            "network",
            "dns",
            "zone",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );

        context.logger.info("Synced DNS zone {name}", { name: args.name });

        const handle = await context.writeResource(
          "zone",
          dnsInstanceName(rg, args.name),
          zone,
        );
        return { dataHandles: [handle] };
      },
    },

    // --- Record set operations ---

    listRecords: {
      description: "List all record sets in a DNS zone.",
      arguments: ListRecordsArgs,
      execute: async (
        args: z.infer<typeof ListRecordsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const records = (await az(
          [
            "network",
            "dns",
            "record-set",
            "list",
            "--zone-name",
            args.zoneName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} record sets in zone {zone}", {
          count: records.length,
          zone: args.zoneName,
        });

        const handles = [];
        for (const record of records) {
          const recordType = (record.type as string).split("/").pop() ||
            "unknown";
          const handle = await context.writeResource(
            "recordSet",
            dnsInstanceName(
              rg,
              args.zoneName,
              String(record.name),
              recordType,
            ),
            record,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getRecord: {
      description: "Get a specific record set from a DNS zone.",
      arguments: GetRecordArgs,
      execute: async (
        args: z.infer<typeof GetRecordArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const record = await az(
          [
            "network",
            "dns",
            "record-set",
            args.recordType.toLowerCase(),
            "show",
            "--zone-name",
            args.zoneName,
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );

        const handle = await context.writeResource(
          "recordSet",
          dnsInstanceName(rg, args.zoneName, args.name, args.recordType),
          record,
        );
        return { dataHandles: [handle] };
      },
    },

    createRecord: {
      description:
        "Add a record to a record set in a DNS zone. Creates the record set if it does not exist. A CNAME record set holds a single target, so CNAME uses set-record after reading the record set: the same target sends nothing, a different target replaces it and needs confirm: true. dryRun defaults true (plan only).",
      arguments: CreateRecordArgs,
      execute: async (
        args: z.infer<typeof CreateRecordArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        if (args.recordType === "CNAME") {
          // `az network dns record-set cname` has no add-record verb: a CNAME
          // set holds exactly one target, written with set-record.
          const setArgs = [
            "network",
            "dns",
            "record-set",
            "cname",
            "set-record",
            "--zone-name",
            args.zoneName,
            "--record-set-name",
            args.name,
            "--resource-group",
            rg,
            "--cname",
            args.value,
          ];
          if (args.ttl !== undefined) setArgs.push("--ttl", String(args.ttl));
          const { dataHandles } = await convergeCreate(context, args, {
            method: "createRecord",
            target: `${rg}/${args.zoneName}--${args.name}--CNAME`,
            what: `CNAME ${args.name} in ${args.zoneName}`,
            read: async () =>
              (await az(
                [
                  "network",
                  "dns",
                  "record-set",
                  "cname",
                  "show",
                  "--zone-name",
                  args.zoneName,
                  "--name",
                  args.name,
                  "--resource-group",
                  rg,
                ],
                g.subscriptionId,
                azOpts(context),
              )) as Record<string, unknown> | null,
            desired: {
              cname: args.value.replace(/\.$/, ""),
              ttl: args.ttl,
            },
            compare: {
              view: (c) => {
                const rec = (c.CNAMERecord ?? c.cnameRecord) as
                  | { cname?: string }
                  | undefined;
                return {
                  cname: String(rec?.cname ?? "").replace(/\.$/, ""),
                  ttl: c.TTL ?? c.ttl,
                };
              },
            },
            calls: [azCall(setArgs, g.subscriptionId)],
            write: () => az(setArgs, g.subscriptionId, azOpts(context)),
            // set-record is itself the targeted update: it replaces the one
            // target and nothing else. Its --ttl defaults to 3600 when
            // omitted, which would silently reset a record set's TTL, so when
            // no ttl was declared the current TTL is passed back unchanged.
            applyDiff: (_diff, cur) => {
              const currentTtl = cur.TTL ?? cur.ttl;
              const updArgs = args.ttl === undefined && currentTtl !== undefined
                ? [...setArgs, "--ttl", String(currentTtl)]
                : setArgs;
              return {
                calls: [azCall(updArgs, g.subscriptionId)],
                write: () => az(updArgs, g.subscriptionId, azOpts(context)),
              };
            },
            persist: (record) =>
              context.writeResource(
                "recordSet",
                dnsInstanceName(rg, args.zoneName, args.name, "CNAME"),
                record,
              ),
          });
          return { dataHandles };
        }
        const cmdArgs = [
          "network",
          "dns",
          "record-set",
          args.recordType.toLowerCase(),
          "add-record",
          "--zone-name",
          args.zoneName,
          "--record-set-name",
          args.name,
          "--resource-group",
          rg,
        ];

        if (args.ttl !== undefined) {
          cmdArgs.push("--ttl", String(args.ttl));
        }

        switch (args.recordType.toUpperCase()) {
          case "A":
            cmdArgs.push("--ipv4-address", args.value);
            break;
          case "AAAA":
            cmdArgs.push("--ipv6-address", args.value);
            break;
          case "MX":
            cmdArgs.push(
              "--exchange",
              args.value,
              "--preference",
              String(args.preference ?? 10),
            );
            break;
          case "TXT":
            cmdArgs.push("--value", args.value);
            break;
          case "NS":
            cmdArgs.push("--nsdname", args.value);
            break;
          case "SRV":
            cmdArgs.push(
              "--priority",
              String(args.priority ?? 0),
              "--weight",
              String(args.weight ?? 0),
              "--port",
              String(args.port ?? 0),
              "--target",
              args.value,
            );
            break;
          case "PTR":
            cmdArgs.push("--ptrdname", args.value);
            break;
        }

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "createRecord",
            target: `${rg}/${args.zoneName}--${args.name}--${args.recordType}`,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        const record = await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info(
          "Added {type} record '{name}' in zone {zone}",
          {
            type: args.recordType,
            name: args.name,
            zone: args.zoneName,
          },
        );

        const handle = await context.writeResource(
          "recordSet",
          dnsInstanceName(rg, args.zoneName, args.name, args.recordType),
          record,
        );
        return { dataHandles: [handle] };
      },
    },

    deleteRecord: {
      description:
        "Remove a single record from a record set in a DNS zone. dryRun defaults true; a live removal also needs confirm: true.",
      arguments: DeleteRecordArgs,
      execute: async (
        args: z.infer<typeof DeleteRecordArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "dns.deleteRecord");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "dns",
          "record-set",
          args.recordType.toLowerCase(),
          "remove-record",
          "--zone-name",
          args.zoneName,
          "--record-set-name",
          args.name,
          "--resource-group",
          rg,
        ];

        switch (args.recordType.toUpperCase()) {
          case "A":
            cmdArgs.push("--ipv4-address", args.value);
            break;
          case "AAAA":
            cmdArgs.push("--ipv6-address", args.value);
            break;
          case "CNAME":
            cmdArgs.push("--cname", args.value);
            break;
          case "MX":
            cmdArgs.push(
              "--exchange",
              args.value,
              "--preference",
              String(args.preference ?? 10),
            );
            break;
          case "TXT":
            cmdArgs.push("--value", args.value);
            break;
          case "NS":
            cmdArgs.push("--nsdname", args.value);
            break;
          case "SRV":
            cmdArgs.push(
              "--priority",
              String(args.priority ?? 0),
              "--weight",
              String(args.weight ?? 0),
              "--port",
              String(args.port ?? 0),
              "--target",
              args.value,
            );
            break;
          case "PTR":
            cmdArgs.push("--ptrdname", args.value);
            break;
        }

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteRecord",
            target: `${rg}/${args.zoneName}--${args.name}--${args.recordType}`,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        try {
          await az(cmdArgs, g.subscriptionId, azOpts(context));
        } catch (err) {
          if (!isAzNotFound(err)) throw err;
          context.logger.info(
            "{type} record set '{name}' in zone {zone} is already absent",
            { type: args.recordType, name: args.name, zone: args.zoneName },
          );
          return { dataHandles: [] };
        }

        context.logger.info(
          "Removed {type} record '{name}' from zone {zone}",
          {
            type: args.recordType,
            name: args.name,
            zone: args.zoneName,
          },
        );

        return { dataHandles: [] };
      },
    },

    deleteRecordSet: {
      description:
        "Delete an entire record set from a DNS zone. dryRun defaults true; a live delete also needs confirm: true.",
      arguments: DeleteRecordSetArgs,
      execute: async (
        args: z.infer<typeof DeleteRecordSetArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "dns.deleteRecordSet");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "network",
          "dns",
          "record-set",
          args.recordType.toLowerCase(),
          "delete",
          "--zone-name",
          args.zoneName,
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--yes",
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteRecordSet",
            target: `${rg}/${args.zoneName}--${args.name}--${args.recordType}`,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        try {
          await az(cmdArgs, g.subscriptionId, azOpts(context));
        } catch (err) {
          if (!isAzNotFound(err)) throw err;
          context.logger.info(
            "{type} record set '{name}' in zone {zone} is already absent",
            { type: args.recordType, name: args.name, zone: args.zoneName },
          );
          return { dataHandles: [] };
        }

        context.logger.info(
          "Deleted {type} record set '{name}' from zone {zone}",
          {
            type: args.recordType,
            name: args.name,
            zone: args.zoneName,
          },
        );

        return { dataHandles: [] };
      },
    },

    exportZone: {
      description:
        "Export a DNS zone as a zone file. Returns the zone file content as a string.",
      arguments: ExportZoneArgs,
      execute: async (
        args: z.infer<typeof ExportZoneArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);

        // Bounded and cancellable like every other az call: killed on run
        // cancellation (context.signal) or after EXPORT_TIMEOUT_MS.
        const timeout = AbortSignal.timeout(EXPORT_TIMEOUT_MS);
        const signal = context.signal
          ? AbortSignal.any([timeout, context.signal])
          : timeout;
        const exportArgs = [
          "network",
          "dns",
          "zone",
          "export",
          "--name",
          args.zoneName,
          "--resource-group",
          rg,
          ...(g.subscriptionId ? ["--subscription", g.subscriptionId] : []),
        ];
        assertNoAzFileExpansion(exportArgs);
        // swamp-quality-ignore deno-command: az zone export writes a zone file, not JSON; argv array, no shell
        const cmd = new Deno.Command("az", {
          args: exportArgs,
          stdout: "piped",
          stderr: "piped",
          signal,
        });

        let result: Deno.CommandOutput;
        try {
          result = await cmd.output();
        } catch (err) {
          if (signal.aborted) {
            throw new Error(
              `az network dns zone export ${
                context.signal?.aborted
                  ? "was cancelled"
                  : `timed out after ${EXPORT_TIMEOUT_MS} ms`
              }`,
            );
          }
          throw err;
        }
        const stderr = new TextDecoder().decode(result.stderr);

        if (signal.aborted) {
          throw new Error(
            `az network dns zone export ${
              context.signal?.aborted
                ? "was cancelled"
                : `timed out after ${EXPORT_TIMEOUT_MS} ms`
            }`,
          );
        }
        if (result.code !== 0) {
          throw new Error(`az network dns zone export failed: ${stderr}`);
        }

        const zoneFile = new TextDecoder().decode(result.stdout).trim();

        context.logger.info("Exported zone file for {zone}", {
          zone: args.zoneName,
        });

        return { zoneFile };
      },
    },
  },
};
