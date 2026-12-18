import { z } from "npm:zod@4.3.6";
import {
  az,
  azOpts,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  redactSecrets,
  requireResourceGroup,
  sanitizeInstanceName,
  stripQuery,
} from "./_helpers.ts";

/** Keys whose string value is a delivery endpoint URL that may embed a secret in its query string. */
const ENDPOINT_URL_KEY = /^endpoint(base)?url$/i;

/**
 * A copy of an event subscription safe to persist: every endpointUrl /
 * endpointBaseUrl (at any depth, including deliveryWithResourceIdentity)
 * loses its query string, where webhook secrets and SAS tokens live, and
 * secret-named keys are redacted.
 */
export function safeSubscription(sub: unknown): Record<string, unknown> {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[k] = ENDPOINT_URL_KEY.test(k) && typeof val === "string"
          ? stripQuery(val)
          : strip(val);
      }
      return out;
    }
    return v;
  };
  return redactSecrets(strip(sub)) as Record<string, unknown>;
}

// Raw Event Grid record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const TopicSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string().optional(),
    resourceGroup: z.string().optional(),
    endpoint: z.string().nullish(),
    provisioningState: z.string().optional(),
    publicNetworkAccess: z.string().nullish(),
    tags: z.record(z.string(), z.string()).nullish(),
  })
  .passthrough();

// Raw Event Grid record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const SystemTopicSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string().optional(),
    resourceGroup: z.string().optional(),
    source: z.string().nullish(),
    topicType: z.string().nullish(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

// Raw Event Grid record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const SubscriptionSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    topic: z.string().nullish(),
    provisioningState: z.string().optional(),
    destination: z.record(z.string(), z.unknown()).nullish(),
    eventDeliverySchema: z.string().nullish(),
  })
  .passthrough();

const ListTopicsArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetTopicArgs = z.object({
  name: z.string().describe("Topic name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncTopicArgs = z.object({
  name: z.string().describe("Topic name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const ListSystemTopicsArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const ListSubscriptionsArgs = z.object({
  sourceResourceId: z
    .string()
    .describe(
      "Full ARM id of the topic/system-topic/resource whose event subscriptions to list, e.g. /subscriptions/.../providers/Microsoft.EventGrid/topics/my-topic",
    ),
});

/** The resource group segment of an ARM resource id, when there is one. */
function rgFromId(id: unknown): string | undefined {
  const m = /\/resourceGroups\/([^/]+)/i.exec(String(id ?? ""));
  return m ? m[1] : undefined;
}

/**
 * The one instance name for Event Grid topic: resource group plus name, because the
 * name is only unique within a resource group (a subscription-wide list
 * would otherwise overwrite same-named Event Grid topics from different groups).
 */
function eventGridInstanceName(
  resourceGroup: unknown,
  ...names: string[]
): string {
  return sanitizeInstanceName(
    [String(resourceGroup ?? ""), ...names].join("--"),
  );
}

/**
 * `@dougschaefer/azure-eventgrid` model — read-only inventory of Event
 * Grid topology, wrapping the `az eventgrid` CLI. listTopics
 * enumerates custom topics across a subscription or resource group;
 * getTopic and syncTopic return or refresh a single one.
 * listSystemTopics enumerates system topics (the ones ARM creates for
 * platform events on Storage accounts, Key Vaults, etc.), and
 * listSubscriptions walks the event subscriptions attached to any
 * source resource by its full ARM id. The model is deliberately
 * read-only: no create/delete, and destination auth secrets are never
 * separately fetched (no get-delivery-attributes method by design) —
 * secrets belong in swamp vaults. Webhook endpoint URLs can embed
 * secrets in their query strings, so every stored subscription has the
 * query string removed from its endpointUrl and endpointBaseUrl, and
 * secret-named keys redacted.
 */
export const model = {
  type: "@dougschaefer/azure-eventgrid",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "globalArguments unchanged. Instance names are now <resourceGroup>--<topic> for topics and system topics, and <sourceResourceGroup>--<sourceName>--<subscription> for event subscriptions (lowercased), so same-named objects in different resource groups or on different sources no longer overwrite each other; read existing data under the new names after the next list or get. Stored event subscriptions no longer keep the query string of destination endpointUrl/endpointBaseUrl (where webhook secrets live), and secret-named keys are redacted.",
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
    topic: {
      description: "Event Grid custom topic",
      schema: TopicSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    systemTopic: {
      description: "Event Grid system topic for platform events",
      schema: SystemTopicSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    subscription: {
      description: "Event subscription on a source resource",
      schema: SubscriptionSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    listTopics: {
      description:
        "List Event Grid custom topics in a resource group (or subscription).",
      arguments: ListTopicsArgs,
      execute: async (
        args: z.infer<typeof ListTopicsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["eventgrid", "topic", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const topics =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} Event Grid topics", {
          count: topics.length,
        });

        const handles = [];
        for (const t of topics) {
          const handle = await context.writeResource(
            "topic",
            eventGridInstanceName(t.resourceGroup, t.name as string),
            t,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getTopic: {
      description: "Get a single Event Grid custom topic.",
      arguments: GetTopicArgs,
      execute: async (
        args: z.infer<typeof GetTopicArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("getTopic: reading {target}", {
          target: args.name,
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const topic = await az(
          [
            "eventgrid",
            "topic",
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
          "topic",
          eventGridInstanceName(rg, args.name),
          topic,
        );
        return { dataHandles: [handle] };
      },
    },

    syncTopic: {
      description:
        "Refresh the stored state of an Event Grid custom topic without making changes.",
      arguments: SyncTopicArgs,
      execute: async (
        args: z.infer<typeof SyncTopicArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const topic = await az(
          [
            "eventgrid",
            "topic",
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
          "topic",
          eventGridInstanceName(rg, args.name),
          topic,
        );
        context.logger.info("Synced Event Grid topic {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    listSystemTopics: {
      description:
        "List Event Grid system topics in a resource group (or subscription).",
      arguments: ListSystemTopicsArgs,
      execute: async (
        args: z.infer<typeof ListSystemTopicsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["eventgrid", "system-topic", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const systemTopics =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} Event Grid system topics", {
          count: systemTopics.length,
        });

        const handles = [];
        for (const st of systemTopics) {
          const handle = await context.writeResource(
            "systemTopic",
            eventGridInstanceName(st.resourceGroup, st.name as string),
            st,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    listSubscriptions: {
      description:
        "List event subscriptions attached to a source resource by its full ARM id.",
      arguments: ListSubscriptionsArgs,
      execute: async (
        args: z.infer<typeof ListSubscriptionsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const subscriptions = (await az(
          [
            "eventgrid",
            "event-subscription",
            "list",
            "--source-resource-id",
            args.sourceResourceId,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} event subscriptions on {source}", {
          count: subscriptions.length,
          source: args.sourceResourceId,
        });

        const handles = [];
        for (const sub of subscriptions) {
          const handle = await context.writeResource(
            "subscription",
            eventGridInstanceName(
              rgFromId(args.sourceResourceId),
              args.sourceResourceId.split("/").filter(Boolean).pop() ?? "",
              sub.name as string,
            ),
            safeSubscription(sub),
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },
  },
};
