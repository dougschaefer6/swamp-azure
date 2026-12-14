import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./route_table.ts";
import { assertGate } from "./_test_gates.ts";
import {
  type AzFake,
  type AzHandler,
  fail,
  fakeAz,
  fakeContext,
  flag,
  methodNames,
  ok,
  run,
  SUB,
} from "./_test_fakes_b.ts";

/** Run arguments with the dry-run gate turned off (the live path). */
const live = (a: Record<string, unknown>) => ({ ...a, dryRun: false });
/** Live, confirmed delete arguments. */
const liveDelete = (a: Record<string, unknown>) => ({
  ...a,
  dryRun: false,
  confirm: true,
});

async function withAz(
  handler: AzHandler,
  fn: (az: AzFake) => Promise<void>,
): Promise<void> {
  const az = fakeAz(handler);
  try {
    await fn(az);
  } finally {
    az.restore();
  }
}

const RG = { subscriptionId: SUB, resourceGroup: "rg-net" };

const NOT_FOUND = "ERROR: (ResourceNotFound) The Resource was not found.";

/** az handler for create: `show` is not found until `create` has run. */
function absentUntilCreated(
  record: unknown,
  other: (a: string[]) => ReturnType<AzHandler> = () => ok({}),
): (a: string[]) => ReturnType<AzHandler> {
  let created = false;
  return (a) => {
    if (a.includes("show")) return created ? ok(record) : fail(NOT_FOUND);
    if (a.includes("create")) created = true;
    return other(a);
  };
}

/** A schema-valid raw route-table record (placeholder values). */
const rt = (
  name: string,
  rg = "rg-net",
  extra: Record<string, unknown> = {},
) => ({
  id:
    `/subscriptions/${SUB}/resourceGroups/${rg}/providers/Microsoft.Network/routeTables/${name}`,
  name,
  location: "eastus2",
  resourceGroup: rg,
  ...extra,
});

/** A schema-valid raw route record (placeholder values). */
const route = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  addressPrefix: "0.0.0.0/0",
  nextHopType: "Internet",
  ...extra,
});

/** Gate fake: show/create/update return schema-valid records. */
const gateAz = (args: string[]) =>
  args.includes("route") ? ok(route("default")) : ok(rt("rt-test", "rg"));

Deno.test("route_table exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "create",
    "createRoute",
    "delete",
    "deleteRoute",
    "get",
    "list",
    "listRoutes",
    "sync",
    "updateRoute",
  ]);
});

Deno.test("list scopes to the resource group when given and writes each table", async () => {
  await withAz(
    () => ok([rt("RT-Hub"), rt("rt-spoke")]),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      const res = await run(model, "list", {}, context);
      assertEquals(az.commands, ["az"]);
      assertEquals(az.calls[0], [
        "network",
        "route-table",
        "list",
        "--resource-group",
        "rg-net",
        "--output",
        "json",
        "--subscription",
        SUB,
      ]);
      assertEquals(writes.map((w) => [w.spec, w.name]), [
        ["routeTable", "rg-net--rt-hub"],
        ["routeTable", "rg-net--rt-spoke"],
      ]);
      assertEquals(res.dataHandles?.length, 2);
    },
  );
});

Deno.test("list keys subscription-wide tables by resource group, so same-named tables do not collide", async () => {
  await withAz(
    () =>
      ok([
        rt("rt-shared", "rg-a"),
        rt("rt-shared", "rg-b"),
      ]),
    async () => {
      const { context, writes } = fakeContext();
      await run(model, "list", {}, context);
      assertEquals(writes.map((w) => w.name), [
        "rg-a--rt-shared",
        "rg-b--rt-shared",
      ]);
    },
  );
});

Deno.test("list without any resource group lists subscription-wide; failure surfaces", async () => {
  await withAz(() => ok([]), async (az) => {
    const { context } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(az.calls[0].includes("--resource-group"), false);
  });
  await withAz(() => fail("ERROR: AuthorizationFailed"), async () => {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "list", {}, context),
      Error,
      "AuthorizationFailed",
    );
  });
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows the route table and writes it`, async () => {
    await withAz(() => ok(rt("rt-hub")), async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, method, { name: "RT-Hub" }, context);
      assertEquals(az.calls[0].slice(0, 7), [
        "network",
        "route-table",
        "show",
        "--name",
        "RT-Hub",
        "--resource-group",
        "rg-net",
      ]);
      assertEquals(writes[0].spec, "routeTable");
      assertEquals(writes[0].name, "rg-net--rt-hub");
      assertEquals(writes[0].data.id, rt("rt-hub").id);
    });
  });

  Deno.test(`${method} requires a resource group and surfaces not-found`, async () => {
    await withAz(() => ok({}), async (az) => {
      const { context } = fakeContext();
      await assertRejects(
        () => run(model, method, { name: "rt" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
    });
    await withAz(() => fail("ERROR: ResourceNotFound"), async () => {
      const { context } = fakeContext(RG);
      await assertRejects(
        () => run(model, method, { name: "rt" }, context),
        Error,
        "ResourceNotFound",
      );
    });
  });
}

Deno.test("create passes location, BGP flag and tags, then re-reads the table", async () => {
  await withAz(
    absentUntilCreated(rt("rt-new")),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(
        model,
        "create",
        live({
          name: "rt-new",
          location: "eastus2",
          disableBgpRoutePropagation: true,
          tags: { env: "test" },
        }),
        context,
      );
      assertEquals(az.calls[0][2], "show", "reads before writing");
      const c = az.calls[1];
      assertEquals(c.slice(0, 3), ["network", "route-table", "create"]);
      assertEquals(flag(c, "--location"), "eastus2");
      assertEquals(flag(c, "--disable-bgp-route-propagation"), "true");
      assertEquals(flag(c, "--tags"), "env=test");
      assertEquals(flag(c, "--subscription"), SUB);
      assertEquals(az.calls[2][2], "show");
      assertEquals(writes[0].name, "rg-net--rt-new");
      assertEquals(writes[0].data.id, rt("rt-new").id);
    },
  );
});

Deno.test("create omits optional flags and fails without a show when create fails", async () => {
  await withAz(absentUntilCreated(rt("rt")), async (az) => {
    const { context } = fakeContext(RG);
    await run(
      model,
      "create",
      live({ name: "rt", location: "westus" }),
      context,
    );
    assertEquals(
      az.calls[1].includes("--disable-bgp-route-propagation"),
      false,
    );
    assertEquals(az.calls[1].includes("--tags"), false);
  });
  await withAz(
    (a) =>
      a.includes("show") ? fail(NOT_FOUND) : fail("ERROR: InvalidLocation"),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await assertRejects(
        () =>
          run(model, "create", live({ name: "rt", location: "x" }), context),
        Error,
        "InvalidLocation",
      );
      assertEquals(az.calls.length, 2, "one read, one failed create");
      assertEquals(writes.length, 0);
    },
  );
});

// Read-before-write: create is create-or-update, so it reads first.
Deno.test("create converges: matching table -> no write; read error -> throws, nothing sent", async () => {
  const same = rt("rt1", "rg-net", {
    location: "East US 2",
    tags: { env: "test", owner: "x" },
  });
  await withAz((a) => a.includes("show") ? ok(same) : ok({}), async (az) => {
    const { context, writes } = fakeContext(RG);
    await run(
      model,
      "create",
      live({ name: "rt1", location: "eastus2", tags: { env: "test" } }),
      context,
    );
    assertEquals(az.calls.map((c) => c[2]), ["show"], "no create sent");
    assertEquals(writes.map((w) => [w.spec, w.name]), [[
      "routeTable",
      "rg-net--rt1",
    ]]);
  });
  await withAz((a) => a.includes("show") ? ok(same) : ok({}), async () => {
    const { context, writes } = fakeContext(RG);
    await run(model, "create", {
      name: "rt1",
      location: "eastus2",
      tags: { env: "test" },
    }, context);
    const plan = writes[0].data;
    assertEquals(plan.calls, []);
    assertEquals(plan.destructive, false);
  });
  await withAz(
    (a) =>
      a.includes("show") ? fail("ERROR: (AuthorizationFailed) denied") : ok({}),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await assertRejects(
        () =>
          run(
            model,
            "create",
            live({ name: "rt1", location: "eastus2" }),
            context,
          ),
        Error,
        "AuthorizationFailed",
      );
      assertEquals(az.calls.length, 1, "no create after a failed read");
      assertEquals(writes.length, 0);
    },
  );
});

Deno.test("delete sends no --yes (az rejects it) and records the deletion; failure surfaces", async () => {
  await withAz(() => ok(), async (az) => {
    const { context, writes } = fakeContext(RG);
    const res = await run(
      model,
      "delete",
      liveDelete({ name: "rt-old" }),
      context,
    );
    assertEquals(az.calls[0].slice(0, 7), [
      "network",
      "route-table",
      "delete",
      "--name",
      "rt-old",
      "--resource-group",
      "rg-net",
    ]);
    assertEquals(az.calls[0].includes("--yes"), false);
    assertEquals(res.dataHandles?.length, 1);
    assertEquals(writes.map((w) => [w.spec, w.name]), [[
      "deletion",
      "rg-net--rt-old",
    ]]);
    assertEquals(writes[0].data.outcome, "deleted");
  });
  await withAz(
    () => fail("ERROR: InUseRouteTableCannotBeDeleted"),
    async () => {
      const { context } = fakeContext(RG);
      await assertRejects(
        () => run(model, "delete", liveDelete({ name: "rt" }), context),
        Error,
        "InUseRouteTableCannotBeDeleted",
      );
    },
  );
});

Deno.test("listRoutes writes table--route instances", async () => {
  await withAz(
    () => ok([route("Default"), route("to-onprem")]),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "listRoutes", { routeTableName: "RT-Hub" }, context);
      assertEquals(az.calls[0].slice(0, 8), [
        "network",
        "route-table",
        "route",
        "list",
        "--route-table-name",
        "RT-Hub",
        "--resource-group",
        "rg-net",
      ]);
      assertEquals(writes.map((w) => [w.spec, w.name]), [
        ["route", "rg-net--rt-hub--default"],
        ["route", "rg-net--rt-hub--to-onprem"],
      ]);
    },
  );
});

Deno.test("listRoutes requires a resource group and surfaces failures", async () => {
  const { context } = fakeContext();
  await assertRejects(
    () => run(model, "listRoutes", { routeTableName: "rt" }, context),
    Error,
    "resourceGroup is required",
  );
  await withAz(() => fail("ERROR: NotFound"), async () => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () => run(model, "listRoutes", { routeTableName: "rt" }, context),
      Error,
      "NotFound",
    );
  });
});

Deno.test("createRoute builds the route argv including the appliance next hop", async () => {
  await withAz(
    absentUntilCreated(route("default", {
      nextHopType: "VirtualAppliance",
      nextHopIpAddress: "192.0.2.4",
    })),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(
        model,
        "createRoute",
        live({
          routeTableName: "rt-hub",
          routeName: "default",
          addressPrefix: "0.0.0.0/0",
          nextHopType: "VirtualAppliance",
          nextHopIpAddress: "192.0.2.4",
        }),
        context,
      );
      assertEquals(az.calls.map((c) => c[3]), ["show", "create", "show"]);
      const c = az.calls[1];
      assertEquals(c.slice(0, 4), [
        "network",
        "route-table",
        "route",
        "create",
      ]);
      assertEquals(flag(c, "--route-table-name"), "rt-hub");
      assertEquals(flag(c, "--name"), "default");
      assertEquals(flag(c, "--address-prefix"), "0.0.0.0/0");
      assertEquals(flag(c, "--next-hop-type"), "VirtualAppliance");
      assertEquals(flag(c, "--next-hop-ip-address"), "192.0.2.4");
      assertEquals(writes[0].name, "rg-net--rt-hub--default");
      assertEquals(writes[0].spec, "route");
    },
  );
});

Deno.test("createRoute rejects an unknown next hop type before calling az", async () => {
  await withAz(() => ok({}), async (az) => {
    const { context } = fakeContext(RG);
    await assertRejects(() =>
      run(
        model,
        "createRoute",
        live({
          routeTableName: "rt",
          routeName: "r",
          addressPrefix: "198.51.100.0/24",
          nextHopType: "Teleport",
        }),
        context,
      )
    );
    assertEquals(az.calls.length, 0);
  });
  await withAz(() => fail("ERROR: InvalidNextHop"), async () => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () =>
        run(
          model,
          "createRoute",
          live({
            routeTableName: "rt",
            routeName: "r",
            addressPrefix: "198.51.100.0/24",
            nextHopType: "Internet",
          }),
          context,
        ),
      Error,
      "InvalidNextHop",
    );
  });
});

Deno.test("updateRoute only sends the fields that were given", async () => {
  await withAz(() => ok(route("r")), async (az) => {
    const { context, writes } = fakeContext(RG);
    await run(
      model,
      "updateRoute",
      live({
        routeTableName: "rt",
        routeName: "r",
        nextHopType: "Internet",
      }),
      context,
    );
    const c = az.calls[0];
    assertEquals(c.slice(0, 4), ["network", "route-table", "route", "update"]);
    assertEquals(flag(c, "--next-hop-type"), "Internet");
    assertEquals(c.includes("--address-prefix"), false);
    assertEquals(c.includes("--next-hop-ip-address"), false);
    assertEquals(writes[0].name, "rg-net--rt--r");
  });
  await withAz(() => ok(route("r")), async (az) => {
    const { context } = fakeContext(RG);
    await run(
      model,
      "updateRoute",
      live({
        routeTableName: "rt",
        routeName: "r",
        addressPrefix: "198.51.100.0/24",
        nextHopIpAddress: "192.0.2.5",
      }),
      context,
    );
    assertEquals(flag(az.calls[0], "--address-prefix"), "198.51.100.0/24");
    assertEquals(flag(az.calls[0], "--next-hop-ip-address"), "192.0.2.5");
  });
});

Deno.test("updateRoute surfaces failures", async () => {
  await withAz(() => fail("ERROR: RouteNotFound"), async (az) => {
    const { context, writes } = fakeContext(RG);
    await assertRejects(
      () =>
        run(
          model,
          "updateRoute",
          live({ routeTableName: "rt", routeName: "r" }),
          context,
        ),
      Error,
      "RouteNotFound",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  });
});

Deno.test("deleteRoute sends no --yes (az rejects it) and records the deletion; failure surfaces", async () => {
  await withAz(() => ok(), async (az) => {
    const { context, writes } = fakeContext(RG);
    const res = await run(
      model,
      "deleteRoute",
      liveDelete({
        routeTableName: "rt",
        routeName: "r",
      }),
      context,
    );
    assertEquals(az.calls[0].slice(0, 4), [
      "network",
      "route-table",
      "route",
      "delete",
    ]);
    assertEquals(flag(az.calls[0], "--name"), "r");
    assertEquals(az.calls[0].includes("--yes"), false);
    assertEquals(res.dataHandles?.length, 1);
    assertEquals(writes[0].name, "rg-net--rt--r");
    assertEquals(writes[0].data.outcome, "deleted");
  });
  await withAz(() => fail("ERROR: boom"), async () => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () =>
        run(
          model,
          "deleteRoute",
          liveDelete({ routeTableName: "rt", routeName: "r" }),
          context,
        ),
      Error,
      "boom",
    );
  });
});

Deno.test("delete and deleteRoute are idempotent: a missing target is recorded as alreadyAbsent", async () => {
  await withAz(
    () => fail("ERROR: (ResourceNotFound) The Resource was not found."),
    async () => {
      const { context, writes, logs } = fakeContext(RG);
      await run(model, "delete", liveDelete({ name: "rt-gone" }), context);
      await run(
        model,
        "deleteRoute",
        liveDelete({ routeTableName: "rt-gone", routeName: "r" }),
        context,
      );
      assertEquals(writes.map((w) => [w.spec, w.data.outcome]), [
        ["deletion", "alreadyAbsent"],
        ["deletion", "alreadyAbsent"],
      ]);
      assertEquals(
        logs.some((l) =>
          l.level === "info" && l.message.includes("already absent")
        ),
        true,
      );
    },
  );
});

Deno.test("delete does not treat a missing resource group as already deleted", async () => {
  await withAz(
    () =>
      fail(
        "ERROR: (ResourceGroupNotFound) Resource group 'rg-net' could not be found.",
      ),
    async () => {
      const { context, writes } = fakeContext(RG);
      await assertRejects(
        () => run(model, "delete", liveDelete({ name: "rt" }), context),
        Error,
        "ResourceGroupNotFound",
      );
      assertEquals(writes.length, 0);
    },
  );
});

Deno.test("az calls carry the run's cancellation signal", async () => {
  let seen: AbortSignal | undefined;
  const original = Object.getOwnPropertyDescriptor(Deno, "Command");
  class SpyCommand {
    constructor(_cmd: string, opts: { signal?: AbortSignal }) {
      seen = opts.signal;
    }
    output() {
      return Promise.resolve({
        code: 0,
        success: true,
        stdout: new TextEncoder().encode(JSON.stringify(rt("rt-hub"))),
        stderr: new Uint8Array(),
      });
    }
  }
  Object.defineProperty(Deno, "Command", {
    value: SpyCommand,
    configurable: true,
    writable: true,
  });
  try {
    const controller = new AbortController();
    const { context } = fakeContext(RG);
    await run(model, "get", { name: "rt-hub" }, {
      ...context,
      signal: controller.signal,
    });
    assertEquals(seen instanceof AbortSignal, true);
    assertEquals(seen?.aborted, false);
    controller.abort();
    assertEquals(seen?.aborted, true);
  } finally {
    if (original) Object.defineProperty(Deno, "Command", original);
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
    args: { name: "rt-test", resourceGroup: "rg", location: "eastus2" },
    az: absentUntilCreated(rt("rt-test", "rg")),
  });
  assertEquals(plan.method, "create");
});

Deno.test("gate: delete needs dryRun false and confirm true to run live", async () => {
  const plan = await assertGate({
    model,
    method: "delete",
    args: { name: "rt-test", resourceGroup: "rg" },
    destructive: true,
  });
  assertEquals(plan.method, "delete");
});

Deno.test("gate: createRoute plans by default and applies only with dryRun false", async () => {
  const plan = await assertGate({
    model,
    method: "createRoute",
    args: {
      routeTableName: "rt-test",
      routeName: "default",
      resourceGroup: "rg",
      addressPrefix: "0.0.0.0/0",
      nextHopType: "VirtualAppliance",
      nextHopIpAddress: "192.0.2.4",
    },
    az: absentUntilCreated(route("default", {
      nextHopType: "VirtualAppliance",
      nextHopIpAddress: "192.0.2.4",
    })),
  });
  assertEquals(plan.method, "createRoute");
});

Deno.test("gate: updateRoute plans by default and applies only with dryRun false", async () => {
  const plan = await assertGate({
    model,
    method: "updateRoute",
    args: {
      routeTableName: "rt-test",
      routeName: "default",
      resourceGroup: "rg",
      addressPrefix: "198.51.100.0/24",
    },
    az: gateAz,
  });
  assertEquals(plan.method, "updateRoute");
});

Deno.test("gate: deleteRoute needs dryRun false and confirm true to run live", async () => {
  const plan = await assertGate({
    model,
    method: "deleteRoute",
    args: {
      routeTableName: "rt-test",
      routeName: "default",
      resourceGroup: "rg",
    },
    destructive: true,
  });
  assertEquals(plan.method, "deleteRoute");
});
