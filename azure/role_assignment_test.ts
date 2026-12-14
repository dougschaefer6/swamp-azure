import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./role_assignment.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  flag,
  methodNames,
  ok,
  routes,
  run,
  runCheck,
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

const SUFFIX = ["--output", "json", "--subscription", SUB];
const PRINCIPAL = "00000000-0000-0000-0000-000000000001";
const ASSIGNMENT_ID =
  `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleAssignments/00000000-0000-0000-0000-0000000000aa`;

Deno.test("role_assignment exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "create",
    "delete",
    "getDefinition",
    "list",
    "listDefinitions",
    "listDenyAssignments",
  ]);
});

Deno.test("list with no filters lists at the subscription and writes each assignment", async () => {
  const az = fakeAz(() =>
    ok([{ id: "a1", name: "AAAA-1" }, { id: "a2", name: "bbbb-2" }])
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], ["role", "assignment", "list", ...SUFFIX]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["assignment", "aaaa-1"],
      ["assignment", "bbbb-2"],
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("list passes assignee, scope, --all and the fill switches; scope wins over resource group", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg-g",
    });
    await run(model, "list", {
      assignee: "alice@example.com",
      scope: "/subscriptions/x/resourceGroups/rg-s",
      all: true,
      fillPrincipalName: false,
      fillRoleDefinitionName: false,
    }, context);
    const c = az.calls[0];
    assertEquals(flag(c, "--assignee"), "alice@example.com");
    assertEquals(flag(c, "--scope"), "/subscriptions/x/resourceGroups/rg-s");
    assertEquals(c.includes("--resource-group"), false);
    assertEquals(c.includes("--all"), true);
    assertEquals(flag(c, "--fill-principal-name"), "false");
    assertEquals(flag(c, "--fill-role-definition-name"), "false");
    await run(model, "list", { fillPrincipalName: true }, context);
    assertEquals(flag(az.calls[1], "--resource-group"), "rg-g");
    assertEquals(az.calls[1].includes("--fill-principal-name"), false);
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

Deno.test("create defaults the scope to the subscription and uses --assignee", async () => {
  const az = fakeAz(() => ok({ id: ASSIGNMENT_ID, name: "NEW-1" }));
  try {
    const { context, writes } = fakeContext();
    await run(model, "create", {
      assignee: "alice@example.com",
      role: "Reader",
      dryRun: false,
    }, context);
    assertEquals(az.calls[0], [
      "role",
      "assignment",
      "create",
      "--role",
      "Reader",
      "--scope",
      `/subscriptions/${SUB}`,
      "--assignee",
      "alice@example.com",
      ...SUFFIX,
    ]);
    assertEquals([writes[0].spec, writes[0].name], ["assignment", "new-1"]);
  } finally {
    az.restore();
  }
});

Deno.test("create scopes to a resource group and switches to object id with a principal type", async () => {
  const az = fakeAz(() => ok({ id: ASSIGNMENT_ID, name: "n" }));
  try {
    const { context } = fakeContext();
    await run(model, "create", {
      assignee: PRINCIPAL,
      role: "Contributor",
      resourceGroup: "rg-app",
      assigneePrincipalType: "ServicePrincipal",
      dryRun: false,
    }, context);
    const c = az.calls[0];
    assertEquals(
      flag(c, "--scope"),
      `/subscriptions/${SUB}/resourceGroups/rg-app`,
    );
    assertEquals(flag(c, "--assignee-object-id"), PRINCIPAL);
    assertEquals(flag(c, "--assignee-principal-type"), "ServicePrincipal");
    assertEquals(c.includes("--assignee"), false);
    await run(model, "create", {
      assignee: PRINCIPAL,
      role: "Reader",
      scope: "/explicit/scope",
      resourceGroup: "ignored",
      dryRun: false,
    }, context);
    assertEquals(flag(az.calls[1], "--scope"), "/explicit/scope");
  } finally {
    az.restore();
  }
});

Deno.test("create converges on an existing assignment", async () => {
  const az = fakeAz(routes([
    ["assignment create", fail("ERROR: RoleAssignmentExists")],
    ["assignment list", ok([{ id: ASSIGNMENT_ID, name: "existing-1" }])],
  ]));
  try {
    const { context, writes, logs } = fakeContext();
    await run(model, "create", {
      assignee: "alice@example.com",
      role: "Reader",
      dryRun: false,
    }, context);
    assertEquals(az.calls[1], [
      "role",
      "assignment",
      "list",
      "--assignee",
      "alice@example.com",
      "--scope",
      `/subscriptions/${SUB}`,
      "--role",
      "Reader",
      ...SUFFIX,
    ]);
    assertEquals(writes[0].name, "existing-1");
    assertEquals(logs.some((l) => l.message.includes("already granted")), true);
  } finally {
    az.restore();
  }
});

Deno.test("create rethrows when the conflict has no matching assignment or the error is other", async () => {
  const az = fakeAz(routes([
    [/--role Reader/, fail("ERROR: RoleAssignmentExists")],
    ["assignment list", ok([])],
    ["assignment create", fail("ERROR: PrincipalNotFound")],
  ]));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(
          model,
          "create",
          { assignee: "a", role: "Reader", dryRun: false },
          context,
        ),
      Error,
      "RoleAssignmentExists",
    );
    await assertRejects(
      () =>
        run(
          model,
          "create",
          { assignee: "a", role: "Owner", dryRun: false },
          context,
        ),
      Error,
      "PrincipalNotFound",
    );
    await assertRejects(() =>
      run(model, "create", { role: "Reader", dryRun: false }, context)
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("delete passes --ids and writes nothing", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes } = fakeContext();
    const res = await run(model, "delete", {
      id: ASSIGNMENT_ID,
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(az.calls[0], [
      "role",
      "assignment",
      "delete",
      "--ids",
      ASSIGNMENT_ID,
      ...SUFFIX,
    ]);
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("delete treats not-found as success and rethrows other failures", async () => {
  const az = fakeAz((args) =>
    args.includes("gone")
      ? fail("ERROR: The role assignment could not be found.")
      : fail("ERROR: AuthorizationFailed")
  );
  try {
    const { context, logs } = fakeContext();
    await run(
      model,
      "delete",
      { id: "gone", dryRun: false, confirm: true },
      context,
    );
    assertEquals(logs.some((l) => l.message.includes("already absent")), true);
    await assertRejects(
      () =>
        run(
          model,
          "delete",
          { id: "x", dryRun: false, confirm: true },
          context,
        ),
      Error,
      "AuthorizationFailed",
    );
    await assertRejects(() =>
      run(model, "delete", { dryRun: false, confirm: true }, context)
    );
  } finally {
    az.restore();
  }
});

Deno.test("listDenyAssignments passes scope and filter and writes each", async () => {
  const az = fakeAz(() => ok([{ id: "d1", name: "Deny-1" }]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "listDenyAssignments", {
      scope: "/subscriptions/x",
      filter: "atScope()",
    }, context);
    assertEquals(az.calls[0], [
      "role",
      "deny-assignment",
      "list",
      "--scope",
      "/subscriptions/x",
      "--filter",
      "atScope()",
      ...SUFFIX,
    ]);
    assertEquals([writes[0].spec, writes[0].name], [
      "denyAssignment",
      "deny-1",
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("listDenyAssignments surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: InvalidFilter"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "listDenyAssignments", { filter: "bad" }, context),
      Error,
      "InvalidFilter",
    );
  } finally {
    az.restore();
  }
});

Deno.test("listDefinitions writes each definition and restricts to custom roles on request", async () => {
  const az = fakeAz(() =>
    ok([arm("ACDD72A7-3385-48EF-BD42-F606FBA81AE7", { roleName: "Reader" })])
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "listDefinitions", {}, context);
    assertEquals(az.calls[0], ["role", "definition", "list", ...SUFFIX]);
    assertEquals([writes[0].spec, writes[0].name], [
      "definition",
      "acdd72a7-3385-48ef-bd42-f606fba81ae7",
    ]);
    await run(model, "listDefinitions", { customOnly: true }, context);
    assertEquals(flag(az.calls[1], "--custom-role-only"), "true");
  } finally {
    az.restore();
  }
});

Deno.test("listDefinitions surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: AuthorizationFailed"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "listDefinitions", {}, context),
      Error,
      "AuthorizationFailed",
    );
  } finally {
    az.restore();
  }
});

Deno.test("getDefinition looks up by --name and writes the first match", async () => {
  const az = fakeAz(() => ok([arm("role-guid", { roleName: "Contributor" })]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "getDefinition", { name: "Contributor" }, context);
    assertEquals(az.calls[0], [
      "role",
      "definition",
      "list",
      "--name",
      "Contributor",
      ...SUFFIX,
    ]);
    assertEquals([writes[0].spec, writes[0].name], ["definition", "role-guid"]);
  } finally {
    az.restore();
  }
});

Deno.test("getDefinition throws when no definition matches", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () => run(model, "getDefinition", { name: "Nope" }, context),
      Error,
      "Role definition not found: Nope",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("subscription-accessible check is live, scoped to create/delete, and calls az account show", async () => {
  const check = model.checks["subscription-accessible"];
  assertEquals(check.labels, ["live"]);
  assertEquals(check.appliesTo, ["create", "delete"]);
  const az = fakeAz(() => ok({ id: SUB }));
  try {
    const { context } = fakeContext();
    assertEquals(await runCheck(model, "subscription-accessible", context), {
      pass: true,
    });
    assertEquals(az.calls[0], ["account", "show", ...SUFFIX]);
  } finally {
    az.restore();
  }
});

Deno.test("subscription-accessible check fails with a reason when az cannot reach the subscription", async () => {
  const az = fakeAz(() => fail("ERROR: SubscriptionNotFound"));
  try {
    const { context } = fakeContext();
    const res = await runCheck(model, "subscription-accessible", context);
    assertEquals(res.pass, false);
    assertStringIncludes(res.errors?.[0] ?? "", "SubscriptionNotFound");
    assertStringIncludes(res.errors?.[0] ?? "", SUB);
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: create plans the assignment by default", async () => {
  const plan = await assertGate({
    model,
    method: "create",
    args: {
      assignee: "00000000-0000-0000-0000-000000000001",
      role: "Reader",
      resourceGroup: "rg",
    },
    az: () => ok(arm("a1")),
  });
  assertEquals(
    (plan.calls as Array<{ args: string[] }>)[0].args.slice(0, 3),
    ["role", "assignment", "create"],
  );
});

Deno.test("gate: delete needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "delete",
    args: {
      id:
        "/subscriptions/00000000-0000-0000-0000-000000000000/providers/Microsoft.Authorization/roleAssignments/a1",
    },
    destructive: true,
  });
});

Deno.test("create plans for the same principal and role at two scopes do not collide", async () => {
  const az = fakeAz(() => ok({}));
  try {
    const { context, writes } = fakeContext({ subscriptionId: SUB });
    for (const rg of ["rg-a", "rg-b"]) {
      await run(model, "create", {
        assignee: "00000000-0000-0000-0000-0000000000aa",
        role: "Reader",
        resourceGroup: rg,
      }, context);
    }
    const plans = writes.filter((w) => w.spec === "plannedChange");
    assertEquals(plans.length, 2);
    assertStringIncludes(String(plans[0].data.target), "/resourceGroups/rg-a/");
    assertStringIncludes(String(plans[1].data.target), "/resourceGroups/rg-b/");
    assertEquals(plans[0].name === plans[1].name, false);
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});
