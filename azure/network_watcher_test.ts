import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./network_watcher.ts";
import { assertGate } from "./_test_gates.ts";
import {
  type AzReply,
  fail,
  fakeAz,
  fakeContext,
  flag,
  methodNames,
  ok,
  routes,
  run,
  SUB,
} from "./_test_fakes_b.ts";

/** Run a gated method live (dryRun false, confirm true): the pre-gate path. */
function runLive(
  m: unknown,
  method: string,
  args: Record<string, unknown>,
  context: Record<string, unknown>,
) {
  return run(m, method, { ...args, dryRun: false, confirm: true }, context);
}

const RG =
  "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-net";
const VNET = `${RG}/providers/Microsoft.Network/virtualNetworks/vnet-a`;
const SUBNET = `${VNET}/subnets/snet-a`;
const NIC = `${RG}/providers/Microsoft.Network/networkInterfaces/nic-a`;
const NSG = `${RG}/providers/Microsoft.Network/networkSecurityGroups/nsg-a`;
const STORAGE = `${RG}/providers/Microsoft.Storage/storageAccounts/stexample`;
const WS = `${RG}/providers/Microsoft.OperationalInsights/workspaces/law-a`;
const VM = `${RG}/providers/Microsoft.Compute/virtualMachines/vm-a`;
const FLOW_LOG_ID =
  "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/NetworkWatcherRG/providers/Microsoft.Network/networkWatchers/NetworkWatcher_eastus2/flowLogs/fl-vnet-a";
const FLOW_LOG = {
  id: FLOW_LOG_ID,
  name: "fl-vnet-a",
  location: "eastus2",
  enabled: true,
  retentionPolicy: { enabled: true, days: 30 },
};

/**
 * Fake az for setFlowLog: the target's region read, the existing flow log
 * read (absent unless `existing` is given) and the create.
 */
function flowRoutes(
  existing?: Record<string, unknown>,
): (args: string[]) => AzReply {
  const handler = routes([
    ["resource show", ok({ id: VNET, location: "eastus2" })],
    [
      "flow-log show",
      existing
        ? ok({ ...FLOW_LOG, ...existing })
        : fail("ERROR: (NotFound) Flow log fl-vnet-a not found"),
    ],
    ["flow-log create", ok(FLOW_LOG)],
  ]);
  return (args) => handler(args, 0);
}

/** The create argv among the recorded az calls. */
function createCall(calls: string[][]): string[] {
  const c = calls.find((a) => a.includes("create"));
  if (!c) throw new Error("no flow-log create call");
  return c;
}

Deno.test("network_watcher exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "checkConnectivity",
    "list",
    "listConnectionMonitors",
    "listFlowLogs",
    "setFlowLog",
  ]);
});

Deno.test("list runs az network watcher list and writes each watcher", async () => {
  const az = fakeAz(() =>
    ok([{
      id: "w1",
      name: "NetworkWatcher_eastus2",
      location: "eastus2",
      resourceGroup: "NetworkWatcherRG",
    }, {
      id: "w2",
      name: "NetworkWatcher_westus",
      location: "westus",
      resourceGroup: "NetworkWatcherRG",
    }])
  );
  try {
    const { context, writes } = fakeContext();
    const res = await run(model, "list", {}, context);
    assertEquals(az.commands, ["az"]);
    assertEquals(az.calls[0], [
      "network",
      "watcher",
      "list",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["watcher", "networkwatcherrg--networkwatcher_eastus2"],
      ["watcher", "networkwatcherrg--networkwatcher_westus"],
    ]);
    assertEquals(res.dataHandles?.length, 2);
  } finally {
    az.restore();
  }
});

Deno.test("list surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: AuthorizationFailed"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () => run(model, "list", {}, context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("listFlowLogs resolves the watcher's region, then lists flow logs there", async () => {
  const az = fakeAz(routes([
    [
      "watcher list",
      ok([
        {
          name: "NetworkWatcher_westus",
          resourceGroup: "NetworkWatcherRG",
          location: "westus",
        },
        {
          name: "NetworkWatcher_eastus2",
          resourceGroup: "networkwatcherrg",
          location: "eastus2",
        },
      ]),
    ],
    [
      "flow-log list",
      ok([{
        id: FLOW_LOG_ID.replace("fl-vnet-a", "FL-Vnet-A"),
        name: "FL-Vnet-A",
        location: "eastus2",
        targetResourceId: VNET,
      }]),
    ],
  ]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "listFlowLogs", {
      watcherName: "NetworkWatcher_eastus2",
      resourceGroup: "NetworkWatcherRG",
    }, context);
    assertEquals(az.calls[0], [
      "network",
      "watcher",
      "list",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    assertEquals(az.calls[1], [
      "network",
      "watcher",
      "flow-log",
      "list",
      "--location",
      "eastus2",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [[
      "flowLog",
      "networkwatcherrg--networkwatcher_eastus2--fl-vnet-a",
    ]]);
    assertEquals(writes[0].data.targetResourceId, VNET);
  } finally {
    az.restore();
  }
});

Deno.test("listFlowLogs rejects an unknown watcher without listing flow logs", async () => {
  const az = fakeAz(routes([
    [
      "watcher list",
      ok([
        {
          name: "NetworkWatcher_westus",
          resourceGroup: "NetworkWatcherRG",
          location: "westus",
        },
      ]),
    ],
  ]));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(model, "listFlowLogs", {
          watcherName: "NetworkWatcher_eastus2",
          resourceGroup: "NetworkWatcherRG",
        }, context),
      Error,
      "not found in resource group",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("listFlowLogs requires a resource group and surfaces failures", async () => {
  const az = fakeAz(() => fail("ERROR: NoRegisteredProviderFound"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "listFlowLogs", { watcherName: "w" }, context),
      Error,
      "resourceGroup is required",
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        run(
          model,
          "listFlowLogs",
          { watcherName: "w", resourceGroup: "rg" },
          context,
        ),
      Error,
      "NoRegisteredProviderFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("listConnectionMonitors sends watcher name and resource group", async () => {
  const az = fakeAz(() =>
    ok([{ name: "CM-Hub", monitoringStatus: "Running" }])
  );
  try {
    const { context, writes } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "NetworkWatcherRG",
    });
    await run(model, "listConnectionMonitors", {
      watcherName: "NetworkWatcher_eastus2",
    }, context);
    assertEquals(az.calls[0], [
      "network",
      "watcher",
      "connection-monitor",
      "list",
      "--watcher-name",
      "NetworkWatcher_eastus2",
      "--resource-group",
      "NetworkWatcherRG",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    assertEquals(writes[0].spec, "connectionMonitor");
    assertEquals(
      writes[0].name,
      "networkwatcherrg--networkwatcher_eastus2--cm-hub",
    );
  } finally {
    az.restore();
  }
});

Deno.test("listConnectionMonitors validates arguments and surfaces failures", async () => {
  const az = fakeAz(() => fail("ERROR: NotFound"));
  try {
    const { context } = fakeContext();
    await assertRejects(() =>
      run(model, "listConnectionMonitors", { resourceGroup: "rg" }, context)
    );
    await assertRejects(
      () => run(model, "listConnectionMonitors", { watcherName: "w" }, context),
      Error,
      "resourceGroup is required",
    );
    await assertRejects(
      () =>
        run(model, "listConnectionMonitors", {
          watcherName: "w",
          resourceGroup: "rg",
        }, context),
      Error,
      "NotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("checkConnectivity defaults protocol TCP and NetworkWatcherRG", async () => {
  const az = fakeAz(() => ok({ connectionStatus: "Reachable", hops: [] }));
  try {
    const { context, writes, logs } = fakeContext();
    await runLive(model, "checkConnectivity", {
      sourceVmId: VM,
      destAddress: "192.0.2.20",
      destPort: 443,
    }, context);
    assertEquals(az.calls[0], [
      "network",
      "watcher",
      "test-connectivity",
      "--source-resource",
      VM,
      "--dest-address",
      "192.0.2.20",
      "--dest-port",
      "443",
      "--protocol",
      "TCP",
      "--resource-group",
      "NetworkWatcherRG",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    assertEquals(writes[0].spec, "connectivityCheck");
    // Keyed by source (resource group and VM), destination and port.
    assertEquals(writes[0].name, "connectivity-rg-net-vm-a-192.0.2.20-443");
    assertEquals(writes[0].data.connectionStatus, "Reachable");
    assertEquals(writes[0].data.sourceVmId, VM);
    assertEquals(writes[0].data.destPort, 443);
    assertEquals(
      (writes[0].data.result as Record<string, unknown>).hops,
      [],
    );
    assertEquals((logs[0].props as { source: string }).source, "vm-a");
  } finally {
    az.restore();
  }
});

Deno.test("checkConnectivity honours watcherRg/protocol and rejects bad input", async () => {
  const az = fakeAz((args) =>
    args.includes("example.com")
      ? fail("ERROR: VM agent not installed")
      : ok({ connectionStatus: "Unreachable" })
  );
  try {
    const { context } = fakeContext();
    await runLive(model, "checkConnectivity", {
      sourceVmId: VM,
      destAddress: "198.51.100.5",
      destPort: 80,
      protocol: "HTTP",
      watcherRg: "rg-watch",
    }, context);
    assertEquals(flag(az.calls[0], "--protocol"), "HTTP");
    assertEquals(flag(az.calls[0], "--resource-group"), "rg-watch");
    await assertRejects(() =>
      runLive(model, "checkConnectivity", {
        sourceVmId: VM,
        destAddress: "x",
        destPort: 1,
        protocol: "UDP",
      }, context)
    );
    await assertRejects(
      () =>
        runLive(model, "checkConnectivity", {
          sourceVmId: VM,
          destAddress: "example.com",
          destPort: 443,
        }, context),
      Error,
      "VM agent not installed",
    );
  } finally {
    az.restore();
  }
});

Deno.test("setFlowLog on a VNet with defaults derives the region and builds the create argv", async () => {
  const az = fakeAz(flowRoutes());
  try {
    const { context, writes } = fakeContext();
    await runLive(model, "setFlowLog", {
      name: "fl-vnet-a",
      targetResourceId: VNET,
      storageAccountId: STORAGE,
    }, context);
    assertEquals(az.calls[0].slice(0, 4), ["resource", "show", "--ids", VNET]);
    assertEquals(az.calls[1].slice(0, 4), [
      "network",
      "watcher",
      "flow-log",
      "show",
    ]);
    assertEquals(flag(az.calls[1], "--location"), "eastus2");
    assertEquals(az.calls[2], [
      "network",
      "watcher",
      "flow-log",
      "create",
      "--name",
      "fl-vnet-a",
      "--location",
      "eastus2",
      "--vnet",
      VNET,
      "--storage-account",
      STORAGE,
      "--retention",
      "30",
      "--enabled",
      "true",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    assertEquals(writes[0].spec, "flowLog");
    assertEquals(
      writes[0].name,
      "networkwatcherrg--networkwatcher_eastus2--fl-vnet-a",
    );
  } finally {
    az.restore();
  }
});

Deno.test("setFlowLog derives --subnet/--nic and adds Traffic Analytics flags", async () => {
  const az = fakeAz(flowRoutes());
  try {
    const { context } = fakeContext();
    await runLive(model, "setFlowLog", {
      name: "fl",
      targetResourceId: SUBNET,
      storageAccountId: STORAGE,
      workspaceId: WS,
      trafficAnalyticsIntervalMinutes: 10,
      enabled: false,
      retentionDays: 0,
      location: "eastus2",
    }, context);
    assertEquals(
      az.calls.some((c) => c[0] === "resource"),
      false,
      "an explicit location needs no region read",
    );
    const a = createCall(az.calls);
    assertEquals(flag(a, "--location"), "eastus2");
    assertEquals(flag(a, "--subnet"), SUBNET);
    assertEquals(a.includes("--vnet"), false);
    assertEquals(flag(a, "--enabled"), "false");
    assertEquals(flag(a, "--retention"), "0");
    assertEquals(flag(a, "--workspace"), WS);
    assertEquals(flag(a, "--traffic-analytics"), "true");
    assertEquals(flag(a, "--interval"), "10");
    await runLive(model, "setFlowLog", {
      name: "fl",
      targetResourceId: NIC,
      storageAccountId: STORAGE,
    }, context);
    const nicCall = az.calls.filter((c) => c.includes("create"))[1];
    assertEquals(flag(nicCall, "--nic"), NIC);
    assertEquals(nicCall.includes("--workspace"), false);
  } finally {
    az.restore();
  }
});

Deno.test("setFlowLog warns when targeting an NSG", async () => {
  const az = fakeAz(flowRoutes());
  try {
    const { context, logs } = fakeContext();
    await runLive(model, "setFlowLog", {
      name: "fl",
      targetResourceId: NSG,
      storageAccountId: STORAGE,
    }, context);
    assertEquals(flag(createCall(az.calls), "--nsg"), NSG);
    const warn = logs.find((l) =>
      l.level === "info" && l.message.startsWith("WARNING:")
    );
    assertStringIncludes(warn?.message ?? "", "NSG");
  } finally {
    az.restore();
  }
});

Deno.test("setFlowLog rejects unknown targets and bad intervals before calling az", async () => {
  const az = fakeAz(() => ok({}));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        runLive(model, "setFlowLog", {
          name: "fl",
          targetResourceId: STORAGE,
          storageAccountId: STORAGE,
        }, context),
      Error,
      "Cannot determine flow-log target kind",
    );
    await assertRejects(
      () =>
        runLive(model, "setFlowLog", {
          name: "fl",
          targetResourceId: VNET,
          storageAccountId: STORAGE,
          workspaceId: WS,
          trafficAnalyticsIntervalMinutes: 30,
        }, context),
      Error,
      "must be 10 or 60",
    );
    await assertRejects(() =>
      runLive(model, "setFlowLog", {
        name: "fl",
        targetResourceId: VNET,
        storageAccountId: STORAGE,
        retentionDays: -1,
      }, context)
    );
    assertEquals(az.calls.length, 0);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("setFlowLog surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: FlowLogCreationBlocked"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        runLive(model, "setFlowLog", {
          name: "fl",
          targetResourceId: VNET,
          storageAccountId: STORAGE,
        }, context),
      Error,
      "FlowLogCreationBlocked",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: checkConnectivity plans by default (it can install a VM extension)", async () => {
  const plan = await assertGate({
    model,
    method: "checkConnectivity",
    args: { sourceVmId: VM, destAddress: "192.0.2.20", destPort: 443 },
  });
  assertStringIncludes(String(plan.note), "agent extension");
});

Deno.test("gate: setFlowLog plans by default and creates only with dryRun false", async () => {
  const plan = await assertGate({
    model,
    method: "setFlowLog",
    args: {
      name: "fl-vnet-a",
      targetResourceId: VNET,
      storageAccountId: STORAGE,
    },
    az: flowRoutes(),
  });
  assertEquals(
    (plan.calls as Array<{ args: string[] }>)[0].args.slice(0, 4),
    ["network", "watcher", "flow-log", "create"],
  );
});

Deno.test("gate: setFlowLog with enabled false (disabling logging) needs confirm", async () => {
  const plan = await assertGate({
    model,
    method: "setFlowLog",
    args: {
      name: "fl-vnet-a",
      targetResourceId: VNET,
      storageAccountId: STORAGE,
      enabled: false,
    },
    destructive: true,
    az: flowRoutes(),
  });
  assertEquals(
    flag((plan.calls as Array<{ args: string[] }>)[0].args, "--enabled"),
    "false",
  );
});

Deno.test("checkConnectivity from two sources to one destination keeps both records", async () => {
  const az = fakeAz(() => ok({ connectionStatus: "Reachable" }));
  try {
    const { context, writes } = fakeContext();
    const other = `${RG}/providers/Microsoft.Compute/virtualMachines/vm-b`;
    for (const src of [VM, other]) {
      await runLive(model, "checkConnectivity", {
        sourceVmId: src,
        destAddress: "192.0.2.20",
        destPort: 443,
      }, context);
    }
    assertEquals(new Set(writes.map((w) => w.name)).size, 2);
  } finally {
    az.restore();
  }
});

Deno.test("setFlowLog derives a subnet's region from its virtual network and fails clearly when it cannot", async () => {
  const az = fakeAz(flowRoutes());
  try {
    const { context } = fakeContext();
    await runLive(model, "setFlowLog", {
      name: "fl-vnet-a",
      targetResourceId: SUBNET,
      storageAccountId: STORAGE,
    }, context);
    assertEquals(az.calls[0].slice(0, 4), ["resource", "show", "--ids", VNET]);
  } finally {
    az.restore();
  }
  const az2 = fakeAz(routes([["resource show", ok({ id: VNET })]]));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        runLive(model, "setFlowLog", {
          name: "fl-vnet-a",
          targetResourceId: VNET,
          storageAccountId: STORAGE,
        }, context),
      Error,
      "pass location",
    );
    assertEquals(az2.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    az2.restore();
  }
});

Deno.test("setFlowLog dropping Traffic Analytics from an existing flow log needs confirm", async () => {
  const existing = {
    flowAnalyticsConfiguration: {
      networkWatcherFlowAnalyticsConfiguration: { enabled: true },
    },
  };
  const plan = await assertGate({
    model,
    method: "setFlowLog",
    args: {
      name: "fl-vnet-a",
      targetResourceId: VNET,
      storageAccountId: STORAGE,
      location: "eastus2",
    },
    destructive: true,
    refusalReads: true,
    az: flowRoutes(existing),
  });
  assertStringIncludes(String(plan.note), "Traffic Analytics");
  assert(plan.current !== undefined, "the plan records the existing flow log");
  // Keeping Traffic Analytics (workspaceId given) is not a reduction.
  const az = fakeAz(flowRoutes(existing));
  try {
    const { context, writes } = fakeContext();
    await run(model, "setFlowLog", {
      name: "fl-vnet-a",
      targetResourceId: VNET,
      storageAccountId: STORAGE,
      location: "eastus2",
      workspaceId: WS,
    }, context);
    assertEquals(writes[0].data.destructive, false);
  } finally {
    az.restore();
  }
});

Deno.test("setFlowLog shortening retention needs confirm; keeping or lengthening it does not", async () => {
  const base = {
    name: "fl-vnet-a",
    targetResourceId: VNET,
    storageAccountId: STORAGE,
    location: "eastus2",
  };
  const plan = await assertGate({
    model,
    method: "setFlowLog",
    args: { ...base, retentionDays: 30 },
    destructive: true,
    refusalReads: true,
    az: flowRoutes({ retentionPolicy: { enabled: true, days: 90 } }),
  });
  assertStringIncludes(String(plan.note), "shortens retention to 30 days");
  for (
    const [existing, days, destructive] of [
      [{ enabled: true, days: 90 }, 0, false], // 0 = keep indefinitely
      [{ enabled: true, days: 30 }, 60, false],
      [{ enabled: false, days: 0 }, 30, true], // was indefinite
    ] as const
  ) {
    const az = fakeAz(flowRoutes({ retentionPolicy: existing }));
    try {
      const { context, writes } = fakeContext();
      await run(model, "setFlowLog", { ...base, retentionDays: days }, context);
      assertEquals(writes[0].data.destructive, destructive, `${days}d`);
    } finally {
      az.restore();
    }
  }
});

Deno.test("watchers with the same name in two resource groups keep separate records", async () => {
  const az = fakeAz(() =>
    ok([
      {
        id: "w1",
        name: "NetworkWatcher_eastus2",
        location: "eastus2",
        resourceGroup: "rg-a",
      },
      {
        id: "w2",
        name: "NetworkWatcher_eastus2",
        location: "eastus2",
        resourceGroup: "rg-b",
      },
    ])
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(writes.map((w) => w.name), [
      "rg-a--networkwatcher_eastus2",
      "rg-b--networkwatcher_eastus2",
    ]);
  } finally {
    az.restore();
  }
});
