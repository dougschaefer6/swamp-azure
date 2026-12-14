import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./public_ip.ts";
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

/** A schema-valid raw public IP record (placeholder values). */
const pip = (name: string, rg = "rg", extra: Record<string, unknown> = {}) => ({
  id:
    `/subscriptions/${SUB}/resourceGroups/${rg}/providers/Microsoft.Network/publicIPAddresses/${name}`,
  name,
  location: "eastus2",
  resourceGroup: rg,
  publicIPAllocationMethod: "Static",
  ...extra,
});

Deno.test("public_ip exposes the expected methods", () => {
  assertEquals(methodNames(model), ["create", "delete", "get", "list", "sync"]);
});

Deno.test("list writes each IP and scopes to a resource group when set", async () => {
  const az = fakeAz(() =>
    ok([pip("PIP-Hub", "rg", { ipAddress: "198.51.100.10" })])
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], ["network", "public-ip", "list", ...SUFFIX]);
    await run(model, "list", { resourceGroup: "rg" }, context);
    assertEquals(az.calls[1], [
      "network",
      "public-ip",
      "list",
      "--resource-group",
      "rg",
      ...SUFFIX,
    ]);
    assertEquals([writes[0].spec, writes[0].name], ["publicIp", "rg--pip-hub"]);
    assertEquals(writes[0].data.ipAddress, "198.51.100.10");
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
  Deno.test(`${method} shows one IP and writes it`, async () => {
    const az = fakeAz(() => ok(pip("pip-a")));
    try {
      const { context, writes } = fakeContext({
        subscriptionId: SUB,
        resourceGroup: "rg",
      });
      await run(model, method, { name: "PIP-A" }, context);
      assertEquals(az.calls[0], [
        "network",
        "public-ip",
        "show",
        "--name",
        "PIP-A",
        "--resource-group",
        "rg",
        ...SUFFIX,
      ]);
      assertEquals([writes[0].spec, writes[0].name], ["publicIp", "rg--pip-a"]);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires a resource group and surfaces failures`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const { context } = fakeContext();
      await assertRejects(
        () => run(model, method, { name: "pip" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      await assertRejects(
        () => run(model, method, { name: "pip", resourceGroup: "rg" }, context),
        Error,
        "ResourceNotFound",
      );
    } finally {
      az.restore();
    }
  });
}

Deno.test("create applies Standard/Static defaults and re-reads the IP", async () => {
  const az = fakeAzCreate(routes([
    ["public-ip create", ok({})],
    [
      "public-ip show",
      ok(pip("pip-new", "rg", { ipAddress: "198.51.100.20" })),
    ],
  ]));
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "create",
      live({
        name: "pip-new",
        resourceGroup: "rg",
        location: "eastus2",
      }),
      context,
    );
    assertEquals(az.calls[1], [
      "network",
      "public-ip",
      "create",
      "--name",
      "pip-new",
      "--resource-group",
      "rg",
      "--location",
      "eastus2",
      "--sku",
      "Standard",
      "--allocation-method",
      "Static",
      ...SUFFIX,
    ]);
    assertEquals(az.calls[2].slice(0, 3), ["network", "public-ip", "show"]);
    assertEquals([writes[0].spec, writes[0].name], ["publicIp", "rg--pip-new"]);
    assertEquals(writes[0].data.ipAddress, "198.51.100.20");
  } finally {
    az.restore();
  }
});

Deno.test("create passes optional version, zones, DNS label and tags", async () => {
  const az = fakeAzCreate(() => ok(pip("pip")));
  try {
    const { context } = fakeContext();
    await run(
      model,
      "create",
      live({
        name: "pip",
        resourceGroup: "rg",
        location: "eastus2",
        sku: "Basic",
        allocation: "Dynamic",
        version: "IPv6",
        zone: ["1", "2"],
        dnsName: "acme-test",
        tags: { env: "test" },
      }),
      context,
    );
    const c = az.calls[1];
    assertEquals(flag(c, "--sku"), "Basic");
    assertEquals(flag(c, "--allocation-method"), "Dynamic");
    assertEquals(flag(c, "--version"), "IPv6");
    const z = c.indexOf("--zone");
    assertEquals(c.slice(z + 1, z + 3), ["1", "2"]);
    assertEquals(flag(c, "--dns-name"), "acme-test");
    assertEquals(flag(c, "--tags"), "env=test");
  } finally {
    az.restore();
  }
});

Deno.test("create rejects an invalid SKU and surfaces az failures", async () => {
  const az = fakeAzCreate(() => fail("ERROR: PublicIPCountLimitReached"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(() =>
      run(
        model,
        "create",
        live({
          name: "p",
          resourceGroup: "rg",
          location: "x",
          sku: "Premium",
        }),
        context,
      )
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        run(
          model,
          "create",
          live({ name: "p", resourceGroup: "rg", location: "x" }),
          context,
        ),
      Error,
      "PublicIPCountLimitReached",
    );
    assertEquals(writes.length, 0);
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
        name: "pip-old",
        resourceGroup: "rg",
      }),
      context,
    );
    assertEquals(az.calls[0], [
      "network",
      "public-ip",
      "delete",
      "--name",
      "pip-old",
      "--resource-group",
      "rg",
      ...SUFFIX,
    ]);
    assertEquals(res.dataHandles?.length, 1);
    assertEquals(writes.map((w) => [w.spec, w.name, w.data.outcome]), [[
      "deletion",
      "rg--pip-old",
      "deleted",
    ]]);
  } finally {
    az.restore();
  }
});

Deno.test("delete is idempotent: a missing IP is recorded as alreadyAbsent", async () => {
  const az = fakeAz(() => fail("ERROR: (ResourceNotFound) not found"));
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "delete",
      liveDelete({ name: "pip-gone", resourceGroup: "rg" }),
      context,
    );
    assertEquals(writes[0].data.outcome, "alreadyAbsent");
  } finally {
    az.restore();
  }
});

Deno.test("list keys same-named IPs in different resource groups apart", async () => {
  const az = fakeAz(() => ok([pip("pip-fw", "rg-a"), pip("pip-fw", "rg-b")]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(writes.map((w) => w.name), ["rg-a--pip-fw", "rg-b--pip-fw"]);
  } finally {
    az.restore();
  }
});

Deno.test("delete requires a resource group and surfaces failures", async () => {
  const az = fakeAz(() => fail("ERROR: PublicIPAddressInUse"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "delete", liveDelete({ name: "p" }), context),
      Error,
      "resourceGroup is required",
    );
    await assertRejects(
      () =>
        run(
          model,
          "delete",
          liveDelete({ name: "p", resourceGroup: "rg" }),
          context,
        ),
      Error,
      "PublicIPAddressInUse",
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
    args: { name: "pip-test", resourceGroup: "rg", location: "eastus2" },
    az: createFirst(() => ok(pip("pip-test"))),
  });
  assertEquals(plan.method, "create");
});

Deno.test("gate: delete needs dryRun false and confirm true to run live", async () => {
  const plan = await assertGate({
    model,
    method: "delete",
    args: { name: "pip-test", resourceGroup: "rg" },
    destructive: true,
  });
  assertEquals(plan.method, "delete");
});

// ---------------------------------------------------------------------------
// Read-before-write: create is create-or-update, so it reads first.
// ---------------------------------------------------------------------------
const RBW_EXISTING = {
  id:
    `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/publicIPAddresses/pip1`,
  name: "pip1",
  location: "East US 2",
  resourceGroup: "rg",
  ...{
    sku: { name: "Standard" },
    publicIPAllocationMethod: "Static",
    publicIPAddressVersion: "IPv4",
  },
};
const RBW_BASE = {
  name: "pip1",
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
      "publicIp",
      "rg--pip1",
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
