import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { FakeTime } from "jsr:@std/testing@1.0.16/time";
import { model } from "./cost.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  fakeFetch,
  type FetchCall,
  flag,
  json,
  methodNames,
  ok,
  routes,
  run,
} from "./_test_fakes_a.ts";

const SUB_ID = "00000000-0000-0000-0000-000000000001";
const G = { subscriptionId: SUB_ID, resourceGroup: "rg-hub" };
const ARM = "https://management.azure.com";
const TOKEN = ["account get-access-token", ok({ accessToken: "tok-test" })] as [
  string,
  ReturnType<typeof ok>,
];

/** Install az (token + extra routes) and fetch fakes together. */
function fakes(
  azRoutes: Parameters<typeof routes>[0],
  onFetch: (call: FetchCall, i: number) => Response | Promise<Response>,
) {
  const az = fakeAz(routes([TOKEN, ...azRoutes]));
  const http = fakeFetch(onFetch);
  return {
    az,
    http,
    restore: () => {
      az.restore();
      http.restore();
    },
  };
}

Deno.test("cost exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "advisorCostRecommendations",
    "auditNetworkSpend",
    "benefitRecommendations",
    "findOrphans",
    "listMarkupRules",
    "queryCosts",
    "vmUtilization",
  ]);
});

// --- queryCosts -------------------------------------------------------------

Deno.test("queryCosts POSTs the query body, follows nextLink, and totals rows", async () => {
  const f = fakes([], (_call, i) =>
    i === 0
      ? json({
        properties: {
          columns: [{ name: "Cost" }, { name: "Meter" }, { name: "Currency" }],
          rows: [[10.5, "S2S Scale Unit", "USD"], [2, "Egress", "USD"]],
          nextLink: `${ARM}/next-page`,
        },
      })
      : json({
        properties: { rows: [[1.25, "S2S Scale Unit", "USD"]], nextLink: null },
      }));
  try {
    const { context, writes, logs } = fakeContext(G);
    await run(
      model,
      "queryCosts",
      { groupBy: "Meter", granularity: "None", days: 7 },
      context,
    );
    assertEquals(f.http.calls.length, 2);
    const first = f.http.calls[0];
    assertEquals(first.method, "POST");
    assertEquals(
      first.url,
      `${ARM}/subscriptions/${SUB_ID}/providers/Microsoft.CostManagement/query?api-version=2026-06-01`,
    );
    assertEquals(first.headers["authorization"], "Bearer tok-test");
    const body = JSON.parse(first.body!);
    assertEquals(body.type, "ActualCost");
    assertEquals(body.timeframe, "Custom");
    assertEquals(body.dataset.granularity, "None");
    assertEquals(body.dataset.grouping, [{ type: "Dimension", name: "Meter" }]);
    assertEquals(f.http.calls[1].url, `${ARM}/next-page`);
    assertEquals(f.http.calls[1].body, first.body);
    // Token comes from az.
    assertEquals(f.az.calls.find((c) => c[1] === "get-access-token"), [
      "account",
      "get-access-token",
      "--resource",
      "https://management.azure.com",
      // Scoped to the model's subscription, so a subscription in another
      // tenant than the CLI's current one still authenticates.
      "--subscription",
      SUB_ID,
      "--output",
      "json",
    ]);

    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "costQuery");
    assertEquals(writes[0].name, "by-meter-none");
    const d = writes[0].data;
    assertEquals(d.totalCost, 13.75);
    assertEquals(d.rowCount, 3);
    assertEquals(d.currency, "USD");
    assertEquals(d.truncated, false);
    assertEquals(d.pages, 2);
    assertEquals((d.rows as unknown[])[2], {
      Cost: 1.25,
      Meter: "S2S Scale Unit",
      Currency: "USD",
    });
    assert(logs.some((l) => l.message.includes("{name}: {cost}")));
  } finally {
    f.restore();
  }
});

Deno.test("queryCosts rejects out-of-range days before any call", async () => {
  const f = fakes([], () => json({}));
  try {
    const { context } = fakeContext(G);
    await assertRejects(() => run(model, "queryCosts", { days: 0 }, context));
    await assertRejects(() =>
      run(model, "queryCosts", { groupBy: "Tag" }, context)
    );
    assertEquals(f.http.calls.length, 0);
    assertEquals(f.az.calls.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("queryCosts surfaces a non-429 HTTP error without retrying", async () => {
  const f = fakes(
    [],
    () => new Response("BadRequest: bad scope", { status: 400 }),
  );
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "queryCosts", {}, context),
      Error,
      "ARM POST 400: BadRequest",
    );
    assertEquals(f.http.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("queryCosts fails when the az token cannot be acquired", async () => {
  const az = fakeAz(() => fail("ERROR: Please run 'az login'"));
  const http = fakeFetch(() => json({}));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () => run(model, "queryCosts", {}, context),
      Error,
      "az login",
    );
    assertEquals(http.calls.length, 0);
  } finally {
    az.restore();
    http.restore();
  }
});

Deno.test("queryCosts retries HTTP 429 after a backoff then succeeds", async () => {
  const time = new FakeTime();
  const f = fakes(
    [],
    (_c, i) =>
      i === 0 ? new Response("throttled", { status: 429 }) : json({
        properties: {
          columns: [{ name: "Cost" }],
          rows: [[4]],
          nextLink: null,
        },
      }),
  );
  try {
    const { context, writes } = fakeContext(G);
    const p = run(model, "queryCosts", {}, context);
    await time.tickAsync(15_000);
    await p;
    assertEquals(f.http.calls.length, 2);
    assertEquals(writes[0].data.totalCost, 4);
  } finally {
    f.restore();
    time.restore();
  }
});

Deno.test("queryCosts marks a result capped at 50 pages truncated", async () => {
  const f = fakes([], () =>
    json({
      properties: {
        columns: [{ name: "Cost" }],
        rows: [[1]],
        nextLink: `${ARM}/next-page`,
      },
    }));
  try {
    const { context, writes, logs } = fakeContext(G);
    await run(model, "queryCosts", {}, context);
    assertEquals(f.http.calls.length, 50);
    assertEquals(writes[0].data.truncated, true);
    assertEquals(writes[0].data.rowCount, 50);
    assert(
      logs.some((l) =>
        l.level === "info" && l.message.startsWith("WARNING:") &&
        l.message.includes("truncated")
      ),
    );
  } finally {
    f.restore();
  }
});

Deno.test("listMarkupRules and benefitRecommendations mark a capped list truncated", async () => {
  const f = fakes(
    [],
    () =>
      json({ value: [{ name: "r", properties: {} }], nextLink: `${ARM}/more` }),
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listMarkupRules", {
      billingAccountId: "acct-1",
      billingProfileId: "prof-1",
    }, context);
    await run(model, "benefitRecommendations", {}, context);
    assertEquals(f.http.calls.length, 100);
    assertEquals(writes.map((w) => w.data.truncated), [true, true]);
  } finally {
    f.restore();
  }
});

// --- vmUtilization ----------------------------------------------------------

function metricReply(args: string[]) {
  const name = flag(args, "--metric");
  const agg = flag(args, "--aggregation")!.toLowerCase();
  const id = flag(args, "--resource");
  if (id?.endsWith("/vm-dead")) return fail("ERROR: no metrics");
  const values: Record<string, number[]> = {
    "Percentage CPU": agg === "maximum" ? [2, 3] : [1, 2],
    "Network In Total": [2e8, 3e8],
    "Network Out Total": [4e8],
  };
  return ok({
    value: [{
      timeseries: [{
        data: (values[name!] ?? []).map((v) => ({ [agg]: v })),
      }],
    }],
  });
}

Deno.test("vmUtilization lists VMs, pulls four metrics each, classifies", async () => {
  const az = fakeAz(routes([
    [
      "vm list -d",
      ok([
        {
          id: "/subscriptions/s/rg/vm-idle",
          name: "VM-Idle",
          resourceGroup: "rg-a",
          hardwareProfile: { vmSize: "Standard_D2s_v5" },
          powerState: "VM running",
        },
        {
          id: "/subscriptions/s/rg/vm-dead",
          name: "vm-dead",
          resourceGroup: "rg-b",
          hardwareProfile: { vmSize: "B1s" },
          powerState: "VM deallocated",
        },
      ]),
    ],
    ["monitor metrics list", metricReply],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "vmUtilization", { days: 14 }, context);
    assertEquals(az.calls[0], [
      "vm",
      "list",
      "-d",
      "--resource-group",
      "rg-hub",
      "--output",
      "json",
      "--subscription",
      SUB_ID,
    ]);
    const metricCalls = az.calls.filter((c) => c[0] === "monitor");
    assertEquals(metricCalls.length, 8);
    assert(metricCalls.every((c) => flag(c, "--end-time") !== undefined));
    assert(metricCalls.every((c) => flag(c, "--interval") === "P1D"));

    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["utilization", "rg-a--vm-idle"],
      ["utilization", "rg-b--vm-dead"],
    ]);
    assertEquals(writes[0].data.metricErrors, []);
    const idle = writes[0].data;
    assertEquals(idle.avgCpuPercent, 1.5);
    assertEquals(idle.maxCpuPercent, 3);
    assertEquals(idle.networkInGb, 0.5);
    assertEquals(idle.networkOutGb, 0.4);
    assertEquals(idle.days, 14);
    assertStringIncludes(idle.verdict as string, "idle");
    const dead = writes[1].data;
    assertEquals(dead.avgCpuPercent, null);
    assertEquals(dead.networkInGb, null);
    assertStringIncludes(dead.verdict as string, "not running");
  } finally {
    az.restore();
  }
});

Deno.test("vmUtilization never calls a running VM active without CPU evidence", async () => {
  const az = fakeAz(routes([
    [
      "vm list -d",
      ok([{
        id: "/subscriptions/s/rg/vm-a",
        name: "vm-a",
        resourceGroup: "rg-a",
        hardwareProfile: { vmSize: "D2" },
        powerState: "VM running",
      }, {
        id: "/subscriptions/s/rg/vm-b",
        name: "vm-a",
        resourceGroup: "rg-b",
        hardwareProfile: { vmSize: "D2" },
        powerState: "VM running",
      }]),
    ],
    [/vm-a .*Percentage CPU/, fail("ERROR: throttled")],
    [/vm-a /, ok({ value: [] })],
    ["monitor metrics list", ok({ value: [] })],
  ]));
  try {
    const { context, writes, logs } = fakeContext(G);
    await run(model, "vmUtilization", {}, context);
    // Same VM name in two resource groups: two distinct instances.
    assertEquals(writes.map((w) => w.name), ["rg-a--vm-a", "rg-b--vm-a"]);
    const failed = writes[0].data;
    assertEquals(failed.maxCpuPercent, null);
    assertStringIncludes(failed.verdict as string, "metric queries failed");
    assertEquals((failed.metricErrors as string[]).length, 2);
    const noData = writes[1].data;
    assertStringIncludes(noData.verdict as string, "no CPU metric data");
    assertEquals(noData.metricErrors, []);
    assert(
      logs.some((l) =>
        l.level === "info" && l.message.startsWith("WARNING:") &&
        l.message.includes("metric query")
      ),
    );
  } finally {
    az.restore();
  }
});

Deno.test("vmUtilization never calls a VM idle when a network metric failed or outbound traffic is high", async () => {
  const az = fakeAz(routes([
    [
      "vm list -d",
      ok([{
        id: "/subscriptions/s/rg/vm-nonet",
        name: "vm-nonet",
        resourceGroup: "rg-a",
        hardwareProfile: { vmSize: "D2" },
        powerState: "VM running",
      }, {
        id: "/subscriptions/s/rg/vm-sender",
        name: "vm-sender",
        resourceGroup: "rg-a",
        hardwareProfile: { vmSize: "D2" },
        powerState: "VM running",
      }]),
    ],
    [/vm-nonet .*Network Out Total/, fail("ERROR: throttled")],
    [
      /Percentage CPU/,
      ok({ value: [{ timeseries: [{ data: [{ maximum: 2, average: 1 }] }] }] }),
    ],
    [
      /vm-sender .*Network Out Total/,
      ok({ value: [{ timeseries: [{ data: [{ total: 5e10 }] }] }] }),
    ],
    [
      "monitor metrics list",
      ok({ value: [{ timeseries: [{ data: [{ total: 1e8 }] }] }] }),
    ],
  ]));
  try {
    const { context, writes, logs } = fakeContext(G);
    await run(model, "vmUtilization", {}, context);
    const noNet = writes[0].data;
    assertEquals(noNet.networkOutGb, null);
    assertStringIncludes(noNet.verdict as string, "unknown");
    assertEquals((noNet.metricErrors as string[]).length, 1);
    assert(!(noNet.verdict as string).startsWith("idle"));
    const sender = writes[1].data;
    assertEquals(sender.networkOutGb, 50);
    assert(!(sender.verdict as string).startsWith("idle"));
    assertStringIncludes(sender.verdict as string, "low utilization");
    assert(logs.some((l) => l.message.startsWith("WARNING:")));
  } finally {
    az.restore();
  }
});

Deno.test("vmUtilization fails when the VM list fails", async () => {
  const az = fakeAz(() => fail("ERROR: AuthorizationFailed"));
  try {
    const { context, writes } = fakeContext({ subscriptionId: SUB_ID });
    await assertRejects(
      () => run(model, "vmUtilization", {}, context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(az.calls[0].slice(0, 4), ["vm", "list", "-d", "--output"]);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// --- auditNetworkSpend ------------------------------------------------------

const HUB =
  "/subscriptions/s/resourceGroups/rg-hub/providers/Microsoft.Network/virtualHubs/hub-a";
const FW =
  "/subscriptions/s/resourceGroups/rg-hub/providers/Microsoft.Network/azureFirewalls/fw-a";
const POL =
  "/subscriptions/s/resourceGroups/rg-hub/providers/Microsoft.Network/firewallPolicies/pol-a";
const GW =
  "/subscriptions/s/resourceGroups/rg-hub/providers/Microsoft.Network/vpnGateways/gw-a";

function gwMetric(args: string[]) {
  const m = flag(args, "--metric");
  if (m === "TunnelAverageBandwidth") {
    // 1e6 bytes/s = 8 Mbps peak.
    return ok({ value: [{ timeseries: [{ data: [{ maximum: 1e6 }] }] }] });
  }
  return ok({
    value: [{
      timeseries: [{
        metadatavalues: [{
          name: { value: "connectionname" },
          value: "link-a",
        }],
        data: [{ total: m === "TunnelIngressBytes" ? 500 : 0 }],
      }],
    }],
  });
}

Deno.test("auditNetworkSpend reports bypass, no logging, shadowing, oversize, dead link", async () => {
  const f = fakes([
    [
      "network firewall list",
      ok([{
        id: FW,
        name: "fw-a",
        sku: { tier: "Premium" },
        virtualHub: { id: HUB },
        firewallPolicy: { id: POL },
      }]),
    ],
    [
      "network vpn-gateway list",
      ok([{
        id: GW,
        name: "gw-a",
        vpnGatewayScaleUnit: 3,
        connections: [{
          name: "conn-1",
          vpnLinkConnections: [{ name: "link-a" }, {
            name: "link-b",
            connectionStatus: "Connected",
          }],
        }],
      }]),
    ],
    ["monitor metrics list", gwMetric],
  ], (call) => {
    if (call.url.includes("/routingIntent?")) return json({ value: [] });
    if (call.url.includes("/diagnosticSettings?")) return json({ value: [] });
    if (call.url.includes("/ruleCollectionGroups?")) {
      return json({
        value: [
          {
            name: "late",
            properties: {
              priority: 500,
              ruleCollections: [{
                name: "scoped",
                ruleCollectionType: "FirewallPolicyFilterRuleCollection",
                action: { type: "Deny" },
                rules: [{ name: "deny-rdp" }],
              }],
            },
          },
          {
            name: "early",
            properties: {
              priority: 100,
              ruleCollections: [{
                name: "any-any",
                action: { type: "Allow" },
                rules: [{
                  name: "allow-all",
                  sourceAddresses: ["*"],
                  destinationAddresses: ["*"],
                  destinationPorts: ["*"],
                }],
              }],
            },
          },
        ],
      });
    }
    return new Response("unexpected", { status: 500 });
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "auditNetworkSpend", {}, context);
    assertEquals(f.http.calls.map((c) => c.method), ["GET", "GET", "GET"]);
    assertEquals(
      f.http.calls[0].url,
      `${ARM}${HUB}/routingIntent?api-version=2023-09-01`,
    );
    assertEquals(
      f.http.calls[2].url,
      `${ARM}${POL}/ruleCollectionGroups?api-version=2023-09-01`,
    );
    const dimCalls = f.az.calls.filter((c) => flag(c, "--filter"));
    assertEquals(dimCalls.length, 2);
    assertEquals(flag(dimCalls[0], "--filter"), "ConnectionName eq '*'");

    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "audit");
    assertEquals(writes[0].name, "network-spend--rg-hub");
    const d = writes[0].data;
    assertEquals(d.scope, "rg-hub");
    const findings = d.findings as Array<Record<string, unknown>>;
    assertEquals(findings.map((x) => x.category), [
      "firewall-not-in-path",
      "no-diagnostic-logging",
      "shadowed-firewall-rules",
      "vpn-gateway-oversized",
      "vpn-link-no-traffic",
    ]);
    assertEquals(
      (findings[0].evidence as Record<string, unknown>)
        .monthlyDeploymentCostUsd,
      1277.5,
    );
    assertEquals(
      (findings[2].evidence as Record<string, unknown>).shadowedRules,
      ["late/scoped/deny-rdp"],
    );
    assertEquals(findings[3].estimatedMonthlySavingsUsd, 527.06);
    assertEquals(findings[4].resource, "gw-a/conn-1/link-b");
    assertEquals(d.estimatedMonthlySavingsUsd, 563.56);
    assertEquals(d.findingCount, 5);
    assertEquals(d.complete, true);
    assertEquals(d.skipped, []);
  } finally {
    f.restore();
  }
});

Deno.test("auditNetworkSpend degrades to warnings when listings fail", async () => {
  const f = fakes([
    ["network firewall list", fail("ERROR: firewall denied")],
    ["network vpn-gateway list", fail("ERROR: gateway denied")],
  ], () => json({}));
  try {
    const { context, writes, logs } = fakeContext({ subscriptionId: SUB_ID });
    await run(model, "auditNetworkSpend", {}, context);
    const warns = logs.filter((l) =>
      l.level === "info" && l.message.startsWith("WARNING:")
    );
    // Two skipped scopes plus the INCOMPLETE summary.
    assertEquals(warns.length, 3);
    assertEquals(
      (writes[0].data.skipped as Array<{ scope: string }>).map((x) => x.scope),
      ["firewalls", "vpn-gateways"],
    );
    assertEquals(writes[0].data.complete, false);
    assertEquals(logs.filter((l) => l.level === "warning").length, 0);
    assertEquals(writes[0].data.findingCount, 0);
    assertEquals(writes[0].data.scope, "subscription");
    assertEquals(f.http.calls.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("auditNetworkSpend skips link checks without telemetry and keeps diag errors local", async () => {
  const f = fakes([
    [
      "network firewall list",
      ok([{ id: FW, name: "fw-a", sku: { tier: "Basic" } }]),
    ],
    [
      "network vpn-gateway list",
      ok([{
        id: GW,
        name: "gw-a",
        vpnGatewayScaleUnit: 1,
        connections: [{ name: "c", vpnLinkConnections: [{ name: "l" }] }],
      }]),
    ],
    ["monitor metrics list", fail("ERROR: metrics unavailable")],
  ], () => new Response("forbidden", { status: 403 }));
  try {
    const { context, writes, logs } = fakeContext(G);
    await run(model, "auditNetworkSpend", { days: 7 }, context);
    const d = writes[0].data;
    // Zero findings with failed checks is NOT a clean bill of health.
    assertEquals(d.findingCount, 0);
    assertEquals(d.complete, false);
    const skipped = d.skipped as Array<
      { scope: string; reason: string; error: string }
    >;
    assertEquals(skipped.map((x) => [x.scope, x.reason]), [
      ["firewall/fw-a/diagnostic-settings", "error"],
      ["vpn-gateway/gw-a/bandwidth-metric", "error"],
      ["vpn-gateway/gw-a/link-liveness", "error"],
    ]);
    assertStringIncludes(skipped[0].error, "ARM GET 403");
    assertStringIncludes(skipped[2].error, "metrics unavailable");
    assert(
      logs.some((l) =>
        l.level === "info" && l.message.startsWith("WARNING:") &&
        l.message.includes("INCOMPLETE")
      ),
    );
  } finally {
    f.restore();
  }
});

Deno.test("auditNetworkSpend records no-data link liveness as skipped, not an error", async () => {
  const f = fakes([
    ["network firewall list", ok([])],
    [
      "network vpn-gateway list",
      ok([{
        id: GW,
        name: "gw-a",
        vpnGatewayScaleUnit: 1,
        connections: [{ name: "c", vpnLinkConnections: [{ name: "l" }] }],
      }]),
    ],
    ["monitor metrics list", ok({ value: [] })],
  ], () => json({ value: [] }));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "auditNetworkSpend", {}, context);
    const d = writes[0].data;
    assertEquals(d.complete, false);
    assertEquals(d.skipped, [{
      scope: "vpn-gateway/gw-a/link-liveness",
      error: "no tunnel telemetry in the window; link liveness not assessed",
      reason: "no-data",
    }]);
    assertEquals(d.findingCount, 0);
  } finally {
    f.restore();
  }
});

// --- findOrphans ------------------------------------------------------------

Deno.test("findOrphans POSTs a Resource Graph query and prices findings", async () => {
  const f = fakes([], () =>
    json({
      data: [
        {
          name: "disk-old",
          type: "microsoft.compute/disks",
          resourceGroup: "rg-a",
          sizeGb: 256,
          skuName: "Premium_LRS",
          location: "eastus",
        },
        {
          name: "pip-1",
          type: "microsoft.network/publicipaddresses",
          skuName: "Standard",
        },
        {
          name: "snap-1",
          type: "microsoft.compute/snapshots",
          sizeGb: 10,
          created: "2025-01-01",
        },
      ],
    }));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "findOrphans", { snapshotAgeDays: 45 }, context);
    const call = f.http.calls[0];
    assertEquals(call.method, "POST");
    assertEquals(
      call.url,
      `${ARM}/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01`,
    );
    const body = JSON.parse(call.body!);
    assertEquals(body.subscriptions, [SUB_ID]);
    assertStringIncludes(body.query, "ago(45d)");
    const d = writes[0].data;
    assertEquals(writes[0].name, "orphans");
    const findings = d.findings as Array<Record<string, unknown>>;
    assertEquals(findings[0].estimatedMonthlySavingsUsd, 24.58);
    assertEquals(findings[0].severity, "medium");
    assertEquals(findings[1].estimatedMonthlySavingsUsd, null);
    assertEquals(findings[2].estimatedMonthlySavingsUsd, 0.5);
    assertEquals(d.estimatedMonthlySavingsUsd, 25.08);
    assertEquals(d.complete, true);
    assertEquals(d.truncated, false);
    assertEquals(body.options, { $top: 1000 });
    // Attached-elsewhere resources are excluded by the query itself.
    assertStringIncludes(body.query, "isnull(natGw)");
    assertStringIncludes(body.query, "isnull(privateEndpoint)");
  } finally {
    f.restore();
  }
});

Deno.test("findOrphans follows $skipToken and marks a capped sweep truncated", async () => {
  const f = fakes([], (call) => {
    const body = JSON.parse(call.body!);
    const n = body.options.$skipToken ? Number(body.options.$skipToken) : 0;
    return json({
      data: [{ name: `disk-${n}`, type: "microsoft.compute/disks", sizeGb: 1 }],
      $skipToken: String(n + 1),
    });
  });
  try {
    const { context, writes, logs } = fakeContext(G);
    await run(model, "findOrphans", {}, context);
    assertEquals(f.http.calls.length, 50);
    assertEquals(JSON.parse(f.http.calls[1].body!).options.$skipToken, "1");
    const d = writes[0].data;
    assertEquals(d.findingCount, 50);
    assertEquals(d.truncated, true);
    assertEquals(d.complete, false);
    assert(logs.some((l) => l.message.startsWith("WARNING:")));
  } finally {
    f.restore();
  }
});

Deno.test("findOrphans surfaces an HTTP error and rejects bad snapshotAgeDays", async () => {
  const f = fakes([], () => new Response("InvalidQuery", { status: 400 }));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(() =>
      run(model, "findOrphans", { snapshotAgeDays: 0 }, context)
    );
    assertEquals(f.http.calls.length, 0);
    await assertRejects(
      () => run(model, "findOrphans", {}, context),
      Error,
      "ARM POST 400: InvalidQuery",
    );
    assertEquals(writes.length, 0);
  } finally {
    f.restore();
  }
});

// --- advisorCostRecommendations ---------------------------------------------

Deno.test("advisorCostRecommendations maps Advisor and reservation recommendations", async () => {
  const f = fakes([], (call) =>
    call.url.includes("Microsoft.Advisor")
      ? json({
        value: [{
          properties: {
            impact: "High",
            shortDescription: { problem: "Right-size VM" },
            resourceMetadata: { resourceId: "/x/y/vm-1" },
            extendedProperties: {
              currentSku: "D4",
              targetSku: "D2",
              savingsAmount: "40",
              annualSavingsAmount: "480",
            },
          },
        }],
      })
      : json({
        value: [{
          properties: { skuName: "D2", term: "P1Y", netSavings: 100 },
        }],
      }));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "advisorCostRecommendations", {}, context);
    assertEquals(
      f.http.calls[0].url,
      `${ARM}/subscriptions/${SUB_ID}/providers/Microsoft.Advisor/recommendations?api-version=2023-01-01&$filter=${
        encodeURIComponent("Category eq 'Cost'")
      }`,
    );
    assertEquals(
      f.http.calls[1].url,
      `${ARM}/subscriptions/${SUB_ID}/providers/Microsoft.Consumption/reservationRecommendations?api-version=2024-08-01`,
    );
    const d = writes[0].data;
    assertEquals(writes[0].spec, "advisor");
    assertEquals(writes[0].name, "cost");
    assertEquals(d.costRecommendations, [{
      impact: "High",
      problem: "Right-size VM",
      resource: "vm-1",
      currentSku: "D4",
      targetSku: "D2",
      term: null,
      lookbackPeriod: null,
      annualSavingsUsd: 480,
      monthlySavingsUsd: 40,
    }]);
    const res = d.reservationRecommendations as Array<Record<string, unknown>>;
    assertEquals(res[0].sku, "D2");
    assertEquals(res[0].netSavings, 100);
    assertEquals(d.complete, true);
    assertEquals(d.truncated, false);
    assertEquals(d.skipped, []);
  } finally {
    f.restore();
  }
});

Deno.test("advisorCostRecommendations: Advisor error fails, reservation error warns", async () => {
  let advisorOk = false;
  const f = fakes(
    [],
    (call) =>
      call.url.includes("Microsoft.Advisor")
        ? (advisorOk
          ? json({ value: [] })
          : new Response("Forbidden", { status: 403 }))
        : new Response("NotSupported", { status: 400 }),
  );
  try {
    const { context, writes, logs } = fakeContext(G);
    await assertRejects(
      () => run(model, "advisorCostRecommendations", {}, context),
      Error,
      "ARM GET 403",
    );
    assertEquals(writes.length, 0);
    advisorOk = true;
    await run(model, "advisorCostRecommendations", {}, context);
    const d = writes[0].data;
    assertEquals(d.reservationRecommendations, []);
    // The failure is recorded, so [] does not read as "no advice".
    assertEquals(d.complete, false);
    const skipped = d.skipped as Array<{ scope: string; error: string }>;
    assertEquals(skipped[0].scope, "reservation-recommendations");
    assertStringIncludes(skipped[0].error, "ARM GET 400");
    assert(
      logs.some((l) =>
        l.level === "info" &&
        l.message.includes("WARNING: Reservation recommendations not collected")
      ),
    );
  } finally {
    f.restore();
  }
});

Deno.test("advisorCostRecommendations follows nextLink on both lists", async () => {
  const f = fakes([], (call) => {
    if (call.url.includes("apage=2")) {
      return json({ value: [{ properties: { impact: "Low" } }] });
    }
    if (call.url.includes("Microsoft.Advisor")) {
      return json({
        value: [{ properties: { impact: "High" } }],
        nextLink: `${ARM}/advisor?apage=2`,
      });
    }
    if (call.url.includes("rpage=2")) {
      return json({ value: [{ properties: { skuName: "D4" } }] });
    }
    return json({
      value: [{ properties: { skuName: "D2" } }],
      nextLink: `${ARM}/res?rpage=2`,
    });
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "advisorCostRecommendations", {}, context);
    const d = writes[0].data;
    assertEquals(
      (d.costRecommendations as Array<{ impact: string }>).map((r) => r.impact),
      ["High", "Low"],
    );
    assertEquals(
      (d.reservationRecommendations as Array<{ sku: string }>).map((r) =>
        r.sku
      ),
      ["D2", "D4"],
    );
    assertEquals(d.complete, true);
  } finally {
    f.restore();
  }
});

// --- benefitRecommendations -------------------------------------------------

Deno.test("benefitRecommendations builds the default filter and follows paging", async () => {
  const f = fakes([], (_c, i) =>
    i === 0
      ? json({
        value: [{
          id: "r1",
          kind: "SharedScope",
          properties: {
            scope: "Single",
            term: "P3Y",
            recommendationDetails: { commitmentAmount: 1.5, savingsAmount: 9 },
          },
        }],
        nextLink: `${ARM}/page2`,
      })
      : json({ value: [{ id: "r2", properties: {} }] }));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "benefitRecommendations", {}, context);
    const filter =
      "properties/scope eq 'Single' AND properties/lookBackPeriod eq 'Last30Days' AND properties/term eq 'P3Y'";
    assertEquals(
      f.http.calls[0].url,
      `${ARM}/subscriptions/${SUB_ID}/providers/Microsoft.CostManagement/benefitRecommendations?api-version=2026-06-01&$filter=${
        encodeURIComponent(filter)
      }`,
    );
    assertEquals(f.http.calls[0].method, "GET");
    assertEquals(f.http.calls[1].url, `${ARM}/page2`);
    assertEquals(writes[0].spec, "benefitRecommendations");
    assertEquals(
      writes[0].name,
      `benefit-subscriptions-${SUB_ID}-single-p3y-last30days`,
    );
    const d = writes[0].data;
    assertEquals(d.filter, filter);
    assertEquals(d.count, 2);
    assertEquals(d.truncated, false);
    const recs = d.recommendations as Array<Record<string, unknown>>;
    assertEquals(recs[0].commitmentAmount, 1.5);
    assertEquals(recs[0].savingsAmount, 9);
    assertEquals(recs[1].commitmentAmount, null);
  } finally {
    f.restore();
  }
});

Deno.test("benefitRecommendations supports billing scope, ManagementGroup, and expand", async () => {
  const f = fakes([], () => json({ value: [] }));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "benefitRecommendations", {
      billingScope: "/providers/Microsoft.Billing/billingAccounts/1234:5678/",
      scope: "ManagementGroup",
      managementGroupId: "mg-test",
      term: "P1Y",
      lookBackPeriod: "Last7Days",
      includeAllDetails: true,
    }, context);
    const filter =
      "properties/scope eq 'ManagementGroup' AND properties/managementGroupId eq '/providers/Microsoft.Management/managementGroups/mg-test' AND properties/lookBackPeriod eq 'Last7Days' AND properties/term eq 'P1Y'";
    assertEquals(
      f.http.calls[0].url,
      `${ARM}/providers/Microsoft.Billing/billingAccounts/1234:5678/providers/Microsoft.CostManagement/benefitRecommendations?api-version=2026-06-01&$filter=${
        encodeURIComponent(filter)
      }&$expand=${encodeURIComponent("properties/allRecommendationDetails")}`,
    );
    assertEquals(
      writes[0].data.billingScope,
      "/providers/Microsoft.Billing/billingAccounts/1234:5678",
    );
  } finally {
    f.restore();
  }
});

Deno.test("benefitRecommendations rejects bad scopes and surfaces HTTP errors", async () => {
  const f = fakes(
    [],
    () => new Response("BillingScopeNotFound", { status: 404 }),
  );
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "benefitRecommendations", {
          billingScope: "/subscriptions/x/../../providers/Other",
        }, context),
      Error,
      "billingScope must be",
    );
    await assertRejects(
      () =>
        run(model, "benefitRecommendations", {
          scope: "ManagementGroup",
        }, context),
      Error,
      "managementGroupId is required",
    );
    assertEquals(f.http.calls.length, 0);
    await assertRejects(
      () => run(model, "benefitRecommendations", {}, context),
      Error,
      "ARM GET 404",
    );
    assertEquals(writes.length, 0);
  } finally {
    f.restore();
  }
});

// --- listMarkupRules --------------------------------------------------------

Deno.test("listMarkupRules GETs the billing-profile markupRules and maps them", async () => {
  const f = fakes([], () =>
    json({
      value: [{
        name: "rule-1",
        properties: {
          description: "Acme markup",
          percentage: 5,
          startDate: "2026-01-01",
          customerDetails: { resourceId: "c-1" },
        },
      }],
    }));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listMarkupRules", {
      billingAccountId: "1234:5678_2026-01-01",
      billingProfileId: "BP-TEST",
    }, context);
    assertEquals(
      f.http.calls[0].url,
      `${ARM}/providers/Microsoft.Billing/billingAccounts/1234:5678_2026-01-01/billingProfiles/BP-TEST/providers/Microsoft.CostManagement/markupRules?api-version=2026-06-01`,
    );
    assertEquals(writes[0].spec, "markupRules");
    assertEquals(writes[0].name, "markup-1234:5678_2026-01-01-bp-test");
    assertEquals(writes[0].data.count, 1);
    assertEquals(writes[0].data.truncated, false);
    assertEquals((writes[0].data.rules as unknown[])[0], {
      name: "rule-1",
      description: "Acme markup",
      percentage: 5,
      startDate: "2026-01-01",
      endDate: null,
      customerDetails: { resourceId: "c-1" },
    });
  } finally {
    f.restore();
  }
});

Deno.test("listMarkupRules rejects unsafe ids and surfaces HTTP errors", async () => {
  const f = fakes([], () => new Response("NotPartner", { status: 400 }));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "listMarkupRules", {
          billingAccountId: "acct/../x",
          billingProfileId: "bp",
        }, context),
      Error,
      "Invalid billing id",
    );
    await assertRejects(() =>
      run(model, "listMarkupRules", { billingAccountId: "a" }, context)
    );
    assertEquals(f.http.calls.length, 0);
    await assertRejects(
      () =>
        run(model, "listMarkupRules", {
          billingAccountId: "a",
          billingProfileId: "b",
        }, context),
      Error,
      "ARM GET 400: NotPartner",
    );
    assertEquals(writes.length, 0);
  } finally {
    f.restore();
  }
});
