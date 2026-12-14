import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./load_balancer.ts";
import { assertGate } from "./_test_gates.ts";
import {
  type AzHandler,
  fail,
  fakeAz,
  fakeContext,
  methodNames,
  ok,
  routes,
  run,
} from "./_test_fakes_a.ts";

const NOT_FOUND = "ERROR: (ResourceNotFound) The Resource was not found.";

/**
 * Wrap an az handler for create tests: create reads first, so a `show` is
 * answered "not found" unless it directly follows a successful create (the
 * re-read). Every other call goes to `handler`.
 */
function createFirst(
  handler: AzHandler,
): (a: string[], i?: number) => ReturnType<AzHandler> {
  let justCreated = false;
  return (a: string[], i = 0) => {
    if (a.includes("show") && !justCreated) return fail(NOT_FOUND);
    const r = handler(a, i);
    justCreated = a.includes("create") && (r.code ?? 0) === 0;
    return r;
  };
}

/** fakeAz for create tests (see {@link createFirst}). */
const fakeAzCreate = (handler: AzHandler) => fakeAz(createFirst(handler));

/** Run arguments with the dry-run gate turned off (the live path). */
const live = (a: Record<string, unknown>) => ({ ...a, dryRun: false });
/** Live, confirmed delete arguments. */
const liveDelete = (a: Record<string, unknown>) => ({
  ...a,
  dryRun: false,
  confirm: true,
});

const SUB = "00000000-0000-0000-0000-000000000002";
const G = { subscriptionId: SUB, resourceGroup: "rg-g" };
const SUBTAIL = ["--output", "json", "--subscription", SUB];

/** A schema-valid raw load balancer record (placeholder values). */
const lb = (
  name: string,
  rg = "rg-g",
  extra: Record<string, unknown> = {},
) => ({
  id:
    `/subscriptions/${SUB}/resourceGroups/${rg}/providers/Microsoft.Network/loadBalancers/${name}`,
  name,
  location: "eastus2",
  resourceGroup: rg,
  ...extra,
});

Deno.test("load_balancer exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "create",
    "delete",
    "get",
    "list",
    "listBackendPools",
    "listProbes",
    "sync",
  ]);
});

Deno.test("list scopes to the global resource group and writes each LB", async () => {
  const az = fakeAz(() => ok([lb("LB1"), lb("lb2", "rg-other")]));
  try {
    const { context, writes } = fakeContext(G);
    const res = await run(model, "list", {}, context);
    assertEquals(az.calls[0], [
      "network",
      "lb",
      "list",
      "--resource-group",
      "rg-g",
      ...SUBTAIL,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["loadBalancer", "rg-g--lb1"],
      ["loadBalancer", "rg-other--lb2"],
    ]);
    assertEquals(res.dataHandles?.length, 2);
  } finally {
    az.restore();
  }
});

Deno.test("list without any resource group is subscription-wide", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext({ subscriptionId: SUB });
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], ["network", "lb", "list", ...SUBTAIL]);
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
  Deno.test(`${method} shows the LB and writes it`, async () => {
    const az = fakeAz(() =>
      ok(lb("LB1", "rg-a", { sku: { name: "Standard" } }))
    );
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { name: "LB1", resourceGroup: "rg-a" }, context);
      assertEquals(az.calls[0], [
        "network",
        "lb",
        "show",
        "--name",
        "LB1",
        "--resource-group",
        "rg-a",
        ...SUBTAIL,
      ]);
      assertEquals(writes, [{
        spec: "loadBalancer",
        name: "rg-a--lb1",
        data: lb("LB1", "rg-a", { sku: { name: "Standard" } }),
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
        () => run(model, method, { name: "x" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      await assertRejects(
        () => run(model, method, { name: "x", resourceGroup: "r" }, context),
        Error,
        "ResourceNotFound",
      );
    } finally {
      az.restore();
    }
  });
}

Deno.test("create builds the full argument list, then re-reads the LB", async () => {
  const az = fakeAzCreate(routes([
    ["network lb create", ok({ loadBalancer: {} })],
    [
      "network lb show",
      ok(lb("lb1", "rg-g", { provisioningState: "Succeeded" })),
    ],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await run(
      model,
      "create",
      live({
        name: "lb1",
        location: "eastus2",
        frontendIpName: "fe",
        publicIpAddress: "pip1",
        vnetName: "vnet1",
        subnetName: "snet1",
        privateIpAddress: "192.0.2.4",
        tags: { env: "test", owner: "ops" },
      }),
      context,
    );
    assertEquals(az.calls[1], [
      "network",
      "lb",
      "create",
      "--name",
      "lb1",
      "--resource-group",
      "rg-g",
      "--location",
      "eastus2",
      "--sku",
      "Standard",
      "--frontend-ip-name",
      "fe",
      "--public-ip-address",
      "pip1",
      "--vnet-name",
      "vnet1",
      "--subnet",
      "snet1",
      "--private-ip-address",
      "192.0.2.4",
      "--tags",
      "env=test",
      "owner=ops",
      ...SUBTAIL,
    ]);
    assertEquals(az.calls[2].slice(0, 3), ["network", "lb", "show"]);
    assertEquals(writes[0].data.provisioningState, "Succeeded");
  } finally {
    az.restore();
  }
});

Deno.test("create rejects an invalid sku and stops on az failure", async () => {
  const az = fakeAzCreate(() => fail("ERROR: InvalidResourceName"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(() =>
      run(
        model,
        "create",
        live({ name: "lb1", location: "x", sku: "Huge" }),
        context,
      )
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "create", live({ name: "lb1", location: "x" }), context),
      Error,
      "InvalidResourceName",
    );
    assertEquals(az.calls.length, 2, "one read, one failed create");
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("delete sends no --yes (az rejects it) and records the deletion", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes } = fakeContext(G);
    const res = await run(
      model,
      "delete",
      liveDelete({ name: "lb1" }),
      context,
    );
    assertEquals(az.calls[0], [
      "network",
      "lb",
      "delete",
      "--name",
      "lb1",
      "--resource-group",
      "rg-g",
      ...SUBTAIL,
    ]);
    assertEquals(res.dataHandles?.length, 1);
    assertEquals(writes.map((w) => [w.spec, w.name, w.data.outcome]), [[
      "deletion",
      "rg-g--lb1",
      "deleted",
    ]]);
  } finally {
    az.restore();
  }
});

Deno.test("delete treats not-found as success and surfaces other failures", async () => {
  const az = fakeAz((args) =>
    args.includes("gone")
      ? fail("ERROR: ResourceNotFound")
      : fail("ERROR: AuthorizationFailed")
  );
  try {
    const { context, writes } = fakeContext(G);
    const res = await run(
      model,
      "delete",
      liveDelete({ name: "gone" }),
      context,
    );
    assertEquals(res.dataHandles?.length, 1);
    assertEquals(writes[0].data.outcome, "alreadyAbsent");
    await assertRejects(
      () => run(model, "delete", liveDelete({ name: "lb1" }), context),
      Error,
      "AuthorizationFailed",
    );
  } finally {
    az.restore();
  }
});

const subLists: Array<[string, string, string]> = [
  ["listBackendPools", "address-pool", "backendPool"],
  ["listProbes", "probe", "probe"],
];
for (const [method, sub, spec] of subLists) {
  Deno.test(`${method} lists ${sub} and names instances lb--item`, async () => {
    const az = fakeAz(() => ok([{ name: "Item1" }]));
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { lbName: "LB1" }, context);
      assertEquals(az.calls[0], [
        "network",
        "lb",
        sub,
        "list",
        "--lb-name",
        "LB1",
        "--resource-group",
        "rg-g",
        ...SUBTAIL,
      ]);
      assertEquals(writes, [{
        spec,
        name: "rg-g--lb1--item1",
        data: { name: "Item1" },
      }]);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires lbName/resource group and surfaces az errors`, async () => {
    const az = fakeAz(() => fail("ERROR: ParentResourceNotFound"));
    try {
      const { context } = fakeContext({ subscriptionId: SUB });
      await assertRejects(() => run(model, method, {}, context));
      await assertRejects(
        () => run(model, method, { lbName: "x" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      await assertRejects(
        () => run(model, method, { lbName: "x", resourceGroup: "r" }, context),
        Error,
        "ParentResourceNotFound",
      );
    } finally {
      az.restore();
    }
  });
}

// --- dry-run-by-default gate ---

Deno.test("gate: model declares the plannedChange resource", () => {
  assertEquals(
    Object.keys((model as { resources: Record<string, unknown> }).resources)
      .includes("plannedChange"),
    true,
  );
});

Deno.test("gate: create plans by default and applies only with dryRun false", async () => {
  const plan = await assertGate({
    model,
    method: "create",
    args: { name: "lb-test", resourceGroup: "rg", location: "eastus2" },
    az: createFirst((a) => a[2] === "show" ? ok(lb("lb-test", "rg")) : ok({})),
  });
  assertEquals(plan.method, "create");
});

Deno.test("gate: delete needs dryRun false and confirm true to run live", async () => {
  const plan = await assertGate({
    model,
    method: "delete",
    args: { name: "lb-test", resourceGroup: "rg" },
    destructive: true,
  });
  assertEquals(plan.method, "delete");
});

Deno.test("list keys same-named resources in different resource groups apart", async () => {
  const az = fakeAz(() => ok([lb("lb-x", "rg-a"), lb("lb-x", "rg-b")]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(
      writes.filter((w) => w.spec === "loadBalancer").map((w) => w.name),
      [
        "rg-a--lb-x",
        "rg-b--lb-x",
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
      ...{ name: "lb-gone", resourceGroup: "rg" },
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
          ...{ name: "lb-gone", resourceGroup: "rg" },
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

// ---------------------------------------------------------------------------
// Read-before-write: create is create-or-update, so it reads first.
// ---------------------------------------------------------------------------
const RBW_EXISTING = {
  id:
    `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/loadBalancers/lb1`,
  name: "lb1",
  location: "East US 2",
  resourceGroup: "rg",
  ...{ sku: { name: "Standard" } },
};
const RBW_BASE = {
  name: "lb1",
  resourceGroup: "rg",
  location: "eastus2",
};
const RBW_G = { subscriptionId: "00000000-0000-0000-0000-000000000000" };

Deno.test("create over a matching resource sends no write", async () => {
  const az = fakeAz((a) => a.includes("show") ? ok(RBW_EXISTING) : ok({}));
  try {
    const live = fakeContext(RBW_G);
    await run(model, "create", {
      ...RBW_BASE,
      ...{},
      dryRun: false,
    }, live.context);
    assertEquals(az.calls.map((x) => x.includes("create")), [false]);
    assertEquals(live.writes.map((w) => [w.spec, w.name]), [[
      "loadBalancer",
      "rg--lb1",
    ]]);
    const dry = fakeContext(RBW_G);
    await run(model, "create", { ...RBW_BASE, ...{} }, dry.context);
    assertEquals(dry.writes[0].data.calls, []);
    assertEquals(dry.writes[0].data.destructive, false);
  } finally {
    az.restore();
  }
});

Deno.test("create fails closed when the read fails other than not-found", async () => {
  const az = fakeAz((a) =>
    a.includes("show") ? fail("ERROR: (AuthorizationFailed) denied") : ok({})
  );
  try {
    const { context, writes } = fakeContext(RBW_G);
    await assertRejects(
      () =>
        run(model, "create", {
          ...RBW_BASE,
          ...{},
          dryRun: false,
        }, context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(az.calls.length, 1, "nothing sent after a failed read");
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});
