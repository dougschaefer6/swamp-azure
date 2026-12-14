import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./disk.ts";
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

/** A placeholder ARM record with the fields every raw-record schema requires. */
function arm(
  name: string,
  extra: Record<string, unknown> = {},
  resourceGroup = "rg-test",
): Record<string, unknown> {
  return {
    id:
      `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/${resourceGroup}/providers/Test.Provider/items/${name}`,
    name,
    location: "eastus",
    resourceGroup,
    ...extra,
  };
}

/**
 * The tests below exercise the live path, so they run with dryRun false (and
 * confirm true, which schemas without a confirm flag simply strip). The
 * dry-run default itself is covered by the assertGate tests at the end.
 */
const run: typeof runRaw = (m, method, args, ctx) =>
  runRaw(m, method, { dryRun: false, confirm: true, ...args }, ctx);

const G = { subscriptionId: "sub-1", resourceGroup: "rg-global" };

const NOT_FOUND = "ERROR: (ResourceNotFound) The Resource was not found.";

/**
 * A stateful fake for create: `disk show` reports not found until a
 * `disk create` has run, then returns `record`. Other calls reply ok().
 */
function createThenShow(record: Record<string, unknown>) {
  let created = false;
  return (args: string[]) => {
    if (args[1] === "create") {
      created = true;
      return ok({});
    }
    if (args[1] === "show") return created ? ok(record) : fail(NOT_FOUND);
    return ok({});
  };
}

Deno.test("disk exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "create",
    "delete",
    "get",
    "list",
    "listOrphaned",
    "sync",
  ]);
});

Deno.test("list passes the resource group and writes every disk", async () => {
  const az = fakeAz(() => ok([arm("D1"), arm("d2")]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "list", { resourceGroup: "rg-m" }, context);
    assertEquals(az.calls[0], [
      "disk",
      "list",
      "--resource-group",
      "rg-m",
      "--output",
      "json",
      "--subscription",
      "sub-1",
    ]);
    assertEquals(writes.map((w) => w.name), ["rg-test--d1", "rg-test--d2"]);
  } finally {
    az.restore();
  }
});

Deno.test("list surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: denied"));
  try {
    const { context } = fakeContext({ subscriptionId: "sub-1" });
    await assertRejects(() => run(model, "list", {}, context), Error, "denied");
    assertEquals(az.calls[0].includes("--resource-group"), false);
  } finally {
    az.restore();
  }
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows a disk and writes it`, async () => {
    const az = fakeAz(() => ok(arm("OsDisk", { diskSizeGb: 128 })));
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { name: "OsDisk" }, context);
      assertEquals(az.calls[0], [
        "disk",
        "show",
        "--name",
        "OsDisk",
        "--resource-group",
        "rg-global",
        "--output",
        "json",
        "--subscription",
        "sub-1",
      ]);
      assertEquals(writes[0], {
        spec: "disk",
        name: "rg-global--osdisk",
        data: arm("OsDisk", { diskSizeGb: 128 }),
      });
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} needs a resource group and fails on az error`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const { context: noRg } = fakeContext({ subscriptionId: "sub-1" });
      await assertRejects(
        () => run(model, method, { name: "d" }, noRg),
        Error,
        "resourceGroup is required",
      );
      const { context } = fakeContext(G);
      await assertRejects(
        () => run(model, method, { name: "d" }, context),
        Error,
        "ResourceNotFound",
      );
    } finally {
      az.restore();
    }
  });
}

Deno.test("listOrphaned writes only unattached or unmanaged disks", async () => {
  const az = fakeAz(() =>
    ok([
      arm("attached", { diskState: "Attached", managedBy: "/vm/a" }),
      arm("free", { diskState: "Unattached", managedBy: null }),
      arm("reserved", { diskState: "Reserved" }),
    ])
  );
  try {
    const { context, writes } = fakeContext(G);
    const res = await run(model, "listOrphaned", {}, context);
    assertEquals(az.calls[0].slice(0, 4), [
      "disk",
      "list",
      "--resource-group",
      "rg-global",
    ]);
    assertEquals(writes.map((w) => w.name), [
      "rg-test--free",
      "rg-test--reserved",
    ]);
    assertEquals(res.dataHandles?.length, 2);
  } finally {
    az.restore();
  }
});

Deno.test("listOrphaned surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: throttled"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "listOrphaned", {}, context),
      Error,
      "throttled",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("create builds the command, then re-reads and writes the disk", async () => {
  const az = fakeAz(createThenShow(arm("data1", { diskSizeGb: 64 })));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "create", {
      name: "data1",
      location: "eastus2",
      sizeGb: 64,
      sku: "Premium_LRS",
      zone: "2",
      osType: "Linux",
      tags: { env: "lab" },
    }, context);
    assertEquals(az.calls[0].slice(0, 2), ["disk", "show"]);
    assertEquals(az.calls[1], [
      "disk",
      "create",
      "--name",
      "data1",
      "--resource-group",
      "rg-global",
      "--location",
      "eastus2",
      "--size-gb",
      "64",
      "--sku",
      "Premium_LRS",
      "--zone",
      "2",
      "--os-type",
      "Linux",
      "--tags",
      "env=lab",
      "--output",
      "json",
      "--subscription",
      "sub-1",
    ]);
    assertEquals(az.calls[2].slice(0, 2), ["disk", "show"]);
    assertEquals(writes[0].data.diskSizeGb, 64);
  } finally {
    az.restore();
  }
});

Deno.test("create defaults the SKU and rejects bad input or az failure", async () => {
  let made = false;
  const az = fakeAz(routes([
    [/create.*--name bad/, fail("ERROR: QuotaExceeded")],
    [/show.*--name bad/, fail(NOT_FOUND)],
    ["disk create", () => {
      made = true;
      return ok({});
    }],
    ["disk show", () => (made ? ok(arm("d")) : fail(NOT_FOUND))],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await run(
      model,
      "create",
      { name: "d", location: "x", sizeGb: 8 },
      context,
    );
    const a = az.calls.find((c) => c[1] === "create")!;
    assertEquals(a[a.indexOf("--sku") + 1], "StandardSSD_LRS");
    assertEquals(a.includes("--zone"), false);
    await assertRejects(() =>
      run(model, "create", { name: "d", location: "x", sizeGb: "8" }, context)
    );
    await assertRejects(
      () =>
        run(
          model,
          "create",
          { name: "bad", location: "x", sizeGb: 8 },
          context,
        ),
      Error,
      "QuotaExceeded",
    );
    assertEquals(writes.length, 1);
  } finally {
    az.restore();
  }
});

Deno.test("delete reads, sends az disk delete --yes, and records the deletion", async () => {
  const az = fakeAz(() => ok(arm("old")));
  try {
    const { context, writes, logs } = fakeContext(G);
    const res = await run(model, "delete", { name: "old" }, context);
    assertEquals(az.calls[0].slice(0, 2), ["disk", "show"]);
    assertEquals(az.calls[1].slice(0, 7), [
      "disk",
      "delete",
      "--name",
      "old",
      "--resource-group",
      "rg-global",
      "--yes",
    ]);
    assertEquals(res.dataHandles?.length, 1);
    assertEquals(writes[0].spec, "deletion");
    assertEquals(writes[0].data.outcome, "deleted");
    assertEquals(logs.some((l) => l.message.startsWith("Deleted")), true);
  } finally {
    az.restore();
  }
});

Deno.test("delete of an absent disk records alreadyAbsent and never logs Deleted", async () => {
  const az = fakeAz(() => fail(NOT_FOUND));
  try {
    const { context, writes, logs } = fakeContext(G);
    await run(model, "delete", { name: "gone" }, context);
    assertEquals(az.calls.length, 1, "only the read");
    assertEquals(writes[0].data.outcome, "alreadyAbsent");
    assertEquals(logs.some((l) => l.message.startsWith("Deleted")), false);
  } finally {
    az.restore();
  }
});

Deno.test("create over an existing disk: same sends nothing, differs needs confirm, read error throws", async () => {
  const existing = arm("data1", {
    location: "eastus2",
    diskSizeGb: 64,
    sku: { name: "StandardSSD_LRS" },
  }, "rg-global");
  const base = { name: "data1", location: "East US 2", sizeGb: 64 };
  const az = fakeAz(routes([
    ["disk show", ok(existing)],
    ["disk create", ok(existing)],
    ["disk update", ok(existing)],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await runRaw(model, "create", { ...base, dryRun: false }, context);
    assertEquals(az.calls.length, 1, "same: only the read");
    assertEquals(writes[0].spec, "disk");
    await assertRejects(
      () =>
        runRaw(
          model,
          "create",
          { ...base, sizeGb: 128, dryRun: false },
          context,
        ),
      Error,
      "confirm",
    );
    assertEquals(az.calls.filter((c) => c[1] === "create").length, 0);
    const dry = fakeContext(G);
    await runRaw(model, "create", { ...base, sizeGb: 128 }, dry.context);
    assertEquals(dry.writes[0].data.destructive, true);
    await runRaw(model, "create", {
      ...base,
      sizeGb: 128,
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(
      az.calls.filter((c) => c[1] === "create").length,
      0,
      "an existing disk is never re-created",
    );
    const upd = az.calls.filter((c) => c[1] === "update");
    assertEquals(upd.length, 1);
    assertEquals(upd[0][upd[0].indexOf("--size-gb") + 1], "128");
    assertEquals(upd[0].includes("--location"), false);
  } finally {
    az.restore();
  }
  const denied = fakeAz(() => fail("ERROR: (AuthorizationFailed) denied"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "create", base, context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(denied.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    denied.restore();
  }
});

Deno.test("delete surfaces an attached-disk failure", async () => {
  const az = fakeAz(() => fail("ERROR: Disk is attached to VM"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () => run(model, "delete", { name: "old" }, context),
      Error,
      "attached",
    );
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: create plans by default and creates only with dryRun false", async () => {
  await assertGate({
    model,
    method: "create",
    args: {
      name: "disk-a",
      resourceGroup: "rg",
      location: "eastus2",
      sizeGb: 64,
    },
    az: createThenShow(arm("disk-a", {}, "rg")),
  });
});

Deno.test("gate: delete needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "delete",
    args: { name: "disk-a", resourceGroup: "rg" },
    destructive: true,
  });
});

Deno.test("subscription-wide list keeps same-named disks in different groups apart", async () => {
  const az = fakeAz(() =>
    ok([arm("data1", {}, "rg-a"), arm("data1", {}, "RG-B")])
  );
  try {
    const { context, writes } = fakeContext({ subscriptionId: "sub-1" });
    await run(model, "list", {}, context);
    assertEquals(writes.map((w) => w.name), ["rg-a--data1", "rg-b--data1"]);
  } finally {
    az.restore();
  }
});

Deno.test("create dry runs of a same-named disk in two resource groups keep separate plans", async () => {
  const az = fakeAz(() => fail(NOT_FOUND));
  try {
    const { context, writes } = fakeContext(G);
    for (const resourceGroup of ["rg-one", "rg-two"]) {
      await runRaw(model, "create", {
        name: "data1",
        resourceGroup,
        location: "eastus2",
        sizeGb: 64,
      }, context);
    }
    assertEquals(
      az.calls.every((c) => c[1] === "show"),
      true,
      "dry runs only read",
    );
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["plannedChange", "create-rg-one-data1"],
      ["plannedChange", "create-rg-two-data1"],
    ]);
    assertEquals(writes[0].data.target, "rg-one/data1");
  } finally {
    az.restore();
  }
});

/** Realistic `az disk show` output: server defaults and undeclared tags. */
function liveDisk(over: Record<string, unknown> = {}) {
  return {
    burstingEnabled: null,
    creationData: { createOption: "Empty" },
    diskIOPSReadWrite: 500,
    diskMBpsReadWrite: 60,
    diskSizeBytes: 68719476736,
    diskSizeGb: 64,
    diskState: "Unattached",
    encryption: { type: "EncryptionAtRestWithPlatformKey" },
    id:
      "/subscriptions/sub-1/resourceGroups/rg-global/providers/Microsoft.Compute/disks/data1",
    location: "eastus2",
    name: "data1",
    networkAccessPolicy: "AllowAll",
    provisioningState: "Succeeded",
    publicNetworkAccess: "Enabled",
    resourceGroup: "rg-global",
    sku: { name: "StandardSSD_LRS", tier: "Standard" },
    tags: { env: "test", backup: "daily" },
    timeCreated: "2026-01-01T00:00:00.0000000+00:00",
    type: "Microsoft.Compute/disks",
    uniqueId: "00000000-0000-0000-0000-000000000000",
    ...over,
  };
}

Deno.test("create over a realistic existing disk: declared tags only, tag diff updates with --set, shrink and location refused", async () => {
  const base = { name: "data1", location: "East US 2", sizeGb: 64 };
  const az = fakeAz(routes([
    ["disk show", ok(liveDisk())],
    ["disk update", ok(liveDisk())],
  ]));
  try {
    for (const extra of [{}, { tags: { env: "test" } }]) {
      const { context } = fakeContext(G);
      await run(model, "create", { ...base, ...extra }, context);
    }
    assertEquals(
      az.calls.every((c) => c[1] === "show"),
      true,
      "same: reads only",
    );

    const dry = fakeContext(G);
    await runRaw(
      model,
      "create",
      { ...base, tags: { env: "prod" } },
      dry.context,
    );
    const plan = dry.writes[0].data as { calls: Array<{ args: string[] }> };
    assertEquals(plan.calls[0].args.slice(0, 2), ["disk", "update"]);
    assertEquals(
      plan.calls[0].args[plan.calls[0].args.indexOf("--set") + 1],
      "tags.env=prod",
    );
    assertEquals(plan.calls[0].args.includes("--size-gb"), false);

    for (const bad of [{ sizeGb: 32 }, { location: "westus" }]) {
      const d = fakeContext(G);
      await runRaw(model, "create", { ...base, ...bad }, d.context);
      const p = d.writes[0].data as { calls: unknown[]; note: string };
      assertEquals(p.calls.length, 0);
      assertEquals(p.note.startsWith("Refused"), true);
      await assertRejects(() =>
        run(model, "create", { ...base, ...bad }, fakeContext(G).context)
      );
    }
    assertEquals(az.calls.filter((c) => c[1] !== "show").length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("create: a bare re-run against a Premium disk converges; StandardSSD_LRS applies only to a new disk", async () => {
  const base = { name: "data1", location: "East US 2", sizeGb: 64 };
  const az = fakeAz(routes([
    [
      "disk show",
      ok(liveDisk({ sku: { name: "Premium_LRS", tier: "Premium" } })),
    ],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "create", base, context);
    assertEquals(az.calls.map((c) => c[1]), ["show"], "no downgrade planned");
    assertEquals(writes[0].spec, "disk");
    const dry = fakeContext(G);
    await runRaw(
      model,
      "create",
      { ...base, sku: "StandardSSD_LRS" },
      dry.context,
    );
    const plan = dry.writes[0].data as { calls: Array<{ args: string[] }> };
    assertEquals(plan.calls[0].args.slice(0, 2), ["disk", "update"]);
    assertEquals(
      plan.calls[0].args[plan.calls[0].args.indexOf("--sku") + 1],
      "StandardSSD_LRS",
    );
  } finally {
    az.restore();
  }
  let created = false;
  const az2 = fakeAz((a) => {
    if (a[1] === "create") {
      created = true;
      return ok(liveDisk());
    }
    return created
      ? ok(liveDisk())
      : fail("ERROR: (ResourceNotFound) The Resource was not found.");
  });
  try {
    await run(model, "create", base, fakeContext(G).context);
    const c = az2.calls.find((a) => a[1] === "create")!;
    assertEquals(c[c.indexOf("--sku") + 1], "StandardSSD_LRS");
  } finally {
    az2.restore();
  }
});
