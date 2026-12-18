import { z } from "npm:zod@4.3.6";
import {
  abortableSleep,
  az,
  azCall,
  azOpts,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  DryRunArg,
  plannedChangeResource,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";

// Raw resource provider record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const ResourceProviderSchema = z
  .object({
    id: z.string().optional(),
    namespace: z.string(),
    registrationState: z.string().optional(),
    registrationPolicy: z.string().optional(),
    resourceTypes: z.array(z.record(z.string(), z.unknown())).optional()
      .nullable(),
  })
  .passthrough();

const ListArgs = z.object({
  registeredOnly: z
    .boolean()
    .optional()
    .describe("Keep only namespaces already registered"),
});

const GetArgs = z.object({
  namespace: z
    .string()
    .describe("Provider namespace, e.g. Microsoft.RecoveryServices"),
});

const RegisterArgs = z.object({
  namespace: z
    .string()
    .describe("Provider namespace, e.g. Microsoft.RecoveryServices"),
  timeoutSeconds: z
    .number()
    .int()
    .default(300)
    .describe("How long to wait for registration to complete"),
  dryRun: DryRunArg,
});

/**
 * `@dougschaefer/azure-resource-provider` model — Azure resource provider
 * registration state, wrapping `az provider`. A subscription can only create
 * resources in namespaces it has registered, and a namespace never used before
 * is silently unregistered: the first attempt to create the resource fails with
 * MissingSubscriptionRegistration rather than anything that names the real
 * cause. That makes registration a genuine prerequisite step for provisioning
 * workflows, which is why it belongs in the data model instead of being
 * rediscovered by hand each time. list and get read current state; register is
 * idempotent and waits for the namespace to reach Registered, so a workflow can
 * depend on it and know the provider is usable when the step returns.
 * Unregistering is deliberately absent — it fails while any resource of the
 * namespace exists, and offering it would only invite that discovery in
 * production.
 */
export const model = {
  type: "@dougschaefer/azure-resource-provider",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "register defaults to dryRun: true (plan only, recorded as plannedChange). This model has no delete. globalArguments unchanged, so stored attributes carry over as-is. The registration wait stops promptly when the run is cancelled.",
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
    provider: {
      description:
        "An Azure resource provider namespace and its registration state",
      schema: ResourceProviderSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List resource providers in the subscription with their registration state.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const providers = (await az(
          ["provider", "list"],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        const rows = args.registeredOnly
          ? providers.filter(
            (p) => String(p.registrationState || "") === "Registered",
          )
          : providers;

        context.logger.info("Found {count} resource providers", {
          count: rows.length,
        });

        const handles = [];
        for (const p of rows) {
          const handle = await context.writeResource(
            "provider",
            sanitizeInstanceName(p.namespace as string),
            p,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get one resource provider and its registration state.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("get: reading {target}", {
          target: args.namespace,
        });
        const g = context.globalArgs;
        const provider = (await az(
          ["provider", "show", "--namespace", args.namespace],
          g.subscriptionId,
          azOpts(context),
        )) as Record<string, unknown>;

        const handle = await context.writeResource(
          "provider",
          sanitizeInstanceName(args.namespace),
          provider,
        );
        return { dataHandles: [handle] };
      },
    },

    register: {
      description:
        "Register a resource provider namespace and wait for it to reach Registered. Idempotent — an already-registered namespace returns immediately (no write, so the same with or without dryRun). dryRun defaults true: an unregistered namespace is read and the registration planned, not sent.",
      arguments: RegisterArgs,
      execute: async (
        args: z.infer<typeof RegisterArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;

        const show = async () =>
          (await az(
            ["provider", "show", "--namespace", args.namespace],
            g.subscriptionId,
            azOpts(context),
          )) as Record<string, unknown>;

        let provider = await show();
        if (String(provider.registrationState || "") === "Registered") {
          context.logger.info("{ns} is already registered", {
            ns: args.namespace,
          });
        } else if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "register",
            target: args.namespace,
            current: provider,
            calls: [
              azCall(
                ["provider", "register", "--namespace", args.namespace],
                g.subscriptionId,
              ),
            ],
          });
        } else {
          // --wait is not used: it polls with no ceiling, so a provider stuck in
          // Registering would hang the workflow instead of failing it.
          await az(
            ["provider", "register", "--namespace", args.namespace],
            g.subscriptionId,
            azOpts(context),
          );
          context.logger.info("Registering {ns} — waiting for completion", {
            ns: args.namespace,
          });

          const deadline = Date.now() + args.timeoutSeconds * 1000;
          while (Date.now() < deadline) {
            await abortableSleep(10000, context.signal);
            provider = await show();
            const state = String(provider.registrationState || "");
            if (state === "Registered") break;
            context.logger.info("{ns} is {state}", {
              ns: args.namespace,
              state,
            });
          }

          if (String(provider.registrationState || "") !== "Registered") {
            throw new Error(
              `${args.namespace} did not reach Registered within ${args.timeoutSeconds}s (state: ${provider.registrationState})`,
            );
          }
          context.logger.info("{ns} is now registered", { ns: args.namespace });
        }

        const handle = await context.writeResource(
          "provider",
          sanitizeInstanceName(args.namespace),
          provider,
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
