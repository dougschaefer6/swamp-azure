import { z } from "npm:zod@4.3.6";
import {
  armRequest,
  asAzOpts,
  az,
  type AzOptions,
  azOpts,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  logWarning,
  sanitizeInstanceName,
} from "./_helpers.ts";

/**
 * Cost Management api-version for every Microsoft.CostManagement call. GA
 * 2026-06-01 keeps the query request/response contract of 2023-03-01
 * (columns, rows, nextLink) and adds the benefitRecommendations and
 * markupRules reads used below.
 */
const COST_API = "2026-06-01";
/** Safety cap on Cost Management nextLink pages for one query. */
const MAX_COST_PAGES = 50;
const GRAPH_API = "2022-10-01";
const ADVISOR_API = "2023-01-01";
const CONSUMPTION_API = "2024-08-01";
const NETWORK_API = "2023-09-01";
const ARM = "https://management.azure.com";

/** Hours in an average month — used to annualize hourly meter rates. */
const HOURS_PER_MONTH = 730;
/** Throughput of one vWAN S2S/P2S scale unit, in megabits per second. */
const MBPS_PER_SCALE_UNIT = 500;

const CostQuerySchema = z
  .object({
    subscriptionId: z.string(),
    groupBy: z.string(),
    granularity: z.string(),
    from: z.string(),
    to: z.string(),
    currency: z.string().optional(),
    totalCost: z.number(),
    rowCount: z.number(),
    rows: z.array(z.record(z.string(), z.unknown())),
    truncated: z
      .boolean()
      .describe("True when paging stopped at the page cap; rows are partial"),
    pages: z.number(),
    queriedAt: z.string(),
  });

const UtilizationSchema = z
  .object({
    name: z.string(),
    id: z.string(),
    resourceGroup: z.string(),
    vmSize: z.string(),
    powerState: z.string().optional(),
    days: z.number(),
    avgCpuPercent: z.number().nullable(),
    maxCpuPercent: z.number().nullable(),
    networkInGb: z.number().nullable(),
    networkOutGb: z.number().nullable(),
    verdict: z.string(),
    metricErrors: z
      .array(z.string())
      .describe("Metric queries that failed (as opposed to returning no data)"),
    measuredAt: z.string(),
  });

const FindingSchema = z
  .object({
    category: z.string(),
    severity: z.string(),
    resource: z.string(),
    resourceType: z.string().optional(),
    detail: z.string(),
    estimatedMonthlySavingsUsd: z.number().nullable(),
    evidence: z.record(z.string(), z.unknown()).optional(),
    foundAt: z.string(),
  });

/**
 * A part of an audit that was not assessed. `reason` separates a failed call
 * ("error") from a check that ran but had no data to judge ("no-data").
 */
const SkippedSchema = z.object({
  scope: z.string(),
  error: z.string(),
  reason: z.enum(["error", "no-data"]).optional(),
});

const AuditSchema = z
  .object({
    subscriptionId: z.string(),
    scope: z.string(),
    findingCount: z.number(),
    estimatedMonthlySavingsUsd: z.number(),
    findings: z.array(FindingSchema),
    complete: z
      .boolean()
      .describe("False when any part was skipped or the sweep was truncated"),
    skipped: z.array(SkippedSchema),
    truncated: z.boolean().optional(),
    auditedAt: z.string(),
  });

/** One summarised benefit (savings plan / reservation) recommendation. */
const BenefitRecommendationSchema = z.object({
  id: z.unknown(),
  kind: z.unknown(),
  scope: z.unknown(),
  armSkuName: z.unknown(),
  term: z.unknown(),
  lookBackPeriod: z.unknown(),
  currencyCode: z.unknown(),
  costWithoutBenefit: z.unknown(),
  commitmentAmount: z.unknown(),
  commitmentGranularity: z.unknown(),
  savingsAmount: z.unknown(),
  savingsPercentage: z.unknown(),
  coveragePercentage: z.unknown(),
  subscriptionId: z.unknown(),
  managementGroupId: z.unknown(),
  allRecommendationDetails: z.unknown(),
});

const BenefitRecommendationsSchema = z.object({
  billingScope: z.string(),
  filter: z.string(),
  count: z.number(),
  recommendations: z.array(BenefitRecommendationSchema),
  truncated: z.boolean().describe("True when paging stopped at the page cap"),
  fetchedAt: z.string(),
});

/** One partner markup rule on an MCA billing profile. */
const MarkupRuleSchema = z.object({
  name: z.unknown(),
  description: z.unknown(),
  percentage: z.unknown(),
  startDate: z.unknown(),
  endDate: z.unknown(),
  customerDetails: z.unknown(),
});

const MarkupRulesSchema = z.object({
  billingAccountId: z.string(),
  billingProfileId: z.string(),
  count: z.number(),
  rules: z.array(MarkupRuleSchema),
  truncated: z.boolean().describe("True when paging stopped at the page cap"),
  fetchedAt: z.string(),
});

const AdvisorSchema = z
  .object({
    subscriptionId: z.string(),
    costRecommendations: z.array(z.record(z.string(), z.unknown())),
    reservationRecommendations: z.array(z.record(z.string(), z.unknown())),
    complete: z
      .boolean()
      .describe("False when a recommendation source failed or was truncated"),
    truncated: z.boolean(),
    skipped: z.array(SkippedSchema),
    fetchedAt: z.string(),
  });

/**
 * Follow ARM `nextLink` paging for a GET list, returning every `value` item.
 * Bounded by {@link MAX_COST_PAGES} so a misbehaving service cannot loop.
 */
async function armListAll(
  url: string,
  signal?: AbortSignal | AzOptions,
): Promise<{ items: Array<Record<string, unknown>>; truncated: boolean }> {
  const items: Array<Record<string, unknown>> = [];
  let next: string | undefined = url;
  for (let page = 0; next && page < MAX_COST_PAGES; page++) {
    const res = (await armRequest("GET", next, undefined, asAzOpts(signal))) as
      | {
        value?: Array<Record<string, unknown>>;
        nextLink?: string | null;
      }
      | null;
    items.push(...(res?.value ?? []));
    next = res?.nextLink ?? undefined;
  }
  return { items, truncated: Boolean(next) };
}

/**
 * Build the benefitRecommendations `$filter`. Values come from zod enums or a
 * GUID-shaped management group id, so no quoting beyond the literal quotes is
 * needed.
 */
function buildBenefitFilter(opts: {
  scope: "Single" | "Shared" | "ManagementGroup";
  lookBackPeriod: string;
  term: string;
  managementGroupId?: string;
}): string {
  const parts = [`properties/scope eq '${opts.scope}'`];
  if (opts.scope === "ManagementGroup") {
    if (!opts.managementGroupId) {
      throw new Error(
        "managementGroupId is required when scope is ManagementGroup",
      );
    }
    const mg = opts.managementGroupId.startsWith("/providers/")
      ? opts.managementGroupId
      : `/providers/Microsoft.Management/managementGroups/${opts.managementGroupId}`;
    parts.push(`properties/managementGroupId eq '${mg}'`);
  }
  parts.push(`properties/lookBackPeriod eq '${opts.lookBackPeriod}'`);
  parts.push(`properties/term eq '${opts.term}'`);
  return parts.join(" AND ");
}

/**
 * POST to Cost Management, retrying HTTP 429. The query API throttles hard
 * (a handful of calls per minute per scope), and paging fires calls back to
 * back, so each 429 waits 15s, 30s, then 60s before giving up. Each request
 * is bounded by the HTTP timeout in {@link armRequest}, and a backoff wait
 * ends early (rejecting) when `signal` aborts, so a cancelled run does not
 * sit out the full backoff.
 */
async function costPost(
  url: string,
  body: unknown,
  signal?: AbortSignal | AzOptions,
): Promise<unknown> {
  const waits = [15_000, 30_000, 60_000];
  for (let attempt = 0;; attempt++) {
    try {
      return await armRequest("POST", url, body, asAzOpts(signal));
    } catch (err) {
      if (attempt >= waits.length || !/ARM POST 429/.test(String(err))) {
        throw err;
      }
      await abortableDelay(waits[attempt], asAzOpts(signal).signal);
    }
  }
}

/** Wait `ms`, rejecting as soon as `signal` aborts. */
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** ISO timestamp for `days` ago, floored to midnight UTC. */
function daysAgoIso(days: number): string {
  const d = new Date(Date.now() - days * 86400000);
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}

function nowIso(): string {
  return new Date().toISOString();
}

function round(n: number, dp = 2): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}

/**
 * Result of one metric read: `value` is null when the query succeeded but the
 * resource emitted no data; `error` is set when the query itself failed.
 * Callers must keep the two apart: "no data" is a finding, a failed query is
 * a part of the sweep that was not assessed.
 */
interface MetricRead {
  value: number | null;
  error?: string;
}

/**
 * Pull a single Azure Monitor metric for a resource and reduce the requested
 * aggregation to one number. A resource with no metric data (a deallocated VM
 * emits nothing) yields `{ value: null }`; a failed query yields
 * `{ value: null, error }`, so neither fails the whole sweep and neither is
 * mistaken for the other.
 *
 * Both `--start-time` and `--end-time` are always passed. Given only a start,
 * `az monitor metrics list` defaults the window to start + 1 hour rather than
 * start-to-now, which silently collapses a 30-day request to a single sample
 * and badly understates totals and peaks.
 */
async function metric(
  resourceId: string,
  metricName: string,
  aggregation: "Average" | "Maximum" | "Total",
  days: number,
  subscriptionId: string,
  interval = "P1D",
  signal?: AbortSignal | AzOptions,
): Promise<MetricRead> {
  try {
    const res = (await az(
      [
        "monitor",
        "metrics",
        "list",
        "--resource",
        resourceId,
        "--metric",
        metricName,
        "--interval",
        interval,
        "--start-time",
        daysAgoIso(days),
        "--end-time",
        nowIso(),
        "--aggregation",
        aggregation,
      ],
      subscriptionId,
      asAzOpts(signal),
    )) as {
      value?: Array<{
        timeseries?: Array<{ data?: Array<Record<string, number>> }>;
      }>;
    } | null;

    const points = res?.value?.[0]?.timeseries?.[0]?.data ?? [];
    const key = aggregation.toLowerCase();
    const vals = points
      .map((p) => p[key])
      .filter((v): v is number => typeof v === "number");
    if (vals.length === 0) return { value: null };

    if (aggregation === "Maximum") return { value: Math.max(...vals) };
    if (aggregation === "Total") {
      return { value: vals.reduce((a, b) => a + b, 0) };
    }
    return { value: vals.reduce((a, b) => a + b, 0) / vals.length };
  } catch (err) {
    return { value: null, error: String(err) };
  }
}

/**
 * Pull a metric split by a dimension (for example tunnel bytes per
 * ConnectionName) and total each series over the window. Used instead of the
 * cumulative byte counters on a gateway resource, which reset whenever the
 * gateway is re-provisioned and therefore read as zero for links that are
 * demonstrably carrying traffic.
 */
async function metricByDimension(
  resourceId: string,
  metricName: string,
  dimension: string,
  days: number,
  subscriptionId: string,
  interval = "PT6H",
  signal?: AbortSignal | AzOptions,
): Promise<{ values: Map<string, number>; error?: string }> {
  const out = new Map<string, number>();
  try {
    const res = (await az(
      [
        "monitor",
        "metrics",
        "list",
        "--resource",
        resourceId,
        "--metric",
        metricName,
        "--interval",
        interval,
        "--start-time",
        daysAgoIso(days),
        "--end-time",
        nowIso(),
        "--aggregation",
        "Total",
        "--filter",
        `${dimension} eq '*'`,
      ],
      subscriptionId,
      asAzOpts(signal),
    )) as {
      value?: Array<{
        timeseries?: Array<{
          metadatavalues?: Array<
            { name?: { value?: string } | string; value?: string }
          >;
          data?: Array<Record<string, number>>;
        }>;
      }>;
    } | null;

    for (const m of res?.value ?? []) {
      for (const series of m.timeseries ?? []) {
        const meta = series.metadatavalues?.[0];
        const key = typeof meta?.name === "string"
          ? meta.value
          : (meta?.name as { value?: string } | undefined)?.value
          ? meta?.value
          : undefined;
        if (!key) continue;
        const total = (series.data ?? []).reduce(
          (s, p) => s + (typeof p.total === "number" ? p.total : 0),
          0,
        );
        out.set(key, (out.get(key) ?? 0) + total);
      }
    }
  } catch (err) {
    return { values: out, error: String(err) };
  }
  return { values: out };
}

const QueryCostsArgs = z.object({
  groupBy: z
    .enum([
      "ServiceName",
      "ResourceId",
      "ResourceType",
      "ResourceGroupName",
      "Meter",
      "MeterCategory",
    ])
    .default("ServiceName")
    .describe("Dimension to slice cost by"),
  granularity: z
    .enum(["None", "Daily", "Monthly"])
    .default("Monthly")
    .describe("Time bucketing. None returns a single total per group."),
  days: z
    .number()
    .int()
    .min(1)
    .max(365)
    .default(90)
    .describe("Look-back window in days"),
});

const VmUtilizationArgs = z.object({
  days: z
    .number()
    .int()
    .min(1)
    .max(90)
    .default(30)
    .describe("Look-back window in days"),
  resourceGroup: z
    .string()
    .optional()
    .describe(
      "Limit to a resource group. Omit to sweep the subscription.",
    ),
});

const AuditNetworkSpendArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Hub resource group holding the firewall and gateways"),
  days: z
    .number()
    .int()
    .min(1)
    .max(90)
    .default(30)
    .describe(
      "Look-back window in days for throughput and link-liveness checks",
    ),
});

const FindOrphansArgs = z.object({
  snapshotAgeDays: z
    .number()
    .int()
    .min(1)
    .default(90)
    .describe("Flag snapshots older than this many days"),
});

const AdvisorCostRecommendationsArgs = z.object({});

const BenefitRecommendationsArgs = z.object({
  billingScope: z
    .string()
    .optional()
    .describe(
      "ARM scope, e.g. /subscriptions/<id>, /providers/Microsoft.Billing/billingAccounts/<id> or .../billingProfiles/<id>. Defaults to this subscription.",
    ),
  scope: z
    .enum(["Single", "Shared", "ManagementGroup"])
    .default("Single")
    .describe("Recommendation scope kind"),
  managementGroupId: z
    .string()
    .optional()
    .describe(
      "Management group id or full resource id (required when scope is ManagementGroup)",
    ),
  lookBackPeriod: z
    .enum(["Last7Days", "Last30Days", "Last60Days"])
    .default("Last30Days"),
  term: z.enum(["P1Y", "P3Y"]).default("P3Y"),
  includeAllDetails: z
    .boolean()
    .default(false)
    .describe(
      "Expand properties/allRecommendationDetails (every commitment amount considered, not just the best)",
    ),
});

const ListMarkupRulesArgs = z.object({
  billingAccountId: z.string().describe("Billing account id"),
  billingProfileId: z.string().describe("Billing profile id"),
});

/**
 * `@dougschaefer/azure-cost` model — actual Azure spend analysis and cost
 * optimization, built on the Cost Management, Resource Graph, Advisor, and
 * Consumption APIs. This is the *actuals* counterpart to
 * `@dougschaefer/azure-topology`'s costEstimate, which projects forward from
 * resource config and Retail Pricing; this model reports what was really
 * billed and why. queryCosts pulls billed cost sliced by service, resource,
 * meter, or resource group — meter-level slicing is what exposes silent
 * increases like an added VPN scale unit or connection unit. vmUtilization
 * gathers the CPU and network evidence that distinguishes a genuinely idle VM
 * from a capacity-sized appliance that is merely quiet. auditNetworkSpend
 * checks whether expensive network plumbing is earning its price: whether a
 * secured-hub firewall is actually in the data path, whether its rules are
 * shadowed by a broader allow rule, whether VPN gateway scale units match
 * observed throughput, and which VPN links have never carried a byte.
 * findOrphans sweeps for unattached disks, unassociated public IPs, and stale
 * snapshots. advisorCostRecommendations collects first-party Advisor and
 * reservation guidance; benefitRecommendations reads Cost Management savings
 * plan recommendations (subscription, billing, or management-group scope);
 * listMarkupRules reads partner markup rules on a billing profile, read-only. Use these together for a repeatable cost review
 * rather than reconstructing the analysis by hand each month.
 */
export const model = {
  type: "@dougschaefer/azure-cost",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "globalArguments unchanged. vmUtilization now keys each utilization instance by <resourceGroup>--<vmName> (was the VM name alone), so same-named VMs in different resource groups no longer overwrite each other; readers of the old name-only instances must switch. Cost, audit, advisor, benefit and markup records gain truncated/complete/skipped fields. " +
        "The network-spend audit is now named network-spend--<resourceGroup|subscription>, benefitRecommendations names include the billing scope, and markup rule names include the billing account. vmUtilization no longer calls a VM idle when a network metric failed or returned no data (verdict unknown), and idle now also requires low outbound traffic.",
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
    costQuery: {
      description: "Billed cost for a subscription, sliced by a dimension",
      schema: CostQuerySchema,
      lifetime: "infinite",
      garbageCollection: 12,
    },
    utilization: {
      description: "Observed CPU and network utilization for a virtual machine",
      schema: UtilizationSchema,
      lifetime: "infinite",
      garbageCollection: 12,
    },
    audit: {
      description: "Cost optimization findings with estimated savings",
      schema: AuditSchema,
      lifetime: "infinite",
      garbageCollection: 12,
    },
    advisor: {
      description: "Azure Advisor cost and reservation recommendations",
      schema: AdvisorSchema,
      lifetime: "infinite",
      garbageCollection: 12,
    },
    benefitRecommendations: {
      description:
        "Savings plan benefit recommendations from Cost Management for one billing scope",
      schema: BenefitRecommendationsSchema,
      lifetime: "infinite",
      garbageCollection: 12,
    },
    markupRules: {
      description:
        "Partner markup rules on a Microsoft Customer Agreement billing profile (read-only)",
      schema: MarkupRulesSchema,
      lifetime: "infinite",
      garbageCollection: 12,
    },
  },
  methods: {
    queryCosts: {
      description:
        "Query actual billed cost from Cost Management, sliced by a dimension. Group by Meter to expose silent rate changes (an added scale unit or connection unit) that a ServiceName rollup hides. Amounts are actual cost, not estimates or forecasts.",
      arguments: QueryCostsArgs,
      execute: async (
        args: z.infer<typeof QueryCostsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        context.logger.info("queryCosts by {groupBy} over {days}d", {
          groupBy: args.groupBy,
          days: args.days,
        });
        const from = daysAgoIso(args.days);
        const to = nowIso();

        const body = {
          type: "ActualCost",
          timeframe: "Custom",
          timePeriod: { from, to },
          dataset: {
            granularity: args.granularity,
            aggregation: {
              totalCost: { name: "Cost", function: "Sum" },
              totalQuantity: { name: "UsageQuantity", function: "Sum" },
            },
            grouping: [{ type: "Dimension", name: args.groupBy }],
          },
        };

        // Cost Management pages large results: the same body is POSTed to
        // properties.nextLink until it is null.
        let columns: string[] = [];
        const rawRows: unknown[][] = [];
        let next: string | null =
          `${ARM}/subscriptions/${g.subscriptionId}/providers/Microsoft.CostManagement/query?api-version=${COST_API}`;
        let pages = 0;
        while (next && pages < MAX_COST_PAGES) {
          const res = (await costPost(next, body, azOpts(context))) as {
            properties?: {
              columns?: Array<{ name: string }>;
              rows?: unknown[][];
              nextLink?: string | null;
            };
          };
          if (pages === 0) {
            columns = (res.properties?.columns ?? []).map((c) => c.name);
          }
          rawRows.push(...(res.properties?.rows ?? []));
          next = res.properties?.nextLink || null;
          pages++;
        }
        const truncated = Boolean(next);
        if (truncated) {
          logWarning(
            context.logger,
            "Cost query stopped after {pages} pages; result is truncated",
            { pages },
          );
        }
        const rows = rawRows.map((r) => {
          const rec: Record<string, unknown> = {};
          columns.forEach((c, i) => (rec[c] = r[i]));
          return rec;
        });

        const totalCost = rows.reduce(
          (sum, r) => sum + (typeof r.Cost === "number" ? r.Cost : 0),
          0,
        );
        const currency = rows.find((r) => typeof r.Currency === "string")
          ?.Currency as string | undefined;

        // Rank groups by spend so the log surfaces the drivers, not just a total.
        const byGroup = new Map<string, number>();
        for (const r of rows) {
          const k = String(r[args.groupBy] ?? "(unattributed)");
          byGroup.set(k, (byGroup.get(k) ?? 0) + (Number(r.Cost) || 0));
        }
        const ranked = [...byGroup.entries()].sort((a, b) => b[1] - a[1]);

        context.logger.info(
          "Billed cost by {groupBy} over {days}d: {total} {currency} across {groups} groups",
          {
            groupBy: args.groupBy,
            days: args.days,
            total: round(totalCost),
            currency: currency ?? "USD",
            groups: ranked.length,
          },
        );
        for (const [name, cost] of ranked.slice(0, 15)) {
          context.logger.info("  {name}: {cost}", {
            name,
            cost: round(cost),
          });
        }

        const handle = await context.writeResource(
          "costQuery",
          sanitizeInstanceName(`by-${args.groupBy}-${args.granularity}`),
          {
            subscriptionId: g.subscriptionId,
            groupBy: args.groupBy,
            granularity: args.granularity,
            from,
            to,
            currency,
            totalCost: round(totalCost),
            rowCount: rows.length,
            rows,
            truncated,
            pages,
            queriedAt: nowIso(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    vmUtilization: {
      description:
        "Measure CPU and network utilization for every VM in the subscription and classify each as idle, oversized, or right-sized. Fans out across all VMs in one execution. Network counters matter as much as CPU — a capacity-sized appliance such as a media or conferencing node sits near-idle on CPU by design, and only the traffic counters reveal whether it is actually carrying load.",
      arguments: VmUtilizationArgs,
      execute: async (
        args: z.infer<typeof VmUtilizationArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = args.resourceGroup || g.resourceGroup;

        const cmd = ["vm", "list", "-d"];
        if (rg) cmd.push("--resource-group", rg);
        const vms = (await az(cmd, g.subscriptionId, azOpts(context))) as Array<
          Record<string, string | Record<string, string>>
        >;

        context.logger.info("Measuring {count} VMs over {days} days", {
          count: vms.length,
          days: args.days,
        });

        const handles = [];
        for (const vm of vms) {
          const id = vm.id as string;
          const name = vm.name as string;
          const size = (vm.hardwareProfile as Record<string, string>)?.vmSize ??
            "unknown";
          const power = (vm.powerState as string) ?? "unknown";

          const reads = await Promise.all([
            metric(
              id,
              "Percentage CPU",
              "Average",
              args.days,
              g.subscriptionId,
              "P1D",
              azOpts(context),
            ),
            metric(
              id,
              "Percentage CPU",
              "Maximum",
              args.days,
              g.subscriptionId,
              "P1D",
              azOpts(context),
            ),
            metric(
              id,
              "Network In Total",
              "Total",
              args.days,
              g.subscriptionId,
              "P1D",
              azOpts(context),
            ),
            metric(
              id,
              "Network Out Total",
              "Total",
              args.days,
              g.subscriptionId,
              "P1D",
              azOpts(context),
            ),
          ]);
          const [avgCpu, maxCpu, netIn, netOut] = reads.map((r) => r.value);
          const metricErrors = reads
            .map((r) => r.error)
            .filter((e): e is string => typeof e === "string");
          if (metricErrors.length > 0) {
            logWarning(
              context.logger,
              "{name}: {n} metric query(ies) failed; utilization is partial",
              { name, n: metricErrors.length },
            );
          }

          const inGb = netIn === null ? null : round(netIn / 1e9, 3);
          const outGb = netOut === null ? null : round(netOut / 1e9, 3);

          let verdict: string;
          if (!power.toLowerCase().includes("running")) {
            verdict = "not running — no compute charge";
          } else if (maxCpu === null) {
            // No CPU evidence (query failed or no data): never call it active.
            verdict = metricErrors.length > 0
              ? "unknown — metric queries failed; cannot classify"
              : "unknown — no CPU metric data; cannot classify";
          } else if (maxCpu < 5 && (inGb === null || outGb === null)) {
            // Idle needs traffic evidence in BOTH directions; a failed or
            // empty network metric is not zero traffic.
            verdict =
              "unknown — negligible CPU but network metrics unavailable; cannot classify as idle";
          } else if (
            maxCpu < 5 && (inGb as number) < 1 && (outGb as number) < 1
          ) {
            verdict =
              "idle — negligible CPU and traffic; candidate for deallocation";
          } else if (maxCpu < 20) {
            verdict =
              "low utilization — candidate for resize, subject to workload sizing rules";
          } else {
            verdict = "active";
          }

          context.logger.info(
            "  {name} [{size}] {power} avgCpu={avg}% maxCpu={max}% in={in}GB out={out}GB — {verdict}",
            {
              name,
              size,
              power,
              avg: avgCpu === null ? "n/a" : round(avgCpu, 1),
              max: maxCpu === null ? "n/a" : round(maxCpu, 1),
              in: inGb ?? "n/a",
              out: outGb ?? "n/a",
              verdict,
            },
          );

          handles.push(
            await context.writeResource(
              "utilization",
              // Subscription-wide sweep: same-named VMs in different
              // resource groups must not overwrite each other.
              sanitizeInstanceName(`${vm.resourceGroup ?? "unknown"}--${name}`),
              {
                name,
                id,
                resourceGroup: (vm.resourceGroup as string) ?? "",
                vmSize: size,
                powerState: power,
                days: args.days,
                avgCpuPercent: avgCpu === null ? null : round(avgCpu, 2),
                maxCpuPercent: maxCpu === null ? null : round(maxCpu, 2),
                networkInGb: inGb,
                networkOutGb: outGb,
                verdict,
                metricErrors,
                measuredAt: nowIso(),
              },
            ),
          );
        }
        return { dataHandles: handles };
      },
    },

    auditNetworkSpend: {
      description:
        "Audit whether expensive network plumbing is earning its cost. Checks that a secured-hub firewall is actually in the data path (routing intent present and data being processed), detects broad allow rules that shadow narrower rules in later-evaluated rule collection groups, compares VPN gateway scale units against observed tunnel throughput, and flags VPN links that have never carried a byte. Network transit is typically the largest and least-scrutinized line on a hub subscription.",
      arguments: AuditNetworkSpendArgs,
      execute: async (
        args: z.infer<typeof AuditNetworkSpendArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = args.resourceGroup || g.resourceGroup;
        const findings: Array<Record<string, unknown>> = [];
        const add = (f: Record<string, unknown>) =>
          findings.push({ ...f, foundAt: nowIso() });
        // Every part of the audit that could not run, so a partial audit is
        // recorded as partial instead of reading as a clean bill of health.
        const skipped: Array<
          { scope: string; error: string; reason: "error" | "no-data" }
        > = [];
        const skip = (
          scope: string,
          error: string,
          reason: "error" | "no-data" = "error",
        ) => {
          skipped.push({ scope, error, reason });
          logWarning(
            context.logger,
            "Network spend audit: {scope} not assessed: {error}",
            {
              scope,
              error,
            },
          );
        };
        context.logger.info("auditNetworkSpend over {days}d in {scope}", {
          days: args.days,
          scope: rg ?? "subscription",
        });
        const opts = azOpts(context);

        // --- Firewalls: in the data path at all, and are its rules shadowed? ---
        try {
          const fwCmd = ["network", "firewall", "list"];
          if (rg) fwCmd.push("--resource-group", rg);
          const firewalls = (await az(fwCmd, g.subscriptionId, opts)) as Array<
            Record<string, unknown>
          >;

          for (const fw of firewalls) {
            const name = fw.name as string;
            try {
              const tier =
                ((fw.sku as Record<string, string>)?.tier as string) ??
                  "unknown";
              const hubId = (fw.virtualHub as { id?: string })?.id;
              const hourly = tier === "Premium"
                ? 1.75
                : tier === "Basic"
                ? 0.395
                : 1.25;
              const monthly = round(hourly * HOURS_PER_MONTH);

              if (hubId) {
                const routingIntent = (await armRequest(
                  "GET",
                  `${ARM}${hubId}/routingIntent?api-version=${NETWORK_API}`,
                  undefined,
                  opts,
                )) as { value?: unknown[] };

                if (!routingIntent?.value?.length) {
                  add({
                    category: "firewall-not-in-path",
                    severity: "high",
                    resource: name,
                    resourceType: "Microsoft.Network/azureFirewalls",
                    detail:
                      `Secured-hub firewall '${name}' (${tier}) has no routing intent configured on its hub. ` +
                      `A Virtual WAN hub is a router first: deploying a firewall into it does not steer anything through it, so without an Internet or Private traffic routing policy all spoke-to-spoke, branch-to-spoke and internet-egress traffic keeps its direct next hop and bypasses the firewall entirely. ` +
                      `Inbound DNAT still works, because that arrives on the firewall's own public IP independently of hub routing. The appliance costs about $${monthly}/mo. ` +
                      `Treat that as cost at risk, not recoverable savings — three options: enable routing intent so it performs the east-west and egress enforcement it was bought for, downgrade the tier and keep it as a DNAT box, or re-home the DNAT and remove it.`,
                    // Deliberately null: none of this is recoverable without
                    // first deciding where DNAT lives, so reporting the
                    // deployment cost as "savings" would overstate the case.
                    estimatedMonthlySavingsUsd: null,
                    evidence: {
                      tier,
                      hub: hubId.split("/").pop(),
                      hourly,
                      monthlyDeploymentCostUsd: monthly,
                    },
                  });
                }
              }

              // An expensive appliance with no diagnostic setting emits nothing:
              // platform metrics still show rules being evaluated, but there is
              // no record of what was allowed or denied, so neither an incident
              // nor a rule-tuning exercise has anything to work from.
              try {
                const diag = (await armRequest(
                  "GET",
                  `${ARM}${fw.id}/providers/Microsoft.Insights/diagnosticSettings?api-version=2021-05-01-preview`,
                  undefined,
                  opts,
                )) as { value?: unknown[] };
                if (!diag?.value?.length) {
                  add({
                    category: "no-diagnostic-logging",
                    severity: "high",
                    resource: name,
                    resourceType: "Microsoft.Network/azureFirewalls",
                    detail:
                      `Firewall '${name}' has no diagnostic settings, so it ships no logs anywhere. At roughly $${monthly}/mo this is a security control with no telemetry: no record of allowed or denied flows, nothing to investigate an incident with, and no evidence for an audit. It also makes rule changes unobservable — you cannot tune a policy from denies you never recorded. Send AZFWNetworkRule, AZFWNatRule and AZFWApplicationRule to a Log Analytics workspace in resource-specific mode.`,
                    estimatedMonthlySavingsUsd: null,
                    evidence: { tier, monthlyDeploymentCostUsd: monthly },
                  });
                }
              } catch (err) {
                // A failed GET is not "no diagnostic settings": record it as
                // not assessed so the audit reads as incomplete.
                skip(`firewall/${name}/diagnostic-settings`, String(err));
              }

              // Shadowing: a broad Allow in a lower-priority-number group wins.
              const policyId = (fw.firewallPolicy as { id?: string })?.id;
              if (!policyId) continue;
              const groups = (await armRequest(
                "GET",
                `${ARM}${policyId}/ruleCollectionGroups?api-version=${NETWORK_API}`,
                undefined,
                opts,
              )) as {
                value?: Array<{
                  name: string;
                  properties?: {
                    priority?: number;
                    ruleCollections?: Array<Record<string, unknown>>;
                  };
                }>;
              };

              const ordered = (groups.value ?? []).sort(
                (a, b) =>
                  (a.properties?.priority ?? 0) -
                  (b.properties?.priority ?? 0),
              );

              for (let i = 0; i < ordered.length; i++) {
                const grp = ordered[i];
                for (
                  const rc of grp.properties?.ruleCollections ?? []
                ) {
                  const action = (rc.action as Record<string, string>)?.type ??
                    "";
                  if (action !== "Allow") continue;
                  for (
                    const r of (rc.rules as Array<Record<string, unknown>>) ??
                      []
                  ) {
                    const src = (r.sourceAddresses as string[]) ?? [];
                    const dst = (r.destinationAddresses as string[]) ?? [];
                    const ports = (r.destinationPorts as string[]) ?? [];
                    const isCatchAll = src.includes("*") && dst.includes("*") &&
                      ports.includes("*");
                    if (!isCatchAll) continue;

                    const shadowed = ordered.slice(i + 1).flatMap((later) =>
                      (later.properties?.ruleCollections ?? [])
                        .filter((c) =>
                          c.ruleCollectionType ===
                            "FirewallPolicyFilterRuleCollection"
                        )
                        .flatMap((c) =>
                          ((c.rules as Array<Record<string, unknown>>) ?? [])
                            .map(
                              (sr) => `${later.name}/${c.name}/${sr.name}`,
                            )
                        )
                    );
                    if (shadowed.length === 0) continue;

                    add({
                      category: "shadowed-firewall-rules",
                      severity: "high",
                      resource: `${
                        policyId.split("/").pop()
                      }/${grp.name}/${rc.name}`,
                      resourceType: "Microsoft.Network/firewallPolicies",
                      detail:
                        `Rule '${r.name}' allows all sources to all destinations on all ports at rule-collection-group priority ${grp.properties?.priority}. Azure Firewall evaluates lower priority numbers first, so ${shadowed.length} narrower rule(s) in later group(s) never take effect — the firewall permits everything regardless of the scoped policy.`,
                      estimatedMonthlySavingsUsd: null,
                      evidence: { shadowedRules: shadowed.slice(0, 25) },
                    });
                  }
                }
              }
            } catch (err) {
              skip(`firewall/${name}`, String(err));
            }
          }
        } catch (err) {
          skip("firewalls", String(err));
        }

        // --- VPN gateways: scale units vs observed throughput, dead links ---
        try {
          const gwCmd = ["network", "vpn-gateway", "list"];
          if (rg) gwCmd.push("--resource-group", rg);
          const gateways = (await az(gwCmd, g.subscriptionId, opts)) as Array<
            Record<string, unknown>
          >;

          for (const gw of gateways) {
            const name = gw.name as string;
            try {
              const id = gw.id as string;
              const units = (gw.vpnGatewayScaleUnit as number) ?? 1;

              const peak = await metric(
                id,
                "TunnelAverageBandwidth",
                "Maximum",
                args.days,
                g.subscriptionId,
                "PT5M",
                azOpts(context),
              );
              const peakBytesPerSec = peak.value;
              if (peak.error) {
                skip(`vpn-gateway/${name}/bandwidth-metric`, peak.error);
              }

              if (peakBytesPerSec !== null && units > 1) {
                const peakMbps = (peakBytesPerSec * 8) / 1e6;
                const capacityMbps = units * MBPS_PER_SCALE_UNIT;
                const neededUnits = Math.max(
                  1,
                  Math.ceil(peakMbps / MBPS_PER_SCALE_UNIT),
                );
                if (neededUnits < units) {
                  // vWAN S2S scale unit list price in most regions.
                  const monthly = round(
                    (units - neededUnits) * 0.361 * HOURS_PER_MONTH,
                  );
                  add({
                    category: "vpn-gateway-oversized",
                    severity: "medium",
                    resource: name,
                    resourceType: "Microsoft.Network/vpnGateways",
                    detail:
                      `Gateway '${name}' is provisioned at ${units} scale units (${capacityMbps} Mbps) but peaked at ${
                        round(peakMbps, 2)
                      } Mbps over the last ${args.days} days. ${neededUnits} scale unit(s) would cover observed load. Rescaling re-provisions the gateway and briefly drops every tunnel on it.`,
                    estimatedMonthlySavingsUsd: monthly,
                    evidence: {
                      units,
                      neededUnits,
                      peakMbps: round(peakMbps, 3),
                    },
                  });
                }
              }

              // Judge link liveness from time-series traffic, never from the
              // cumulative counters on the gateway resource: those reset on
              // re-provision, so a busy tunnel reads as zero right after any
              // scale-unit change.
              const [ingress, egress] = await Promise.all([
                metricByDimension(
                  id,
                  "TunnelIngressBytes",
                  "ConnectionName",
                  args.days,
                  g.subscriptionId,
                  "PT6H",
                  azOpts(context),
                ),
                metricByDimension(
                  id,
                  "TunnelEgressBytes",
                  "ConnectionName",
                  args.days,
                  g.subscriptionId,
                  "PT6H",
                  azOpts(context),
                ),
              ]);
              const ingressByConn = ingress.values;
              const egressByConn = egress.values;
              const telemetryError = ingress.error ?? egress.error;
              const haveTelemetry = !telemetryError &&
                (ingressByConn.size > 0 || egressByConn.size > 0);
              const hasLinks =
                ((gw.connections as Array<Record<string, unknown>>) ?? [])
                  .some((c) =>
                    ((c.vpnLinkConnections as unknown[]) ?? []).length > 0
                  );
              if (hasLinks && !haveTelemetry) {
                // Do not guess link liveness without telemetry; record that
                // the check did not run, and why.
                skip(
                  `vpn-gateway/${name}/link-liveness`,
                  telemetryError ??
                    "no tunnel telemetry in the window; link liveness not assessed",
                  telemetryError ? "error" : "no-data",
                );
              }

              for (
                const conn
                  of (gw.connections as Array<Record<string, unknown>>) ??
                    []
              ) {
                for (
                  const link of (conn.vpnLinkConnections as Array<
                    Record<string, unknown>
                  >) ?? []
                ) {
                  const linkName = String(link.name);
                  if (!haveTelemetry) break;
                  const bytes = (ingressByConn.get(linkName) ?? 0) +
                    (egressByConn.get(linkName) ?? 0);
                  if (bytes > 0) continue;

                  add({
                    category: "vpn-link-no-traffic",
                    severity: "low",
                    resource: `${name}/${conn.name}/${linkName}`,
                    resourceType: "Microsoft.Network/vpnGateways/connections",
                    detail:
                      `VPN link '${linkName}' on connection '${conn.name}' carried no measured traffic in the last ${args.days} days. Each vWAN S2S connection unit bills hourly whether or not the tunnel is up. Confirm against the branch build schedule before deleting — a site that is provisioned but not yet cut over will look identical to an abandoned one.`,
                    // vWAN S2S connection unit list price.
                    estimatedMonthlySavingsUsd: round(0.05 * HOURS_PER_MONTH),
                    evidence: {
                      connectionStatus: link.connectionStatus ?? null,
                      observedBytes: bytes,
                      windowDays: args.days,
                    },
                  });
                }
              }
            } catch (err) {
              skip(`vpn-gateway/${name}`, String(err));
            }
          }
        } catch (err) {
          skip("vpn-gateways", String(err));
        }

        const totalSavings = round(
          findings.reduce(
            (s, f) => s + (Number(f.estimatedMonthlySavingsUsd) || 0),
            0,
          ),
        );

        context.logger.info(
          "Network spend audit: {count} finding(s), ~${savings}/mo identified",
          { count: findings.length, savings: totalSavings },
        );
        if (skipped.length > 0) {
          // An incomplete audit must be visible at the default log level.
          logWarning(
            context.logger,
            "Network spend audit is INCOMPLETE: {n} part(s) could not be checked ({scopes})",
            {
              n: skipped.length,
              scopes: skipped.map((x) => x.scope).join(", "),
            },
          );
        }
        for (const f of findings) {
          context.logger.info("  [{sev}] {cat}: {res}", {
            sev: f.severity,
            cat: f.category,
            res: f.resource,
          });
        }

        const handle = await context.writeResource(
          "audit",
          sanitizeInstanceName(`network-spend--${rg ?? "subscription"}`),
          {
            subscriptionId: g.subscriptionId,
            scope: rg ?? "subscription",
            findingCount: findings.length,
            estimatedMonthlySavingsUsd: totalSavings,
            findings,
            complete: skipped.length === 0,
            skipped,
            auditedAt: nowIso(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    findOrphans: {
      description:
        "Sweep the subscription for resources that bill without serving anything — unattached managed disks, public IPs associated with nothing, network interfaces with no owner, and stale snapshots. Uses Resource Graph so the whole sweep is a single query rather than a per-resource-group walk.",
      arguments: FindOrphansArgs,
      execute: async (
        args: z.infer<typeof FindOrphansArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;

        const query = `
          Resources
          | where type in (
              'microsoft.compute/disks',
              'microsoft.network/publicipaddresses',
              'microsoft.network/networkinterfaces',
              'microsoft.compute/snapshots')
          | extend
              diskState = tostring(properties.diskState),
              ipConfig = properties.ipConfiguration,
              nicVm = properties.virtualMachine,
              created = todatetime(properties.timeCreated),
              sizeGb = toint(properties.diskSizeGB),
              skuName = tostring(sku.name),
              natGw = properties.natGateway,
              privateEndpoint = properties.privateEndpoint
          | where (type == 'microsoft.compute/disks' and diskState == 'Unattached')
               or (type == 'microsoft.network/publicipaddresses' and isnull(ipConfig) and isnull(natGw))
               or (type == 'microsoft.network/networkinterfaces' and isnull(nicVm) and isnull(privateEndpoint))
               or (type == 'microsoft.compute/snapshots' and created < ago(${args.snapshotAgeDays}d))
          | project id, name, type, resourceGroup, sizeGb, skuName, created, location
          | order by id asc
        `;

        context.logger.info("findOrphans (snapshots older than {days}d)", {
          days: args.snapshotAgeDays,
        });
        // Resource Graph returns at most 1000 rows per call and a $skipToken
        // for the rest; follow it up to the page cap and record truncation.
        const rows: Array<Record<string, unknown>> = [];
        let skipToken: string | undefined;
        let pages = 0;
        do {
          const res = (await armRequest(
            "POST",
            `${ARM}/providers/Microsoft.ResourceGraph/resources?api-version=${GRAPH_API}`,
            {
              subscriptions: [g.subscriptionId],
              query,
              options: {
                $top: 1000,
                ...(skipToken ? { $skipToken: skipToken } : {}),
              },
            },
            azOpts(context),
          )) as {
            data?: Array<Record<string, unknown>>;
            $skipToken?: string;
          };
          rows.push(...(res.data ?? []));
          skipToken = res.$skipToken || undefined;
          pages++;
        } while (skipToken && pages < MAX_COST_PAGES);
        const truncated = Boolean(skipToken);
        if (truncated) {
          logWarning(
            context.logger,
            "Orphan sweep stopped after {pages} Resource Graph pages; findings are truncated",
            { pages },
          );
        }
        const findings = rows.map((r) => {
          const type = String(r.type);
          const sizeGb = Number(r.sizeGb) || 0;
          // Managed-disk list price varies by SKU; use a conservative
          // StandardSSD-class rate purely to rank findings by materiality.
          const savings = type === "microsoft.compute/disks"
            ? round(sizeGb * 0.096)
            : type === "microsoft.compute/snapshots"
            ? round(sizeGb * 0.05)
            : null;
          const detail = type === "microsoft.compute/disks"
            ? `Managed disk '${r.name}' (${sizeGb} GB ${r.skuName}) is Unattached and bills in full. Confirm no VM is pending restore, then snapshot and delete.`
            : type === "microsoft.network/publicipaddresses"
            ? `Public IP '${r.name}' (${r.skuName}) is associated with nothing. Standard SKU public IPs bill whether or not they carry traffic.`
            : type === "microsoft.network/networkinterfaces"
            ? `Network interface '${r.name}' has no attached virtual machine. It does not bill directly but holds an IP reservation and clutters inventory.`
            : `Snapshot '${r.name}' (${sizeGb} GB) was created ${r.created} and is older than ${args.snapshotAgeDays} days. Confirm the restore point is still required.`;

          return {
            category: "orphaned-resource",
            severity: savings && savings > 10 ? "medium" : "low",
            resource: String(r.name),
            resourceType: type,
            detail,
            estimatedMonthlySavingsUsd: savings,
            evidence: {
              resourceGroup: r.resourceGroup,
              location: r.location,
              sizeGb: sizeGb || null,
              sku: r.skuName ?? null,
            },
            foundAt: nowIso(),
          };
        });

        const totalSavings = round(
          findings.reduce(
            (s, f) => s + (Number(f.estimatedMonthlySavingsUsd) || 0),
            0,
          ),
        );

        context.logger.info(
          "Orphan sweep: {count} resource(s), ~${savings}/mo identified",
          { count: findings.length, savings: totalSavings },
        );
        for (const f of findings) {
          context.logger.info("  [{sev}] {res} ({type})", {
            sev: f.severity,
            res: f.resource,
            type: f.resourceType,
          });
        }

        const handle = await context.writeResource("audit", "orphans", {
          subscriptionId: g.subscriptionId,
          scope: "subscription",
          findingCount: findings.length,
          estimatedMonthlySavingsUsd: totalSavings,
          findings,
          complete: !truncated,
          skipped: [],
          truncated,
          auditedAt: nowIso(),
        });
        return { dataHandles: [handle] };
      },
    },

    advisorCostRecommendations: {
      description:
        "Collect Azure Advisor cost recommendations and Consumption reservation recommendations. Advisor reads idle CPU without knowing workload intent, so treat its resize advice as evidence rather than instruction — and settle right-sizing before committing to any reservation, since a reservation bought against a SKU you are about to change is wasted.",
      arguments: AdvisorCostRecommendationsArgs,
      execute: async (
        _args: z.infer<typeof AdvisorCostRecommendationsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        context.logger.info("advisorCostRecommendations for the subscription");
        const skipped: Array<
          { scope: string; error: string; reason: "error" | "no-data" }
        > = [];

        // Both lists page via nextLink; follow it (bounded) on each.
        const advisor = await armListAll(
          `${ARM}/subscriptions/${g.subscriptionId}/providers/Microsoft.Advisor/recommendations` +
            `?api-version=${ADVISOR_API}&$filter=${
              encodeURIComponent("Category eq 'Cost'")
            }`,
          azOpts(context),
        );
        let truncated = advisor.truncated;

        const costRecs = advisor.items.map((r) => {
          const p = (r.properties ?? {}) as Record<string, unknown>;
          const ex = (p.extendedProperties ?? {}) as Record<string, unknown>;
          return {
            impact: p.impact,
            problem: (p.shortDescription as Record<string, string>)?.problem,
            resource:
              ((p.resourceMetadata as Record<string, string>)?.resourceId ?? "")
                .split("/")
                .pop(),
            currentSku: ex.currentSku ?? ex.sku ?? null,
            targetSku: ex.targetSku ?? null,
            term: ex.term ?? null,
            lookbackPeriod: ex.lookbackPeriod ?? null,
            annualSavingsUsd: ex.annualSavingsAmount
              ? Number(ex.annualSavingsAmount)
              : null,
            monthlySavingsUsd: ex.savingsAmount
              ? Number(ex.savingsAmount)
              : null,
          };
        });

        let reservationRecs: Array<Record<string, unknown>> = [];
        try {
          const consumption = await armListAll(
            `${ARM}/subscriptions/${g.subscriptionId}/providers/Microsoft.Consumption/reservationRecommendations?api-version=${CONSUMPTION_API}`,
            azOpts(context),
          );
          truncated = truncated || consumption.truncated;
          reservationRecs = consumption.items.map((r) => {
            const p = (r.properties ?? {}) as Record<string, unknown>;
            return {
              sku: p.skuName ?? r.sku ?? null,
              term: p.term ?? null,
              lookBackPeriod: p.lookBackPeriod ?? null,
              scope: p.scope ?? null,
              recommendedQuantity: p.recommendedQuantity ?? null,
              netSavings: p.netSavings ?? null,
              costWithNoReservedInstances: p.costWithNoReservedInstances ??
                null,
              totalCostWithReservedInstances:
                p.totalCostWithReservedInstances ?? null,
            };
          });
        } catch (err) {
          // An empty list here would read as "no reservation advice"; record
          // the failure instead so the result is marked incomplete.
          skipped.push({
            scope: "reservation-recommendations",
            error: String(err),
            reason: "error",
          });
          logWarning(
            context.logger,
            "Reservation recommendations not collected: {err}",
            { err: String(err) },
          );
        }
        if (truncated) {
          logWarning(
            context.logger,
            "Advisor or reservation recommendations stopped at the page cap; lists are truncated",
          );
        }

        context.logger.info(
          "Advisor: {cost} cost recommendation(s), {res} reservation recommendation(s)",
          { cost: costRecs.length, res: reservationRecs.length },
        );
        for (const r of costRecs) {
          context.logger.info(
            "  [{impact}] {problem} — {resource} (~${monthly}/mo)",
            {
              impact: r.impact,
              problem: r.problem,
              resource: r.resource,
              monthly: r.monthlySavingsUsd ?? "n/a",
            },
          );
        }

        const handle = await context.writeResource("advisor", "cost", {
          subscriptionId: g.subscriptionId,
          costRecommendations: costRecs,
          reservationRecommendations: reservationRecs,
          complete: skipped.length === 0 && !truncated,
          truncated,
          skipped,
          fetchedAt: nowIso(),
        });
        return { dataHandles: [handle] };
      },
    },

    benefitRecommendations: {
      description:
        "Read savings plan benefit recommendations from Cost Management (GET benefitRecommendations, read-only). Defaults to this subscription with Single scope; pass billingScope for a billing account or billing profile, and scope ManagementGroup with managementGroupId for a management-group-scoped recommendation (billing-account scope only). Like Advisor output, this is evidence: settle right-sizing before committing to a savings plan.",
      arguments: BenefitRecommendationsArgs,
      execute: async (
        args: z.infer<typeof BenefitRecommendationsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const billingScope = (args.billingScope ??
          `/subscriptions/${g.subscriptionId}`).replace(/\/+$/, "");
        // Keep the token on billing scopes: a subscription (optionally a
        // resource group) or a Microsoft.Billing account/profile path.
        if (
          !/^\/?(subscriptions\/[^/]+(\/resourceGroups\/[^/]+)?|providers\/Microsoft\.Billing\/billingAccounts\/[^/]+(\/billingProfiles\/[^/]+)?)$/i
            .test(billingScope)
        ) {
          throw new Error(
            `billingScope must be a subscription, resource group, billing account or billing profile scope; got ${billingScope}`,
          );
        }
        const filter = buildBenefitFilter({
          scope: args.scope,
          lookBackPeriod: args.lookBackPeriod,
          term: args.term,
          managementGroupId: args.managementGroupId,
        });
        let url =
          `${ARM}${billingScope.startsWith("/") ? "" : "/"}${billingScope}` +
          `/providers/Microsoft.CostManagement/benefitRecommendations` +
          `?api-version=${COST_API}&$filter=${encodeURIComponent(filter)}`;
        if (args.includeAllDetails) {
          url += `&$expand=${
            encodeURIComponent("properties/allRecommendationDetails")
          }`;
        }
        context.logger.info("benefitRecommendations at {scope}", {
          scope: billingScope,
        });
        const { items: recs, truncated } = await armListAll(
          url,
          azOpts(context),
        );
        if (truncated) {
          logWarning(
            context.logger,
            "Benefit recommendations stopped at the page cap; list is truncated",
          );
        }
        const summary = recs.map((r) => {
          const p = (r.properties ?? {}) as Record<string, unknown>;
          const best = (p.recommendationDetails ?? {}) as Record<
            string,
            unknown
          >;
          return {
            id: r.id ?? null,
            kind: r.kind ?? null,
            scope: p.scope ?? null,
            armSkuName: p.armSkuName ?? null,
            term: p.term ?? null,
            lookBackPeriod: p.lookBackPeriod ?? null,
            currencyCode: p.currencyCode ?? null,
            costWithoutBenefit: p.costWithoutBenefit ?? null,
            commitmentAmount: best.commitmentAmount ?? null,
            commitmentGranularity: p.commitmentGranularity ?? null,
            savingsAmount: best.savingsAmount ?? null,
            savingsPercentage: best.savingsPercentage ?? null,
            coveragePercentage: best.coveragePercentage ?? null,
            subscriptionId: p.subscriptionId ?? null,
            managementGroupId: p.managementGroupId ?? null,
            allRecommendationDetails: p.allRecommendationDetails ?? null,
          };
        });
        context.logger.info(
          "Benefit recommendations at {scope}: {count} ({filter})",
          { scope: billingScope, count: summary.length, filter },
        );
        const handle = await context.writeResource(
          "benefitRecommendations",
          sanitizeInstanceName(
            `benefit-${
              billingScope.replace(/^\/+/, "")
            }-${args.scope}-${args.term}-${args.lookBackPeriod}`,
          ),
          {
            billingScope,
            filter,
            count: summary.length,
            recommendations: summary,
            truncated,
            fetchedAt: nowIso(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    listMarkupRules: {
      description:
        "List partner markup rules on a Microsoft Customer Agreement billing profile (GET markupRules, read-only). Markup rules exist only for partner (MCA-P) billing profiles; other agreement types return an error. There is deliberately no create, update or delete.",
      arguments: ListMarkupRulesArgs,
      execute: async (
        args: z.infer<typeof ListMarkupRulesArgs>,
        context: AzureMethodContext,
      ) => {
        // MCA billing account ids contain ':' (valid in a path), so the ids
        // are validated rather than percent-encoded.
        for (const v of [args.billingAccountId, args.billingProfileId]) {
          if (!/^[A-Za-z0-9:_.-]+$/.test(v)) {
            throw new Error(`Invalid billing id: ${v}`);
          }
        }
        const url =
          `${ARM}/providers/Microsoft.Billing/billingAccounts/${args.billingAccountId}` +
          `/billingProfiles/${args.billingProfileId}` +
          `/providers/Microsoft.CostManagement/markupRules?api-version=${COST_API}`;
        context.logger.info("listMarkupRules on a billing profile");
        const listed = await armListAll(url, azOpts(context));
        if (listed.truncated) {
          logWarning(
            context.logger,
            "Markup rules stopped at the page cap; list is truncated",
          );
        }
        const rules = listed.items.map((r) => {
          const p = (r.properties ?? {}) as Record<string, unknown>;
          return {
            name: r.name ?? null,
            description: p.description ?? null,
            percentage: p.percentage ?? null,
            startDate: p.startDate ?? null,
            endDate: p.endDate ?? null,
            customerDetails: p.customerDetails ?? null,
          };
        });
        context.logger.info("Markup rules on billing profile: {count}", {
          count: rules.length,
        });
        const handle = await context.writeResource(
          "markupRules",
          sanitizeInstanceName(
            `markup-${args.billingAccountId}-${args.billingProfileId}`,
          ),
          {
            billingAccountId: args.billingAccountId,
            billingProfileId: args.billingProfileId,
            count: rules.length,
            rules,
            truncated: listed.truncated,
            fetchedAt: nowIso(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
