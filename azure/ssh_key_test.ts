import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./ssh_key.ts";
import {
  type AzFake,
  type AzHandler,
  fail,
  fakeAz,
  fakeContext,
  flag,
  methodNames,
  ok,
  run as runRaw,
  SUB,
} from "./_test_fakes_b.ts";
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

const RG = { subscriptionId: SUB, resourceGroup: "rg-keys" };
const PUB = "ssh-ed25519 AAAAPLACEHOLDERKEY alice@example.com";

Deno.test("ssh_key exposes the expected methods", () => {
  assertEquals(methodNames(model), ["create", "delete", "get", "list", "sync"]);
});

Deno.test("list scopes to the resource group and writes each key", async () => {
  await withAz(
    () => ok([arm("Key-Alice"), arm("key-bob")]),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      const res = await run(model, "list", {}, context);
      assertEquals(az.calls[0], [
        "sshkey",
        "list",
        "--resource-group",
        "rg-keys",
        "--output",
        "json",
        "--subscription",
        SUB,
      ]);
      assertEquals(writes.map((w) => [w.spec, w.name]), [
        ["sshKey", "rg-test--key-alice"],
        ["sshKey", "rg-test--key-bob"],
      ]);
      assertEquals(res.dataHandles?.length, 2);
    },
  );
});

Deno.test("list is subscription-wide without a group; failure surfaces", async () => {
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
  Deno.test(`${method} shows one key and writes it`, async () => {
    await withAz(
      () => ok(arm("key-alice", { publicKey: PUB })),
      async (az) => {
        const { context, writes } = fakeContext(RG);
        await run(model, method, { name: "Key-Alice" }, context);
        assertEquals(az.calls[0].slice(0, 6), [
          "sshkey",
          "show",
          "--name",
          "Key-Alice",
          "--resource-group",
          "rg-keys",
        ]);
        assertEquals(writes[0].spec, "sshKey");
        assertEquals(writes[0].name, "rg-keys--key-alice");
        assertEquals(writes[0].data.publicKey, PUB);
      },
    );
  });

  Deno.test(`${method} requires a resource group and surfaces failures`, async () => {
    await withAz(() => ok({}), async (az) => {
      const { context } = fakeContext();
      await assertRejects(
        () => run(model, method, { name: "k" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
    });
    await withAz(() => fail("ERROR: ResourceNotFound"), async () => {
      const { context } = fakeContext(RG);
      await assertRejects(
        () => run(model, method, { name: "k" }, context),
        Error,
        "ResourceNotFound",
      );
    });
  });
}

const NOT_FOUND = "ERROR: (ResourceNotFound) The Resource was not found.";

/** `sshkey show` is not found until `sshkey create` runs, then returns record. */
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

Deno.test("create passes the public key and tags, then re-reads the key", async () => {
  await withAz(
    createThenShow(arm("key-new", { id: "id-1" })),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "create", {
        name: "key-new",
        location: "eastus2",
        publicKey: PUB,
        tags: { owner: "alice" },
      }, context);
      assertEquals(az.calls[0].slice(0, 2), ["sshkey", "show"]);
      const c = az.calls[1];
      assertEquals(c.slice(0, 2), ["sshkey", "create"]);
      assertEquals(flag(c, "--public-key"), PUB);
      assertEquals(flag(c, "--location"), "eastus2");
      assertEquals(flag(c, "--tags"), "owner=alice");
      assertEquals(flag(c, "--subscription"), SUB);
      assertEquals(az.calls[2].slice(0, 2), ["sshkey", "show"]);
      assertEquals(writes[0].name, "rg-keys--key-new");
      assertEquals(writes[0].data.id, "id-1");
    },
  );
});

Deno.test("create rejects a missing public key and stops when az create fails", async () => {
  await withAz(() => ok({}), async (az) => {
    const { context } = fakeContext(RG);
    await assertRejects(() =>
      run(model, "create", { name: "k", location: "x" }, context)
    );
    assertEquals(az.calls.length, 0);
  });
  await withAz(() => fail("ERROR: InvalidParameter"), async (az) => {
    const { context, writes } = fakeContext(RG);
    await assertRejects(
      () =>
        run(
          model,
          "create",
          { name: "k", location: "x", publicKey: PUB },
          context,
        ),
      Error,
      "InvalidParameter",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  });
});

Deno.test("delete reads, sends --yes and records the deletion; failure surfaces", async () => {
  await withAz(() => ok(arm("key-old")), async (az) => {
    const { context, writes, logs } = fakeContext(RG);
    const res = await run(model, "delete", { name: "key-old" }, context);
    assertEquals(az.calls[0].slice(0, 2), ["sshkey", "show"]);
    assertEquals(az.calls[1].slice(0, 7), [
      "sshkey",
      "delete",
      "--name",
      "key-old",
      "--resource-group",
      "rg-keys",
      "--yes",
    ]);
    assertEquals(res.dataHandles?.length, 1);
    assertEquals(writes[0].data.outcome, "deleted");
    assertEquals(logs.some((l) => l.message.startsWith("Deleted")), true);
  });
  await withAz(() => fail(NOT_FOUND), async (az) => {
    const { context, writes, logs } = fakeContext(RG);
    await run(model, "delete", { name: "key-gone" }, context);
    assertEquals(az.calls.length, 1, "only the read");
    assertEquals(writes[0].data.outcome, "alreadyAbsent");
    assertEquals(logs.some((l) => l.message.startsWith("Deleted")), false);
  });
  await withAz(() => fail("ERROR: boom"), async () => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () => run(model, "delete", { name: "k" }, context),
      Error,
      "boom",
    );
  });
});

// --- dry-run-by-default gate ---

Deno.test("gate: create plans by default and creates only with dryRun false", async () => {
  await assertGate({
    model,
    method: "create",
    args: {
      name: "key-a",
      resourceGroup: "rg",
      location: "eastus2",
      publicKey: "ssh-ed25519 AAAAPLACEHOLDER alice@example.com",
    },
    az: createThenShow(arm("key-a", {}, "rg")),
  });
});

Deno.test("gate: delete needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "delete",
    args: { name: "key-a", resourceGroup: "rg" },
    destructive: true,
  });
});

Deno.test("create over an existing key: same sends nothing, a different key is refused", async () => {
  const existing = arm(
    "key-x",
    { location: "eastus2", publicKey: PUB },
    "rg-keys",
  );
  const other = "ssh-ed25519 AAAAOTHERPLACEHOLDER bob@example.com";
  await withAz(
    (args) => args[1] === "show" ? ok(existing) : ok(existing),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      const base = { name: "key-x", location: "eastus2" };
      await runRaw(model, "create", {
        ...base,
        publicKey: PUB,
        dryRun: false,
      }, context);
      assertEquals(az.calls.length, 1, "same: only the read");
      assertEquals(writes[0].spec, "sshKey");
      // A different public key is refused even with confirm: replacing key
      // material is a deliberate delete and recreate, never a create.
      for (const confirm of [false, true]) {
        await assertRejects(
          () =>
            runRaw(model, "create", {
              ...base,
              publicKey: other,
              dryRun: false,
              confirm,
            }, context),
          Error,
          "public key differs",
        );
      }
      assertEquals(
        az.calls.filter((c) => c[1] !== "show").length,
        0,
        "only reads were sent",
      );
    },
  );
});

/** Realistic `az sshkey show` output with undeclared tags. */
function liveKey(tags: Record<string, string>) {
  return {
    id:
      `/subscriptions/${SUB}/resourceGroups/RG-KEYS/providers/Microsoft.Compute/sshPublicKeys/key-x`,
    location: "eastus2",
    name: "key-x",
    publicKey: PUB,
    resourceGroup: "RG-KEYS",
    tags,
    type: "Microsoft.Compute/sshPublicKeys",
  };
}

Deno.test("create over a realistic key: undeclared tags never differ; a tag diff merges tags with sshkey update", async () => {
  await withAz(
    () => ok(liveKey({ env: "dev", owner: "ops" })),
    async (az) => {
      const base = { name: "key-x", location: "East US 2", publicKey: PUB };
      for (const extra of [{}, { tags: { env: "dev" } }]) {
        await runRaw(model, "create", {
          ...base,
          ...extra,
          dryRun: false,
        }, fakeContext(RG).context);
      }
      assertEquals(az.calls.every((c) => c[1] === "show"), true);
      const dry = fakeContext(RG);
      await runRaw(
        model,
        "create",
        { ...base, tags: { env: "prod" } },
        dry.context,
      );
      const plan = dry.writes[0].data as {
        destructive: boolean;
        calls: Array<{ args: string[] }>;
      };
      assertEquals(plan.destructive, true);
      const upd = plan.calls[0].args;
      assertEquals(upd.slice(0, 2), ["sshkey", "update"]);
      const t = upd.indexOf("--tags");
      assertEquals(upd.slice(t + 1, t + 3), ["env=prod", "owner=ops"]);
      assertEquals(upd.includes("--public-key"), false);
      await runRaw(model, "create", {
        ...base,
        tags: { env: "prod" },
        dryRun: false,
        confirm: true,
      }, fakeContext(RG).context);
      assertEquals(az.calls.filter((c) => c[1] === "create").length, 0);
      assertEquals(az.calls.filter((c) => c[1] === "update").length, 1);
    },
  );
});
