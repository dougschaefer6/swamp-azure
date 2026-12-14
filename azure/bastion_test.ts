import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./bastion.ts";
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

const G = { subscriptionId: "sub-1", resourceGroup: "rg-global" };

/** A schema-valid raw Bastion host record (placeholder values). */
const bas = (
  name: string,
  rg = "rg-global",
  extra: Record<string, unknown> = {},
) => ({
  id:
    `/subscriptions/sub-1/resourceGroups/${rg}/providers/Microsoft.Network/bastionHosts/${name}`,
  name,
  location: "eastus2",
  resourceGroup: rg,
  ...extra,
});

Deno.test("bastion exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "create",
    "delete",
    "get",
    "list",
    "sync",
  ]);
});

Deno.test("list enumerates the subscription and writes each host", async () => {
  const az = fakeAz(() => ok([bas("Bas-1"), bas("bas-2", "rg-other")]));
  try {
    const { context, writes } = fakeContext(G);
    const res = await run(model, "list", {}, context);
    assertEquals(az.calls[0], [
      "network",
      "bastion",
      "list",
      "--output",
      "json",
      "--subscription",
      "sub-1",
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["bastion", "rg-global--bas-1"],
      ["bastion", "rg-other--bas-2"],
    ]);
    assertEquals(res.dataHandles?.length, 2);
  } finally {
    az.restore();
  }
});

Deno.test("list surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: AuthorizationFailed"));
  try {
    const { context } = fakeContext(G);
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
  Deno.test(`${method} shows the host and writes it`, async () => {
    const az = fakeAz(() => ok(bas("Bas", "rg-m", { sku: { name: "Basic" } })));
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { name: "Bas", resourceGroup: "rg-m" }, context);
      assertEquals(az.calls[0], [
        "network",
        "bastion",
        "show",
        "--name",
        "Bas",
        "--resource-group",
        "rg-m",
        "--output",
        "json",
        "--subscription",
        "sub-1",
      ]);
      assertEquals(writes[0].spec, "bastion");
      assertEquals(writes[0].name, "rg-m--bas");
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} needs a resource group and fails on az error`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const { context: noRg } = fakeContext({ subscriptionId: "sub-1" });
      await assertRejects(
        () => run(model, method, { name: "b" }, noRg),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      const { context, writes } = fakeContext(G);
      await assertRejects(
        () => run(model, method, { name: "b" }, context),
        Error,
        "ResourceNotFound",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

Deno.test("create builds the full command, then re-reads and writes the host", async () => {
  const az = fakeAzCreate(routes([
    ["network bastion create", ok({})],
    [
      "network bastion show",
      ok(bas("bas", "rg-global", { provisioningState: "Ok" })),
    ],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await run(
      model,
      "create",
      live({
        name: "bas",
        location: "eastus2",
        vnetName: "vnet-hub",
        publicIpAddress: "pip-bas",
        sku: "Standard",
        enableTunneling: true,
        scaleUnits: 3,
        tags: { env: "lab", owner: "ops" },
      }),
      context,
    );
    assertEquals(az.calls[1], [
      "network",
      "bastion",
      "create",
      "--name",
      "bas",
      "--resource-group",
      "rg-global",
      "--location",
      "eastus2",
      "--vnet-name",
      "vnet-hub",
      "--public-ip-address",
      "pip-bas",
      "--sku",
      "Standard",
      "--enable-tunneling",
      "true",
      "--scale-units",
      "3",
      "--tags",
      "env=lab",
      "owner=ops",
      "--output",
      "json",
      "--subscription",
      "sub-1",
    ]);
    assertEquals(az.calls[2].slice(0, 3), ["network", "bastion", "show"]);
    assertEquals(writes[0].data.provisioningState, "Ok");
  } finally {
    az.restore();
  }
});

Deno.test("create defaults to Basic and omits optional flags", async () => {
  const az = fakeAzCreate(() => ok(bas("b")));
  try {
    const { context } = fakeContext(G);
    await run(
      model,
      "create",
      live({
        name: "b",
        location: "eastus2",
        vnetName: "v",
        publicIpAddress: "p",
      }),
      context,
    );
    const args = az.calls[1];
    assertEquals(args[args.indexOf("--sku") + 1], "Basic");
    assertEquals(args.includes("--enable-tunneling"), false);
    assertEquals(args.includes("--scale-units"), false);
    assertEquals(args.includes("--tags"), false);
  } finally {
    az.restore();
  }
});

Deno.test("create validates arguments and stops when az create fails", async () => {
  const az = fakeAzCreate(() => fail("ERROR: AzureBastionSubnet missing"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(() =>
      run(
        model,
        "create",
        live({
          name: "b",
          location: "x",
          vnetName: "v",
          publicIpAddress: "p",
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
          live({
            name: "b",
            location: "x",
            vnetName: "v",
            publicIpAddress: "p",
          }),
          context,
        ),
      Error,
      "AzureBastionSubnet",
    );
    assertEquals(az.calls.length, 2, "one read, one failed create");
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("delete sends az delete --yes", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes } = fakeContext(G);
    const res = await run(
      model,
      "delete",
      liveDelete({ name: "bas" }),
      context,
    );
    assertEquals(az.calls[0].slice(0, 8), [
      "network",
      "bastion",
      "delete",
      "--name",
      "bas",
      "--resource-group",
      "rg-global",
      "--yes",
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

Deno.test("delete surfaces az failure", async () => {
  const az = fakeAz(() => fail("ERROR: InUse"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () => run(model, "delete", liveDelete({ name: "bas" }), context),
      Error,
      "InUse",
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
      name: "bas-test",
      resourceGroup: "rg",
      location: "eastus2",
      vnetName: "vnet-test",
      publicIpAddress: "pip-test",
    },
    az: createFirst(() => ok(bas("bas-test", "rg"))),
  });
  assertEquals(plan.method, "create");
});

Deno.test("gate: delete needs dryRun false and confirm true to run live", async () => {
  const plan = await assertGate({
    model,
    method: "delete",
    args: { name: "bas-test", resourceGroup: "rg" },
    destructive: true,
  });
  assertEquals(plan.method, "delete");
});

Deno.test("list keys same-named resources in different resource groups apart", async () => {
  const az = fakeAz(() => ok([bas("bas-x", "rg-a"), bas("bas-x", "rg-b")]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(
      writes.filter((w) => w.spec === "bastion").map((w) => w.name),
      [
        "rg-a--bas-x",
        "rg-b--bas-x",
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
      ...{ name: "bas-gone", resourceGroup: "rg" },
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
          ...{ name: "bas-gone", resourceGroup: "rg" },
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
    `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/bastionHosts/bas1`,
  name: "bas1",
  location: "East US 2",
  resourceGroup: "rg",
  ...{ sku: { name: "Basic" }, enableTunneling: false, scaleUnits: 2 },
};
const RBW_BASE = {
  name: "bas1",
  resourceGroup: "rg",
  location: "eastus2",
};
const RBW_G = { subscriptionId: "00000000-0000-0000-0000-000000000000" };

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
          ...{ vnetName: "vnet1", publicIpAddress: "pip1" },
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
