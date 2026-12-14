import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./recovery_services_vault.ts";
import {
  type AzReply,
  fail,
  fakeAz,
  fakeContext,
  flag,
  methodNames,
  ok,
  routes,
  run as runRaw,
  SUB,
} from "./_test_fakes_b.ts";
import { assertGate } from "./_test_gates.ts";

/**
 * The tests below exercise the live path, so they run with dryRun false (and
 * confirm true, which schemas without a confirm flag simply strip). The
 * dry-run default itself is covered by the assertGate tests at the end.
 */
const run: typeof runRaw = (m, method, args, ctx) =>
  runRaw(m, method, { dryRun: false, confirm: true, ...args }, ctx);

const SUFFIX = ["--output", "json", "--subscription", SUB];
const VAULT = {
  id: "rsv-id",
  name: "rsv-a",
  location: "eastus2",
  resourceGroup: "rg",
};
const STORAGE = [{
  properties: {
    storageModelType: "GeoRedundant",
    storageType: "GeoRedundant",
    storageTypeState: "Locked",
    crossRegionRestoreFlag: false,
  },
}];
const VM_ID =
  "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-vm/providers/Microsoft.Compute/virtualMachines/vm-a";

Deno.test("recovery_services_vault exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "create",
    "enableProtection",
    "get",
    "list",
    "listBackupItems",
    "listPolicies",
    "setBackupProperties",
    "sync",
  ]);
});

Deno.test("list writes each vault, scoped to a resource group when set", async () => {
  const az = fakeAz(() =>
    ok([{ ...VAULT, name: "RSV-A" }, {
      ...VAULT,
      id: "rsv-b-id",
      name: "rsv-b",
    }])
  );
  try {
    const { context, writes } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg",
    });
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], [
      "backup",
      "vault",
      "list",
      "--resource-group",
      "rg",
      ...SUFFIX,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [["vault", "rg--rsv-a"], [
      "vault",
      "rg--rsv-b",
    ]]);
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
    assertEquals(az.calls[0], ["backup", "vault", "list", ...SUFFIX]);
  } finally {
    az.restore();
  }
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows the vault and merges backup storage properties`, async () => {
    const az = fakeAz(routes([
      ["backup-properties show", ok(STORAGE)],
      ["vault show", ok(VAULT)],
    ]));
    try {
      const { context, writes } = fakeContext();
      await run(model, method, { name: "RSV-A", resourceGroup: "rg" }, context);
      assertEquals(az.calls[0], [
        "backup",
        "vault",
        "show",
        "--name",
        "RSV-A",
        "--resource-group",
        "rg",
        ...SUFFIX,
      ]);
      assertEquals(az.calls[1].slice(0, 4), [
        "backup",
        "vault",
        "backup-properties",
        "show",
      ]);
      assertEquals([writes[0].spec, writes[0].name], ["vault", "rg--rsv-a"]);
      assertEquals(writes[0].data.id, "rsv-id");
      assertEquals(writes[0].data.storageModelType, "GeoRedundant");
      assertEquals(writes[0].data.storageTypeState, "Locked");
      assertEquals(writes[0].data.crossRegionRestoreFlag, false);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} still writes the vault when the storage lookup fails`, async () => {
    const az = fakeAz(routes([
      ["backup-properties show", fail("ERROR: transient")],
      ["vault show", ok(VAULT)],
    ]));
    try {
      const { context, writes, logs } = fakeContext();
      await run(model, method, { name: "rsv-a", resourceGroup: "rg" }, context);
      assertEquals(writes[0].data, VAULT);
      assertEquals(
        logs.some((l) => l.message.includes("Could not read backup storage")),
        true,
      );
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires a resource group and surfaces show failures`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const { context, writes } = fakeContext();
      await assertRejects(
        () => run(model, method, { name: "rsv" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      await assertRejects(
        () => run(model, method, { name: "rsv", resourceGroup: "rg" }, context),
        Error,
        "ResourceNotFound",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

Deno.test("listBackupItems with a vault name lists only that vault's items", async () => {
  const az = fakeAz(() =>
    ok([{ id: "i1", name: "VM;iaasvmcontainerv2;rg;vm-a" }])
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "listBackupItems", {
      vaultName: "rsv-a",
      resourceGroup: "rg",
    }, context);
    assertEquals(az.calls, [[
      "backup",
      "item",
      "list",
      "--vault-name",
      "rsv-a",
      "--resource-group",
      "rg",
      ...SUFFIX,
    ]]);
    assertEquals(writes[0].spec, "backupItem");
    assertEquals(writes[0].name, "rg--rsv-a--vm;iaasvmcontainerv2;rg;vm-a");
    assertEquals(writes[0].data.vaultName, "rsv-a");
  } finally {
    az.restore();
  }
});

Deno.test("listBackupItems without a vault name sweeps every vault in the subscription", async () => {
  const az = fakeAz(routes([
    [
      "backup vault list",
      ok([{ name: "rsv-a", resourceGroup: "rg-1" }, {
        name: "rsv-b",
        resourceGroup: "rg-2",
      }]),
    ],
    [/item list --vault-name rsv-a/, ok([{ id: "i1", name: "item-1" }])],
    [/item list --vault-name rsv-b/, ok([{ id: "i2", name: "item-2" }])],
  ]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "listBackupItems", {}, context);
    assertEquals(az.calls[0], ["backup", "vault", "list", ...SUFFIX]);
    assertEquals(flag(az.calls[1], "--resource-group"), "rg-1");
    assertEquals(flag(az.calls[2], "--resource-group"), "rg-2");
    assertEquals(writes.map((w) => w.name), [
      "rg-1--rsv-a--item-1",
      "rg-2--rsv-b--item-2",
    ]);
    assertEquals(writes[1].data.vaultName, "rsv-b");
  } finally {
    az.restore();
  }
});

Deno.test("listBackupItems requires a resource group with a vault name, and surfaces failures", async () => {
  const az = fakeAz(() => fail("ERROR: VaultNotFound"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "listBackupItems", { vaultName: "rsv" }, context),
      Error,
      "resourceGroup is required",
    );
    await assertRejects(
      () => run(model, "listBackupItems", {}, context),
      Error,
      "VaultNotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("listPolicies writes vault--policy instances", async () => {
  const az = fakeAz(() =>
    ok([{ id: "p1", name: "DefaultPolicy" }, {
      id: "p2",
      name: "EnhancedPolicy",
    }])
  );
  try {
    const { context, writes } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg",
    });
    await run(model, "listPolicies", { vaultName: "rsv-a" }, context);
    assertEquals(az.calls[0], [
      "backup",
      "policy",
      "list",
      "--vault-name",
      "rsv-a",
      "--resource-group",
      "rg",
      ...SUFFIX,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["backupPolicy", "rg--rsv-a--defaultpolicy"],
      ["backupPolicy", "rg--rsv-a--enhancedpolicy"],
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("listPolicies requires vaultName and surfaces failures", async () => {
  const az = fakeAz(() => fail("ERROR: VaultNotFound"));
  try {
    const { context } = fakeContext();
    await assertRejects(() =>
      run(model, "listPolicies", { resourceGroup: "rg" }, context)
    );
    await assertRejects(
      () =>
        run(
          model,
          "listPolicies",
          { vaultName: "v", resourceGroup: "rg" },
          context,
        ),
      Error,
      "VaultNotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("create builds the vault argv with optional flags, then reads it back", async () => {
  const az = fakeAz(routes([
    ["vault create", ok({})],
    ["backup-properties show", ok(STORAGE)],
    ["vault show", ok(VAULT)],
  ]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "create", {
      name: "rsv-a",
      resourceGroup: "rg",
      location: "centralus",
      tags: { env: "test" },
      immutabilityState: "Unlocked",
      publicNetworkAccess: "Disable",
    }, context);
    const c = az.calls[0];
    assertEquals(c.slice(0, 3), ["backup", "vault", "create"]);
    assertEquals(flag(c, "--location"), "centralus");
    assertEquals(flag(c, "--tags"), "env=test");
    assertEquals(flag(c, "--immutability-state"), "Unlocked");
    assertEquals(flag(c, "--public-network-access"), "Disable");
    assertEquals(flag(c, "--subscription"), SUB);
    assertEquals([writes[0].spec, writes[0].name], ["vault", "rg--rsv-a"]);
    assertEquals(writes[0].data.storageType, "GeoRedundant");
  } finally {
    az.restore();
  }
});

Deno.test("create converges on an existing vault", async () => {
  const az = fakeAz(routes([
    ["vault create", fail("ERROR: Vault already exists")],
    ["backup-properties show", ok(STORAGE)],
    ["vault show", ok(VAULT)],
  ]));
  try {
    const { context, writes, logs } = fakeContext();
    await run(model, "create", {
      name: "rsv-a",
      resourceGroup: "rg",
      location: "centralus",
    }, context);
    assertEquals(az.calls[0].includes("--tags"), false);
    assertEquals(writes.length, 1);
    assertEquals(logs.some((l) => l.message.includes("already exists")), true);
  } finally {
    az.restore();
  }
});

Deno.test("create rethrows other failures and rejects a bad immutability state", async () => {
  const az = fakeAz(() => fail("ERROR: InvalidLocation"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(() =>
      run(model, "create", {
        name: "v",
        resourceGroup: "rg",
        location: "x",
        immutabilityState: "Frozen",
      }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        run(
          model,
          "create",
          { name: "v", resourceGroup: "rg", location: "x" },
          context,
        ),
      Error,
      "InvalidLocation",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("setBackupProperties refuses a call with nothing to set", async () => {
  const az = fakeAz(() => ok({}));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () =>
        run(model, "setBackupProperties", {
          name: "rsv-a",
          resourceGroup: "rg",
        }, context),
      Error,
      "at least one property",
    );
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("setBackupProperties splits redundancy and soft delete into separate calls", async () => {
  const az = fakeAz(routes([
    ["backup-properties set", ok({})],
    ["backup-properties show", ok(STORAGE)],
    ["vault show", ok(VAULT)],
  ]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "setBackupProperties", {
      name: "rsv-a",
      resourceGroup: "rg",
      backupStorageRedundancy: "GeoRedundant",
      crossRegionRestore: true,
      softDeleteState: "Enable",
      softDeleteRetentionDays: 14,
    }, context);
    const [storage, soft] = az.calls.filter((c) => c.includes("set"));
    assertEquals(storage.slice(0, 8), [
      "backup",
      "vault",
      "backup-properties",
      "set",
      "--name",
      "rsv-a",
      "--resource-group",
      "rg",
    ]);
    assertEquals(flag(storage, "--backup-storage-redundancy"), "GeoRedundant");
    assertEquals(flag(storage, "--cross-region-restore-flag"), "True");
    assertEquals(storage.includes("--soft-delete-feature-state"), false);
    assertEquals(flag(soft, "--soft-delete-feature-state"), "Enable");
    assertEquals(flag(soft, "--soft-delete-duration"), "14");
    assertEquals(soft.includes("--backup-storage-redundancy"), false);
    assertEquals([writes[0].spec, writes[0].name], ["vault", "rg--rsv-a"]);
  } finally {
    az.restore();
  }
});

Deno.test("setBackupProperties sends only the storage call and maps false to False", async () => {
  const az = fakeAz(routes([
    ["backup-properties set", ok({})],
    ["backup-properties show", ok(STORAGE)],
    ["vault show", ok(VAULT)],
  ]));
  try {
    const { context } = fakeContext();
    await run(model, "setBackupProperties", {
      name: "rsv-a",
      resourceGroup: "rg",
      crossRegionRestore: false,
    }, context);
    const sets = az.calls.filter((c) => c.includes("set"));
    assertEquals(sets.length, 1);
    assertEquals(flag(sets[0], "--cross-region-restore-flag"), "False");
  } finally {
    az.restore();
  }
});

Deno.test("setBackupProperties tolerates soft delete owned by the Vault API", async () => {
  const az = fakeAz(routes([
    ["backup-properties set", fail("ERROR: BMSUserErrorSoftDeleteUseVaultApi")],
    ["backup-properties show", ok(STORAGE)],
    ["vault show", ok(VAULT)],
  ]));
  try {
    const { context, writes, logs } = fakeContext();
    await run(model, "setBackupProperties", {
      name: "rsv-a",
      resourceGroup: "rg",
      softDeleteState: "Enable",
    }, context);
    assertEquals(writes.length, 1);
    assertEquals(
      logs.some((l) => l.message.includes("managed by the Vault API")),
      true,
    );
  } finally {
    az.restore();
  }
});

Deno.test("setBackupProperties rethrows other soft-delete and storage failures", async () => {
  const az = fakeAz(() => fail("ERROR: BMSUserErrorStorageRedundancyLocked"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(model, "setBackupProperties", {
          name: "v",
          resourceGroup: "rg",
          softDeleteState: "Disable",
        }, context),
      Error,
      "StorageRedundancyLocked",
    );
    await assertRejects(
      () =>
        run(model, "setBackupProperties", {
          name: "v",
          resourceGroup: "rg",
          backupStorageRedundancy: "LocallyRedundant",
        }, context),
      Error,
      "StorageRedundancyLocked",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("enableProtection resolves names, passes ids through and writes a receipt", async () => {
  const az = fakeAz(routes([
    ["vm show --name vm-b", ok({ id: VM_ID.replace("vm-a", "vm-b") })],
    ["enable-for-vm", ok({})],
  ]));
  try {
    const { context, writes } = fakeContext();
    const res = await run(model, "enableProtection", {
      vaultName: "rsv-a",
      resourceGroup: "rg",
      vms: [VM_ID, "vm-b"],
      vmResourceGroup: "rg-vm",
      excludeAllDataDisks: true,
    }, context);
    const enables = az.calls.filter((c) => c.includes("enable-for-vm"));
    assertEquals(enables.length, 2);
    assertEquals(flag(enables[0], "--vm"), VM_ID);
    assertEquals(flag(enables[0], "--policy-name"), "DefaultPolicy");
    assertEquals(flag(enables[0], "--vault-name"), "rsv-a");
    assertEquals(flag(enables[0], "--exclude-all-data-disks"), "true");
    const show = az.calls.find((c) => c[0] === "vm")!;
    assertEquals(flag(show, "--resource-group"), "rg-vm");
    assertEquals(flag(enables[1], "--vm"), VM_ID.replace("vm-a", "vm-b"));
    assertEquals([writes[0].spec, writes[0].name], [
      "protectionResult",
      "rg--rsv-a--enrollment",
    ]);
    assertEquals(writes[0].data.enrolled, [VM_ID, "vm-b"]);
    assertEquals(writes[0].data.requested, 2);
    assertEquals(res.dataHandles?.length, 1);
  } finally {
    az.restore();
  }
});

Deno.test("enableProtection counts VMs already protected by this vault as success", async () => {
  const az = fakeAz(routes([
    ["vm show", ok({ id: VM_ID })],
    ["enable-for-vm", fail("ERROR: The item is already protected")],
    [
      "backup item list",
      ok([{ name: "item-1", properties: { virtualMachineId: VM_ID } }]),
    ],
  ]));
  try {
    const { context, writes } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg",
    });
    await run(
      model,
      "enableProtection",
      { vaultName: "rsv-a", vms: ["vm-a"] },
      context,
    );
    assertEquals(flag(az.calls[0], "--resource-group"), "rg");
    assertEquals(az.calls[1].includes("--exclude-all-data-disks"), false);
    assertEquals(writes[0].data.alreadyProtected, ["vm-a"]);
    assertEquals(writes[0].data.failed, []);
  } finally {
    az.restore();
  }
});

Deno.test("enableProtection keeps going after a failure, writes the receipt, then throws", async () => {
  const az = fakeAz(routes([
    ["vm show --name vm-missing", ok(null)],
    ["vm show --name vm-ok", ok({ id: VM_ID })],
    ["enable-for-vm", ok({})],
  ]));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(model, "enableProtection", {
          vaultName: "rsv-a",
          resourceGroup: "rg",
          vms: ["vm-missing", "vm-ok"],
        }, context),
      Error,
      "failed for 1 of 2 VMs: vm-missing",
    );
    assertEquals(writes.length, 1);
    const data = writes[0].data as {
      enrolled: string[];
      failed: Array<{ vm: string; error: string }>;
    };
    assertEquals(data.enrolled, ["vm-ok"]);
    assertEquals(data.failed[0].vm, "vm-missing");
  } finally {
    az.restore();
  }
});

Deno.test("enableProtection rejects an empty VM list before calling az", async () => {
  const az = fakeAz(() => ok({}));
  try {
    const { context } = fakeContext();
    await assertRejects(() =>
      run(model, "enableProtection", {
        vaultName: "v",
        resourceGroup: "rg",
        vms: [],
      }, context)
    );
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: create plans by default", async () => {
  await assertGate({
    model,
    method: "create",
    args: { name: "rsv-acme", resourceGroup: "rg", location: "eastus2" },
    az: (a) => a[2] === "show" ? ok({ ...VAULT, name: "rsv-acme" }) : ok([]),
  });
});

Deno.test("gate: create with immutabilityState Locked is irreversible and needs confirm", async () => {
  const plan = await assertGate({
    model,
    method: "create",
    args: {
      name: "rsv-acme",
      resourceGroup: "rg",
      location: "eastus2",
      immutabilityState: "Locked",
    },
    destructive: true,
    az: (a) => a[2] === "show" ? ok({ ...VAULT, name: "rsv-acme" }) : ok([]),
  });
  const argv = (plan.calls as Array<{ args: string[] }>)[0].args;
  assertEquals(argv[argv.indexOf("--immutability-state") + 1], "Locked");
});

Deno.test("create with immutabilityState Unlocked needs no confirm", async () => {
  const az = fakeAz((a) =>
    a[2] === "show" ? ok({ ...VAULT, name: "rsv-acme" }) : ok([])
  );
  try {
    const { context } = fakeContext();
    await runRaw(model, "create", {
      name: "rsv-acme",
      resourceGroup: "rg",
      location: "eastus2",
      immutabilityState: "Unlocked",
      dryRun: false,
    }, context);
    assertEquals(az.calls[0].slice(0, 3), ["backup", "vault", "create"]);
  } finally {
    az.restore();
  }
});

Deno.test("gate: setBackupProperties softDeleteState AlwaysOn is irreversible and needs confirm", async () => {
  await assertGate({
    model,
    method: "setBackupProperties",
    args: {
      name: "rsv-acme",
      resourceGroup: "rg",
      softDeleteState: "AlwaysOn",
    },
    destructive: true,
    az: (a) => a[2] === "show" ? ok({ ...VAULT, name: "rsv-acme" }) : ok([]),
  });
});

Deno.test("gate: setBackupProperties plans both separate invocations", async () => {
  const plan = await assertGate({
    model,
    method: "setBackupProperties",
    args: {
      name: "rsv-acme",
      resourceGroup: "rg",
      backupStorageRedundancy: "GeoRedundant",
      softDeleteState: "Enable",
    },
    minCalls: 2,
    az: (a) => a[2] === "show" ? ok({ ...VAULT, name: "rsv-acme" }) : ok([]),
  });
  const calls = plan.calls as Array<{ args: string[] }>;
  assertEquals(calls.length, 2);
  assertEquals(calls[0].args.includes("--backup-storage-redundancy"), true);
  assertEquals(calls[1].args.includes("--soft-delete-feature-state"), true);
});

Deno.test("gate: enableProtection resolves VMs but plans the enrollment", async () => {
  const vmId =
    "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm-a";
  const plan = await assertGate({
    model,
    method: "enableProtection",
    args: {
      vaultName: "rsv-acme",
      resourceGroup: "rg",
      policyName: "DefaultPolicy",
      vms: ["vm-a"],
    },
    az: (a) => a[0] === "vm" && a[1] === "show" ? ok({ id: vmId }) : ok({}),
  });
  const argv = (plan.calls as Array<{ args: string[] }>)[0].args;
  assertEquals(argv.slice(0, 3), ["backup", "protection", "enable-for-vm"]);
  assertEquals(argv[argv.indexOf("--vm") + 1], vmId);
});

Deno.test("gate: enableProtection dry run notes a VM it cannot resolve", async () => {
  const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
  try {
    const { context, writes } = fakeContext();
    await runRaw(model, "enableProtection", {
      vaultName: "rsv-acme",
      resourceGroup: "rg",
      policyName: "DefaultPolicy",
      vms: ["vm-missing"],
    }, context);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "plannedChange");
    assertEquals((writes[0].data.calls as unknown[]).length, 0);
    assertEquals(String(writes[0].data.note).includes("vm-missing"), true);
    assertEquals(az.calls.every((c) => c[1] === "show"), true);
  } finally {
    az.restore();
  }
});

Deno.test("enableProtection does not count a VM protected by another vault as success", async () => {
  const az = fakeAz(routes([
    ["vm show", ok({ id: VM_ID })],
    ["enable-for-vm", fail("ERROR: The item is already protected")],
    ["backup item list", ok([])],
  ]));
  try {
    const { context, writes, logs } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg",
    });
    await assertRejects(
      () =>
        run(
          model,
          "enableProtection",
          { vaultName: "rsv-a", vms: ["vm-a"] },
          context,
        ),
      Error,
      "failed for 1 of 1 VMs",
    );
    const data = writes[0].data as {
      alreadyProtected: string[];
      failed: Array<{ vm: string; error: string }>;
    };
    assertEquals(data.alreadyProtected, []);
    assertStringIncludes(data.failed[0].error, "not by vault rsv-a");
    const list = az.calls.find((c) => c.includes("item"))!;
    assertEquals(flag(list, "--vault-name"), "rsv-a");
    assert(logs.some((l) => l.message.startsWith("WARNING:")));
  } finally {
    az.restore();
  }
});

Deno.test("enableProtection: a generic 'already ... protect' message is not treated as already protected", async () => {
  const az = fakeAz(routes([
    ["vm show", ok({ id: VM_ID })],
    [
      "enable-for-vm",
      fail(
        "ERROR: Item is already registered; cannot protect it in this vault",
      ),
    ],
  ]));
  try {
    const { context, writes } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg",
    });
    await assertRejects(() =>
      run(
        model,
        "enableProtection",
        { vaultName: "rsv-a", vms: ["vm-a"] },
        context,
      )
    );
    assertEquals(
      (writes[0].data as { failed: unknown[] }).failed.length,
      1,
    );
    assertEquals(az.calls.some((c) => c.includes("item")), false);
  } finally {
    az.restore();
  }
});

Deno.test("setBackupProperties softDeleteState Disable needs confirm", async () => {
  const plan = await assertGate({
    model,
    method: "setBackupProperties",
    args: { name: "rsv-a", resourceGroup: "rg", softDeleteState: "Disable" },
    destructive: true,
    az: routes1([
      ["backup-properties set", ok({})],
      ["backup-properties show", ok(STORAGE)],
      ["vault show", ok(VAULT)],
    ]),
  });
  assertEquals(plan.target, "rg/rsv-a");
  assertStringIncludes(String(plan.note), "softDeleteState Disable");
});

Deno.test("setBackupProperties: a shorter soft-delete retention needs confirm, a longer one does not", async () => {
  const props = [
    ...STORAGE,
    { properties: { softDeleteRetentionPeriodInDays: 30 } },
  ];
  const handler = routes1([
    ["backup-properties set", ok({})],
    ["backup-properties show", ok(props)],
    ["vault show", ok(VAULT)],
  ]);
  const plan = await assertGate({
    model,
    method: "setBackupProperties",
    args: { name: "rsv-a", resourceGroup: "rg", softDeleteRetentionDays: 14 },
    destructive: true,
    refusalReads: true,
    az: handler,
  });
  assertStringIncludes(
    String(plan.note),
    "softDeleteRetentionDays 14 (currently 30)",
  );
  const az = fakeAz(handler);
  try {
    const { context, writes } = fakeContext();
    await runRaw(model, "setBackupProperties", {
      name: "rsv-a",
      resourceGroup: "rg",
      softDeleteRetentionDays: 60,
    }, context);
    assertEquals(writes[0].data.destructive, false);
  } finally {
    az.restore();
  }
});

Deno.test("setBackupProperties: a retention read that fails is rethrown before any write", async () => {
  const az = fakeAz(routes([
    ["backup-properties set", ok({})],
    [
      "backup-properties show",
      fail(
        "ERROR: (AuthorizationFailed) The client does not have authorization",
      ),
    ],
    ["vault show", ok(VAULT)],
  ]));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        runRaw(model, "setBackupProperties", {
          name: "rsv-a",
          resourceGroup: "rg",
          softDeleteRetentionDays: 14,
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(az.calls.filter((c) => c.includes("set")).length, 0);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("setBackupProperties: an unreadable retention counts as a reduction and needs confirm", async () => {
  const handler = routes1([
    ["backup-properties set", ok({})],
    ["backup-properties show", ok([{ properties: {} }])],
    ["vault show", ok(VAULT)],
  ]);
  const plan = await assertGate({
    model,
    method: "setBackupProperties",
    args: { name: "rsv-a", resourceGroup: "rg", softDeleteRetentionDays: 60 },
    destructive: true,
    refusalReads: true,
    az: handler,
  });
  assertStringIncludes(
    String(plan.note),
    "softDeleteRetentionDays 60 (current retention unreadable)",
  );
});

Deno.test("create with immutabilityState Disabled on a vault whose immutability is on needs confirm", async () => {
  const immutable = {
    ...VAULT,
    properties: {
      securitySettings: { immutabilitySettings: { state: "Unlocked" } },
    },
  };
  const plan = await assertGate({
    model,
    method: "create",
    args: {
      name: "rsv-a",
      resourceGroup: "rg",
      location: "eastus2",
      immutabilityState: "Disabled",
    },
    destructive: true,
    refusalReads: true,
    az: routes1([
      ["vault create", ok({})],
      ["backup-properties show", ok(STORAGE)],
      ["vault show", ok(immutable)],
    ]),
  });
  assertEquals(plan.target, "rg/rsv-a");
  assert(plan.current !== undefined);
  // A new vault (show 404s) or one already Disabled needs no confirm.
  for (
    const show of [
      fail("ERROR: (ResourceNotFound) vault not found"),
      ok({
        ...VAULT,
        properties: {
          securitySettings: { immutabilitySettings: { state: "Disabled" } },
        },
      }),
    ]
  ) {
    const az = fakeAz(routes([["vault show", show]]));
    try {
      const { context, writes } = fakeContext();
      await runRaw(model, "create", {
        name: "rsv-a",
        resourceGroup: "rg",
        location: "eastus2",
        immutabilityState: "Disabled",
      }, context);
      assertEquals(writes[0].data.destructive, false);
    } finally {
      az.restore();
    }
  }
});

Deno.test("vaults with the same name in two resource groups keep separate records", async () => {
  const az = fakeAz(() =>
    ok([{ ...VAULT, resourceGroup: "rg-a" }, {
      ...VAULT,
      resourceGroup: "rg-b",
    }])
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(writes.map((w) => w.name), ["rg-a--rsv-a", "rg-b--rsv-a"]);
  } finally {
    az.restore();
  }
});

/** routes() as a one-argument handler, for assertGate. */
function routes1(
  table: Parameters<typeof routes>[0],
): (args: string[]) => AzReply {
  const h = routes(table);
  return (args) => h(args, 0);
}
