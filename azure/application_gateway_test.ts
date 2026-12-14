import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./application_gateway.ts";
import { assertGate } from "./_test_gates.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  methodNames,
  ok,
  run,
} from "./_test_fakes_a.ts";

/** Live, confirmed delete arguments. */
const liveDelete = (a: Record<string, unknown>) => ({
  ...a,
  dryRun: false,
  confirm: true,
});

const G = { subscriptionId: "sub-1", resourceGroup: "rg-global" };

/** A schema-valid raw application gateway record (placeholder values). */
const agw = (
  name: string,
  rg = "rg-global",
  extra: Record<string, unknown> = {},
) => ({
  id:
    `/subscriptions/sub-1/resourceGroups/${rg}/providers/Microsoft.Network/applicationGateways/${name}`,
  name,
  location: "eastus2",
  resourceGroup: rg,
  ...extra,
});

Deno.test("application_gateway exposes the expected methods", () => {
  assertEquals(methodNames(model), ["delete", "get", "list", "sync"]);
});

Deno.test("list passes resource group and subscription, writes gateways", async () => {
  const az = fakeAz(() => ok([agw("AGW-1")]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], [
      "network",
      "application-gateway",
      "list",
      "--resource-group",
      "rg-global",
      "--output",
      "json",
      "--subscription",
      "sub-1",
    ]);
    assertEquals(writes, [{
      spec: "appGateway",
      name: "rg-global--agw-1",
      data: agw("AGW-1"),
    }]);
  } finally {
    az.restore();
  }
});

Deno.test("list surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: SubscriptionNotFound"));
  try {
    const { context } = fakeContext({ subscriptionId: "sub-1" });
    await assertRejects(
      () => run(model, "list", {}, context),
      Error,
      "SubscriptionNotFound",
    );
    assertEquals(az.calls[0].includes("--resource-group"), false);
  } finally {
    az.restore();
  }
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows one gateway and writes it`, async () => {
    const az = fakeAz(() =>
      ok(agw("Agw", "rg-m", { operationalState: "Running" }))
    );
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { name: "Agw", resourceGroup: "rg-m" }, context);
      assertEquals(az.calls[0].slice(0, 7), [
        "network",
        "application-gateway",
        "show",
        "--name",
        "Agw",
        "--resource-group",
        "rg-m",
      ]);
      assertEquals(writes[0].name, "rg-m--agw");
      assertEquals(writes[0].data.operationalState, "Running");
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} fails without a resource group or on az error`, async () => {
    const az = fakeAz(() => fail("ERROR: was not found"));
    try {
      const { context: noRg } = fakeContext({ subscriptionId: "sub-1" });
      await assertRejects(
        () => run(model, method, { name: "a" }, noRg),
        Error,
        "resourceGroup is required",
      );
      const { context, writes } = fakeContext(G);
      await assertRejects(
        () => run(model, method, { name: "a" }, context),
        Error,
        "was not found",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

Deno.test("delete issues az delete without --yes (az rejects it) and records the deletion", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes } = fakeContext(G);
    const res = await run(
      model,
      "delete",
      liveDelete({ name: "agw-old" }),
      context,
    );
    assertEquals(az.calls[0], [
      "network",
      "application-gateway",
      "delete",
      "--name",
      "agw-old",
      "--resource-group",
      "rg-global",
      "--output",
      "json",
      "--subscription",
      "sub-1",
    ]);
    assertEquals(res.dataHandles?.length, 1);
    assertEquals(writes.map((w) => [w.spec, w.name, w.data.outcome]), [[
      "deletion",
      "rg-global--agw-old",
      "deleted",
    ]]);
  } finally {
    az.restore();
  }
});

Deno.test("delete rejects a missing name and surfaces az failure", async () => {
  const az = fakeAz(() => fail("ERROR: InUseBy"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(() => run(model, "delete", liveDelete({}), context));
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "delete", liveDelete({ name: "x" }), context),
      Error,
      "InUseBy",
    );
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: model declares the plannedChange resource", () => {
  assertEquals(
    Object.keys((model as { resources: Record<string, unknown> }).resources)
      .includes("plannedChange"),
    true,
  );
});

Deno.test("gate: delete needs dryRun false and confirm true to run live", async () => {
  const plan = await assertGate({
    model,
    method: "delete",
    args: { name: "agw-test", resourceGroup: "rg" },
    destructive: true,
  });
  assertEquals(plan.method, "delete");
});

Deno.test("list keys same-named resources in different resource groups apart", async () => {
  const az = fakeAz(() => ok([agw("agw-x", "rg-a"), agw("agw-x", "rg-b")]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(
      writes.filter((w) => w.spec === "appGateway").map((w) => w.name),
      [
        "rg-a--agw-x",
        "rg-b--agw-x",
      ],
    );
  } finally {
    az.restore();
  }
});

Deno.test("delete is idempotent: a missing target is recorded as alreadyAbsent, a missing resource group is not", async () => {
  const gone = fakeAz(() =>
    fail("ERROR: (ResourceNotFound) The resource was not found.")
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "delete", {
      ...{ name: "agw-gone", resourceGroup: "rg" },
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(writes.map((w) => [w.spec, w.data.outcome]), [[
      "deletion",
      "alreadyAbsent",
    ]]);
  } finally {
    gone.restore();
  }
  const noRg = fakeAz(() =>
    fail(
      "ERROR: (ResourceGroupNotFound) Resource group 'rg' could not be found.",
    )
  );
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(model, "delete", {
          ...{ name: "agw-gone", resourceGroup: "rg" },
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "ResourceGroupNotFound",
    );
    assertEquals(writes.length, 0);
  } finally {
    noRg.restore();
  }
});
