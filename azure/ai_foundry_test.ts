import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./ai_foundry.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  flag,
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

const SUB = "00000000-0000-0000-0000-000000000005";
const G = { subscriptionId: SUB, resourceGroup: "rg-g" };
const SUBTAIL = ["--output", "json", "--subscription", SUB];
const ARM_ACCT =
  `https://management.azure.com/subscriptions/${SUB}/resourceGroups/rg-g/providers/Microsoft.CognitiveServices/accounts/acct1`;

Deno.test("ai_foundry exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "createDeployment",
    "deleteDeployment",
    "getAccount",
    "listAccounts",
    "listConnections",
    "listDeployments",
    "listModels",
    "listProjects",
    "listUsage",
    "syncAccount",
  ]);
});

Deno.test("listAccounts scopes to the resource group and filters by kind", async () => {
  const az = fakeAz(() =>
    ok([
      { id: "/s/f1", name: "Foundry1", kind: "AIServices" },
      { id: "/s/f2", name: "face1", kind: "Face" },
    ])
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listAccounts", { kind: "AIServices" }, context);
    assertEquals(az.calls[0], [
      "cognitiveservices",
      "account",
      "list",
      "--resource-group",
      "rg-g",
      ...SUBTAIL,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["account", "rg-g--foundry1"],
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("listAccounts is subscription-wide without a resource group and surfaces errors", async () => {
  const az = fakeAz((_a, i) =>
    i === 0
      ? ok([
        { id: "/s/a1", name: "a", resourceGroup: "rg-1" },
        { id: "/s/a2", name: "a", resourceGroup: "rg-2" },
      ])
      : fail("ERROR: denied")
  );
  try {
    const { context, writes } = fakeContext({ subscriptionId: SUB });
    await run(model, "listAccounts", {}, context);
    assertEquals(az.calls[0], [
      "cognitiveservices",
      "account",
      "list",
      ...SUBTAIL,
    ]);
    // Same name in two groups: two instances, keyed by group.
    assertEquals(writes.map((w) => w.name), ["rg-1--a", "rg-2--a"]);
    await assertRejects(
      () => run(model, "listAccounts", {}, context),
      Error,
      "denied",
    );
  } finally {
    az.restore();
  }
});

for (const method of ["getAccount", "syncAccount"]) {
  Deno.test(`${method} shows the account and writes it`, async () => {
    const az = fakeAz(() =>
      ok({ id: "/s/acct1", name: "Acct1", kind: "AIServices" })
    );
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { name: "Acct1" }, context);
      assertEquals(az.calls[0], [
        "cognitiveservices",
        "account",
        "show",
        "--name",
        "Acct1",
        "--resource-group",
        "rg-g",
        ...SUBTAIL,
      ]);
      assertEquals(writes, [{
        spec: "account",
        name: "rg-g--acct1",
        data: { id: "/s/acct1", name: "Acct1", kind: "AIServices" },
      }]);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires a resource group and surfaces az errors`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const { context } = fakeContext({ subscriptionId: SUB });
      await assertRejects(
        () => run(model, method, { name: "x" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      await assertRejects(
        () => run(model, method, { name: "x", resourceGroup: "r" }, context),
        Error,
        "ResourceNotFound",
      );
    } finally {
      az.restore();
    }
  });
}

Deno.test("listDeployments for one account", async () => {
  const az = fakeAz(() => ok([{ id: "/s/d", name: "gpt-4o" }]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listDeployments", { accountName: "acct1" }, context);
    assertEquals(az.calls.length, 1);
    assertEquals(az.calls[0], [
      "cognitiveservices",
      "account",
      "deployment",
      "list",
      "--name",
      "acct1",
      "--resource-group",
      "rg-g",
      ...SUBTAIL,
    ]);
    assertEquals(writes, [{
      spec: "deployment",
      name: "rg-g--acct1--gpt-4o",
      data: { id: "/s/d", name: "gpt-4o" },
    }]);
  } finally {
    az.restore();
  }
});

Deno.test("listDeployments fans out across every account using each account's RG", async () => {
  const az = fakeAz(routes([
    [
      "cognitiveservices account list",
      ok([
        { name: "a1", resourceGroup: "rg-1" },
        { name: "a2", resourceGroup: "rg-2" },
      ]),
    ],
    [/deployment list --name a1 /, ok([{ id: "/s/1", name: "d1" }])],
    [
      /deployment list --name a2 /,
      ok([{ id: "/s/2", name: "d2" }, { id: "/s/3", name: "d3" }]),
    ],
  ]));
  try {
    const { context, writes } = fakeContext({ subscriptionId: SUB });
    await run(model, "listDeployments", {}, context);
    assertEquals(az.calls[0], [
      "cognitiveservices",
      "account",
      "list",
      ...SUBTAIL,
    ]);
    assertEquals(flag(az.calls[1], "--resource-group"), "rg-1");
    assertEquals(flag(az.calls[2], "--resource-group"), "rg-2");
    assertEquals(writes.map((w) => w.name), [
      "rg-1--a1--d1",
      "rg-2--a2--d2",
      "rg-2--a2--d3",
      "subscription--all-accounts--deployments",
    ]);
    assertEquals(writes[3].spec, "listRun");
    assertEquals(writes[3].data.complete, true);
    assertEquals(writes[3].data.count, 3);
  } finally {
    az.restore();
  }
});

Deno.test("listDeployments fan-out records a failing account as skipped and continues", async () => {
  const az = fakeAz(routes([
    [
      "cognitiveservices account list",
      ok([
        { name: "a1", resourceGroup: "rg-1" },
        { name: "a2", resourceGroup: "rg-2" },
      ]),
    ],
    [/deployment list --name a1 /, fail("ERROR: (AuthorizationFailed) no")],
    [/deployment list --name a2 /, ok([{ id: "/s/2", name: "d2" }])],
  ]));
  try {
    const { context, writes, logs } = fakeContext({ subscriptionId: SUB });
    const res = await run(model, "listDeployments", {}, context);
    assertEquals(writes.map((w) => w.name), [
      "rg-2--a2--d2",
      "subscription--all-accounts--deployments",
    ]);
    const runRec = writes[1].data;
    assertEquals(runRec.complete, false);
    const skipped = runRec.skipped as Array<Record<string, string>>;
    assertEquals(skipped.length, 1);
    assertEquals(skipped[0].account, "a1");
    assertEquals(skipped[0].resourceGroup, "rg-1");
    assert(skipped[0].error.includes("AuthorizationFailed"));
    assertEquals(res.complete, false);
    assert(
      logs.some((l) =>
        l.level === "info" && l.message.startsWith("WARNING:") &&
        l.message.includes("skipped")
      ),
    );
  } finally {
    az.restore();
  }
});

Deno.test("listDeployments with accountName requires a resource group; surfaces az errors", async () => {
  const az = fakeAz(() => fail("ERROR: ParentResourceNotFound"));
  try {
    const { context } = fakeContext({ subscriptionId: SUB });
    await assertRejects(
      () => run(model, "listDeployments", { accountName: "a" }, context),
      Error,
      "resourceGroup is required",
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "listDeployments", {}, context),
      Error,
      "ParentResourceNotFound",
    );
  } finally {
    az.restore();
  }
});

const DEPLOY = {
  accountName: "acct1",
  deploymentName: "chat",
  modelName: "gpt-4o",
  modelVersion: "2024-11-20",
};

const NOT_FOUND = fail("ERROR: (DeploymentNotFound) not found");
const EXISTING = {
  id: "/s/chat",
  name: "chat",
  properties: {
    model: { name: "gpt-4o", version: "2024-11-20", format: "OpenAI" },
  },
  sku: { name: "Standard", capacity: 10 },
};

Deno.test("createDeployment sends model, defaults and capacity", async () => {
  const az = fakeAz(routes([
    ["deployment show", NOT_FOUND],
    ["deployment create", ok({ id: "/s/chat", name: "chat", properties: {} })],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createDeployment", { ...DEPLOY, capacity: 10 }, context);
    assertEquals(az.calls[0].slice(0, 4), [
      "cognitiveservices",
      "account",
      "deployment",
      "show",
    ]);
    assertEquals(az.calls[1], [
      "cognitiveservices",
      "account",
      "deployment",
      "create",
      "--name",
      "acct1",
      "--resource-group",
      "rg-g",
      "--deployment-name",
      "chat",
      "--model-name",
      "gpt-4o",
      "--model-version",
      "2024-11-20",
      "--model-format",
      "OpenAI",
      "--sku-name",
      "Standard",
      "--sku-capacity",
      "10",
      ...SUBTAIL,
    ]);
    assertEquals(writes[0].spec, "deployment");
    assertEquals(writes[0].name, "rg-g--acct1--chat");
  } finally {
    az.restore();
  }
});

Deno.test("createDeployment leaves an identical existing deployment untouched", async () => {
  const az = fakeAz(routes([["deployment show", ok(EXISTING)]]));
  try {
    const { context, writes, logs } = fakeContext(G);
    await run(model, "createDeployment", { ...DEPLOY, capacity: 10 }, context);
    assertEquals(az.calls.length, 1);
    assertEquals(az.calls[0], [
      "cognitiveservices",
      "account",
      "deployment",
      "show",
      "--name",
      "acct1",
      "--resource-group",
      "rg-g",
      "--deployment-name",
      "chat",
      ...SUBTAIL,
    ]);
    assertEquals(writes[0].data.id, "/s/chat");
    assertEquals(
      logs.some((l) => l.message.includes("left unchanged")),
      true,
    );
  } finally {
    az.restore();
  }
});

Deno.test("createDeployment reports a differing existing deployment as an UPDATE", async () => {
  const az = fakeAz(routes([
    ["deployment show", ok(EXISTING)],
    [
      "deployment create",
      ok({ ...EXISTING, sku: { name: "Standard", capacity: 50 } }),
    ],
  ]));
  try {
    const { context, writes, logs } = fakeContext(G);
    // Dry run: plan says it would update in place.
    await runRaw(
      model,
      "createDeployment",
      { ...DEPLOY, capacity: 50 },
      context,
    );
    const plan = writes[0].data;
    assertEquals(writes[0].spec, "plannedChange");
    assertEquals((plan.calls as unknown[]).length, 1);
    assertEquals(String(plan.note).includes("UPDATE"), true);
    assertEquals(az.calls.some((c) => c.includes("create")), false);
    // Live: sends the PUT and says it updated.
    await run(model, "createDeployment", { ...DEPLOY, capacity: 50 }, context);
    assertEquals(az.calls.some((c) => c.includes("create")), true);
    assertEquals(
      logs.some((l) => l.message.startsWith("UPDATED existing deployment")),
      true,
    );
  } finally {
    az.restore();
  }
});

Deno.test("createDeployment dry run plans nothing when the deployment already matches", async () => {
  const az = fakeAz(routes([["deployment show", ok(EXISTING)]]));
  try {
    const { context, writes } = fakeContext(G);
    await runRaw(
      model,
      "createDeployment",
      { ...DEPLOY, capacity: 10 },
      context,
    );
    assertEquals(writes[0].data.calls, []);
  } finally {
    az.restore();
  }
});

Deno.test("createDeployment does not mistake a 409 operation-in-progress for already exists", async () => {
  const az = fakeAz(routes([
    ["deployment show", NOT_FOUND],
    ["deployment create", fail("ERROR: (Conflict) AnotherOperationInProgress")],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "createDeployment", DEPLOY, context),
      Error,
      "AnotherOperationInProgress",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("createDeployment validates args and rethrows non-conflict errors", async () => {
  const az = fakeAz(routes([
    ["deployment show", NOT_FOUND],
    [/./, fail("ERROR: InsufficientQuota")],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(() =>
      run(model, "createDeployment", { accountName: "a" }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "createDeployment", DEPLOY, context),
      Error,
      "InsufficientQuota",
    );
    assertEquals(az.calls.length, 2);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("deleteDeployment deletes the named deployment", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context } = fakeContext(G);
    const res = await run(model, "deleteDeployment", {
      accountName: "acct1",
      deploymentName: "chat",
    }, context);
    assertEquals(az.calls[0], [
      "cognitiveservices",
      "account",
      "deployment",
      "delete",
      "--name",
      "acct1",
      "--resource-group",
      "rg-g",
      "--deployment-name",
      "chat",
      ...SUBTAIL,
    ]);
    assertEquals(res.dataHandles, []);
  } finally {
    az.restore();
  }
});

Deno.test("deleteDeployment is idempotent on not-found, rethrows others", async () => {
  const az = fakeAz((_a, i) =>
    i === 0 ? fail("ERROR: DeploymentNotFound: not found") : fail("ERROR: x")
  );
  try {
    const { context, logs } = fakeContext(G);
    const args = { accountName: "acct1", deploymentName: "chat" };
    await run(model, "deleteDeployment", args, context);
    assertEquals(logs.some((l) => l.message.includes("already absent")), true);
    await assertRejects(
      () => run(model, "deleteDeployment", args, context),
      Error,
      "ERROR: x",
    );
  } finally {
    az.restore();
  }
});

const armLists: Array<[string, string, string]> = [
  ["listProjects", "projects", "project"],
  ["listConnections", "connections", "connection"],
];
for (const [method, child, spec] of armLists) {
  Deno.test(`${method} pages through ARM ${child} via az rest`, async () => {
    const first = `${ARM_ACCT}/${child}?api-version=2026-11-01`;
    const second = `${first}&$skipToken=abc`;
    const az = fakeAz(routes([
      [
        `--url ${second}`,
        ok({ value: [{ id: "/s/p2", name: "P2" }], nextLink: null }),
      ],
      [
        `--url ${first}`,
        ok({ value: [{ id: "/s/p1", name: "p1" }], nextLink: second }),
      ],
    ]));
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { accountName: "acct1" }, context);
      assertEquals(az.calls[0], [
        "rest",
        "--method",
        "get",
        "--url",
        first,
        "--output",
        "json",
      ]);
      assertEquals(az.calls[1][4], second);
      assertEquals(az.calls.length, 2);
      assertEquals(writes.map((w) => [w.spec, w.name]), [
        [spec, "rg-g--acct1--p1"],
        [spec, "rg-g--acct1--p2"],
        ["listRun", `rg-g--acct1--${child}`],
      ]);
      assertEquals(writes[2].data.truncated, false);
      assertEquals(writes[2].data.count, 2);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} records truncated in data when paging hits the cap`, async () => {
    let n = 0;
    const az = fakeAz(() =>
      ok({
        value: [{ id: `/s/${n}`, name: `x${n++}` }],
        nextLink: "https://management.azure.com/more",
      })
    );
    try {
      const { context, writes, logs } = fakeContext(G);
      const res = await run(model, method, { accountName: "acct1" }, context);
      assertEquals(az.calls.length, 50);
      const summary = writes.find((w) => w.spec === "listRun")!;
      assertEquals(summary.data.truncated, true);
      assertEquals(res.truncated, true);
      assertEquals(
        logs.some((l) =>
          l.level === "info" && l.message.startsWith("WARNING:")
        ),
        true,
      );
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires a resource group and surfaces az rest errors`, async () => {
    const az = fakeAz(() => fail("ERROR: Not Found(404)"));
    try {
      const { context, writes } = fakeContext({ subscriptionId: SUB });
      await assertRejects(
        () => run(model, method, { accountName: "a" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      await assertRejects(
        () =>
          run(model, method, { accountName: "a", resourceGroup: "r" }, context),
        Error,
        "az rest --method failed",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

const regionSnapshots: Array<[string, string, string, string]> = [
  ["listModels", "model", "modelCatalog", "models"],
  ["listUsage", "usage", "usage", "usages"],
];
for (const [method, verb, spec, key] of regionSnapshots) {
  Deno.test(`${method} writes a single ${spec} snapshot`, async () => {
    const az = fakeAz(() => ok([{ name: "x" }, { name: "y" }]));
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { location: "EastUS2" }, context);
      assertEquals(az.calls[0], [
        "cognitiveservices",
        verb,
        "list",
        "--location",
        "EastUS2",
        ...SUBTAIL,
      ]);
      assertEquals(writes, [{
        spec,
        name: "eastus2",
        data: {
          location: "EastUS2",
          count: 2,
          [key]: [{ name: "x" }, { name: "y" }],
        },
      }]);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires location and surfaces az errors`, async () => {
    const az = fakeAz(() => fail("ERROR: InvalidLocation"));
    try {
      const { context, writes } = fakeContext(G);
      await assertRejects(() => run(model, method, {}, context));
      assertEquals(az.calls.length, 0);
      await assertRejects(
        () => run(model, method, { location: "mars" }, context),
        Error,
        "InvalidLocation",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

Deno.test("subscription-accessible check passes and fails", async () => {
  const check = (model as unknown as {
    checks: Record<
      string,
      { execute: (c: unknown) => Promise<{ pass: boolean; errors?: string[] }> }
    >;
  }).checks["subscription-accessible"];
  const az = fakeAz((_a, i) => i === 0 ? ok({ id: SUB }) : fail("ERROR: x"));
  try {
    const { context } = fakeContext(G);
    assertEquals((await check.execute(context)).pass, true);
    assertEquals(az.calls[0], ["account", "show", ...SUBTAIL]);
    const r = await check.execute(context);
    assertEquals(r.pass, false);
    assertEquals(r.errors?.[0].includes(SUB), true);
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: createDeployment plans by default", async () => {
  await assertGate({
    model,
    method: "createDeployment",
    args: { ...DEPLOY, resourceGroup: "rg" },
    az: (a) =>
      a.includes("show")
        ? { code: 1, stderr: "ERROR: (DeploymentNotFound) not found" }
        : ok({ id: "/s/chat", name: "chat" }),
  });
});

Deno.test("gate: deleteDeployment needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "deleteDeployment",
    args: { accountName: "acct1", deploymentName: "chat", resourceGroup: "rg" },
    destructive: true,
  });
});

Deno.test("listConnections stores connections with credentials redacted", async () => {
  const az = fakeAz(() =>
    ok({
      value: [{
        id: "/s/c1",
        name: "c1",
        properties: {
          category: "AzureOpenAI",
          target: "https://acme.example.com/?sig=SAS-SECRET",
          authType: "ApiKey",
          credentials: { key: "KEY-SECRET" },
          metadata: { apiKey: "META-SECRET", region: "eastus2" },
        },
      }],
    })
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listConnections", { accountName: "acct1" }, context);
    const stored = JSON.stringify(writes[0].data);
    for (const secret of ["KEY-SECRET", "META-SECRET", "SAS-SECRET"]) {
      assert(!stored.includes(secret), `${secret} must not be stored`);
    }
    const props = writes[0].data.properties as Record<string, unknown>;
    assertEquals(props.credentials, "<redacted>");
    assertEquals(props.category, "AzureOpenAI");
    assertEquals(
      (props.metadata as Record<string, unknown>).region,
      "eastus2",
    );
  } finally {
    az.restore();
  }
});
