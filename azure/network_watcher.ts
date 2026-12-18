import { z } from "npm:zod@4.3.6";
import {
  az,
  azCall,
  azOpts,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  DryRunArg,
  isAzNotFound,
  logWarning,
  plannedChangeResource,
  requireConfirm,
  requireResourceGroup,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";

// Raw Network Watcher instance record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const NetworkWatcherSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    provisioningState: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

// Raw Network Watcher flow log record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const FlowLogSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string().optional(),
    targetResourceId: z.string().optional(),
    storageId: z.string().optional(),
    enabled: z.boolean().optional(),
    retentionPolicy: z.record(z.string(), z.unknown()).optional(),
    flowAnalyticsConfiguration: z
      .record(z.string(), z.unknown())
      .optional(),
    provisioningState: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

// Raw Network Watcher connection monitor record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const ConnectionMonitorSchema = z
  .object({
    id: z.string().optional(),
    name: z.string(),
    location: z.string().optional(),
    monitoringStatus: z.string().optional(),
    source: z.record(z.string(), z.unknown()).optional(),
    destination: z.record(z.string(), z.unknown()).optional(),
    endpoints: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    testConfigurations: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    testGroups: z
      .array(z.record(z.string(), z.unknown()))
      .optional(),
    provisioningState: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

/**
 * Result of one connectivity check. Built by this extension (the raw
 * test-connectivity output is kept under `result`), so strict.
 */
const ConnectivityCheckSchema = z.object({
  sourceVmId: z.string(),
  destAddress: z.string(),
  destPort: z.number(),
  protocol: z.string(),
  connectionStatus: z.string().optional().describe(
    "Reachable, Unreachable, Degraded or Unknown, as reported by Azure",
  ),
  result: z.record(z.string(), z.unknown()).describe(
    "Raw az network watcher test-connectivity output",
  ),
  checkedAt: z.string(),
});

/**
 * The single instance name of a connectivity check: source VM (resource group
 * and name), destination and port, so checks from different sources to the
 * same destination never overwrite each other.
 */
export function connectivityInstanceName(
  sourceVmId: string,
  destAddress: string,
  destPort: number,
): string {
  const parts = sourceVmId.split("/").filter(Boolean);
  const rgIndex = parts.findIndex((p) => p.toLowerCase() === "resourcegroups");
  const rg = rgIndex >= 0 ? parts[rgIndex + 1] : "";
  const vm = parts[parts.length - 1] ?? "";
  return sanitizeInstanceName(
    ["connectivity", rg, vm, destAddress, String(destPort)]
      .filter(Boolean)
      .join("-"),
  );
}

/** Resource group and parent segments parsed from an ARM resource id. */
function idPart(id: string | undefined, segment: string): string | undefined {
  if (!id) return undefined;
  const parts = id.split("/");
  const i = parts.findIndex((p) => p.toLowerCase() === segment.toLowerCase());
  return i >= 0 ? parts[i + 1] : undefined;
}

/**
 * The single instance name of a Network Watcher record (watcher, flow log or
 * connection monitor): `<rg>--<watcher>` for a watcher and
 * `<rg>--<watcher>--<child>` for its flow logs and connection monitors, so
 * same-named objects in different resource groups or regions never collide.
 */
export function watcherInstanceName(
  rg: string,
  watcher: string,
  child?: string,
): string {
  return sanitizeInstanceName(
    [rg, watcher, child].filter((p) => p !== undefined && p !== "").join("--"),
  );
}

/** Instance name of a flow log record, from its ARM id (rg, watcher, name). */
function flowLogInstanceName(
  log: Record<string, unknown>,
  fallbackScope: string,
): string {
  const id = typeof log.id === "string" ? log.id : undefined;
  const rg = idPart(id, "resourceGroups") ??
    (typeof log.resourceGroup === "string" ? log.resourceGroup : undefined);
  const watcher = idPart(id, "networkWatchers");
  return rg && watcher
    ? watcherInstanceName(rg, watcher, String(log.name))
    : watcherInstanceName(fallbackScope, String(log.name));
}

/** Effective retention in days; Infinity when logs are kept indefinitely. */
function effectiveRetention(policy: unknown): number {
  const p = (policy ?? {}) as { enabled?: boolean; days?: number };
  return p.enabled && typeof p.days === "number" && p.days > 0
    ? p.days
    : Infinity;
}

/** Whether an existing flow log has Traffic Analytics turned on. */
function hasTrafficAnalytics(log: Record<string, unknown> | null): boolean {
  const cfg = (log?.flowAnalyticsConfiguration ?? {}) as Record<
    string,
    unknown
  >;
  const inner = (cfg.networkWatcherFlowAnalyticsConfiguration ?? {}) as {
    enabled?: boolean;
  };
  return inner.enabled === true;
}

const ListArgs = z.object({});

const ListFlowLogsArgs = z.object({
  watcherName: z.string().describe("Network Watcher name"),
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group of the Network Watcher"),
});

const ListConnectionMonitorsArgs = z.object({
  watcherName: z.string().describe("Network Watcher name"),
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group of the Network Watcher"),
});

const CheckConnectivityArgs = z.object({
  sourceVmId: z.string().describe("Source VM resource ID"),
  destAddress: z
    .string()
    .describe("Destination IP address or FQDN"),
  destPort: z.number().describe("Destination port"),
  protocol: z
    .enum(["TCP", "HTTP", "HTTPS", "ICMP"])
    .default("TCP")
    .describe("Protocol to test"),
  watcherRg: z
    .string()
    .optional()
    .describe(
      "Network Watcher resource group (usually NetworkWatcherRG)",
    ),
  dryRun: DryRunArg,
});

const SetFlowLogArgs = z.object({
  name: z.string().describe("Flow log resource name"),
  targetResourceId: z
    .string()
    .describe(
      "Full resource ID of the target — a virtual network (preferred), subnet, or NIC. Network security groups are rejected by Azure for new flow logs.",
    ),
  storageAccountId: z
    .string()
    .describe("Full resource ID of the storage account for raw logs"),
  location: z
    .string()
    .optional()
    .describe(
      "Region of the target and its Network Watcher. Omit to derive it from the target resource (one read).",
    ),
  retentionDays: z
    .number()
    .int()
    .min(0)
    .default(30)
    .describe("Days to retain raw flow logs. 0 retains indefinitely."),
  workspaceId: z
    .string()
    .optional()
    .describe(
      "Log Analytics workspace resource ID to enable Traffic Analytics. Omit for raw storage only.",
    ),
  // Deliberately a plain int rather than a literal union: CLI --input
  // arrives as a string, which z.number() coerces but z.literal() does
  // not, so a union of literals rejects every command-line invocation.
  trafficAnalyticsIntervalMinutes: z
    .number()
    .int()
    .default(60)
    .describe(
      "Traffic Analytics processing interval in minutes — 10 or 60. 10 costs materially more.",
    ),
  enabled: z.boolean().default(true).describe("Enable the flow log"),
  dryRun: DryRunArg,
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "Required (with dryRun false) when the change reduces the flow record: enabled false, dropping Traffic Analytics from a flow log that has it (workspaceId omitted), or shortening its retention.",
    ),
});

/**
 * `@dougschaefer/azure-network-watcher` model — Network Watcher
 * inspection surface, wrapping the `az network watcher` CLI. list
 * enumerates Network Watcher instances per region. listFlowLogs
 * surfaces NSG flow-log configurations including retention,
 * traffic-analytics, and storage destinations. listConnectionMonitors
 * enumerates ongoing connection-monitor probes with endpoints, test
 * configurations, and test groups. checkConnectivity runs a one-shot
 * source-to-destination reachability probe useful for diagnosing
 * spoke-to-spoke or on-prem-to-Azure traffic against the hub
 * firewall. setFlowLog creates or converges a flow log on a virtual
 * network, subnet, or NIC — optionally with Traffic Analytics —
 * deriving the right CLI flag from the target resource ID; target a
 * VNet rather than an NSG, since Azure blocked new NSG flow logs on
 * 2025-06-30 ahead of their 2027-09-30 retirement. Flow logs are the
 * only record of which 5-tuples actually crossed the network, which
 * rules alone can never tell you. Useful as the inventory backbone
 * for compliance reports (every region has a Network Watcher, every
 * VNet has a flow log).
 */
export const model = {
  type: "@dougschaefer/azure-network-watcher",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. " +
        "checkConnectivity now writes a connectivityCheck record (was written into the watcher spec, which its output does not fit) named connectivity-<sourceRg>-<sourceVm>-<dest>-<port> (was connectivity-<dest>-<port>). " +
        "setFlowLog with enabled false (disabling logging) also needs confirm: true, as does a setFlowLog that would drop Traffic Analytics from an existing flow log or shorten its retention (the existing flow log is read first). " +
        "setFlowLog location no longer defaults to centralus: omit it to derive the region from the target resource. " +
        "Instance names now carry the resource group: watcher <rg>--<watcher>, flowLog <rg>--<watcher>--<flowLog> (from its id), connectionMonitor <rg>--<watcher>--<monitor>; plannedChange targets carry the source resource group or region. globalArguments unchanged, so stored attributes carry over as-is.",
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
    watcher: {
      description: "Azure Network Watcher instance",
      schema: NetworkWatcherSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    flowLog: {
      description: "NSG flow log configuration",
      schema: FlowLogSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    connectionMonitor: {
      description: "Connection monitor test",
      schema: ConnectionMonitorSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    connectivityCheck: {
      description:
        "One-shot connectivity check result from a source VM to a destination",
      schema: ConnectivityCheckSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description: "List all Network Watcher instances in the subscription.",
      arguments: ListArgs,
      execute: async (
        _args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const watchers = (await az(
          ["network", "watcher", "list"],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} Network Watchers", {
          count: watchers.length,
        });

        const handles = [];
        for (const w of watchers) {
          const handle = await context.writeResource(
            "watcher",
            watcherInstanceName(String(w.resourceGroup), String(w.name)),
            w,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    listFlowLogs: {
      description: "List all NSG flow logs for a Network Watcher.",
      arguments: ListFlowLogsArgs,
      execute: async (
        args: z.infer<typeof ListFlowLogsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(
          args.resourceGroup,
          g.resourceGroup,
        );
        // `flow-log list` is keyed by region, not by watcher, so resolve the
        // named watcher's region first.
        const watchers = (await az(
          ["network", "watcher", "list"],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>> | null;
        const watcher = (watchers ?? []).find((w) =>
          String(w.name).toLowerCase() === args.watcherName.toLowerCase() &&
          String(w.resourceGroup).toLowerCase() === rg.toLowerCase()
        );
        if (!watcher?.location) {
          throw new Error(
            `Network Watcher ${args.watcherName} not found in resource group ${rg}`,
          );
        }
        const logs = (await az(
          [
            "network",
            "watcher",
            "flow-log",
            "list",
            "--location",
            String(watcher.location),
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} flow logs", {
          count: logs.length,
        });

        const handles = [];
        for (const log of logs) {
          const handle = await context.writeResource(
            "flowLog",
            flowLogInstanceName(log, String(watcher.location)),
            log,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    listConnectionMonitors: {
      description: "List all connection monitors for a Network Watcher.",
      arguments: ListConnectionMonitorsArgs,
      execute: async (
        args: z.infer<typeof ListConnectionMonitorsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(
          args.resourceGroup,
          g.resourceGroup,
        );
        const monitors = (await az(
          [
            "network",
            "watcher",
            "connection-monitor",
            "list",
            "--watcher-name",
            args.watcherName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} connection monitors", {
          count: monitors.length,
        });

        const handles = [];
        for (const mon of monitors) {
          const handle = await context.writeResource(
            "connectionMonitor",
            watcherInstanceName(rg, args.watcherName, String(mon.name)),
            mon,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    checkConnectivity: {
      description:
        "Test connectivity from a source VM to a destination endpoint. Gated because the test can install the Network Watcher agent extension on the source VM: dryRun defaults true (plan only).",
      arguments: CheckConnectivityArgs,
      execute: async (
        args: z.infer<typeof CheckConnectivityArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = args.watcherRg || "NetworkWatcherRG";
        const cmdArgs = [
          "network",
          "watcher",
          "test-connectivity",
          "--source-resource",
          args.sourceVmId,
          "--dest-address",
          args.destAddress,
          "--dest-port",
          args.destPort.toString(),
          "--protocol",
          args.protocol,
          "--resource-group",
          rg,
        ];

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "checkConnectivity",
            target: `${idPart(args.sourceVmId, "resourceGroups") ?? ""}/${
              args.sourceVmId.split("/").pop()
            }-${args.destAddress}-${args.destPort}`,
            calls: [azCall(cmdArgs, g.subscriptionId)],
            note:
              "test-connectivity can install the Network Watcher agent extension on the source VM",
          });
        }

        const result = await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info(
          "Connectivity test: {source} -> {dest}:{port} ({protocol})",
          {
            source: args.sourceVmId.split("/").pop(),
            dest: args.destAddress,
            port: args.destPort,
            protocol: args.protocol,
          },
        );

        const raw = (result ?? {}) as Record<string, unknown>;
        const handle = await context.writeResource(
          "connectivityCheck",
          connectivityInstanceName(
            args.sourceVmId,
            args.destAddress,
            args.destPort,
          ),
          {
            sourceVmId: args.sourceVmId,
            destAddress: args.destAddress,
            destPort: args.destPort,
            protocol: args.protocol,
            ...(typeof raw.connectionStatus === "string"
              ? { connectionStatus: raw.connectionStatus }
              : {}),
            result: raw,
            checkedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    setFlowLog: {
      description:
        "Create or converge a flow log, optionally with Traffic Analytics. Flow logs are the only record of which 5-tuples actually crossed the network — rules state what is permitted, never what is used, so they cannot tell you whether a rule is load-bearing or dead. " +
        "Indispensable before inserting a firewall into an existing path, where you need observed flows rather than assumed ones. " +
        "Target a virtual network: Azure blocked creation of new *NSG* flow logs on 2025-06-30 ahead of their 2027-09-30 retirement, and VNet flow logs supersede them with broader coverage. The flow log, its storage account, and any Traffic Analytics workspace must all be in the same region as the target. dryRun defaults true (plan only).",
      arguments: SetFlowLogArgs,
      execute: async (
        args: z.infer<typeof SetFlowLogArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;

        if (
          args.workspaceId &&
          args.trafficAnalyticsIntervalMinutes !== 10 &&
          args.trafficAnalyticsIntervalMinutes !== 60
        ) {
          throw new Error(
            `trafficAnalyticsIntervalMinutes must be 10 or 60, got ${args.trafficAnalyticsIntervalMinutes}`,
          );
        }

        // The CLI takes a different flag per target kind, so derive it from
        // the resource ID rather than making the caller restate it.
        const id = args.targetResourceId.toLowerCase();
        const targetFlag = id.includes("/subnets/")
          ? "--subnet"
          : id.includes("/networkinterfaces/")
          ? "--nic"
          : id.includes("/virtualnetworks/")
          ? "--vnet"
          : id.includes("/networksecuritygroups/")
          ? "--nsg"
          : null;
        if (!targetFlag) {
          throw new Error(
            `Cannot determine flow-log target kind from resource ID: ${args.targetResourceId}`,
          );
        }
        if (targetFlag === "--nsg") {
          logWarning(
            context.logger,
            "Targeting an NSG — Azure blocks creation of new NSG flow logs since 2025-06-30 (retiring 2027-09-30). Target the virtual network instead.",
          );
        }

        // Disabling is known from the arguments alone: refuse it before any
        // read. The other reductions need the existing flow log (below).
        if (!args.enabled) {
          requireConfirm(args, "network_watcher.setFlowLog with enabled false");
        }

        // Derive the region from the target when not given: a subnet's region
        // is its virtual network's.
        let location = args.location;
        if (!location) {
          const readId = args.targetResourceId.replace(
            /\/subnets\/[^/]+$/i,
            "",
          );
          const target = (await az(
            ["resource", "show", "--ids", readId],
            g.subscriptionId,
            azOpts(context),
          )) as { location?: string } | null;
          if (!target?.location) {
            throw new Error(
              `Could not derive the region of ${args.targetResourceId}; pass location`,
            );
          }
          location = target.location;
        }

        // Read the existing flow log (if any) so a change that drops Traffic
        // Analytics or shortens retention is caught before it is sent.
        let existing: Record<string, unknown> | null = null;
        try {
          existing = (await az(
            [
              "network",
              "watcher",
              "flow-log",
              "show",
              "--location",
              location,
              "--name",
              args.name,
            ],
            g.subscriptionId,
            azOpts(context),
          )) as Record<string, unknown> | null;
        } catch (err) {
          if (!isAzNotFound(err)) throw err;
        }

        const cmd = [
          "network",
          "watcher",
          "flow-log",
          "create",
          "--name",
          args.name,
          "--location",
          location,
          targetFlag,
          args.targetResourceId,
          "--storage-account",
          args.storageAccountId,
          "--retention",
          String(args.retentionDays),
          "--enabled",
          args.enabled ? "true" : "false",
        ];
        if (args.workspaceId) {
          cmd.push(
            "--workspace",
            args.workspaceId,
            "--traffic-analytics",
            "true",
            "--interval",
            String(args.trafficAnalyticsIntervalMinutes),
          );
        }

        // Disabling a flow log, dropping its Traffic Analytics, or shortening
        // its retention reduces the network's flow record: treat each as
        // destructive, so a live run needs confirm as well as dryRun false.
        const reductions: string[] = [];
        if (!args.enabled) reductions.push("enabled false");
        if (existing && hasTrafficAnalytics(existing) && !args.workspaceId) {
          reductions.push("drops Traffic Analytics (workspaceId omitted)");
        }
        if (
          existing &&
          effectiveRetention({ enabled: true, days: args.retentionDays }) <
            effectiveRetention(existing.retentionPolicy)
        ) {
          reductions.push(
            `shortens retention to ${args.retentionDays} days`,
          );
        }
        const destructive = reductions.length > 0;
        if (destructive) {
          requireConfirm(
            args,
            `network_watcher.setFlowLog (${reductions.join("; ")})`,
          );
        }

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "setFlowLog",
            target: `${location}/${args.name}`,
            destructive,
            calls: [azCall(cmd, g.subscriptionId)],
            ...(existing ? { current: existing } : {}),
            ...(destructive ? { note: reductions.join("; ") } : {}),
          });
        }

        const flowLog =
          (await az(cmd, g.subscriptionId, azOpts(context))) as Record<
            string,
            unknown
          >;

        context.logger.info(
          "Flow log {name} on {target}: enabled={enabled} retention={days}d trafficAnalytics={ta}",
          {
            name: args.name,
            target: args.targetResourceId.split("/").pop(),
            enabled: args.enabled,
            days: args.retentionDays,
            ta: args.workspaceId
              ? `${
                args.workspaceId.split("/").pop()
              } @${args.trafficAnalyticsIntervalMinutes}m`
              : "off",
          },
        );

        const handle = await context.writeResource(
          "flowLog",
          flowLogInstanceName(flowLog, location),
          flowLog,
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
