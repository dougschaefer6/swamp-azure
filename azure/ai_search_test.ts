import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./ai_search.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  methodNames,
  ok,
  routes,
  run as runRaw,
} from "./_test_fakes_a.ts";
import { assertGate } from "./_test_gates.ts";

/**
 * The tests below exercise the live path, so they run with dryRun false (and
 * confirm true, which schemas without a confirm flag simply strip). The
 * dry-run default itself is covered by the assertGate tests at the end.
 */
const run: typeof runRaw = (m, method, args, ctx) =>
  runRaw(m, method, { dryRun: false, confirm: true, ...args }, ctx);

const SUB = "00000000-0000-0000-0000-000000000001";
const G = { subscriptionId: SUB, resourceGroup: "rg-g" };
const SUBTAIL = ["--output", "json", "--subscription", SUB];

Deno.test("ai_search exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "create",
    "delete",
    "get",
    "list",
    "sync",
  ]);
});

Deno.test("list with a resource group uses az search service list", async () => {
  const az = fakeAz(() =>
    ok([
      { id: "/s/x/resourceGroups/rg-a/p/Srch1", name: "Srch1" },
      { id: "/s/x/resourceGroups/rg-a/p/srch2", name: "srch2" },
    ])
  );
  try {
    const { context, writes } = fakeContext(G);
    const res = await run(model, "list", { resourceGroup: "rg-a" }, context);
    assertEquals(az.calls[0], [
      "search",
      "service",
      "list",
      "--resource-group",
      "rg-a",
      ...SUBTAIL,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["service", "rg-a--srch1"],
      ["service", "rg-a--srch2"],
      ["listRun", "list-rg-a"],
    ]);
    assertEquals(writes[2].data.truncated, false);
    assertEquals(res.dataHandles?.length, 3);
  } finally {
    az.restore();
  }
});

Deno.test("list without a resource group calls ARM via az rest", async () => {
  const az = fakeAz((_a, i) =>
    i === 0
      ? ok({
        value: [{ id: "/s/x/resourceGroups/rg-1/p/s1", name: "s1" }],
        nextLink: "https://management.azure.com/next-page",
      })
      : ok({ value: [{ id: "/s/x/resourceGroups/rg-2/p/s1", name: "s1" }] })
  );
  try {
    const { context, writes } = fakeContext({ subscriptionId: SUB });
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], [
      "rest",
      "--method",
      "get",
      "--url",
      `https://management.azure.com/subscriptions/${SUB}/providers/Microsoft.Search/searchServices?api-version=2026-11-01`,
      "--output",
      "json",
    ]);
    // nextLink is followed.
    assertEquals(az.calls[1][4], "https://management.azure.com/next-page");
    // Same name in two groups: two instances, keyed by group.
    assertEquals(writes.map((w) => w.name), [
      "rg-1--s1",
      "rg-2--s1",
      "list-subscription",
    ]);
    assertEquals(writes[2].data.pages, 2);
    assertEquals(writes[2].data.truncated, false);
  } finally {
    az.restore();
  }
});

Deno.test("list marks a subscription-wide list capped at 50 pages truncated", async () => {
  const az = fakeAz(() =>
    ok({
      value: [{ id: "/s/x/resourceGroups/rg/p/s", name: "s" }],
      nextLink: "https://management.azure.com/more",
    })
  );
  try {
    const { context, writes, logs } = fakeContext({ subscriptionId: SUB });
    await run(model, "list", {}, context);
    assertEquals(az.calls.length, 50);
    const summary = writes.find((w) => w.spec === "listRun")!;
    assertEquals(summary.data.truncated, true);
    assertEquals(
      logs.some((l) => l.level === "info" && l.message.startsWith("WARNING:")),
      true,
    );
  } finally {
    az.restore();
  }
});

Deno.test("list surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: AuthorizationFailed"));
  try {
    const { context, writes } = fakeContext(G);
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

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows the service and writes it`, async () => {
    const az = fakeAz(() => ok({ id: "/s/x", name: "S1", status: "running" }));
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { name: "S1" }, context);
      assertEquals(az.calls[0], [
        "search",
        "service",
        "show",
        "--name",
        "S1",
        "--resource-group",
        "rg-g",
        ...SUBTAIL,
      ]);
      assertEquals(writes, [{
        spec: "service",
        name: "rg-g--s1",
        data: {
          id: "/s/x",
          name: "S1",
          status: "running",
          resourceGroup: "rg-g",
        },
      }]);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires a resource group and surfaces az errors`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const { context } = fakeContext({ subscriptionId: SUB });
      await assertRejects(
        () => run(model, method, { name: "S1" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      await assertRejects(
        () => run(model, method, { name: "S1", resourceGroup: "r" }, context),
        Error,
        "ResourceNotFound",
      );
    } finally {
      az.restore();
    }
  });
}

Deno.test("create sends sku default and optional counts", async () => {
  const az = fakeAz(routes([
    ["search service show", fail("ERROR: ResourceNotFound")],
    [
      "search service create",
      ok({ id: "/s/x", name: "s1", sku: { name: "basic" } }),
    ],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "create", {
      name: "s1",
      location: "eastus2",
      replicaCount: 2,
      partitionCount: 1,
    }, context);
    assertEquals(az.calls[0].slice(0, 3), ["search", "service", "show"]);
    assertEquals(az.calls[1], [
      "search",
      "service",
      "create",
      "--name",
      "s1",
      "--resource-group",
      "rg-g",
      "--location",
      "eastus2",
      "--sku",
      "basic",
      "--replica-count",
      "2",
      "--partition-count",
      "1",
      ...SUBTAIL,
    ]);
    assertEquals(writes[0].spec, "service");
    assertEquals(writes[0].name, "rg-g--s1");
    assertEquals(writes[0].data.name, "s1");
  } finally {
    az.restore();
  }
});

Deno.test("create returns an existing service unchanged without sending create", async () => {
  const az = fakeAz(routes([
    ["search service show", ok({ id: "/s/x", name: "s1", existing: true })],
  ]));
  try {
    const { context, writes, logs } = fakeContext(G);
    await run(model, "create", { name: "s1", location: "eastus2" }, context);
    assertEquals(az.calls.length, 1);
    assertEquals(az.calls[0].slice(0, 3), ["search", "service", "show"]);
    assertEquals(writes[0].data.existing, true);
    assertEquals(
      logs.some((l) => l.message.includes("returned unchanged")),
      true,
    );
  } finally {
    az.restore();
  }
});

Deno.test("create converges when a concurrent creator wins the race", async () => {
  let shows = 0;
  const az = fakeAz(routes([
    [
      "search service show",
      () =>
        shows++ === 0
          ? fail("ERROR: ResourceNotFound")
          : ok({ id: "/s/x", name: "s1", existing: true }),
    ],
    ["search service create", fail("ERROR: ServiceAlreadyExists")],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "create", { name: "s1", location: "eastus2" }, context);
    assertEquals(az.calls.length, 3);
    assertEquals(writes[0].data.existing, true);
  } finally {
    az.restore();
  }
});

Deno.test("create does not mistake a 409 operation-in-progress for already exists", async () => {
  const az = fakeAz(routes([
    ["search service show", fail("ERROR: ResourceNotFound")],
    [
      "search service create",
      fail("ERROR: (Conflict) AnotherOperationInProgress"),
    ],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "create", { name: "s1", location: "eastus2" }, context),
      Error,
      "AnotherOperationInProgress",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("create rethrows other errors and validates location", async () => {
  const az = fakeAz(routes([
    ["search service show", fail("ERROR: ResourceNotFound")],
    [/./, fail("ERROR: QuotaExceeded")],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(() => run(model, "create", { name: "s1" }, context));
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "create", { name: "s1", location: "x" }, context),
      Error,
      "QuotaExceeded",
    );
    assertEquals(az.calls.length, 2);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("delete passes --yes and returns no handles", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context } = fakeContext(G);
    const res = await run(model, "delete", { name: "s1" }, context);
    assertEquals(az.calls[0], [
      "search",
      "service",
      "delete",
      "--name",
      "s1",
      "--resource-group",
      "rg-g",
      "--yes",
      ...SUBTAIL,
    ]);
    assertEquals(res.dataHandles, []);
  } finally {
    az.restore();
  }
});

Deno.test("delete treats not-found as success and rethrows others", async () => {
  const az = fakeAz((_a, i) =>
    i === 0 ? fail("ERROR: ResourceNotFound") : fail("ERROR: Forbidden")
  );
  try {
    const { context, logs } = fakeContext(G);
    await run(model, "delete", { name: "s1" }, context);
    assertEquals(logs.some((l) => l.message.includes("already absent")), true);
    await assertRejects(
      () => run(model, "delete", { name: "s1" }, context),
      Error,
      "Forbidden",
    );
  } finally {
    az.restore();
  }
});

Deno.test("subscription-accessible check passes and fails", async () => {
  const check = (model as unknown as {
    checks: Record<
      string,
      { execute: (c: unknown) => Promise<{ pass: boolean; errors?: string[] }> }
    >;
  }).checks["subscription-accessible"];
  const az = fakeAz((_a, i) => i === 0 ? ok({ id: SUB }) : fail("ERROR: x"));
  try {
    const { context } = fakeContext(G);
    assertEquals((await check.execute(context)).pass, true);
    assertEquals(az.calls[0], ["account", "show", ...SUBTAIL]);
    const r = await check.execute(context);
    assertEquals(r.pass, false);
    assertEquals(r.errors?.[0].includes(SUB), true);
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: create plans by default and creates only with dryRun false", async () => {
  await assertGate({
    model,
    method: "create",
    args: { name: "search-acme", resourceGroup: "rg", location: "eastus2" },
    az: (a) =>
      a.includes("show")
        ? { code: 1, stderr: "ERROR: ResourceNotFound" }
        : ok({ id: "/s/x", name: "search-acme" }),
  });
});

Deno.test("gate: delete needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "delete",
    args: { name: "search-acme", resourceGroup: "rg" },
    destructive: true,
  });
});

Deno.test("list stores the ARM shape and the az shape as one record shape", async () => {
  // Subscription-wide ARM list: fields nested under properties.
  const armAz = fakeAz(() =>
    ok({
      value: [{
        id:
          "/subscriptions/s/resourceGroups/rg-1/providers/Microsoft.Search/searchServices/s1",
        name: "s1",
        location: "eastus2",
        sku: { name: "basic" },
        properties: {
          replicaCount: 2,
          partitionCount: 1,
          status: "running",
          provisioningState: "succeeded",
          hostingMode: "default",
        },
      }],
    })
  );
  let armRecord: Record<string, unknown>;
  try {
    const { context, writes } = fakeContext({ subscriptionId: SUB });
    await run(model, "list", {}, context);
    armRecord = writes[0].data;
  } finally {
    armAz.restore();
  }
  // Resource-group az list: the same fields already flattened.
  const cliAz = fakeAz(() =>
    ok([{
      id:
        "/subscriptions/s/resourceGroups/rg-1/providers/Microsoft.Search/searchServices/s1",
      name: "s1",
      location: "eastus2",
      resourceGroup: "rg-1",
      sku: { name: "basic" },
      replicaCount: 2,
      partitionCount: 1,
      status: "running",
      provisioningState: "succeeded",
      hostingMode: "default",
    }])
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "list", { resourceGroup: "rg-1" }, context);
    assertEquals(writes[0].name, "rg-1--s1");
    assertEquals(writes[0].data, armRecord);
    assertEquals(armRecord.replicaCount, 2);
    assertEquals(armRecord.resourceGroup, "rg-1");
    assertEquals("properties" in armRecord, false);
  } finally {
    cliAz.restore();
  }
});

Deno.test("create dry run reads first: an existing service plans no call", async () => {
  const az = fakeAz(routes([
    ["search service show", ok({ id: "/s/x", name: "search-acme" })],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await runRaw(model, "create", {
      name: "search-acme",
      location: "eastus2",
    }, context);
    assertEquals(az.calls.length, 1);
    assertEquals(az.calls[0].slice(0, 3), ["search", "service", "show"]);
    assertEquals(writes[0].spec, "plannedChange");
    assertEquals(writes[0].data.target, "rg-g/search-acme");
    assertEquals(writes[0].data.calls, []);
  } finally {
    az.restore();
  }
  const az2 = fakeAz(() => fail("ERROR: (ResourceNotFound) not found"));
  try {
    const { context, writes } = fakeContext(G);
    await runRaw(model, "create", {
      name: "search-acme",
      location: "eastus2",
    }, context);
    assertEquals(az2.calls.length, 1, "only the read is sent");
    const calls = writes[0].data.calls as Array<{ args: string[] }>;
    assertEquals(calls.length, 1);
    assertEquals(calls[0].args.slice(0, 3), ["search", "service", "create"]);
  } finally {
    az2.restore();
  }
});
