import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./resource_group.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  flag,
  methodNames,
  ok,
  run,
  SUB,
} from "./_test_fakes_b.ts";
import { assertGate } from "./_test_gates.ts";

Deno.test("resource_group exposes the expected methods", () => {
  assertEquals(methodNames(model), ["create", "delete", "get", "list"]);
});

/** A schema-valid raw resource group record (placeholder values). */
const rgRec = (name: string) => ({
  id: `/subscriptions/${SUB}/resourceGroups/${name}`,
  name,
  location: "eastus2",
});

const RG_NOT_FOUND =
  "ERROR: (ResourceGroupNotFound) Resource group 'rg-new' could not be found.";

/**
 * Stateful fake: `group show` reports the group missing until a create (or
 * update) has run, then returns `record`.
 */
function lifecycle(record: Record<string, unknown>) {
  let created = false;
  return (args: string[]) => {
    if (args[1] === "show") return created ? ok(record) : fail(RG_NOT_FOUND);
    created = true;
    return ok(record);
  };
}

/** Realistic `az group show` output for an existing group. */
const liveRg = (tags: Record<string, string> = {}) => ({
  id: `/subscriptions/${SUB}/resourceGroups/rg-new`,
  location: "eastus2",
  managedBy: null,
  name: "rg-new",
  properties: { provisioningState: "Succeeded" },
  tags,
  type: "Microsoft.Resources/resourceGroups",
});

Deno.test("list runs az group list scoped to the subscription and writes each group", async () => {
  const az = fakeAz(() =>
    ok([
      rgRec("RG-A"),
      rgRec("rg-b"),
    ])
  );
  try {
    const { context, writes, logs } = fakeContext();
    const res = await run(model, "list", {}, context);
    assertEquals(az.commands, ["az"]);
    assertEquals(az.calls, [[
      "group",
      "list",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["resourceGroup", "rg-a"],
      ["resourceGroup", "rg-b"],
    ]);
    assertEquals(res.dataHandles?.length, 2);
    assertEquals((logs[1].props as { count: number }).count, 2);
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

Deno.test("get shows one group by name and writes it", async () => {
  const az = fakeAz(() => ok({ ...rgRec("Rg-Web"), id: "rg-id" }));
  try {
    const { context, writes } = fakeContext();
    await run(model, "get", { name: "Rg-Web" }, context);
    assertEquals(az.calls[0].slice(0, 4), [
      "group",
      "show",
      "--name",
      "Rg-Web",
    ]);
    assertEquals(writes[0].name, "rg-web");
    assertEquals(writes[0].data.id, "rg-id");
  } finally {
    az.restore();
  }
});

Deno.test("get rejects a missing name and a not-found group", async () => {
  const { context } = fakeContext();
  await assertRejects(() => run(model, "get", {}, context));
  const az = fakeAz(() =>
    fail("ERROR: Resource group 'x' could not be found.")
  );
  try {
    await assertRejects(
      () => run(model, "get", { name: "x" }, context),
      Error,
      "could not be found",
    );
  } finally {
    az.restore();
  }
});

Deno.test("create passes location and tags as key=value pairs", async () => {
  const az = fakeAz(lifecycle({ ...rgRec("rg-new"), id: "rg-id" }));
  try {
    const { context, writes } = fakeContext();
    await run(model, "create", {
      name: "rg-new",
      location: "eastus2",
      tags: { env: "test", owner: "alice" },
      dryRun: false,
    }, context);
    assertEquals(az.calls[0].slice(0, 2), ["group", "show"]);
    const args = az.calls[1];
    assertEquals(args.slice(0, 2), ["group", "create"]);
    assertEquals(flag(args, "--location"), "eastus2");
    const t = args.indexOf("--tags");
    assertEquals(args.slice(t + 1, t + 3), ["env=test", "owner=alice"]);
    assertEquals(flag(args, "--subscription"), SUB);
    assertEquals(writes[0].name, "rg-new");
  } finally {
    az.restore();
  }
});

Deno.test("create omits --tags when none are given and surfaces failures", async () => {
  const inner = lifecycle(rgRec("rg"));
  const az = fakeAz((args) =>
    args.includes("bad")
      ? (args[1] === "show"
        ? fail(RG_NOT_FOUND)
        : fail("ERROR: InvalidResourceGroup"))
      : inner(args)
  );
  try {
    const { context } = fakeContext();
    await run(model, "create", {
      name: "rg",
      location: "westus",
      dryRun: false,
    }, context);
    assertEquals(az.calls[1].slice(0, 2), ["group", "create"]);
    assertEquals(az.calls[1].includes("--tags"), false);
    await assertRejects(
      () =>
        run(
          model,
          "create",
          { name: "bad", location: "x", dryRun: false },
          context,
        ),
      Error,
      "InvalidResourceGroup",
    );
  } finally {
    az.restore();
  }
});

Deno.test("delete sends --yes --no-wait and records the deletion", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes, logs } = fakeContext();
    const res = await run(model, "delete", {
      name: "rg-old",
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(az.calls[0].slice(0, 6), [
      "group",
      "delete",
      "--name",
      "rg-old",
      "--yes",
      "--no-wait",
    ]);
    assertEquals(res.dataHandles?.length, 1);
    assertEquals(writes.map((w) => [w.spec, w.name, w.data.outcome]), [[
      "deletion",
      "rg-old",
      "deleted",
    ]]);
    assertStringIncludes(logs[1].message, "Deleted");
  } finally {
    az.restore();
  }
});

Deno.test("delete surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: ScopeLocked"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () =>
        run(model, "delete", {
          name: "rg-locked",
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "ScopeLocked",
    );
  } finally {
    az.restore();
  }
});

Deno.test("delete of a group that no longer exists records alreadyAbsent; a missing subscription still fails", async () => {
  const gone = fakeAz(() =>
    fail(
      "ERROR: (ResourceGroupNotFound) Resource group 'rg-gone' could not be found.",
    )
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "delete", {
      name: "rg-gone",
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(writes[0].data.outcome, "alreadyAbsent");
  } finally {
    gone.restore();
  }
  const noSub = fakeAz(() =>
    fail("ERROR: (SubscriptionNotFound) The subscription could not be found.")
  );
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(model, "delete", {
          name: "rg-x",
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "SubscriptionNotFound",
    );
    assertEquals(writes.length, 0);
  } finally {
    noSub.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: create plans by default", async () => {
  const plan = await assertGate({
    model,
    method: "create",
    args: { name: "rg-acme", location: "eastus2" },
    az: lifecycle(rgRec("rg-acme")),
  });
  assertEquals(
    (plan.calls as Array<{ args: string[] }>)[0].args.slice(0, 2),
    ["group", "create"],
  );
});

Deno.test("gate: delete needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "delete",
    args: { name: "rg-acme" },
    destructive: true,
  });
});

// --- create over an existing group (realistic az group show output) ---

Deno.test("create over an existing group: same, extra undeclared tags, and no declared tags send nothing", async () => {
  for (
    const tags of [
      { env: "prod" },
      undefined,
    ]
  ) {
    const az = fakeAz(() => ok(liveRg({ env: "prod", owner: "other" })));
    try {
      const { context, writes } = fakeContext();
      await run(model, "create", {
        name: "rg-new",
        location: "East US 2",
        ...(tags ? { tags } : {}),
        dryRun: false,
      }, context);
      assertEquals(az.calls.length, 1, "only the read");
      assertEquals(az.calls[0].slice(0, 2), ["group", "show"]);
      assertEquals(writes[0].spec, "resourceGroup");
    } finally {
      az.restore();
    }
  }
});

Deno.test("create over an existing group with a different tag updates only that tag and needs confirm", async () => {
  const az = fakeAz((args) =>
    ok(liveRg(args[1] === "update" ? { env: "prod" } : { env: "dev" }))
  );
  try {
    const plan = fakeContext();
    await run(model, "create", {
      name: "rg-new",
      location: "eastus2",
      tags: { env: "prod" },
    }, plan.context);
    const rec = plan.writes[0].data as {
      destructive: boolean;
      calls: Array<{ args: string[] }>;
      current: unknown;
      note: string;
    };
    assertEquals(rec.destructive, true);
    assertEquals(rec.calls[0].args.slice(0, 2), ["group", "update"]);
    assertEquals(flag(rec.calls[0].args, "--set"), "tags.env=prod");
    assertStringIncludes(rec.note, "tags.env");
    assertEquals(az.calls.length, 1, "dry run only reads");

    const { context } = fakeContext();
    await assertRejects(
      () =>
        run(model, "create", {
          name: "rg-new",
          location: "eastus2",
          tags: { env: "prod" },
          dryRun: false,
        }, context),
      Error,
      "confirm",
    );
    assertEquals(
      az.calls.length,
      2,
      "refused after the read, before any write",
    );

    await run(model, "create", {
      name: "rg-new",
      location: "eastus2",
      tags: { env: "prod" },
      dryRun: false,
      confirm: true,
    }, fakeContext().context);
    const sent = az.calls.slice(2).map((a) => a.slice(0, 2).join(" "));
    assertEquals(sent.includes("group create"), false, "never the create");
    assertEquals(sent.includes("group update"), true);
  } finally {
    az.restore();
  }
});

Deno.test("create over an existing group in another location is refused, never re-created", async () => {
  const az = fakeAz(() => ok(liveRg()));
  try {
    const plan = fakeContext();
    await run(
      model,
      "create",
      { name: "rg-new", location: "westus" },
      plan.context,
    );
    const rec = plan.writes[0].data as { calls: unknown[]; note: string };
    assertEquals(rec.calls.length, 0);
    assertStringIncludes(rec.note, "Refused");
    assertStringIncludes(rec.note, "every resource in the group");
    await assertRejects(
      () =>
        run(model, "create", {
          name: "rg-new",
          location: "westus",
          dryRun: false,
          confirm: true,
        }, fakeContext().context),
      Error,
      "location",
    );
    assertEquals(
      az.calls.every((a) => a[1] === "show"),
      true,
      "only reads were sent",
    );
  } finally {
    az.restore();
  }
});

Deno.test("create fails closed when the group read fails for another reason", async () => {
  const az = fakeAz(() => fail("ERROR: (AuthorizationFailed) no read"));
  try {
    await assertRejects(
      () =>
        run(model, "create", {
          name: "rg-new",
          location: "eastus2",
          dryRun: false,
        }, fakeContext().context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(az.calls.length, 1);
  } finally {
    az.restore();
  }
});
