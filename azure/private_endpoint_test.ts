import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./private_endpoint.ts";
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

const SUFFIX = ["--output", "json", "--subscription", SUB];

/** A schema-valid raw private endpoint record (placeholder values). */
const pe = (name: string, rg = "rg", extra: Record<string, unknown> = {}) => ({
  id:
    `/subscriptions/${SUB}/resourceGroups/${rg}/providers/Microsoft.Network/privateEndpoints/${name}`,
  name,
  location: "eastus2",
  resourceGroup: rg,
  ...extra,
});

/** A schema-valid raw private DNS zone record (placeholder values). */
const zone = (name: string, rg = "rg-dns") => ({
  id:
    `/subscriptions/${SUB}/resourceGroups/${rg}/providers/Microsoft.Network/privateDnsZones/${name}`,
  name,
  resourceGroup: rg,
});
const TARGET =
  "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Sql/servers/acme-sql";

Deno.test("private_endpoint exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "create",
    "delete",
    "get",
    "list",
    "listPrivateDnsZones",
    "sync",
  ]);
});

Deno.test("list scopes to a resource group when given and writes each endpoint", async () => {
  const az = fakeAz(() => ok([pe("PE-Sql", "rg-net"), pe("pe-kv", "rg-net")]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], [
      "network",
      "private-endpoint",
      "list",
      ...SUFFIX,
    ]);
    await run(model, "list", { resourceGroup: "rg-net" }, context);
    assertEquals(az.calls[1], [
      "network",
      "private-endpoint",
      "list",
      "--resource-group",
      "rg-net",
      ...SUFFIX,
    ]);
    assertEquals(writes.slice(0, 2).map((w) => [w.spec, w.name]), [
      ["privateEndpoint", "rg-net--pe-sql"],
      ["privateEndpoint", "rg-net--pe-kv"],
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("list surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: AuthorizationFailed"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "list", {}, context),
      Error,
      "AuthorizationFailed",
    );
  } finally {
    az.restore();
  }
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows one endpoint and writes it`, async () => {
    const az = fakeAz(() => ok(pe("pe-sql")));
    try {
      const { context, writes } = fakeContext({
        subscriptionId: SUB,
        resourceGroup: "rg",
      });
      await run(model, method, { name: "PE-Sql" }, context);
      assertEquals(az.calls[0], [
        "network",
        "private-endpoint",
        "show",
        "--name",
        "PE-Sql",
        "--resource-group",
        "rg",
        ...SUFFIX,
      ]);
      assertEquals([writes[0].spec, writes[0].name], [
        "privateEndpoint",
        "rg--pe-sql",
      ]);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires a resource group and surfaces failures`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const { context } = fakeContext();
      await assertRejects(
        () => run(model, method, { name: "pe" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      await assertRejects(
        () => run(model, method, { name: "pe", resourceGroup: "rg" }, context),
        Error,
        "ResourceNotFound",
      );
    } finally {
      az.restore();
    }
  });
}

Deno.test("create builds the endpoint argv, then re-reads and writes it", async () => {
  const az = fakeAzCreate(routes([
    ["private-endpoint create", ok({})],
    ["private-endpoint show", ok(pe("pe-sql"))],
  ]));
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "create",
      live({
        name: "pe-sql",
        resourceGroup: "rg",
        location: "eastus2",
        vnetName: "vnet-a",
        subnetName: "snet-pe",
        privateLinkResourceId: TARGET,
        groupIds: ["sqlServer"],
        tags: { env: "test" },
      }),
      context,
    );
    const c = az.calls[1];
    assertEquals(c.slice(0, 3), ["network", "private-endpoint", "create"]);
    assertEquals(flag(c, "--location"), "eastus2");
    assertEquals(flag(c, "--vnet-name"), "vnet-a");
    assertEquals(flag(c, "--subnet"), "snet-pe");
    assertEquals(flag(c, "--private-connection-resource-id"), TARGET);
    assertEquals(flag(c, "--group-ids"), "sqlServer");
    assertEquals(flag(c, "--connection-name"), "pe-sql-conn");
    assertEquals(flag(c, "--tags"), "env=test");
    assertEquals(flag(c, "--subscription"), SUB);
    assertEquals(az.calls[2].slice(0, 3), [
      "network",
      "private-endpoint",
      "show",
    ]);
    assertEquals([writes[0].spec, writes[0].name], [
      "privateEndpoint",
      "rg--pe-sql",
    ]);
    assertEquals(writes[0].data.id, pe("pe-sql").id);
  } finally {
    az.restore();
  }
});

Deno.test("create honours an explicit connection name and fails without writing", async () => {
  const az = fakeAzCreate(() =>
    fail(
      "ERROR: PrivateEndpointCannotBeCreatedInSubnetThatHasNetworkPoliciesEnabled",
    )
  );
  try {
    const { context, writes } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg",
    });
    await assertRejects(
      () =>
        run(
          model,
          "create",
          live({
            name: "pe",
            location: "eastus2",
            vnetName: "v",
            subnetName: "s",
            privateLinkResourceId: TARGET,
            groupIds: ["blob", "file"],
            connectionName: "my-conn",
          }),
          context,
        ),
      Error,
      "NetworkPolicies",
    );
    assertEquals(flag(az.calls[1], "--connection-name"), "my-conn");
    const g = az.calls[1].indexOf("--group-ids");
    assertEquals(az.calls[1].slice(g + 1, g + 3), ["blob", "file"]);
    assertEquals(az.calls.length, 2, "one read, one failed create");
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("create rejects missing required arguments before calling az", async () => {
  const az = fakeAzCreate(() => ok({}));
  try {
    const { context } = fakeContext();
    await assertRejects(() =>
      run(model, "create", live({ name: "pe" }), context)
    );
    assertEquals(az.calls.length, 0);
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
        name: "pe-old",
        resourceGroup: "rg",
      }),
      context,
    );
    assertEquals(az.calls[0], [
      "network",
      "private-endpoint",
      "delete",
      "--name",
      "pe-old",
      "--resource-group",
      "rg",
      ...SUFFIX,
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
  const az = fakeAz(() => fail("ERROR: InUseByOtherResource"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "delete", liveDelete({ name: "pe" }), context),
      Error,
      "resourceGroup is required",
    );
    await assertRejects(
      () =>
        run(
          model,
          "delete",
          liveDelete({ name: "pe", resourceGroup: "rg" }),
          context,
        ),
      Error,
      "InUseByOtherResource",
    );
  } finally {
    az.restore();
  }
});

Deno.test("listPrivateDnsZones writes each zone, scoped by global resource group", async () => {
  const az = fakeAz(() => ok([zone("privatelink.database.windows.net")]));
  try {
    const { context, writes } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg-dns",
    });
    await run(model, "listPrivateDnsZones", {}, context);
    assertEquals(az.calls[0], [
      "network",
      "private-dns",
      "zone",
      "list",
      "--resource-group",
      "rg-dns",
      ...SUFFIX,
    ]);
    assertEquals([writes[0].spec, writes[0].name], [
      "privateDnsZone",
      "rg-dns--privatelink.database.windows.net",
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("listPrivateDnsZones surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: SubscriptionNotFound"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "listPrivateDnsZones", {}, context),
      Error,
      "SubscriptionNotFound",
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
    args: {
      name: "pe-test",
      resourceGroup: "rg",
      location: "eastus2",
      vnetName: "vnet-test",
      subnetName: "snet-test",
      privateLinkResourceId:
        "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/acmestore",
      groupIds: ["blob"],
    },
    az: createFirst((a) => a[2] === "show" ? ok(pe("pe-test")) : ok({})),
  });
  assertEquals(plan.method, "create");
});

Deno.test("gate: delete needs dryRun false and confirm true to run live", async () => {
  const plan = await assertGate({
    model,
    method: "delete",
    args: { name: "pe-test", resourceGroup: "rg" },
    destructive: true,
  });
  assertEquals(plan.method, "delete");
});

Deno.test("listPrivateDnsZones keys the same zone in two resource groups apart", async () => {
  const az = fakeAz(() =>
    ok([
      zone("privatelink.blob.core.windows.net", "rg-a"),
      zone("privatelink.blob.core.windows.net", "rg-b"),
    ])
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "listPrivateDnsZones", {}, context);
    assertEquals(writes.map((w) => w.name), [
      "rg-a--privatelink.blob.core.windows.net",
      "rg-b--privatelink.blob.core.windows.net",
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("list keys same-named resources in different resource groups apart", async () => {
  const az = fakeAz(() => ok([pe("pe-x", "rg-a"), pe("pe-x", "rg-b")]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(
      writes.filter((w) => w.spec === "privateEndpoint").map((w) => w.name),
      [
        "rg-a--pe-x",
        "rg-b--pe-x",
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
      ...{ name: "pe-gone", resourceGroup: "rg" },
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
          ...{ name: "pe-gone", resourceGroup: "rg" },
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
const RBW_TARGET =
  `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/st1`;
const RBW_EXISTING = {
  id:
    `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/privateEndpoints/pe1`,
  name: "pe1",
  location: "East US 2",
  resourceGroup: "rg",
  ...{
    subnet: {
      id:
        `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/vnet1/subnets/snet1`,
    },
    privateLinkServiceConnections: [{
      name: "c1",
      privateLinkServiceId: RBW_TARGET,
      groupIds: ["blob"],
    }],
  },
};
const RBW_BASE = {
  name: "pe1",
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
      ...{
        vnetName: "vnet1",
        subnetName: "snet1",
        privateLinkResourceId: RBW_TARGET,
        groupIds: ["blob"],
      },
      dryRun: false,
    }, live.context);
    assertEquals(az.calls.map((x) => x.includes("create")), [false]);
    assertEquals(live.writes.map((w) => [w.spec, w.name]), [[
      "privateEndpoint",
      "rg--pe1",
    ]]);
    const dry = fakeContext(RBW_G);
    await run(model, "create", {
      ...RBW_BASE,
      ...{
        vnetName: "vnet1",
        subnetName: "snet1",
        privateLinkResourceId: RBW_TARGET,
        groupIds: ["blob"],
      },
    }, dry.context);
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
          ...{
            vnetName: "vnet1",
            subnetName: "snet1",
            privateLinkResourceId: RBW_TARGET,
            groupIds: ["blob"],
          },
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
