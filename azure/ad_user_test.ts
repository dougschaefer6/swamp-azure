import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./ad_user.ts";
import { assertGate } from "./_test_gates.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  fakeFetch,
  json,
  methodNames,
  ok,
  routes,
  run,
} from "./_test_fakes_a.ts";

const GRAPH = "https://graph.microsoft.com/v1.0";
const tokenAz = () =>
  fakeAz(
    routes([["account get-access-token", ok({ accessToken: "fake-token" })]]),
  );

Deno.test("ad_user exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "auditDirectoryRoles",
    "get",
    "getMemberGroups",
    "list",
    "listSignIns",
    "listWithManagers",
    "provision",
    "sync",
  ]);
});

Deno.test("list passes --filter and writes each user", async () => {
  const az = fakeAz(() => ok([{ id: "U1" }]));
  try {
    const { context, writes } = fakeContext({});
    await run(model, "list", { filter: "accountEnabled eq true" }, context);
    assertEquals(az.calls[0], [
      "ad",
      "user",
      "list",
      "--filter",
      "accountEnabled eq true",
      "--output",
      "json",
    ]);
    assertEquals(writes, [{ spec: "user", name: "u1", data: { id: "U1" } }]);
  } finally {
    az.restore();
  }
});

Deno.test("list fails on az error", async () => {
  const az = fakeAz(() => fail("ERROR: denied"));
  try {
    const { context, writes } = fakeContext({});
    await assertRejects(() => run(model, "list", {}, context), Error, "denied");
    assertEquals(az.calls[0], ["ad", "user", "list", "--output", "json"]);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows a user and writes it`, async () => {
    const az = fakeAz(routes([
      ["ad user show --id a@example.com", ok({ id: "UID" })],
    ]));
    try {
      const { context, writes } = fakeContext({});
      await run(model, method, { id: "a@example.com" }, context);
      assertEquals(writes[0], {
        spec: "user",
        name: "uid",
        data: { id: "UID" },
      });
      assertEquals(az.calls[0].includes("--subscription"), false);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} rejects missing id and az failure`, async () => {
    const az = fakeAz(() => fail("ERROR: does not exist"));
    try {
      const { context } = fakeContext({});
      await assertRejects(() => run(model, method, {}, context));
      assertEquals(az.calls.length, 0);
      await assertRejects(
        () => run(model, method, { id: "x" }, context),
        Error,
        "az ad user failed",
      );
    } finally {
      az.restore();
    }
  });
}

Deno.test("listWithManagers pages Graph, flattens manager, applies filters", async () => {
  const az = tokenAz();
  const f = fakeFetch((_c, i) =>
    i === 0
      ? json({
        value: [
          {
            id: "A",
            accountEnabled: true,
            jobTitle: "Eng",
            manager: { id: "M", displayName: "Bob Example", extra: 1 },
          },
          { id: "B", accountEnabled: false, jobTitle: "Eng" },
        ],
        "@odata.nextLink": `${GRAPH}/users?$skiptoken=abc`,
      })
      : json({ value: [{ id: "C", accountEnabled: true, jobTitle: " " }] })
  );
  try {
    const { context, writes } = fakeContext({});
    await run(model, "listWithManagers", {
      filter: "department eq 'X'",
      enabledOnly: true,
      requireJobTitle: true,
    }, context);
    assertEquals(f.calls.length, 2);
    assertEquals(f.calls[0].method, "GET");
    assertStringIncludes(f.calls[0].url, `${GRAPH}/users?$select=id,`);
    assertStringIncludes(f.calls[0].url, "&$expand=manager&$top=999");
    assertStringIncludes(
      f.calls[0].url,
      `&$filter=${encodeURIComponent("department eq 'X'")}`,
    );
    assertEquals(f.calls[1].url, `${GRAPH}/users?$skiptoken=abc`);
    assertEquals(f.calls[0].headers["authorization"], "Bearer fake-token");
    assertEquals(writes.length, 1);
    assertEquals(writes[0].data, {
      id: "A",
      accountEnabled: true,
      jobTitle: "Eng",
      managerId: "M",
      managerDisplayName: "Bob Example",
    });
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("listWithManagers surfaces a Graph error", async () => {
  const az = tokenAz();
  const f = fakeFetch(() =>
    json({ error: { code: "Authorization_RequestDenied", message: "no" } }, 403)
  );
  try {
    const { context, writes } = fakeContext({});
    await assertRejects(
      () => run(model, "listWithManagers", {}, context),
      Error,
      "Graph user sweep failed: HTTP 403 Authorization_RequestDenied no",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("getMemberGroups adds --security-enabled-only and writes memberships", async () => {
  const az = fakeAz(() => ok([{ id: "G1", displayName: "g" }]));
  try {
    const { context, writes } = fakeContext({});
    await run(model, "getMemberGroups", {
      id: "u@example.com",
      securityEnabledOnly: true,
    }, context);
    assertEquals(az.calls[0].slice(0, 6), [
      "ad",
      "user",
      "get-member-groups",
      "--id",
      "u@example.com",
      "--security-enabled-only",
    ]);
    assertEquals(writes[0].spec, "membership");
    assertEquals(writes[0].name, "u@example.com--g1");
  } finally {
    az.restore();
  }
});

Deno.test("getMemberGroups fails on az error", async () => {
  const az = fakeAz(() => fail("ERROR: nope"));
  try {
    const { context } = fakeContext({});
    await assertRejects(
      () => run(model, "getMemberGroups", { id: "u" }, context),
      Error,
      "nope",
    );
    assertEquals(az.calls[0].includes("--security-enabled-only"), false);
  } finally {
    az.restore();
  }
});

Deno.test("provision POSTs the user body with a temp password and persists nothing", async () => {
  const az = tokenAz();
  const f = fakeFetch(() => json({ id: "NEWID" }, 201));
  try {
    const { context, writes, logs } = fakeContext({});
    const res = await run(model, "provision", {
      displayName: "Alice Example",
      userPrincipalName: "alice@example.com",
      jobTitle: "Tech",
      department: "Ops",
      usageLocation: "US",
      dryRun: false,
    }, context);
    assertEquals(f.calls.length, 1);
    assertEquals(f.calls[0].method, "POST");
    assertEquals(f.calls[0].url, `${GRAPH}/users`);
    const body = JSON.parse(f.calls[0].body!);
    assertEquals(body.accountEnabled, true);
    assertEquals(body.mailNickname, "alice");
    assertEquals(body.jobTitle, "Tech");
    assertEquals(body.department, "Ops");
    assertEquals(body.usageLocation, "US");
    assertEquals(body.passwordProfile.forceChangePasswordNextSignIn, true);
    const pw = body.passwordProfile.password as string;
    assert(pw.length > 20 && pw.endsWith("Aa1!"));
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
    assert(!JSON.stringify(logs).includes(pw), "password must not be logged");
    // the password is never passed on a command line
    assert(!JSON.stringify(az.calls).includes(pw));
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("provision treats an already-exists Graph error as no change", async () => {
  const az = tokenAz();
  const f = fakeFetch(() =>
    json({
      error: {
        code: "Request_BadRequest",
        message:
          "Another object with the same value for property userPrincipalName already exists.",
      },
    }, 400)
  );
  try {
    const { context } = fakeContext({});
    const res = await run(model, "provision", {
      displayName: "Alice Example",
      userPrincipalName: "alice@example.com",
      mailNickname: "custom",
      accountEnabled: false,
      dryRun: false,
    }, context);
    const body = JSON.parse(f.calls[0].body!);
    assertEquals(body.mailNickname, "custom");
    assertEquals(body.accountEnabled, false);
    assertEquals(res.dataHandles, []);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("provision throws on other Graph errors and validates args", async () => {
  const az = tokenAz();
  const f = fakeFetch(() => json({ error: { code: "Forbidden" } }, 403));
  try {
    const { context } = fakeContext({});
    await assertRejects(() =>
      run(
        model,
        "provision",
        { displayName: "Alice Example", dryRun: false },
        context,
      )
    );
    assertEquals(f.calls.length, 0);
    await assertRejects(
      () =>
        run(model, "provision", {
          displayName: "Alice Example",
          userPrincipalName: "alice@example.com",
          dryRun: false,
        }, context),
      Error,
      "alice@example.com: HTTP 403 Forbidden",
    );
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("listSignIns resolves the user id, windows the range, rolls up by IP", async () => {
  const az = tokenAz();
  const f = fakeFetch((c) => {
    if (c.url.startsWith(`${GRAPH}/users/`)) return json({ id: "UID" });
    return json({
      value: [
        {
          createdDateTime: "2026-01-01T01:00:00Z",
          ipAddress: "192.0.2.1",
          location: { city: "Springfield", state: "XX", countryOrRegion: "US" },
          appDisplayName: "Teams",
          deviceDetail: { displayName: "PC1" },
          status: { errorCode: 0 },
        },
        {
          createdDateTime: "2026-01-01T02:00:00Z",
          ipAddress: "192.0.2.1",
          appDisplayName: "Outlook",
          deviceDetail: {},
          status: { errorCode: 50126 },
        },
      ],
    });
  });
  try {
    const { context, writes } = fakeContext({});
    await run(model, "listSignIns", {
      userPrincipalName: "Alice@Example.com",
      since: "2026-01-01T00:00:00Z",
      until: "2026-01-05T00:00:00Z",
    }, context);
    assertEquals(
      f.calls[0].url,
      `${GRAPH}/users/${encodeURIComponent("Alice@Example.com")}?$select=id`,
    );
    // 4 days at chunkDays=3 -> 2 windows
    const signInCalls = f.calls.filter((c) => c.url.includes("auditLogs"));
    assertEquals(signInCalls.length, 2);
    assertStringIncludes(
      signInCalls[0].url,
      "https://graph.microsoft.com/beta/auditLogs/signIns?$top=500&$filter=",
    );
    assertStringIncludes(
      decodeURIComponent(signInCalls[0].url),
      "userId eq 'UID' and createdDateTime ge 2026-01-01T00:00:00.000Z",
    );
    assertEquals(signInCalls[0].headers["authorization"], "Bearer fake-token");
    assertEquals(writes.length, 1);
    const d = writes[0].data as Record<string, unknown>;
    assertEquals(writes[0].spec, "signIns");
    assertEquals(writes[0].name, "signins-alice@example.com");
    assertEquals(d.count, 4);
    assertEquals(d.truncated, false);
    const byIp = d.byIp as Array<Record<string, unknown>>;
    assertEquals(byIp.length, 1);
    assertEquals(byIp[0].count, 4);
    assertEquals(byIp[0].failures, 2);
    assertEquals(byIp[0].location, "Springfield, XX, US");
    assertEquals(byIp[0].apps, ["Outlook", "Teams"]);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("listSignIns truncates at maxItems", async () => {
  const az = tokenAz();
  const f = fakeFetch((c) =>
    c.url.includes("/users/") ? json({ id: "UID" }) : json({
      value: [
        { createdDateTime: "t1", ipAddress: "192.0.2.1" },
        { createdDateTime: "t2", ipAddress: "192.0.2.2" },
      ],
    })
  );
  try {
    const { context, writes } = fakeContext({});
    await run(model, "listSignIns", {
      userPrincipalName: "a@example.com",
      since: "2026-01-01T00:00:00Z",
      until: "2026-01-02T00:00:00Z",
      maxItems: 1,
    }, context);
    assertEquals(writes[0].data.count, 1);
    assertEquals(writes[0].data.truncated, true);
  } finally {
    az.restore();
    f.restore();
  }
});

for (
  const [label, window, msg] of [
    ["an unparseable since", { since: "last tuesday" }, 'since "last tuesday"'],
    [
      "an unparseable until",
      { since: "2026-01-01T00:00:00Z", until: "soon" },
      'until "soon"',
    ],
    [
      "an inverted window",
      { since: "2026-02-01T00:00:00Z", until: "2026-01-01T00:00:00Z" },
      "must be after since",
    ],
  ] as const
) {
  Deno.test(`listSignIns rejects ${label} before any call`, async () => {
    const az = tokenAz();
    const f = fakeFetch(() => json({ value: [] }));
    try {
      const { context, writes } = fakeContext({});
      await assertRejects(
        () =>
          run(model, "listSignIns", {
            userPrincipalName: "x@example.com",
            ...window,
          }, context),
        Error,
        msg,
      );
      assertEquals(f.calls.length, 0, "no Graph call");
      assertEquals(az.calls.length, 0, "no token acquired");
      assertEquals(writes.length, 0, "no zero-count record written");
    } finally {
      az.restore();
      f.restore();
    }
  });
}

Deno.test("listSignIns fails when the user cannot be resolved", async () => {
  const az = tokenAz();
  const f = fakeFetch(() => json({ error: {} }, 404));
  try {
    const { context, writes } = fakeContext({});
    await assertRejects(
      () =>
        run(model, "listSignIns", {
          userPrincipalName: "x@example.com",
          since: "2026-01-01T00:00:00Z",
        }, context),
      Error,
      "Could not resolve x@example.com: HTTP 404",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("listSignIns surfaces a non-retryable sign-in log error", async () => {
  const az = tokenAz();
  const f = fakeFetch((c) =>
    c.url.includes("/users/") ? json({ id: "UID" }) : json(
      { error: { code: "Authentication_RequestFromNonPremiumTenant" } },
      403,
    )
  );
  try {
    const { context } = fakeContext({});
    await assertRejects(
      () =>
        run(model, "listSignIns", {
          userPrincipalName: "a@example.com",
          since: "2026-01-01T00:00:00Z",
          until: "2026-01-02T00:00:00Z",
        }, context),
      Error,
      "HTTP 403",
    );
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("listSignIns rejects out-of-range chunkDays", async () => {
  const { context } = fakeContext({});
  await assertRejects(() =>
    run(model, "listSignIns", {
      userPrincipalName: "a@example.com",
      since: "2026-01-01T00:00:00Z",
      chunkDays: 31,
    }, context)
  );
});

Deno.test("auditDirectoryRoles combines direct and group-derived roles", async () => {
  const az = tokenAz();
  const f = fakeFetch((c) => {
    if (c.url.includes("/roleManagement/directory/roleAssignments")) {
      return json({
        value: [
          { principalId: "UID", roleDefinition: { displayName: "Reader" } },
          { principalId: "GID", roleDefinition: { displayName: "Admin" } },
          { principalId: "OTHER", roleDefinition: { displayName: "X" } },
        ],
      });
    }
    if (c.url.includes("/transitiveMemberOf")) {
      return json({
        value: [
          {
            id: "GID",
            displayName: "Admins",
            "@odata.type": "#microsoft.graph.group",
          },
          { id: "OTHER", "@odata.type": "#microsoft.graph.directoryRole" },
        ],
      });
    }
    return json({ id: "UID", userPrincipalName: "a@example.com" });
  });
  try {
    const { context, writes } = fakeContext({});
    await run(
      model,
      "auditDirectoryRoles",
      { ids: ["a@example.com"] },
      context,
    );
    assertEquals(
      f.calls[0].url,
      `${GRAPH}/roleManagement/directory/roleAssignments?$expand=roleDefinition&$top=999`,
    );
    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "roleAudit");
    assertEquals(writes[0].data.directRoles, ["Reader"]);
    assertEquals(writes[0].data.inheritedRoles, [
      { role: "Admin", viaGroupId: "GID", viaGroupName: "Admins" },
    ]);
    assertEquals(writes[0].data.effectiveRoles, ["Admin", "Reader"]);
    assertEquals(writes[0].data.complete, true);
    assertEquals(writes[0].data.errors, []);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("auditDirectoryRoles fails on sweep error, unresolvable principal, empty ids", async () => {
  const az = tokenAz();
  let sweepOk = false;
  const f = fakeFetch((c) => {
    if (c.url.includes("roleAssignments")) {
      return sweepOk
        ? json({ value: [] })
        : json({ error: { code: "Forbidden", message: "denied" } }, 403);
    }
    return json({}, 404);
  });
  try {
    const { context } = fakeContext({});
    await assertRejects(() =>
      run(model, "auditDirectoryRoles", { ids: [] }, context)
    );
    assertEquals(f.calls.length, 0);
    await assertRejects(
      () => run(model, "auditDirectoryRoles", { ids: ["a"] }, context),
      Error,
      "Directory role sweep failed: HTTP 403 Forbidden denied",
    );
    sweepOk = true;
    await assertRejects(
      () => run(model, "auditDirectoryRoles", { ids: ["a"] }, context),
      Error,
      "Could not resolve principal 'a': HTTP 404",
    );
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("auditDirectoryRoles records and flags an unreadable membership page", async () => {
  const az = tokenAz();
  const f = fakeFetch((c) => {
    if (c.url.includes("/roleManagement/directory/roleAssignments")) {
      return json({
        value: [
          { principalId: "UID", roleDefinition: { displayName: "Reader" } },
        ],
      });
    }
    if (c.url.includes("/transitiveMemberOf")) {
      return json({ error: { code: "Forbidden", message: "nope" } }, 403);
    }
    return json({ id: "UID", userPrincipalName: "a@example.com" });
  });
  try {
    const { context, writes, logs } = fakeContext({});
    await run(
      model,
      "auditDirectoryRoles",
      { ids: ["a@example.com"] },
      context,
    );
    assertEquals(writes.length, 1);
    assertEquals(writes[0].data.directRoles, ["Reader"]);
    assertEquals(writes[0].data.complete, false);
    assertEquals(writes[0].data.errors, [
      "transitiveMemberOf lookup failed: HTTP 403 Forbidden nope",
    ]);
    assert(
      logs.some((l) =>
        l.level === "info" && l.message.startsWith("WARNING:") &&
        l.message.includes("incomplete")
      ),
    );
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("graph errors with a non-JSON body keep the status", async () => {
  const az = tokenAz();
  const f = fakeFetch(() =>
    new Response("<html>Bad Gateway</html>", { status: 502 })
  );
  try {
    const { context } = fakeContext({});
    await assertRejects(
      () => run(model, "listWithManagers", {}, context),
      Error,
      "HTTP 502 <html>Bad Gateway</html>",
    );
    // GET is idempotent, so the 502 was retried before failing.
    assertEquals(f.calls.length, 3);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("directory-access check passes and fails", async () => {
  const check = (model as unknown as {
    checks: Record<
      string,
      { execute: (c: unknown) => Promise<{ pass: boolean; errors?: string[] }> }
    >;
  }).checks["directory-access"];
  const az = fakeAz((_a, i) => i === 0 ? ok({}) : fail("ERROR: login"));
  try {
    assertEquals((await check.execute({})).pass, true);
    const r = await check.execute({});
    assertEquals(r.pass, false);
    assertStringIncludes(r.errors![0], "login");
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: provision plans by default with no password, posts with dryRun false", async () => {
  const plan = await assertGate({
    model,
    method: "provision",
    args: {
      displayName: "Alice Example",
      userPrincipalName: "alice@example.com",
    },
    az: () => ok({ accessToken: "fake-token" }),
    fetch: () => json({ id: "00000000-0000-0000-0000-000000000003" }, 201),
    globalArgs: {},
  });
  const call = (plan.calls as Array<
    { method: string; url: string; body: Record<string, unknown> }
  >)[0];
  assertEquals(call.method, "POST");
  assertEquals(call.url, `${GRAPH}/users`);
  assertEquals(call.body.userPrincipalName, "alice@example.com");
  assertEquals(call.body.mailNickname, "alice");
  // The password profile never reaches the plan.
  assertEquals(call.body.passwordProfile, "<redacted>");
  assert(!JSON.stringify(plan).includes("Aa1!"));
});

Deno.test("gate: provision dry run acquires no token and sends no request", async () => {
  const az = fakeAz(() => ok({ accessToken: "fake-token" }));
  const f = fakeFetch(() => json({}, 201));
  try {
    const { context, writes } = fakeContext({});
    await run(model, "provision", {
      displayName: "Alice Example",
      userPrincipalName: "alice@example.com",
    }, context);
    assertEquals(az.calls.length, 0);
    assertEquals(f.calls.length, 0);
    assertEquals(writes.map((w) => w.spec), ["plannedChange"]);
  } finally {
    az.restore();
    f.restore();
  }
});
