import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./managed_identity.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  methodNames,
  ok,
  routes,
  run,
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

/** `show` reports not found (so a create proceeds); everything else replies. */
function absentShow(reply: unknown) {
  return (args: string[]) =>
    args.includes("show")
      ? fail("ERROR: (ResourceNotFound) The Resource was not found.")
      : ok(reply);
}

const SUB = "00000000-0000-0000-0000-000000000004";
const G = { subscriptionId: SUB, resourceGroup: "rg-g" };
const SUBTAIL = ["--output", "json", "--subscription", SUB];
const ISSUER = "https://token.actions.githubusercontent.com";

Deno.test("managed_identity exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "create",
    "createFederatedCredential",
    "delete",
    "deleteFederatedCredential",
    "get",
    "list",
    "listFederatedCredentials",
    "sync",
    "update",
  ]);
});

Deno.test("list scopes to the resource group and writes identities", async () => {
  const az = fakeAz(() => ok([arm("MI-1")]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], [
      "identity",
      "list",
      "--resource-group",
      "rg-g",
      ...SUBTAIL,
    ]);
    assertEquals(writes, [{
      spec: "identity",
      name: "rg-test--mi-1",
      data: arm("MI-1"),
    }]);
  } finally {
    az.restore();
  }
});

Deno.test("list is subscription-wide without a resource group and surfaces errors", async () => {
  const az = fakeAz((_a, i) => i === 0 ? ok([]) : fail("ERROR: denied"));
  try {
    const { context } = fakeContext({ subscriptionId: SUB });
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], ["identity", "list", ...SUBTAIL]);
    await assertRejects(() => run(model, "list", {}, context), Error, "denied");
  } finally {
    az.restore();
  }
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows the identity and writes it`, async () => {
    const az = fakeAz(() => ok(arm("mi1", { principalId: "p-1" })));
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { name: "mi1" }, context);
      assertEquals(az.calls[0], [
        "identity",
        "show",
        "--name",
        "mi1",
        "--resource-group",
        "rg-g",
        ...SUBTAIL,
      ]);
      assertEquals(writes[0].data.principalId, "p-1");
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

Deno.test("create sends location and tags", async () => {
  const az = fakeAz(absentShow(arm("mi1", { clientId: "c-1" })));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "create", {
      name: "mi1",
      location: "eastus2",
      tags: { env: "dev" },
      dryRun: false,
    }, context);
    assertEquals(az.calls[0].slice(0, 2), ["identity", "show"]);
    assertEquals(az.calls[1], [
      "identity",
      "create",
      "--name",
      "mi1",
      "--resource-group",
      "rg-g",
      "--location",
      "eastus2",
      "--tags",
      "env=dev",
      ...SUBTAIL,
    ]);
    assertEquals(writes[0].data.clientId, "c-1");
  } finally {
    az.restore();
  }
});

Deno.test("create validates location and surfaces az errors", async () => {
  const az = fakeAz(() => fail("ERROR: LocationNotAvailable"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(() =>
      run(model, "create", { name: "mi1", dryRun: false }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        run(
          model,
          "create",
          { name: "mi1", location: "x", dryRun: false },
          context,
        ),
      Error,
      "LocationNotAvailable",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("update sets each declared tag and keeps the rest", async () => {
  const az = fakeAz(() => ok(arm("mi1", { tags: { a: "1", b: "2" } })));
  try {
    const { context, writes } = fakeContext(G);
    await run(
      model,
      "update",
      { name: "mi1", tags: { a: "1", b: "2" }, dryRun: false },
      context,
    );
    assertEquals(az.calls[0], [
      "identity",
      "update",
      "--name",
      "mi1",
      "--resource-group",
      "rg-g",
      "--set",
      "tags.a=1",
      "--set",
      "tags.b=2",
      "--force-string",
      ...SUBTAIL,
    ]);
    assertEquals(az.calls[0].includes("--tags"), false);
    assertEquals(writes[0].spec, "identity");
  } finally {
    az.restore();
  }
});

Deno.test("update requires tags and surfaces az errors", async () => {
  const az = fakeAz(() => fail("ERROR: 'update' is misspelled"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(() =>
      run(model, "update", { name: "mi1", dryRun: false }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        run(model, "update", { name: "mi1", tags: {}, dryRun: false }, context),
      Error,
      "at least one tag",
    );
    assertEquals(az.calls.length, 0, "no bare --tags is ever sent");
    await assertRejects(
      () =>
        run(model, "update", {
          name: "mi1",
          tags: { a: "1" },
          dryRun: false,
        }, context),
      Error,
      "misspelled",
    );
  } finally {
    az.restore();
  }
});

Deno.test("listFederatedCredentials names instances identity-credential", async () => {
  const az = fakeAz(() => ok([arm("gh-main", { issuer: ISSUER })]));
  try {
    const { context, writes } = fakeContext(G);
    await run(
      model,
      "listFederatedCredentials",
      { identityName: "MI1" },
      context,
    );
    assertEquals(az.calls[0], [
      "identity",
      "federated-credential",
      "list",
      "--identity-name",
      "MI1",
      "--resource-group",
      "rg-g",
      ...SUBTAIL,
    ]);
    assertEquals(writes[0].spec, "federatedCredential");
    assertEquals(writes[0].name, "rg-g--mi1--gh-main");
  } finally {
    az.restore();
  }
});

Deno.test("listFederatedCredentials surfaces az errors", async () => {
  const az = fakeAz(() => fail("ERROR: ParentResourceNotFound"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "listFederatedCredentials", { identityName: "x" }, context),
      Error,
      "ParentResourceNotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("createFederatedCredential with subject and audiences", async () => {
  const az = fakeAz(absentShow(arm("fc1", { subject: "repo:o/r:ref:main" })));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createFederatedCredential", {
      identityName: "mi1",
      name: "fc1",
      issuer: ISSUER,
      subject: "repo:o/r:ref:main",
      audiences: ["api://AzureADTokenExchange"],
      dryRun: false,
    }, context);
    assertEquals(az.calls[0].slice(0, 3), [
      "identity",
      "federated-credential",
      "show",
    ]);
    assertEquals(az.calls[1], [
      "identity",
      "federated-credential",
      "create",
      "--name",
      "fc1",
      "--identity-name",
      "mi1",
      "--resource-group",
      "rg-g",
      "--issuer",
      ISSUER,
      "--subject",
      "repo:o/r:ref:main",
      "--audiences",
      "api://AzureADTokenExchange",
      ...SUBTAIL,
    ]);
    assertEquals(writes[0].name, "rg-g--mi1--fc1");
  } finally {
    az.restore();
  }
});

Deno.test("createFederatedCredential with a claims-matching expression", async () => {
  const az = fakeAz(absentShow(arm("fc2")));
  try {
    const { context } = fakeContext(G);
    const expr = "claims['sub'] matches 'repo:o/*'";
    await run(model, "createFederatedCredential", {
      identityName: "mi1",
      name: "fc2",
      issuer: ISSUER,
      claimsMatchingExpression: expr,
      dryRun: false,
    }, context);
    const c = az.calls[1];
    assertEquals(c.includes("--subject"), false);
    assertEquals(c.slice(11, 15), [
      "--claims-matching-expression-value",
      expr,
      "--claims-matching-expression-version",
      "1",
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("createFederatedCredential requires exactly one of subject/expression", async () => {
  const az = fakeAz(() => ok({}));
  try {
    const { context } = fakeContext(G);
    const base = { identityName: "mi1", name: "fc", issuer: ISSUER };
    await assertRejects(
      () => run(model, "createFederatedCredential", base, context),
      Error,
      "exactly one",
    );
    await assertRejects(
      () =>
        run(model, "createFederatedCredential", {
          ...base,
          subject: "s",
          claimsMatchingExpression: "e",
          dryRun: false,
        }, context),
      Error,
      "exactly one",
    );
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

const FC_ARGS = {
  identityName: "mi1",
  name: "fc1",
  issuer: ISSUER,
  subject: "repo:o/r:ref:main",
};
const FC_EXISTING = arm("fc1", {
  issuer: ISSUER,
  subject: "repo:o/r:ref:main",
  audiences: ["api://AzureADTokenExchange"],
  existing: true,
});

Deno.test("createFederatedCredential: an identical existing credential is left alone", async () => {
  const az = fakeAz(routes([
    ["federated-credential show", ok(FC_EXISTING)],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createFederatedCredential", {
      ...FC_ARGS,
      dryRun: false,
    }, context);
    assertEquals(az.calls.length, 1, "only the read");
    assertEquals(writes[0].data.existing, true);
    const dry = fakeContext(G);
    await run(model, "createFederatedCredential", FC_ARGS, dry.context);
    const plan = dry.writes.find((w) => w.spec === "plannedChange")!;
    assertEquals(plan.data.calls, []);
    assertEquals(plan.data.destructive, false);
  } finally {
    az.restore();
  }
});

Deno.test("createFederatedCredential: re-pointing an existing credential needs confirm", async () => {
  const az = fakeAz(routes([
    ["federated-credential show", ok(FC_EXISTING)],
    [
      "federated-credential create",
      ok({ ...FC_EXISTING, subject: "repo:o/other:ref:main" }),
    ],
    [
      "federated-credential update",
      ok({ ...FC_EXISTING, subject: "repo:o/other:ref:main" }),
    ],
  ]));
  try {
    const changed = { ...FC_ARGS, subject: "repo:o/other:ref:main" };
    const dry = fakeContext(G);
    await run(model, "createFederatedCredential", changed, dry.context);
    const plan = dry.writes.find((w) => w.spec === "plannedChange")!;
    assertEquals(plan.data.destructive, true);
    assertEquals(
      (plan.data.current as Record<string, unknown>).subject,
      "repo:o/r:ref:main",
    );
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "createFederatedCredential", {
          ...changed,
          dryRun: false,
        }, context),
      Error,
      "confirm",
    );
    assertEquals(
      az.calls.filter((c) => c.includes("create")).length,
      0,
      "refused before the write",
    );
    assertEquals(writes.length, 0);
    await run(model, "createFederatedCredential", {
      ...changed,
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(
      az.calls.filter((c) => c.includes("create")).length,
      0,
      "an existing credential is changed with update, never re-created",
    );
    const upd = az.calls.filter((c) => c[2] === "update");
    assertEquals(upd.length, 1);
    assertEquals(
      upd[0][upd[0].indexOf("--subject") + 1],
      "repo:o/other:ref:main",
    );
  } finally {
    az.restore();
  }
});

Deno.test("createFederatedCredential: a failed read stops before any write", async () => {
  const az = fakeAz(routes([
    ["federated-credential show", fail("ERROR: (AuthorizationFailed) denied")],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "createFederatedCredential", {
          ...FC_ARGS,
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("create: an identity with different tags needs confirm; same tags sends nothing", async () => {
  const existing = arm(
    "mi1",
    { location: "eastus2", tags: { env: "dev" } },
    "rg-g",
  );
  const az = fakeAz(routes([
    ["identity show", ok(existing)],
    ["identity create", ok(existing)],
  ]));
  try {
    const { context } = fakeContext(G);
    await run(model, "create", {
      name: "mi1",
      location: "East US 2",
      tags: { env: "dev" },
      dryRun: false,
    }, context);
    assertEquals(az.calls.length, 1, "same: only the read");
    await assertRejects(
      () =>
        run(model, "create", {
          name: "mi1",
          location: "eastus2",
          tags: { env: "prod" },
          dryRun: false,
        }, context),
      Error,
      "confirm",
    );
    assertEquals(az.calls.filter((c) => c[1] === "create").length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("deleteFederatedCredential passes --yes", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context } = fakeContext(G);
    const res = await run(model, "deleteFederatedCredential", {
      identityName: "mi1",
      name: "fc1",
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(az.calls[0], [
      "identity",
      "federated-credential",
      "delete",
      "--name",
      "fc1",
      "--identity-name",
      "mi1",
      "--resource-group",
      "rg-g",
      "--yes",
      ...SUBTAIL,
    ]);
    assertEquals(res.dataHandles, []);
  } finally {
    az.restore();
  }
});

Deno.test("deleteFederatedCredential is idempotent on not-found, rethrows others", async () => {
  const az = fakeAz((_a, i) =>
    i === 0 ? fail("ERROR: could not be found") : fail("ERROR: Forbidden")
  );
  try {
    const { context, logs } = fakeContext(G);
    const args = {
      identityName: "mi1",
      name: "fc1",
      dryRun: false,
      confirm: true,
    };
    await run(model, "deleteFederatedCredential", args, context);
    assertEquals(logs.some((l) => l.message.includes("already absent")), true);
    await assertRejects(
      () => run(model, "deleteFederatedCredential", args, context),
      Error,
      "Forbidden",
    );
  } finally {
    az.restore();
  }
});

Deno.test("delete removes the identity", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context } = fakeContext(G);
    const res = await run(model, "delete", {
      name: "mi1",
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(az.calls[0], [
      "identity",
      "delete",
      "--name",
      "mi1",
      "--resource-group",
      "rg-g",
      ...SUBTAIL,
    ]);
    assertEquals(res.dataHandles, []);
  } finally {
    az.restore();
  }
});

Deno.test("delete requires a resource group and surfaces errors", async () => {
  const az = fakeAz(() => fail("ERROR: AuthorizationFailed"));
  try {
    const { context } = fakeContext({ subscriptionId: SUB });
    await assertRejects(
      () =>
        run(
          model,
          "delete",
          { name: "mi1", dryRun: false, confirm: true },
          context,
        ),
      Error,
      "resourceGroup is required",
    );
    await assertRejects(
      () =>
        run(model, "delete", {
          name: "mi1",
          resourceGroup: "r",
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

// --- dry-run-by-default gate ---

Deno.test("gate: create, update and createFederatedCredential plan by default", async () => {
  await assertGate({
    model,
    method: "create",
    args: { name: "mi1", resourceGroup: "rg", location: "eastus2" },
    az: absentShow(arm("mi1", {}, "rg")),
  });
  await assertGate({
    model,
    method: "update",
    args: { name: "mi1", resourceGroup: "rg", tags: { env: "test" } },
    az: () => ok(arm("mi1", {}, "rg")),
  });
  const plan = await assertGate({
    model,
    method: "createFederatedCredential",
    args: {
      identityName: "mi1",
      resourceGroup: "rg",
      name: "fc1",
      issuer: "https://issuer.example.com",
      subject: "repo:acme/app:ref:refs/heads/main",
    },
    az: absentShow(arm("fc1", {}, "rg")),
  });
  assertEquals(
    (plan.calls as Array<{ args: string[] }>)[0].args.slice(0, 3),
    ["identity", "federated-credential", "create"],
  );
});

Deno.test("gate: delete and deleteFederatedCredential need dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "delete",
    args: { name: "mi1", resourceGroup: "rg" },
    destructive: true,
  });
  await assertGate({
    model,
    method: "deleteFederatedCredential",
    args: { identityName: "mi1", resourceGroup: "rg", name: "fc1" },
    destructive: true,
  });
});

Deno.test("subscription-wide list keeps same-named identities in different groups apart", async () => {
  const az = fakeAz(() => ok([arm("mi1", {}, "rg-a"), arm("mi1", {}, "rg-b")]));
  try {
    const { context, writes } = fakeContext({ subscriptionId: SUB });
    await run(model, "list", {}, context);
    assertEquals(writes.map((w) => w.name), ["rg-a--mi1", "rg-b--mi1"]);
  } finally {
    az.restore();
  }
});

/** Realistic `az identity show` output: server-populated ids, extra tags. */
function liveIdentity(tags: Record<string, string>) {
  return {
    clientId: "00000000-0000-0000-0000-000000000011",
    id:
      "/subscriptions/00000000-0000-0000-0000-000000000004/resourcegroups/rg-g/providers/Microsoft.ManagedIdentity/userAssignedIdentities/mi1",
    isolationScope: "None",
    location: "eastus2",
    name: "mi1",
    principalId: "00000000-0000-0000-0000-000000000012",
    resourceGroup: "rg-g",
    systemData: null,
    tags,
    tenantId: "00000000-0000-0000-0000-000000000013",
    type: "Microsoft.ManagedIdentity/userAssignedIdentities",
  };
}

Deno.test("create over a realistic identity: undeclared tags never differ; a declared tag diff updates with --set", async () => {
  const az = fakeAz(routes([
    ["identity show", ok(liveIdentity({ env: "dev", owner: "ops" }))],
    ["identity update", ok(liveIdentity({ env: "prod", owner: "ops" }))],
  ]));
  try {
    for (const extra of [{}, { tags: { env: "dev" } }]) {
      await run(model, "create", {
        name: "mi1",
        location: "East US 2",
        ...extra,
        dryRun: false,
      }, fakeContext(G).context);
    }
    assertEquals(az.calls.every((c) => c[1] === "show"), true);

    const dry = fakeContext(G);
    await run(model, "create", {
      name: "mi1",
      location: "eastus2",
      tags: { env: "prod" },
    }, dry.context);
    const plan = dry.writes[0].data as {
      destructive: boolean;
      calls: Array<{ args: string[] }>;
    };
    assertEquals(plan.destructive, true);
    assertEquals(plan.calls[0].args.slice(0, 2), ["identity", "update"]);
    assertEquals(
      plan.calls[0].args[plan.calls[0].args.indexOf("--set") + 1],
      "tags.env=prod",
    );
    await run(model, "create", {
      name: "mi1",
      location: "eastus2",
      tags: { env: "prod" },
      dryRun: false,
      confirm: true,
    }, fakeContext(G).context);
    assertEquals(az.calls.filter((c) => c[1] === "create").length, 0);
    assertEquals(az.calls.filter((c) => c[1] === "update").length, 1);
  } finally {
    az.restore();
  }
});

Deno.test("create over a realistic identity in another region is refused, naming what a re-create would lose", async () => {
  const az = fakeAz(() => ok(liveIdentity({})));
  try {
    const dry = fakeContext(G);
    await run(
      model,
      "create",
      { name: "mi1", location: "westus" },
      dry.context,
    );
    const plan = dry.writes[0].data as { calls: unknown[]; note: string };
    assertEquals(plan.calls.length, 0);
    assertStringIncludes(plan.note, "role assignment");
    await assertRejects(
      () =>
        run(model, "create", {
          name: "mi1",
          location: "westus",
          dryRun: false,
          confirm: true,
        }, fakeContext(G).context),
      Error,
      "location",
    );
    assertEquals(az.calls.every((c) => c[1] === "show"), true);
  } finally {
    az.restore();
  }
});

Deno.test("createFederatedCredential over realistic output: matching sends nothing, a different issuer updates in place", async () => {
  const live = {
    audiences: ["api://AzureADTokenExchange"],
    claimsMatchingExpression: null,
    id:
      "/subscriptions/00000000-0000-0000-0000-000000000004/resourcegroups/rg-g/providers/Microsoft.ManagedIdentity/userAssignedIdentities/mi1/federatedIdentityCredentials/fc1",
    issuer: ISSUER,
    name: "fc1",
    resourceGroup: "rg-g",
    subject: "repo:o/r:ref:main",
    systemData: null,
    type:
      "Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials",
  };
  const az = fakeAz(routes([
    ["federated-credential show", ok(live)],
    ["federated-credential update", ok(live)],
  ]));
  try {
    await run(model, "createFederatedCredential", {
      ...FC_ARGS,
      dryRun: false,
    }, fakeContext(G).context);
    assertEquals(az.calls.length, 1, "matching: only the read");
    const dry = fakeContext(G);
    await run(model, "createFederatedCredential", {
      ...FC_ARGS,
      issuer: "https://issuer.example.com",
    }, dry.context);
    const plan = dry.writes[0].data as { calls: Array<{ args: string[] }> };
    assertEquals(plan.calls[0].args.slice(0, 3), [
      "identity",
      "federated-credential",
      "update",
    ]);
  } finally {
    az.restore();
  }
});
