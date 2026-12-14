import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./monitor.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  flag,
  methodNames,
  ok,
  routes,
  run,
} from "./_test_fakes_a.ts";
import { assertGate } from "./_test_gates.ts";

const SUB = "00000000-0000-0000-0000-000000000003";
const G = { subscriptionId: SUB, resourceGroup: "rg-g" };
const SUBTAIL = ["--output", "json", "--subscription", SUB];
const RID =
  `/subscriptions/${SUB}/resourceGroups/rg-g/providers/Microsoft.Network/azureFirewalls/fw1`;
const WID =
  `/subscriptions/${SUB}/resourceGroups/rg-g/providers/Microsoft.OperationalInsights/workspaces/law1`;

Deno.test("monitor exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "getDiagnosticSettings",
    "listActionGroups",
    "listActivityLogAlerts",
    "listMetricAlerts",
    "setDiagnosticSetting",
  ]);
});

const rgLists: Array<[string, string[], string]> = [
  ["listMetricAlerts", ["monitor", "metrics", "alert", "list"], "metricAlert"],
  ["listActionGroups", ["monitor", "action-group", "list"], "actionGroup"],
];
for (const [method, base, spec] of rgLists) {
  Deno.test(`${method} scopes to the resource group and writes each`, async () => {
    const az = fakeAz(() =>
      ok([
        {
          id: `/subscriptions/${SUB}/resourceGroups/rg-a/providers/x/A1`,
          name: "A1",
        },
        { id: "/x/a2", name: "a2", resourceGroup: "rg-b" },
      ])
    );
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { resourceGroup: "rg-a" }, context);
      assertEquals(az.calls[0], [
        ...base,
        "--resource-group",
        "rg-a",
        ...SUBTAIL,
      ]);
      assertEquals(writes.map((w) => [w.spec, w.name]), [
        [spec, "rg-a--a1"],
        [spec, "rg-b--a2"],
      ]);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} is subscription-wide without a resource group and surfaces errors`, async () => {
    const az = fakeAz((_a, i) =>
      i === 0 ? ok([]) : fail("ERROR: AuthorizationFailed")
    );
    try {
      const { context, writes } = fakeContext({ subscriptionId: SUB });
      await run(model, method, {}, context);
      assertEquals(az.calls[0], [...base, ...SUBTAIL]);
      await assertRejects(
        () => run(model, method, {}, context),
        Error,
        "AuthorizationFailed",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

Deno.test("listActivityLogAlerts writes each alert", async () => {
  const az = fakeAz(() =>
    ok([
      { id: "/x/sh", name: "ServiceHealth", resourceGroup: "rg-a" },
      { id: "/x/sh2", name: "ServiceHealth", resourceGroup: "rg-b" },
    ])
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listActivityLogAlerts", {}, context);
    assertEquals(az.calls[0], [
      "monitor",
      "activity-log",
      "alert",
      "list",
      ...SUBTAIL,
    ]);
    assertEquals(writes[0].spec, "activityLogAlert");
    assertEquals(writes.map((w) => w.name), [
      "rg-a--servicehealth",
      "rg-b--servicehealth",
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("listActivityLogAlerts surfaces az failure", async () => {
  const az = fakeAz(() => fail("ERROR: denied"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () => run(model, "listActivityLogAlerts", {}, context),
      Error,
      "denied",
    );
  } finally {
    az.restore();
  }
});

Deno.test("getDiagnosticSettings accepts both array and {value} shapes", async () => {
  const az = fakeAz((_a, i) =>
    i === 0 ? ok([{ name: "d1" }]) : ok({ value: [{ name: "D2" }] })
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "getDiagnosticSettings", { resourceId: RID }, context);
    await run(model, "getDiagnosticSettings", { resourceId: RID }, context);
    assertEquals(az.calls[0], [
      "monitor",
      "diagnostic-settings",
      "list",
      "--resource",
      RID,
      ...SUBTAIL,
    ]);
    // Keyed by resource group, resource and setting name.
    assertEquals(writes.map((w) => w.name), ["rg-g--fw1--d1", "rg-g--fw1--d2"]);
    assertEquals(writes[0].spec, "diagnosticSetting");
  } finally {
    az.restore();
  }
});

Deno.test("getDiagnosticSettings validates resourceId and surfaces errors", async () => {
  const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(() => run(model, "getDiagnosticSettings", {}, context));
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "getDiagnosticSettings", { resourceId: RID }, context),
      Error,
      "ResourceNotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("setDiagnosticSetting creates with defaults (resource-specific, no metrics)", async () => {
  const az = fakeAz(routes([
    ["diagnostic-settings list", ok([])],
    ["diagnostic-settings create", ok({ name: "diag-to-law" })],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "setDiagnosticSetting", {
      resourceId: RID,
      workspaceId: WID,
      logCategories: ["AZFWNetworkRule", "AZFWApplicationRule"],
      dryRun: false,
    }, context);
    assertEquals(az.calls.length, 2);
    const c = az.calls[1];
    assertEquals(c.slice(0, 3), ["monitor", "diagnostic-settings", "create"]);
    assertEquals(flag(c, "--name"), "diag-to-law");
    assertEquals(flag(c, "--resource"), RID);
    assertEquals(flag(c, "--workspace"), WID);
    assertEquals(JSON.parse(flag(c, "--logs")!), [
      { category: "AZFWNetworkRule", enabled: true },
      { category: "AZFWApplicationRule", enabled: true },
    ]);
    assertEquals(c.includes("--metrics"), false);
    assertEquals(flag(c, "--export-to-resource-specific"), "true");
    assertEquals(flag(c, "--subscription"), SUB);
    assertEquals(writes, [{
      spec: "diagnosticSetting",
      name: "rg-g--fw1--diag-to-law",
      data: { name: "diag-to-law" },
    }]);
  } finally {
    az.restore();
  }
});

Deno.test("setDiagnosticSetting overwrites an existing setting in place (no delete) and adds metrics", async () => {
  const az = fakeAz(routes([
    ["diagnostic-settings list", ok({ value: [{ name: "mine" }] })],
    ["diagnostic-settings create", ok({ name: "mine" })],
  ]));
  try {
    const { context } = fakeContext(G);
    await run(model, "setDiagnosticSetting", {
      resourceId: RID,
      workspaceId: WID,
      name: "mine",
      logCategories: ["A"],
      includeMetrics: true,
      resourceSpecific: false,
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(az.calls.length, 2);
    assertEquals(az.calls.some((c) => c.includes("delete")), false);
    const c = az.calls[1];
    assertEquals(c.slice(0, 3), ["monitor", "diagnostic-settings", "create"]);
    assertEquals(JSON.parse(flag(c, "--metrics")!), [
      { category: "AllMetrics", enabled: true },
    ]);
    assertEquals(c.includes("--export-to-resource-specific"), false);
  } finally {
    az.restore();
  }
});

Deno.test("setDiagnosticSetting validates input and surfaces create failures", async () => {
  const az = fakeAz(routes([
    ["diagnostic-settings list", ok([])],
    ["diagnostic-settings create", fail("ERROR: Category X is not supported")],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(() =>
      run(
        model,
        "setDiagnosticSetting",
        { resourceId: RID, workspaceId: WID, dryRun: false },
        context,
      )
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        run(model, "setDiagnosticSetting", {
          resourceId: RID,
          workspaceId: WID,
          logCategories: ["X"],
          dryRun: false,
        }, context),
      Error,
      "not supported",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: setDiagnosticSetting reads existing settings, plans the overwriting create, sends nothing", async () => {
  const plan = await assertGate({
    model,
    method: "setDiagnosticSetting",
    args: {
      resourceId: RID,
      workspaceId: WID,
      name: "mine",
      logCategories: ["AZFWNetworkRule"],
    },
    destructive: true,
    refusalReads: true,
    az: (a) =>
      a.includes("list")
        ? ok({ value: [{ name: "mine" }] })
        : ok({ name: "mine" }),
  });
  const calls = plan.calls as Array<{ args: string[] }>;
  assertEquals(calls.map((c) => c.args[2]), ["create"]);
  assertEquals((plan.current as Record<string, unknown>).name, "mine");
});

Deno.test("setDiagnosticSetting: a failed overwrite leaves the existing setting (nothing deleted)", async () => {
  const az = fakeAz(routes([
    ["diagnostic-settings list", ok({ value: [{ name: "mine" }] })],
    ["diagnostic-settings create", fail("ERROR: InternalServerError")],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "setDiagnosticSetting", {
          resourceId: RID,
          workspaceId: WID,
          name: "mine",
          logCategories: ["A"],
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "InternalServerError",
    );
    assertEquals(az.calls.some((c) => c.includes("delete")), false);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("gate: setDiagnosticSetting plans only the create when no setting exists", async () => {
  const plan = await assertGate({
    model,
    method: "setDiagnosticSetting",
    args: {
      resourceId: RID,
      workspaceId: WID,
      logCategories: ["AZFWNetworkRule"],
    },
    az: (a) => a.includes("list") ? ok({ value: [] }) : ok({ name: "x" }),
  });
  assertEquals(
    (plan.calls as Array<{ args: string[] }>).map((c) => c.args[2]),
    ["create"],
  );
});

Deno.test("setDiagnosticSetting: replacing without confirm is refused after the read, before delete or create", async () => {
  const az = fakeAz(routes([
    ["diagnostic-settings list", ok({ value: [{ name: "mine" }] })],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "setDiagnosticSetting", {
          resourceId: RID,
          workspaceId: WID,
          name: "mine",
          logCategories: ["A"],
          dryRun: false,
        }, context),
      Error,
      "confirm",
    );
    assertEquals(az.calls.map((c) => c[2]), ["list"]);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("setDiagnosticSetting confirm text describes an in-place replace, not a delete", () => {
  const confirm = (model.methods.setDiagnosticSetting.arguments as unknown as {
    shape: { confirm: { description?: string } };
  }).shape.confirm;
  const text = String(confirm.description);
  assertEquals(text.includes("deletes and recreates"), false);
  assertEquals(text.includes("in place"), true);
});
