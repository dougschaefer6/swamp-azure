import { z } from "npm:zod@4.3.6";
import {
  az,
  azCall,
  azOpts,
  type AzureCheckContext,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  ConfirmArg,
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

// Raw Azure AI Search record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const SearchServiceSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string().optional(),
    sku: z.record(z.string(), z.unknown()).optional(),
    resourceGroup: z.string(),
    replicaCount: z.number().optional(),
    partitionCount: z.number().optional(),
    status: z.string().optional(),
    provisioningState: z.string().optional(),
    tags: z.record(z.string(), z.string()).nullish(),
  })
  .passthrough();

/** Summary of one list run: how many services, and whether paging was capped. */
const ListRunSchema = z.object({
  scope: z.string(),
  count: z.number(),
  pages: z.number(),
  truncated: z
    .boolean()
    .describe("True when nextLink paging stopped at the page cap"),
  listedAt: z.string(),
});

/**
 * Microsoft.Search management (ARM) api-version for the subscription-wide
 * list. Newest stable in Azure/azure-rest-api-specs:
 * specification/search/resource-manager/Microsoft.Search/Search/stable/2026-11-01
 * (the readme's default tag, package-2026-11-01).
 */
const SEARCH_API_VERSION = "2026-11-01";
/** Safety cap on ARM nextLink pages for one subscription-wide list. */
const MAX_LIST_PAGES = 50;

/** Resource group named in an ARM resource id, if any. */
function rgFromId(id: unknown): string | undefined {
  const m = /\/resourceGroups\/([^/]+)/i.exec(String(id ?? ""));
  return m?.[1];
}

/**
 * The one instance name for a search service: <resourceGroup>--<name>. Search
 * service names are globally unique today, but keying by group keeps a
 * subscription-wide list from ever overwriting and matches get/sync/create.
 */
function serviceInstanceName(rg: string, name: string): string {
  return sanitizeInstanceName(`${rg}--${name}`);
}

/**
 * One stored shape for a search service. The subscription-wide list reads ARM,
 * which nests replicaCount, partitionCount, status and the rest under
 * `properties`; `az search service list/show/create` returns them flattened at
 * the top level. Every write goes through this so the `service` spec holds a
 * single shape: `properties` is lifted to the top level (without overwriting a
 * top-level field) and dropped, and `resourceGroup` is always set.
 */
export function normalizeService(
  raw: Record<string, unknown>,
  rg: string,
): Record<string, unknown> {
  const { properties, ...top } = raw;
  const out: Record<string, unknown> = {};
  if (properties && typeof properties === "object") {
    Object.assign(out, properties as Record<string, unknown>);
  }
  Object.assign(out, top);
  out.resourceGroup = (top.resourceGroup as string | undefined) ?? rg;
  return out;
}

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("Search service name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Search service name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("Search service name (globally unique)"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region, e.g. eastus2"),
  sku: z
    .string()
    .default("basic")
    .describe("SKU: free, basic, standard, standard2, standard3"),
  replicaCount: z
    .number()
    .optional()
    .describe("Replica count (availability/QPS)"),
  partitionCount: z
    .number()
    .optional()
    .describe("Partition count (index size/throughput)"),
  dryRun: DryRunArg,
});

const DeleteArgs = z.object({
  name: z.string().describe("Search service name to delete"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * `@dougschaefer/azure-ai-search` model — Azure AI Search service
 * lifecycle, wrapping the `az search` CLI plus one ARM REST call for
 * the subscription-wide listing the CLI lacks (`az search service
 * list` requires a resource group). AI Search is the retrieval layer
 * behind Foundry RAG agents, so this is the natural companion to
 * `@dougschaefer/azure-ai-foundry`. list/get/sync read services with
 * SKU, replica/partition topology, and provisioning status; create
 * and delete manage the service itself and are idempotent. Admin and
 * query keys are deliberately never fetched — data-plane credentials
 * belong in swamp vaults, and index/document operations are data
 * plane and out of scope here.
 */
export const model = {
  type: "@dougschaefer/azure-ai-search",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. Service instances are now keyed <resourceGroup>--<name> (was <name>) by list, get, sync and create alike; list also writes a listRun record with a truncated flag. " +
        "create returns an existing service unchanged instead of re-sending the PUT, and its dry run reads first (an existing service plans zero calls). " +
        "Every service record is stored in one shape: the ARM shape from the subscription-wide list has its properties lifted to the top level like the az shape, and resourceGroup is always set. plannedChange targets are <resourceGroup>/<name>. " +
        "globalArguments unchanged, so stored attributes carry over as-is.",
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
    service: {
      description: "Azure AI Search service",
      schema: SearchServiceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    listRun: {
      description:
        "Summary of one list run: service count, pages read and whether paging was capped",
      schema: ListRunSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List AI Search services in a resource group, or subscription-wide via ARM when no resource group is given.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = args.resourceGroup || g.resourceGroup;
        const opts = azOpts(context);
        context.logger.info("Listing AI Search services in {scope}", {
          scope: rg ?? "subscription",
        });

        let services: Array<Record<string, unknown>>;
        let pages = 1;
        let truncated = false;
        if (rg) {
          services = (await az(
            ["search", "service", "list", "--resource-group", rg],
            g.subscriptionId,
            opts,
          )) as Array<Record<string, unknown>>;
        } else {
          // The CLI requires --resource-group; ARM does not. ARM pages the
          // list with nextLink: follow it up to the page cap.
          services = [];
          let next: string | undefined =
            `https://management.azure.com/subscriptions/${g.subscriptionId}` +
            `/providers/Microsoft.Search/searchServices` +
            `?api-version=${SEARCH_API_VERSION}`;
          pages = 0;
          while (next && pages < MAX_LIST_PAGES) {
            const response = (await az(
              ["rest", "--method", "get", "--url", next],
              undefined,
              opts,
            )) as {
              value?: Array<Record<string, unknown>>;
              nextLink?: string | null;
            } | null;
            services.push(...(response?.value ?? []));
            next = response?.nextLink || undefined;
            pages++;
          }
          truncated = Boolean(next);
          if (truncated) {
            logWarning(
              context.logger,
              "AI Search list stopped after {pages} pages; the list is truncated",
              { pages },
            );
          }
        }

        context.logger.info("Found {count} AI Search services", {
          count: services.length,
        });

        const handles = [];
        for (const s of services) {
          const sRg = (s.resourceGroup as string | undefined) ??
            rgFromId(s.id) ?? rg ?? "unknown";
          const handle = await context.writeResource(
            "service",
            serviceInstanceName(sRg, s.name as string),
            normalizeService(s, sRg),
          );
          handles.push(handle);
        }
        handles.push(
          await context.writeResource(
            "listRun",
            sanitizeInstanceName(`list-${rg ?? "subscription"}`),
            {
              scope: rg ?? "subscription",
              count: services.length,
              pages,
              truncated,
              listedAt: new Date().toISOString(),
            },
          ),
        );
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single AI Search service.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        context.logger.info("Getting AI Search service {name}", {
          name: args.name,
        });
        const service = await az(
          [
            "search",
            "service",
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
          "service",
          serviceInstanceName(rg, args.name),
          normalizeService(service as Record<string, unknown>, rg),
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of an AI Search service without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const service = await az(
          [
            "search",
            "service",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        context.logger.info("Synced AI Search service {name}", {
          name: args.name,
        });
        const handle = await context.writeResource(
          "service",
          serviceInstanceName(rg, args.name),
          normalizeService(service as Record<string, unknown>, rg),
        );
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create an AI Search service. Idempotent — when a service of the same name already exists in the resource group it is returned unchanged (create never modifies an existing service; az search service create would). Note the free SKU allows one service per subscription. dryRun defaults true (plan only); pass dryRun false to apply.",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "search",
          "service",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--sku",
          args.sku,
        ];
        if (args.replicaCount !== undefined) {
          cmdArgs.push("--replica-count", args.replicaCount.toString());
        }
        if (args.partitionCount !== undefined) {
          cmdArgs.push("--partition-count", args.partitionCount.toString());
        }

        context.logger.info("create AI Search service {name}", {
          name: args.name,
        });
        let service: Record<string, unknown>;
        const opts = azOpts(context);
        const showArgs = [
          "search",
          "service",
          "show",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        // `az search service create` is an ARM PUT: against an existing
        // service it would change SKU/replicas in place. Read first and
        // return an existing service unchanged.
        let existing: Record<string, unknown> | null = null;
        try {
          existing = (await az(showArgs, g.subscriptionId, opts)) as Record<
            string,
            unknown
          >;
        } catch (err) {
          if (!isAzNotFound(err)) throw err;
        }
        if (args.dryRun) {
          // The plan reflects what a live run would do: nothing when the
          // service already exists (create never modifies it).
          return await writePlannedChange(context, {
            method: "create",
            target: `${rg}/${args.name}`,
            calls: existing ? [] : [azCall(cmdArgs, g.subscriptionId)],
            ...(existing
              ? {
                current: existing,
                note:
                  "Service already exists; a live run returns it unchanged and sends no create.",
              }
              : {}),
          });
        }
        if (existing) {
          service = existing;
          context.logger.info(
            "AI Search service {name} already exists; returned unchanged (no create sent)",
            { name: args.name },
          );
        } else {
          try {
            service = (await az(cmdArgs, g.subscriptionId, opts)) as Record<
              string,
              unknown
            >;
            context.logger.info("Created AI Search service {name} ({sku})", {
              name: args.name,
              sku: args.sku,
            });
          } catch (err) {
            // A create racing another creator: converge on what exists.
            if (!isAzAlreadyExists(err)) throw err;
            service = (await az(showArgs, g.subscriptionId, opts)) as Record<
              string,
              unknown
            >;
            context.logger.info(
              "AI Search service {name} was created concurrently; returning it",
              { name: args.name },
            );
          }
        }

        const handle = await context.writeResource(
          "service",
          serviceInstanceName(rg, args.name),
          normalizeService(service as Record<string, unknown>, rg),
        );
        return { dataHandles: [handle] };
      },
    },

    delete: {
      description:
        "Delete an AI Search service and all its indexes. Idempotent — an already-absent service is not an error. Verify with get first. dryRun defaults true; a live delete needs dryRun false AND confirm true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "ai_search.delete");
        const g = context.globalArgs;
        context.logger.info("delete AI Search service {name}", {
          name: args.name,
        });
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "search",
          "service",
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
        try {
          await az(cmdArgs, g.subscriptionId, azOpts(context));
          context.logger.info("Deleted AI Search service {name}", {
            name: args.name,
          });
        } catch (err) {
          if (isAzNotFound(err)) {
            context.logger.info("AI Search service {name} already absent", {
              name: args.name,
            });
          } else {
            throw err;
          }
        }
        return { dataHandles: [] };
      },
    },
  },

  checks: {
    "subscription-accessible": {
      description:
        "Verify the target subscription is reachable from the active az session before changing search services.",
      labels: ["live"],
      appliesTo: ["create", "delete"],
      execute: async (context: AzureCheckContext) => {
        const g = context.globalArgs;
        try {
          await az(["account", "show"], g.subscriptionId, azOpts(context));
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [
              `Subscription ${g.subscriptionId} is not accessible from the active az session: ${
                String(err)
              }`,
            ],
          };
        }
      },
    },
  },
};
