import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./policy.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  flag,
  methodNames,
  ok,
  run,
  runCheck,
  SUB,
} from "./_test_fakes_b.ts";
import { assertGate } from "./_test_gates.ts";

const TAIL = ["--output", "json", "--subscription", SUB];
const SCOPE = `/subscriptions/${SUB}/resourceGroups/rg-app`;

Deno.test("policy exposes the expected methods and check", () => {
  assertEquals(methodNames(model), [
    "createAssignment",
    "deleteAssignment",
    "getAssignment",
    "getDefinition",
    "listAssignments",
    "listDefinitions",
    "listSetDefinitions",
    "summarizeCompliance",
  ]);
  const c = model.checks["subscription-accessible"];
  assertEquals(c.labels, ["live"]);
  assertEquals(c.appliesTo, ["createAssignment", "deleteAssignment"]);
});

Deno.test("listAssignments passes resource group and scope; writes each", async () => {
  const az = fakeAz(() =>
    ok([
      {
        id:
          `${SCOPE}/providers/Microsoft.Authorization/policyAssignments/Require-Tags`,
        name: "Require-Tags",
      },
      {
        id:
          `/subscriptions/${SUB}/providers/Microsoft.Authorization/policyAssignments/Require-Tags`,
        name: "Require-Tags",
      },
      {
        id:
          `/providers/Microsoft.Management/managementGroups/mg-acme/providers/Microsoft.Authorization/policyAssignments/deny-pip`,
        name: "deny-pip",
      },
    ])
  );
  try {
    const { context, writes } = fakeContext();
    const res = await run(model, "listAssignments", {
      resourceGroup: "rg-app",
      scope: SCOPE,
    }, context);
    assertEquals(az.commands, ["az"]);
    assertEquals(az.calls[0], [
      "policy",
      "assignment",
      "list",
      "--resource-group",
      "rg-app",
      "--scope",
      SCOPE,
      ...TAIL,
    ]);
    // Same name at two scopes: two instances, keyed by scope.
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["assignment", "rg-app--require-tags"],
      ["assignment", "subscription--require-tags"],
      ["assignment", "mg-acme--deny-pip"],
    ]);
    assertEquals(res.dataHandles?.length, 3);
  } finally {
    az.restore();
  }
});

Deno.test("listAssignments uses the global resource group; failures surface", async () => {
  const az = fakeAz((_a, i) =>
    i === 0 ? ok([]) : fail("ERROR: AuthorizationFailed")
  );
  try {
    const { context } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg-g",
    });
    await run(model, "listAssignments", {}, context);
    assertEquals(flag(az.calls[0], "--resource-group"), "rg-g");
    assertEquals(az.calls[0].includes("--scope"), false);
    await assertRejects(
      () => run(model, "listAssignments", {}, context),
      Error,
      "AuthorizationFailed",
    );
  } finally {
    az.restore();
  }
});

Deno.test("getAssignment shows by name with optional scope", async () => {
  const az = fakeAz(() =>
    ok({
      id:
        `${SCOPE}/providers/Microsoft.Authorization/policyAssignments/Require-Tags`,
      name: "Require-Tags",
      scope: SCOPE,
    })
  );
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "getAssignment",
      { name: "Require-Tags", scope: SCOPE },
      context,
    );
    assertEquals(az.calls[0], [
      "policy",
      "assignment",
      "show",
      "--name",
      "Require-Tags",
      "--scope",
      SCOPE,
      ...TAIL,
    ]);
    assertEquals(writes[0].spec, "assignment");
    assertEquals(writes[0].name, "rg-app--require-tags");
    await run(model, "getAssignment", { name: "x" }, context);
    assertEquals(az.calls[1].includes("--scope"), false);
  } finally {
    az.restore();
  }
});

Deno.test("getAssignment validates name and surfaces not-found", async () => {
  const az = fakeAz(() => fail("ERROR: PolicyAssignmentNotFound"));
  try {
    const { context } = fakeContext();
    await assertRejects(() => run(model, "getAssignment", {}, context));
    await assertRejects(
      () => run(model, "getAssignment", { name: "x" }, context),
      Error,
      "PolicyAssignmentNotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("createAssignment refuses params that are not a JSON object, such as a file path", async () => {
  const az = fakeAz(() => ok({ name: "Require-Tags", id: "a-id" }));
  try {
    const { context } = fakeContext();
    for (
      const params of [
        "/home/user/.azure/accessTokens.json",
        "params.json",
        "[1,2]",
        "null",
        '"text"',
        "{not json",
      ]
    ) {
      for (const dryRun of [true, false]) {
        await assertRejects(
          () =>
            run(model, "createAssignment", {
              name: "Require-Tags",
              policy: "require-tag-def",
              params,
              dryRun,
            }, context),
          Error,
          "params must be a JSON object",
        );
      }
    }
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("createAssignment builds the full argv at a resource group", async () => {
  const az = fakeAz(() => ok({ name: "Require-Tags", id: "a-id" }));
  try {
    const { context, writes } = fakeContext();
    await run(model, "createAssignment", {
      name: "Require-Tags",
      policy: "require-tag-def",
      resourceGroup: "rg-app",
      displayName: "Require tags",
      enforcementMode: "DoNotEnforce",
      params: '{"tagName":{"value":"env"}}',
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(az.calls[0], [
      "policy",
      "assignment",
      "create",
      "--name",
      "Require-Tags",
      "--policy",
      "require-tag-def",
      "--resource-group",
      "rg-app",
      "--display-name",
      "Require tags",
      "--enforcement-mode",
      "DoNotEnforce",
      "--params",
      '{"tagName":{"value":"env"}}',
      ...TAIL,
    ]);
    assertEquals(writes[0].spec, "assignment");
    assertEquals(writes[0].name, "subscription--require-tags");
    assertEquals(writes[0].data.id, "a-id");
  } finally {
    az.restore();
  }
});

Deno.test("createAssignment prefers an explicit scope over resource group", async () => {
  const az = fakeAz(() => ok({ name: "init" }));
  try {
    const { context } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg-g",
    });
    await run(model, "createAssignment", {
      name: "init",
      policySetDefinition: "set-def",
      scope: SCOPE,
      dryRun: false,
    }, context);
    const a = az.calls[0];
    assertEquals(flag(a, "--policy-set-definition"), "set-def");
    assertEquals(flag(a, "--scope"), SCOPE);
    assertEquals(a.includes("--resource-group"), false);
    assertEquals(a.includes("--policy"), false);
  } finally {
    az.restore();
  }
});

Deno.test("createAssignment requires a policy or initiative and rejects bad modes", async () => {
  const az = fakeAz(() => fail("ERROR: InvalidPolicyParameters"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(model, "createAssignment", { name: "x", dryRun: false }, context),
      Error,
      "Provide either policy or policySetDefinition",
    );
    await assertRejects(() =>
      run(model, "createAssignment", {
        name: "x",
        policy: "p",
        enforcementMode: "Audit",
        dryRun: false,
      }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        run(model, "createAssignment", {
          name: "x",
          policy: "p",
          dryRun: false,
        }, context),
      Error,
      "InvalidPolicyParameters",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("deleteAssignment deletes at scope or resource group", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes, logs } = fakeContext();
    const res = await run(model, "deleteAssignment", {
      name: "Require-Tags",
      resourceGroup: "rg-app",
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(az.calls[0], [
      "policy",
      "assignment",
      "delete",
      "--name",
      "Require-Tags",
      "--resource-group",
      "rg-app",
      ...TAIL,
    ]);
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
    assertStringIncludes(logs[1].message, "Deleted");
    await run(model, "deleteAssignment", {
      name: "x",
      scope: SCOPE,
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(flag(az.calls[1], "--scope"), SCOPE);
    assertEquals(az.calls[1].includes("--resource-group"), false);
  } finally {
    az.restore();
  }
});

Deno.test("deleteAssignment treats not-found as success and rethrows other errors", async () => {
  const az = fakeAz((_a, i) =>
    i === 0
      ? fail("ERROR: PolicyAssignmentNotFound: could not be found")
      : fail("ERROR: AuthorizationFailed")
  );
  try {
    const { context, logs } = fakeContext();
    const res = await run(model, "deleteAssignment", {
      name: "gone",
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(res.dataHandles, []);
    assertStringIncludes(logs[1].message, "already absent");
    await assertRejects(
      () =>
        run(model, "deleteAssignment", {
          name: "x",
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "AuthorizationFailed",
    );
  } finally {
    az.restore();
  }
});

const DEFS = [
  { name: "builtin-1", policyType: "BuiltIn" },
  { name: "Custom-Tags", policyType: "Custom" },
];

Deno.test("listDefinitions writes all, or only Custom with customOnly", async () => {
  const az = fakeAz(() => ok(DEFS));
  try {
    const { context, writes } = fakeContext();
    await run(model, "listDefinitions", {}, context);
    assertEquals(az.calls[0], ["policy", "definition", "list", ...TAIL]);
    assertEquals(writes.map((w) => w.name), ["builtin-1", "custom-tags"]);
    const { context: c2, writes: w2 } = fakeContext();
    await run(model, "listDefinitions", { customOnly: true }, c2);
    assertEquals(w2.map((w) => [w.spec, w.name]), [[
      "definition",
      "custom-tags",
    ]]);
  } finally {
    az.restore();
  }
});

Deno.test("listDefinitions surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: throttled"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "listDefinitions", {}, context),
      Error,
      "throttled",
    );
  } finally {
    az.restore();
  }
});

Deno.test("getDefinition shows by name and writes it", async () => {
  const az = fakeAz(() => ok({ name: "Custom-Tags", policyType: "Custom" }));
  try {
    const { context, writes } = fakeContext();
    await run(model, "getDefinition", { name: "Custom-Tags" }, context);
    assertEquals(az.calls[0], [
      "policy",
      "definition",
      "show",
      "--name",
      "Custom-Tags",
      ...TAIL,
    ]);
    assertEquals(writes[0].spec, "definition");
    assertEquals(writes[0].name, "custom-tags");
  } finally {
    az.restore();
  }
});

Deno.test("getDefinition validates and surfaces not-found", async () => {
  const az = fakeAz(() => fail("ERROR: PolicyDefinitionNotFound"));
  try {
    const { context } = fakeContext();
    await assertRejects(() => run(model, "getDefinition", {}, context));
    await assertRejects(
      () => run(model, "getDefinition", { name: "x" }, context),
      Error,
      "PolicyDefinitionNotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("listSetDefinitions writes setDefinition, filtering customOnly", async () => {
  const az = fakeAz(() => ok(DEFS));
  try {
    const { context, writes } = fakeContext();
    await run(model, "listSetDefinitions", { customOnly: true }, context);
    assertEquals(az.calls[0], ["policy", "set-definition", "list", ...TAIL]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [[
      "setDefinition",
      "custom-tags",
    ]]);
  } finally {
    az.restore();
  }
});

Deno.test("listSetDefinitions surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: Forbidden"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () => run(model, "listSetDefinitions", {}, context),
      Error,
      "Forbidden",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("summarizeCompliance unwraps value[0] for a resource group", async () => {
  const az = fakeAz(() =>
    ok({ value: [{ results: { nonCompliantResources: 3 } }] })
  );
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "summarizeCompliance",
      { resourceGroup: "RG-App" },
      context,
    );
    assertEquals(az.calls[0], [
      "policy",
      "state",
      "summarize",
      "--resource-group",
      "RG-App",
      ...TAIL,
    ]);
    assertEquals(writes[0].spec, "complianceSummary");
    assertEquals(writes[0].name, "rg-app");
    assertEquals(writes[0].data, { results: { nonCompliantResources: 3 } });
  } finally {
    az.restore();
  }
});

Deno.test("summarizeCompliance at subscription keeps a non-wrapped result", async () => {
  const az = fakeAz(() => ok({ results: { nonCompliantResources: 0 } }));
  try {
    const { context, writes } = fakeContext();
    await run(model, "summarizeCompliance", {}, context);
    assertEquals(az.calls[0].includes("--resource-group"), false);
    assertEquals(writes[0].name, "subscription");
    assertEquals(writes[0].data, { results: { nonCompliantResources: 0 } });
  } finally {
    az.restore();
  }
});

Deno.test("summarizeCompliance surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: PolicyInsights not registered"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () => run(model, "summarizeCompliance", {}, context),
      Error,
      "PolicyInsights",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("subscription-accessible check passes when az account show succeeds", async () => {
  const az = fakeAz(() => ok({ id: SUB }));
  try {
    const { context } = fakeContext();
    const r = await runCheck(model, "subscription-accessible", context);
    assertEquals(r, { pass: true });
    assertEquals(az.calls[0], ["account", "show", ...TAIL]);
  } finally {
    az.restore();
  }
});

Deno.test("subscription-accessible check fails with the az error", async () => {
  const az = fakeAz(() => fail("ERROR: Please run 'az login'"));
  try {
    const { context } = fakeContext();
    const r = await runCheck(model, "subscription-accessible", context);
    assertEquals(r.pass, false);
    assertStringIncludes(r.errors?.[0] ?? "", SUB);
    assertStringIncludes(r.errors?.[0] ?? "", "az login");
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: createAssignment plans by default", async () => {
  const plan = await assertGate({
    model,
    method: "createAssignment",
    args: { name: "pa1", policy: "allowed-locations", resourceGroup: "rg" },
    az: () => ok({ id: "/s/pa1", name: "pa1" }),
  });
  assertEquals(
    (plan.calls as Array<{ args: string[] }>)[0].args.slice(0, 3),
    ["policy", "assignment", "create"],
  );
});

Deno.test("gate: deleteAssignment needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "deleteAssignment",
    args: { name: "pa1", resourceGroup: "rg" },
    destructive: true,
  });
});

Deno.test("createAssignment with DoNotEnforce needs confirm and plans as destructive", async () => {
  const plan = await assertGate({
    model,
    method: "createAssignment",
    args: {
      name: "pa1",
      policy: "allowed-locations",
      resourceGroup: "rg",
      enforcementMode: "DoNotEnforce",
    },
    destructive: true,
    az: () => ok({ id: "/s/pa1", name: "pa1" }),
  });
  assertEquals(plan.destructive, true);
});

Deno.test("same-named assignment plans at different scopes keep separate targets", async () => {
  const az = fakeAz(() => ok({}));
  try {
    const { context, writes } = fakeContext({ subscriptionId: SUB });
    for (const rg of ["rg-a", "rg-b"]) {
      await run(model, "createAssignment", {
        name: "require-tags",
        policy: "p1",
        resourceGroup: rg,
      }, context);
      await run(model, "deleteAssignment", {
        name: "require-tags",
        resourceGroup: rg,
      }, context);
    }
    await run(model, "createAssignment", {
      name: "require-tags",
      policy: "p1",
    }, context);
    const plans = writes.filter((w) => w.spec === "plannedChange");
    assertEquals(plans.map((w) => w.data.target), [
      "resourceGroups/rg-a/require-tags",
      "resourceGroups/rg-a/require-tags",
      "resourceGroups/rg-b/require-tags",
      "resourceGroups/rg-b/require-tags",
      "subscription/require-tags",
    ]);
    assertEquals(new Set(plans.map((w) => w.name)).size, 5);
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});
