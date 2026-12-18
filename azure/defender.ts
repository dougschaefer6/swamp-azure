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
  plannedChangeResource,
  requireConfirm,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";

// Raw Defender for Cloud record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const PricingSchema = z
  .object({
    name: z.string(),
    pricingTier: z.string().optional(),
    subPlan: z.string().nullish(),
    freeTrialRemainingTime: z.string().nullish(),
  })
  .passthrough();

// Raw Defender for Cloud record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const SecureScoreSchema = z
  .object({
    name: z.string(),
    displayName: z.string().nullish(),
    current: z.number().optional(),
    max: z.number().optional(),
    percentage: z.number().optional(),
    weight: z.number().optional(),
  })
  .passthrough();

// Raw Defender for Cloud record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const AssessmentSchema = z
  .object({
    name: z.string(),
    displayName: z.string().nullish(),
    status: z.record(z.string(), z.unknown()).nullish(),
    resourceDetails: z.record(z.string(), z.unknown()).nullish(),
  })
  .passthrough();

// Raw Defender for Cloud record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const AlertSchema = z
  .object({
    name: z.string(),
    alertDisplayName: z.string().nullish(),
    severity: z.string().nullish(),
    status: z.string().nullish(),
    timeGeneratedUtc: z.string().nullish(),
    description: z.string().nullish(),
  })
  .passthrough();

const ListPricingArgs = z.object({});

const SetPricingArgs = z.object({
  name: z
    .string()
    .describe(
      "Plan name, e.g. VirtualMachines, StorageAccounts, KeyVaults",
    ),
  tier: z
    .enum(["Free", "Standard"])
    .describe("Standard enables paid Defender protections"),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Required (with dryRun false) to move a plan to Free: that switches Defender protection off for the resource type. Not needed for Standard.",
  ),
});

/**
 * One instance name per assessment. An assessment's `name` is the
 * assessment-type key, which repeats on every assessed resource, so it is
 * qualified by the assessed resource's group and name (parsed from the id).
 */
function assessmentInstanceName(a: Record<string, unknown>): string {
  const id = String(a.id ?? "");
  const scope = id.split(/\/providers\/Microsoft\.Security\//i)[0];
  const rg = /\/resourceGroups\/([^/]+)/i.exec(scope)?.[1] ?? "subscription";
  const resource = scope.split("/").filter(Boolean).pop() ?? "unknown";
  return sanitizeInstanceName(`${rg}--${resource}--${a.name as string}`);
}

const ListSecureScoresArgs = z.object({});

const ListSecureScoreControlsArgs = z.object({});

const ListAssessmentsArgs = z.object({});

const ListAlertsArgs = z.object({});

/**
 * `@dougschaefer/azure-defender` model — Microsoft Defender for Cloud
 * posture and detections, wrapping the `az security` CLI. listPricing
 * reports which Defender plans are enabled (Free vs Standard) per
 * resource type and setPricing toggles a plan. listSecureScores and
 * listSecureScoreControls read the secure-score rollup and its
 * per-control breakdown. listAssessments enumerates security
 * recommendations and their healthy/unhealthy status; listAlerts
 * reads active security alerts (detections) with severity and state.
 * setPricing changes billing and protection coverage — moving a plan
 * to Standard enables paid Defender protections — so confirm intent
 * before running it.
 */
export const model = {
  type: "@dougschaefer/azure-defender",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. setPricing to tier Free (protection off) now also needs confirm: true. listAssessments keys each assessment <resourceGroup>--<resource>--<assessmentKey> (was the assessment key alone, which repeats on every assessed resource and overwrote all but one). globalArguments unchanged, so stored attributes carry over as-is.",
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
    pricing: {
      description: "Defender for Cloud plan (pricing tier) per resource type",
      schema: PricingSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    secureScore: {
      description: "Defender for Cloud secure score",
      schema: SecureScoreSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    assessment: {
      description: "Defender for Cloud security assessment (recommendation)",
      schema: AssessmentSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    alert: {
      description: "Defender for Cloud security alert (detection)",
      schema: AlertSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    listPricing: {
      description:
        "List Defender for Cloud plans (Free/Standard) per resource type.",
      arguments: ListPricingArgs,
      execute: async (
        _args: z.infer<typeof ListPricingArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const result = (await az(
          ["security", "pricing", "list"],
          g.subscriptionId,
          azOpts(context),
        )) as Record<string, unknown>;
        const pricings = ((result?.value ?? result) as Array<
          Record<string, unknown>
        >) ?? [];

        context.logger.info("Found {count} Defender plans", {
          count: pricings.length,
        });

        const handles = [];
        for (const p of pricings) {
          const handle = await context.writeResource(
            "pricing",
            sanitizeInstanceName(p.name as string),
            p,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    setPricing: {
      description:
        "Set a Defender plan's tier (Free or Standard) for a resource type. dryRun defaults true (plan only). Moving a plan to Free turns Defender protection off for that resource type, so a live Free run also needs confirm: true.",
      arguments: SetPricingArgs,
      execute: async (
        args: z.infer<typeof SetPricingArgs>,
        context: AzureMethodContext,
      ) => {
        const reducesProtection = args.tier === "Free";
        if (reducesProtection) {
          requireConfirm(args, `setPricing ${args.name} to Free`);
        }
        const g = context.globalArgs;
        context.logger.info("setPricing {name} to {tier}", {
          name: args.name,
          tier: args.tier,
        });
        const cmdArgs = [
          "security",
          "pricing",
          "create",
          "--name",
          args.name,
          "--tier",
          args.tier,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "setPricing",
            target: args.name,
            destructive: reducesProtection,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        const pricing =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Record<
            string,
            unknown
          >;

        context.logger.info("Set Defender plan {name} to {tier}", {
          name: args.name,
          tier: args.tier,
        });

        const handle = await context.writeResource(
          "pricing",
          sanitizeInstanceName(args.name),
          pricing,
        );
        return { dataHandles: [handle] };
      },
    },

    listSecureScores: {
      description: "List Defender for Cloud secure scores.",
      arguments: ListSecureScoresArgs,
      execute: async (
        _args: z.infer<typeof ListSecureScoresArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const scores = (await az(
          ["security", "secure-scores", "list"],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} secure scores", {
          count: scores.length,
        });

        const handles = [];
        for (const s of scores) {
          const handle = await context.writeResource(
            "secureScore",
            sanitizeInstanceName(s.name as string),
            s,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    listSecureScoreControls: {
      description: "List the per-control breakdown behind the secure score.",
      arguments: ListSecureScoreControlsArgs,
      execute: async (
        _args: z.infer<typeof ListSecureScoreControlsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const controls = (await az(
          ["security", "secure-score-controls", "list"],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} secure-score controls", {
          count: controls.length,
        });

        const handles = [];
        for (const c of controls) {
          const handle = await context.writeResource(
            "secureScore",
            sanitizeInstanceName(c.name as string),
            c,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    listAssessments: {
      description:
        "List Defender for Cloud security assessments (recommendations).",
      arguments: ListAssessmentsArgs,
      execute: async (
        _args: z.infer<typeof ListAssessmentsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const assessments = (await az(
          ["security", "assessment", "list"],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} security assessments", {
          count: assessments.length,
        });

        const handles = [];
        for (const a of assessments) {
          const handle = await context.writeResource(
            "assessment",
            assessmentInstanceName(a),
            a,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    listAlerts: {
      description: "List active Defender for Cloud security alerts.",
      arguments: ListAlertsArgs,
      execute: async (
        _args: z.infer<typeof ListAlertsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const alerts = (await az(
          ["security", "alert", "list"],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} security alerts", {
          count: alerts.length,
        });

        const handles = [];
        for (const a of alerts) {
          const handle = await context.writeResource(
            "alert",
            sanitizeInstanceName(a.name as string),
            a,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },
  },

  checks: {
    "subscription-accessible": {
      description:
        "Verify the target subscription is reachable from the active az session before changing Defender pricing.",
      labels: ["live"],
      appliesTo: ["setPricing"],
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
