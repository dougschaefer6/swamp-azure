import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./key_vault.ts";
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

const G = { subscriptionId: "sub-1", resourceGroup: "rg-global" };

/** A schema-valid raw Key Vault record (placeholder values). */
const kv = (name: string, extra: Record<string, unknown> = {}) => ({
  id:
    `/subscriptions/sub-1/resourceGroups/rg-global/providers/Microsoft.KeyVault/vaults/${name}`,
  name,
  location: "eastus2",
  resourceGroup: "rg-global",
  ...extra,
});

Deno.test("key_vault exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "create",
    "delete",
    "get",
    "list",
    "sync",
  ]);
});

Deno.test("list writes each vault in the resource group", async () => {
  const az = fakeAz(() => ok([kv("KV-Acme")]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], [
      "keyvault",
      "list",
      "--resource-group",
      "rg-global",
      "--output",
      "json",
      "--subscription",
      "sub-1",
    ]);
    assertEquals(writes, [{
      spec: "keyVault",
      name: "kv-acme",
      data: kv("KV-Acme"),
    }]);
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
  Deno.test(`${method} shows a vault and writes it`, async () => {
    const az = fakeAz(() =>
      ok(kv("kv1", { properties: { vaultUri: "https://kv1.example.com/" } }))
    );
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { name: "kv1", resourceGroup: "rg-m" }, context);
      assertEquals(az.calls[0], [
        "keyvault",
        "show",
        "--name",
        "kv1",
        "--resource-group",
        "rg-m",
        "--output",
        "json",
        "--subscription",
        "sub-1",
      ]);
      assertEquals(writes[0].spec, "keyVault");
      assertEquals(writes[0].name, "kv1");
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} needs a resource group and fails on az error`, async () => {
    const az = fakeAz(() => fail("ERROR: VaultNotFound"));
    try {
      const { context: noRg } = fakeContext({ subscriptionId: "sub-1" });
      await assertRejects(
        () => run(model, method, { name: "kv" }, noRg),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      const { context, writes } = fakeContext(G);
      await assertRejects(
        () => run(model, method, { name: "kv" }, context),
        Error,
        "VaultNotFound",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

const NOT_FOUND = "ERROR: (ResourceNotFound) The Resource was not found.";

/** `keyvault show` is not found until `keyvault create` runs. */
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

Deno.test("create builds every optional flag, then re-reads the vault", async () => {
  const az = fakeAz(createThenShow(kv("kv-new")));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "create", {
      name: "kv-new",
      location: "eastus2",
      sku: "premium",
      enableRbac: false,
      enablePurgeProtection: true,
      retentionDays: 30,
      tags: { owner: "acme" },
    }, context);
    assertEquals(az.calls[0].slice(0, 2), ["keyvault", "show"]);
    assertEquals(az.calls[1], [
      "keyvault",
      "create",
      "--name",
      "kv-new",
      "--resource-group",
      "rg-global",
      "--location",
      "eastus2",
      "--sku",
      "premium",
      "--enable-rbac-authorization",
      "false",
      "--enable-purge-protection",
      "true",
      "--retention-days",
      "30",
      "--tags",
      "owner=acme",
      "--output",
      "json",
      "--subscription",
      "sub-1",
    ]);
    assertEquals(az.calls[2].slice(0, 2), ["keyvault", "show"]);
    assertEquals(writes[0].name, "kv-new");
  } finally {
    az.restore();
  }
});

Deno.test("create defaults to standard and omits unset flags", async () => {
  const az = fakeAz(createThenShow(kv("kv")));
  try {
    const { context } = fakeContext(G);
    await run(model, "create", { name: "kv", location: "eastus2" }, context);
    const a = az.calls[1];
    assertEquals(a[a.indexOf("--sku") + 1], "standard");
    assertEquals(a.includes("--enable-rbac-authorization"), false);
    assertEquals(a.includes("--enable-purge-protection"), false);
    assertEquals(a.includes("--retention-days"), false);
  } finally {
    az.restore();
  }
});

Deno.test("create rejects a bad SKU and stops when az create fails", async () => {
  const az = fakeAz(() => fail("ERROR: VaultAlreadyExists"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(() =>
      run(model, "create", { name: "kv", location: "x", sku: "gold" }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "create", { name: "kv", location: "x" }, context),
      Error,
      "VaultAlreadyExists",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("delete issues keyvault delete and records the deletion", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes } = fakeContext(G);
    const res = await run(model, "delete", { name: "kv-old" }, context);
    assertEquals(az.calls[0].slice(0, 6), [
      "keyvault",
      "delete",
      "--name",
      "kv-old",
      "--resource-group",
      "rg-global",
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
  const az = fakeAz(() => fail("ERROR: unrecognized arguments"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () => run(model, "delete", { name: "kv-old" }, context),
      Error,
      "unrecognized arguments",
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
    args: { name: "kv-acme", resourceGroup: "rg", location: "eastus2" },
    az: createThenShow(kv("kv-acme")),
  });
});

Deno.test("gate: delete needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "delete",
    args: { name: "kv-acme", resourceGroup: "rg" },
    destructive: true,
  });
});

Deno.test("delete is idempotent: a missing target is recorded as alreadyAbsent, a missing resource group is not", async () => {
  const gone = fakeAz(() =>
    fail("ERROR: (ResourceNotFound) The resource was not found.")
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "delete", {
      ...{ name: "kv-gone", resourceGroup: "rg" },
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
          ...{ name: "kv-gone", resourceGroup: "rg" },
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

Deno.test("create with purge protection needs confirm live and plans as destructive", async () => {
  const az = fakeAz(createThenShow(kv("kv-new")));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        runRaw(model, "create", {
          name: "kv-new",
          location: "eastus2",
          enablePurgeProtection: true,
          dryRun: false,
        }, context),
      Error,
      "irreversible",
    );
    assertEquals(
      az.calls.map((c) => c[1]),
      ["show"],
      "refused after the read, before any write",
    );

    await runRaw(model, "create", {
      name: "kv-new",
      location: "eastus2",
      enablePurgeProtection: true,
    }, context);
    assertEquals(
      az.calls.every((c) => c[1] === "show"),
      true,
      "dry run reads only",
    );
    assertEquals(writes[0].spec, "plannedChange");
    assertEquals(writes[0].data.destructive, true);

    // Without purge protection a live create needs no confirm.
    await runRaw(model, "create", {
      name: "kv-new",
      location: "eastus2",
      dryRun: false,
    }, context);
    assertEquals(
      az.calls.filter((c) => c[1] === "create").length,
      1,
      "the create was sent",
    );
  } finally {
    az.restore();
  }
});

Deno.test("create no longer accepts enableSoftDelete as a flag source", () => {
  const parsed = model.methods.create.arguments.parse({
    name: "kv",
    location: "eastus2",
    enableSoftDelete: false,
  }) as Record<string, unknown>;
  assertEquals("enableSoftDelete" in parsed, false);
});

Deno.test("create over an existing vault: same sends nothing, differs needs confirm", async () => {
  const existing = kv("kv-x", {
    location: "eastus2",
    properties: {
      sku: { name: "standard" },
      enableRbacAuthorization: true,
      softDeleteRetentionInDays: 90,
    },
  });
  const az = fakeAz(routes([
    ["keyvault show", ok(existing)],
    ["keyvault create", ok(existing)],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    const base = { name: "kv-x", location: "eastus2", enableRbac: true };
    await runRaw(model, "create", { ...base, dryRun: false }, context);
    assertEquals(az.calls.length, 1, "same: only the read");
    assertEquals(writes[0].spec, "keyVault");
    await assertRejects(
      () =>
        runRaw(model, "create", {
          ...base,
          enableRbac: false,
          dryRun: false,
        }, context),
      Error,
      "confirm",
    );
    assertEquals(az.calls.filter((c) => c[1] === "create").length, 0);
  } finally {
    az.restore();
  }
  const denied = fakeAz(() => fail("ERROR: (AuthorizationFailed) denied"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        runRaw(model, "create", {
          name: "kv-x",
          location: "eastus2",
          dryRun: false,
        }, context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(denied.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    denied.restore();
  }
});

/** Realistic `az keyvault show` output: server defaults, undeclared tags. */
function liveVault(props: Record<string, unknown> = {}, tags = {
  env: "prod",
  owner: "sec",
}) {
  return {
    id:
      "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-kv/providers/Microsoft.KeyVault/vaults/kv-live",
    location: "eastus2",
    name: "kv-live",
    properties: {
      accessPolicies: [{ objectId: "00000000-0000-0000-0000-000000000001" }],
      enablePurgeProtection: null,
      enableRbacAuthorization: false,
      enableSoftDelete: true,
      networkAcls: { defaultAction: "Deny", ipRules: [] },
      provisioningState: "Succeeded",
      sku: { family: "A", name: "standard" },
      softDeleteRetentionInDays: 90,
      tenantId: "00000000-0000-0000-0000-000000000002",
      vaultUri: "https://kv-live.vault.azure.net/",
      ...props,
    },
    resourceGroup: "rg-kv",
    systemData: { createdAt: "2026-01-01T00:00:00Z" },
    tags,
    type: "Microsoft.KeyVault/vaults",
  };
}

const LIVE_KV = {
  name: "kv-live",
  location: "East US 2",
  resourceGroup: "rg-kv",
};

Deno.test("create over a realistic matching vault converges without confirm, even with purge protection", async () => {
  for (
    const [props, extra] of [
      [{}, {}],
      [{}, { tags: { env: "prod" } }],
      [{ enablePurgeProtection: true }, { enablePurgeProtection: true }],
    ] as Array<[Record<string, unknown>, Record<string, unknown>]>
  ) {
    const az = fakeAz(() => ok(liveVault(props)));
    try {
      const { context, writes } = fakeContext(G);
      await runRaw(
        model,
        "create",
        { ...LIVE_KV, ...extra, dryRun: false },
        context,
      );
      assertEquals(az.calls.length, 1, "only the read, no confirm needed");
      assertEquals(writes[0].spec, "keyVault");
    } finally {
      az.restore();
    }
  }
});

Deno.test("create over a realistic vault: purge protection, RBAC and tags go through keyvault update, never a create", async () => {
  const az = fakeAz(() => ok(liveVault()));
  try {
    const want = {
      ...LIVE_KV,
      enablePurgeProtection: true,
      enableRbac: true,
      tags: { env: "staging" },
    };
    const dry = fakeContext(G);
    await runRaw(model, "create", want, dry.context);
    const plan = dry.writes[0].data as {
      destructive: boolean;
      calls: Array<{ args: string[] }>;
    };
    assertEquals(plan.destructive, true);
    const upd = plan.calls[0].args;
    assertEquals(upd.slice(0, 2), ["keyvault", "update"]);
    assertEquals(upd[upd.indexOf("--enable-purge-protection") + 1], "true");
    assertEquals(upd[upd.indexOf("--enable-rbac-authorization") + 1], "true");
    assertEquals(upd[upd.indexOf("--set") + 1], "tags.env=staging");
    assertEquals(upd.includes("--location"), false);
    await assertRejects(
      () =>
        runRaw(
          model,
          "create",
          { ...want, dryRun: false },
          fakeContext(G).context,
        ),
      Error,
      "confirm",
    );
    await runRaw(
      model,
      "create",
      { ...want, dryRun: false, confirm: true },
      fakeContext(G).context,
    );
    const verbs = az.calls.map((c) => c[1]);
    assertEquals(
      verbs.includes("create"),
      false,
      "access policies and ACLs are never reset",
    );
    assertEquals(verbs.filter((v) => v === "update").length, 1);
  } finally {
    az.restore();
  }
});

Deno.test("create over a realistic vault with a different retention or location is refused", async () => {
  const az = fakeAz(() => ok(liveVault()));
  try {
    for (const bad of [{ retentionDays: 30 }, { location: "westus" }]) {
      const dry = fakeContext(G);
      await runRaw(model, "create", { ...LIVE_KV, ...bad }, dry.context);
      const plan = dry.writes[0].data as { calls: unknown[]; note: string };
      assertEquals(plan.calls.length, 0);
      assertEquals(plan.note.startsWith("Refused"), true);
      assertEquals(plan.note.includes("access policies"), true);
      await assertRejects(() =>
        runRaw(model, "create", {
          ...LIVE_KV,
          ...bad,
          dryRun: false,
          confirm: true,
        }, fakeContext(G).context)
      );
    }
    assertEquals(az.calls.every((c) => c[1] === "show"), true);
  } finally {
    az.restore();
  }
});

Deno.test("create: a bare re-run against a premium vault converges; standard applies only to a new vault", async () => {
  const az = fakeAz(() =>
    ok(liveVault({ sku: { family: "A", name: "premium" } }))
  );
  try {
    const { context, writes } = fakeContext(G);
    await runRaw(model, "create", { ...LIVE_KV, dryRun: false }, context);
    assertEquals(az.calls.length, 1, "only the read: no downgrade planned");
    assertEquals(writes[0].spec, "keyVault");
    const dry = fakeContext(G);
    await runRaw(model, "create", { ...LIVE_KV, sku: "standard" }, dry.context);
    const plan = dry.writes[0].data as { calls: Array<{ args: string[] }> };
    assertEquals(plan.calls[0].args.slice(0, 2), ["keyvault", "update"]);
    assert(plan.calls[0].args.includes("properties.sku.name=standard"));
  } finally {
    az.restore();
  }
});
