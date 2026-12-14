import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./defender.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  methodNames,
  ok,
  run,
} from "./_test_fakes_a.ts";
import { assertGate } from "./_test_gates.ts";

const G = { subscriptionId: "sub-1" };

Deno.test("defender exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "listAlerts",
    "listAssessments",
    "listPricing",
    "listSecureScoreControls",
    "listSecureScores",
    "setPricing",
  ]);
});

Deno.test("listPricing unwraps the value envelope", async () => {
  const az = fakeAz(() =>
    ok({
      value: [{ name: "VirtualMachines", pricingTier: "Standard" }, {
        name: "KeyVaults",
      }],
    })
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listPricing", {}, context);
    assertEquals(az.calls[0], [
      "security",
      "pricing",
      "list",
      "--output",
      "json",
      "--subscription",
      "sub-1",
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["pricing", "virtualmachines"],
      ["pricing", "keyvaults"],
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("listPricing also accepts a bare array", async () => {
  const az = fakeAz(() => ok([{ name: "Arm" }]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listPricing", {}, context);
    assertEquals(writes.map((w) => w.name), ["arm"]);
  } finally {
    az.restore();
  }
});

Deno.test("listPricing surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: AuthorizationFailed"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () => run(model, "listPricing", {}, context),
      Error,
      "AuthorizationFailed",
    );
  } finally {
    az.restore();
  }
});

Deno.test("setPricing sends name and tier and writes the result", async () => {
  const az = fakeAz(() =>
    ok({ name: "StorageAccounts", pricingTier: "Standard" })
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "setPricing", {
      name: "StorageAccounts",
      tier: "Standard",
      dryRun: false,
    }, context);
    assertEquals(az.calls[0], [
      "security",
      "pricing",
      "create",
      "--name",
      "StorageAccounts",
      "--tier",
      "Standard",
      "--output",
      "json",
      "--subscription",
      "sub-1",
    ]);
    assertEquals(writes[0], {
      spec: "pricing",
      name: "storageaccounts",
      data: { name: "StorageAccounts", pricingTier: "Standard" },
    });
  } finally {
    az.restore();
  }
});

Deno.test("setPricing rejects an unknown tier and surfaces az failure", async () => {
  const az = fakeAz(() => fail("ERROR: InvalidPricingTier"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(() =>
      run(
        model,
        "setPricing",
        { name: "Vms", tier: "Premium", dryRun: false },
        context,
      )
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        run(
          model,
          "setPricing",
          { name: "Vms", tier: "Free", dryRun: false, confirm: true },
          context,
        ),
      Error,
      "InvalidPricingTier",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

for (
  const [method, noun, spec] of [
    ["listSecureScores", "secure-scores", "secureScore"],
    ["listSecureScoreControls", "secure-score-controls", "secureScore"],
    ["listAssessments", "assessment", "assessment"],
    ["listAlerts", "alert", "alert"],
  ] as const
) {
  Deno.test(`${method} lists security ${noun} and writes each`, async () => {
    const az = fakeAz(() =>
      ok(
        method === "listAssessments"
          ? [
            {
              id:
                "/subscriptions/s/resourceGroups/rg-a/providers/P/vm/vm-1/providers/Microsoft.Security/assessments/Item-1",
              name: "Item-1",
            },
            {
              id:
                "/subscriptions/s/resourceGroups/rg-a/providers/P/vm/vm-1/providers/Microsoft.Security/assessments/item-2",
              name: "item-2",
            },
          ]
          : [{ name: "Item-1" }, { name: "item-2" }],
      )
    );
    try {
      const { context, writes } = fakeContext(G);
      const res = await run(model, method, {}, context);
      assertEquals(az.calls[0], [
        "security",
        noun,
        "list",
        "--output",
        "json",
        "--subscription",
        "sub-1",
      ]);
      const prefix = method === "listAssessments" ? "rg-a--vm-1--" : "";
      assertEquals(writes.map((w) => [w.spec, w.name]), [
        [spec, `${prefix}item-1`],
        [spec, `${prefix}item-2`],
      ]);
      assertEquals(res.dataHandles?.length, 2);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} surfaces an az failure`, async () => {
    const az = fakeAz(() => fail("ERROR: SubscriptionNotRegistered"));
    try {
      const { context, writes } = fakeContext(G);
      await assertRejects(
        () => run(model, method, {}, context),
        Error,
        "SubscriptionNotRegistered",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

type Check = {
  appliesTo: string[];
  execute: (
    c: unknown,
  ) => Promise<{ pass: boolean; errors?: string[] }>;
};
const check = (model as unknown as { checks: Record<string, Check> })
  .checks["subscription-accessible"];

Deno.test("subscription-accessible check passes when az account show succeeds", async () => {
  const az = fakeAz(() => ok({ id: "sub-1" }));
  try {
    const { context } = fakeContext(G);
    assertEquals(check.appliesTo, ["setPricing"]);
    assertEquals(await check.execute(context), { pass: true });
    assertEquals(az.calls[0].slice(0, 2), ["account", "show"]);
    assertEquals(az.calls[0].slice(-2), ["--subscription", "sub-1"]);
  } finally {
    az.restore();
  }
});

Deno.test("subscription-accessible check fails with the az error", async () => {
  const az = fakeAz(() => fail("ERROR: Subscription not found"));
  try {
    const { context } = fakeContext(G);
    const r = await check.execute(context);
    assertEquals(r.pass, false);
    assertStringIncludes(r.errors?.[0] ?? "", "sub-1 is not accessible");
    assertStringIncludes(r.errors?.[0] ?? "", "Subscription not found");
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: setPricing plans by default and sets the tier with dryRun false", async () => {
  const plan = await assertGate({
    model,
    method: "setPricing",
    args: { name: "StorageAccounts", tier: "Standard" },
    az: () => ok({ name: "StorageAccounts", pricingTier: "Standard" }),
  });
  assertEquals(
    (plan.calls as Array<{ args: string[] }>)[0].args.slice(0, 3),
    ["security", "pricing", "create"],
  );
});

Deno.test("listAssessments keeps one record per assessed resource", async () => {
  const key = "4fb67663-9ab9-475d-b026-8c544cced439";
  const az = fakeAz(() =>
    ok([
      {
        id:
          `/subscriptions/s/resourceGroups/rg-a/providers/P/vm/vm-1/providers/Microsoft.Security/assessments/${key}`,
        name: key,
      },
      {
        id:
          `/subscriptions/s/resourceGroups/rg-b/providers/P/vm/vm-1/providers/Microsoft.Security/assessments/${key}`,
        name: key,
      },
      {
        id: `/subscriptions/s/providers/Microsoft.Security/assessments/${key}`,
        name: key,
      },
    ])
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listAssessments", {}, context);
    assertEquals(writes.map((w) => w.name), [
      `rg-a--vm-1--${key}`,
      `rg-b--vm-1--${key}`,
      `subscription--s--${key}`,
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("setPricing to Free (protection off) needs confirm and plans as destructive", async () => {
  const plan = await assertGate({
    model,
    method: "setPricing",
    args: { name: "VirtualMachines", tier: "Free" },
    destructive: true,
    az: () => ok({ name: "VirtualMachines", pricingTier: "Free" }),
  });
  assertEquals(plan.destructive, true);
});
