import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./nat_gateway.ts";
import { assertGate } from "./_test_gates.ts";
import {
  type AzHandler,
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

const GW = {
  id: "/subscriptions/0/resourceGroups/rg-net/providers/x/natGateways/NAT-A",
  name: "NAT-A",
  location: "eastus2",
  resourceGroup: "rg-net",
};

Deno.test("nat_gateway exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "create",
    "delete",
    "get",
    "list",
    "sync",
  ]);
});

Deno.test("list scopes to the method resource group and writes each gateway", async () => {
  const az = fakeAz(() => ok([GW, { ...GW, name: "nat-b" }]));
  try {
    const { context, writes } = fakeContext();
    const res = await run(model, "list", { resourceGroup: "rg-net" }, context);
    assertEquals(az.commands, ["az"]);
    assertEquals(az.calls[0], [
      "network",
      "nat",
      "gateway",
      "list",
      "--resource-group",
      "rg-net",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["natGateway", "rg-net--nat-a"],
      ["natGateway", "rg-net--nat-b"],
    ]);
    assertEquals(res.dataHandles?.length, 2);
  } finally {
    az.restore();
  }
});

Deno.test("list falls back to the global resource group, else subscription-wide", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg-g",
    });
    await run(model, "list", {}, context);
    assertEquals(flag(az.calls[0], "--resource-group"), "rg-g");
    const { context: c2 } = fakeContext();
    await run(model, "list", {}, c2);
    assertEquals(az.calls[1].includes("--resource-group"), false);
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

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows one gateway and writes it`, async () => {
    const az = fakeAz(() => ok(GW));
    try {
      const { context, writes } = fakeContext();
      await run(
        model,
        method,
        { name: "NAT-A", resourceGroup: "rg-net" },
        context,
      );
      assertEquals(az.calls[0], [
        "network",
        "nat",
        "gateway",
        "show",
        "--name",
        "NAT-A",
        "--resource-group",
        "rg-net",
        "--output",
        "json",
        "--subscription",
        SUB,
      ]);
      assertEquals(writes[0].spec, "natGateway");
      assertEquals(writes[0].name, "rg-net--nat-a");
      assertEquals(writes[0].data.id, GW.id);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires a resource group and surfaces not-found`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const { context } = fakeContext();
      await assertRejects(
        () => run(model, method, { name: "NAT-A" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      await assertRejects(
        () => run(model, method, { name: "x", resourceGroup: "rg" }, context),
        Error,
        "ResourceNotFound",
      );
    } finally {
      az.restore();
    }
  });
}

Deno.test("create passes IPs, idle timeout, zones and tags, then re-reads", async () => {
  const az = fakeAzCreate(routes([
    ["gateway create", ok({})],
    ["gateway show", ok(GW)],
  ]));
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "create",
      live({
        name: "NAT-A",
        resourceGroup: "rg-net",
        location: "eastus2",
        publicIpAddresses: ["pip-1", "pip-2"],
        idleTimeout: 10,
        zone: ["1", "2"],
        tags: { env: "test" },
      }),
      context,
    );
    assertEquals(az.calls[1], [
      "network",
      "nat",
      "gateway",
      "create",
      "--name",
      "NAT-A",
      "--resource-group",
      "rg-net",
      "--location",
      "eastus2",
      "--public-ip-addresses",
      "pip-1",
      "pip-2",
      "--idle-timeout",
      "10",
      "--zone",
      "1",
      "2",
      "--tags",
      "env=test",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    assertEquals(az.calls[2].slice(0, 4), [
      "network",
      "nat",
      "gateway",
      "show",
    ]);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].name, "rg-net--nat-a");
  } finally {
    az.restore();
  }
});

Deno.test("create omits optional flags, validates location, surfaces failures", async () => {
  const az = fakeAzCreate(routes([
    ["gateway create --name bad", fail("ERROR: InvalidParameter")],
    ["gateway create", ok({})],
    ["gateway show", ok(GW)],
  ]));
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "create",
      live({
        name: "n",
        resourceGroup: "rg",
        location: "westus",
      }),
      context,
    );
    for (
      const f of ["--public-ip-addresses", "--idle-timeout", "--zone", "--tags"]
    ) {
      assertEquals(az.calls[1].includes(f), false);
    }
    await assertRejects(() =>
      run(model, "create", live({ name: "n", resourceGroup: "rg" }), context)
    );
    await assertRejects(
      () =>
        run(
          model,
          "create",
          live({
            name: "bad",
            resourceGroup: "rg",
            location: "x",
          }),
          context,
        ),
      Error,
      "InvalidParameter",
    );
    assertEquals(writes.length, 1);
  } finally {
    az.restore();
  }
});

Deno.test("delete sends no --yes (az rejects it) and records the deletion", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes } = fakeContext();
    const res = await run(
      model,
      "delete",
      liveDelete({
        name: "nat-old",
        resourceGroup: "rg",
      }),
      context,
    );
    assertEquals(az.calls[0], [
      "network",
      "nat",
      "gateway",
      "delete",
      "--name",
      "nat-old",
      "--resource-group",
      "rg",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    assertEquals(res.dataHandles?.length, 1);
    assertEquals(writes.map((w) => [w.spec, w.data.outcome]), [[
      "deletion",
      "deleted",
    ]]);
  } finally {
    az.restore();
  }
});

Deno.test("delete requires a resource group and surfaces failures", async () => {
  const az = fakeAz(() => fail("ERROR: InUseNatGatewayCannotBeDeleted"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "delete", liveDelete({ name: "n" }), context),
      Error,
      "resourceGroup is required",
    );
    await assertRejects(
      () =>
        run(
          model,
          "delete",
          liveDelete({ name: "n", resourceGroup: "rg" }),
          context,
        ),
      Error,
      "InUseNatGateway",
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

Deno.test("gate: create plans by default and applies only with dryRun false", async () => {
  const plan = await assertGate({
    model,
    method: "create",
    args: { name: "nat-test", resourceGroup: "rg", location: "eastus2" },
    az: createFirst(() => ok(GW)),
  });
  assertEquals(plan.method, "create");
});

Deno.test("gate: delete needs dryRun false and confirm true to run live", async () => {
  const plan = await assertGate({
    model,
    method: "delete",
    args: { name: "nat-test", resourceGroup: "rg" },
    destructive: true,
  });
  assertEquals(plan.method, "delete");
});

Deno.test("list keys same-named resources in different resource groups apart", async () => {
  const az = fakeAz(() =>
    ok([{ ...GW, resourceGroup: "rg-a" }, { ...GW, resourceGroup: "rg-b" }])
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(
      writes.filter((w) => w.spec === "natGateway").map((w) => w.name),
      [
        "rg-a--nat-a",
        "rg-b--nat-a",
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
      ...{ name: "nat-gone", resourceGroup: "rg" },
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
          ...{ name: "nat-gone", resourceGroup: "rg" },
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
    `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/natGateways/nat1`,
  name: "nat1",
  location: "East US 2",
  resourceGroup: "rg",
  ...{ idleTimeoutInMinutes: 4, zones: [], publicIpAddresses: [], tags: {} },
};
const RBW_BASE = {
  name: "nat1",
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
      "natGateway",
      "rg--nat1",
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
