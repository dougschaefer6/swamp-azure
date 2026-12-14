import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./ad_group.ts";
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

const TOKEN = ok({ accessToken: "fake-token" });

Deno.test("ad_group exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "addMember",
    "create",
    "delete",
    "get",
    "list",
    "listMembers",
    "removeMember",
    "sync",
    "update",
  ]);
});

Deno.test("list passes --filter and writes each group", async () => {
  const az = fakeAz(() => ok([{ id: "G1" }, { id: "g2" }]));
  try {
    const { context, writes } = fakeContext({});
    const res = await run(model, "list", { filter: "x eq 1" }, context);
    assertEquals(az.calls[0], [
      "ad",
      "group",
      "list",
      "--filter",
      "x eq 1",
      "--output",
      "json",
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["group", "g1"],
      ["group", "g2"],
    ]);
    assertEquals(res.dataHandles?.length, 2);
  } finally {
    az.restore();
  }
});

Deno.test("list without filter omits --filter; fails on az error", async () => {
  const az = fakeAz((_a, i) => i === 0 ? ok([]) : fail("ERROR: denied"));
  try {
    const { context } = fakeContext({});
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], ["ad", "group", "list", "--output", "json"]);
    await assertRejects(() => run(model, "list", {}, context), Error, "denied");
  } finally {
    az.restore();
  }
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows the group and writes it`, async () => {
    const az = fakeAz(routes([
      ["ad group show --group AV", ok({ id: "GID", displayName: "AV" })],
    ]));
    try {
      const { context, writes } = fakeContext({});
      await run(model, method, { group: "AV" }, context);
      assertEquals(writes, [{
        spec: "group",
        name: "gid",
        data: { id: "GID", displayName: "AV" },
      }]);
      assertEquals(az.calls[0].includes("--subscription"), false);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} rejects missing group and az failure`, async () => {
    const az = fakeAz(() => fail("ERROR: not found"));
    try {
      const { context, writes } = fakeContext({});
      await assertRejects(() => run(model, method, {}, context));
      assertEquals(az.calls.length, 0);
      await assertRejects(
        () => run(model, method, { group: "x" }, context),
        Error,
        "az ad group failed",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

Deno.test("listMembers writes each member", async () => {
  const az = fakeAz(() => ok([{ id: "U1" }]));
  try {
    const { context, writes } = fakeContext({});
    await run(model, "listMembers", { group: "AV" }, context);
    assertEquals(az.calls[0].slice(0, 6), [
      "ad",
      "group",
      "member",
      "list",
      "--group",
      "AV",
    ]);
    assertEquals(writes, [{
      spec: "member",
      name: "av--u1",
      data: { id: "U1" },
    }]);
  } finally {
    az.restore();
  }
});

Deno.test("listMembers fails on az error", async () => {
  const az = fakeAz(() => fail("ERROR: forbidden"));
  try {
    const { context } = fakeContext({});
    await assertRejects(
      () => run(model, "listMembers", { group: "AV" }, context),
      Error,
      "forbidden",
    );
  } finally {
    az.restore();
  }
});

Deno.test("addMember sends member add; already-exists is idempotent", async () => {
  const az = fakeAz((_a, i) =>
    i === 0
      ? ok()
      : fail("ERROR: One or more added object references already exist")
  );
  try {
    const { context } = fakeContext({});
    const r1 = await run(
      model,
      "addMember",
      { group: "AV", memberId: "U1", dryRun: false },
      context,
    );
    assertEquals(az.calls[0], [
      "ad",
      "group",
      "member",
      "add",
      "--group",
      "AV",
      "--member-id",
      "U1",
      "--output",
      "json",
    ]);
    assertEquals(r1.dataHandles, []);
    const r2 = await run(
      model,
      "addMember",
      { group: "AV", memberId: "U1", dryRun: false },
      context,
    );
    assertEquals(r2.dataHandles, []);
  } finally {
    az.restore();
  }
});

Deno.test("addMember rethrows other errors and validates args", async () => {
  const az = fakeAz(() => fail("ERROR: Insufficient privileges"));
  try {
    const { context } = fakeContext({});
    await assertRejects(() =>
      run(model, "addMember", { group: "AV", dryRun: false }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        run(
          model,
          "addMember",
          { group: "AV", memberId: "U1", dryRun: false },
          context,
        ),
      Error,
      "Insufficient privileges",
    );
  } finally {
    az.restore();
  }
});

Deno.test("removeMember sends member remove; member not-found is idempotent when the group exists", async () => {
  const az = fakeAz((a, i) =>
    i === 0
      ? ok()
      : a.join(" ").startsWith("ad group show")
      ? ok({ id: "G1", displayName: "AV" })
      : fail("ERROR: does not exist")
  );
  try {
    const { context } = fakeContext({});
    await run(model, "removeMember", {
      group: "AV",
      memberId: "U1",
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(az.calls[0].slice(0, 8), [
      "ad",
      "group",
      "member",
      "remove",
      "--group",
      "AV",
      "--member-id",
      "U1",
    ]);
    const r = await run(
      model,
      "removeMember",
      { group: "AV", memberId: "U1", dryRun: false, confirm: true },
      context,
    );
    assertEquals(r.dataHandles, []);
    assertEquals(az.calls[2].slice(0, 5), [
      "ad",
      "group",
      "show",
      "--group",
      "AV",
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("removeMember fails when the group itself does not exist", async () => {
  const az = fakeAz(() =>
    fail(
      "ERROR: Resource 'AV-typo' does not exist or one of its queried reference-property objects are not present.",
    )
  );
  try {
    const { context, logs } = fakeContext({});
    await assertRejects(
      () =>
        run(model, "removeMember", {
          group: "AV-typo",
          memberId: "U1",
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "Group AV-typo could not be found, so nothing was removed",
    );
    assertEquals(az.calls.length, 2);
    assertEquals(
      logs.some((l) => l.message.includes("nothing to remove")),
      false,
    );
  } finally {
    az.restore();
  }
});

Deno.test("removeMember rethrows other errors", async () => {
  const az = fakeAz(() => fail("ERROR: throttled"));
  try {
    const { context } = fakeContext({});
    await assertRejects(
      () =>
        run(model, "removeMember", {
          group: "AV",
          memberId: "U1",
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "throttled",
    );
  } finally {
    az.restore();
  }
});

Deno.test("create builds args with description and writes the group", async () => {
  const az = fakeAz(() => ok({ id: "NEW", displayName: "AV" }));
  try {
    const { context, writes } = fakeContext({});
    await run(model, "create", {
      displayName: "AV",
      mailNickname: "av",
      description: "d",
      dryRun: false,
    }, context);
    assertEquals(az.calls[0], [
      "ad",
      "group",
      "create",
      "--display-name",
      "AV",
      "--mail-nickname",
      "av",
      "--description",
      "d",
      "--output",
      "json",
    ]);
    assertEquals(writes[0].name, "new");
  } finally {
    az.restore();
  }
});

Deno.test("create converges on an existing group by mailNickname", async () => {
  const az = fakeAz(routes([
    ["ad group create", fail("ERROR: Conflict: already exists")],
    ["ad group list --filter mailNickname eq 'av'", ok([{ id: "OLD" }])],
  ]));
  try {
    const { context, writes } = fakeContext({});
    await run(
      model,
      "create",
      { displayName: "AV", mailNickname: "av", dryRun: false },
      context,
    );
    assertEquals(az.calls.length, 2);
    assertEquals(writes[0].data, { id: "OLD" });
  } finally {
    az.restore();
  }
});

Deno.test("create rethrows conflict when no existing group is found, and other errors", async () => {
  const az = fakeAz(routes([
    ["--mail-nickname av", fail("ERROR: Conflict")],
    ["ad group list", ok([])],
    ["--mail-nickname bad", fail("ERROR: Bad request")],
  ]));
  try {
    const { context, writes } = fakeContext({});
    await assertRejects(
      () =>
        run(
          model,
          "create",
          { displayName: "AV", mailNickname: "av", dryRun: false },
          context,
        ),
      Error,
      "Conflict",
    );
    await assertRejects(
      () =>
        run(
          model,
          "create",
          { displayName: "AV", mailNickname: "bad", dryRun: false },
          context,
        ),
      Error,
      "Bad request",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("update defaults to dryRun: reads only, no Graph PATCH", async () => {
  const az = fakeAz(() => ok({ id: "GID", displayName: "AV" }));
  const f = fakeFetch(() => json({}));
  try {
    const { context, writes } = fakeContext({});
    await run(model, "update", { group: "AV", securityEnabled: true }, context);
    assertEquals(f.calls.length, 0);
    assertEquals(az.calls.length, 1);
    assertEquals(az.calls[0].slice(0, 5), [
      "ad",
      "group",
      "show",
      "--group",
      "AV",
    ]);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "plannedChange");
    assertEquals(writes[0].name, "update-gid");
    assertEquals(writes[0].data.current, { id: "GID", displayName: "AV" });
    assertEquals(writes[0].data.calls, [{
      kind: "http",
      method: "PATCH",
      url: "https://graph.microsoft.com/v1.0/groups/GID",
      body: { securityEnabled: true },
    }]);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("create escapes quotes in mailNickname when converging", async () => {
  const az = fakeAz(routes([
    ["ad group create", fail("ERROR: Request_BadRequest: already exists")],
    ["ad group list", ok([{ id: "OLD" }])],
  ]));
  try {
    const { context } = fakeContext({});
    await run(
      model,
      "create",
      { displayName: "AV", mailNickname: "o'brien", dryRun: false },
      context,
    );
    const list = az.calls[1];
    assertEquals(
      list[list.indexOf("--filter") + 1],
      "mailNickname eq 'o''brien'",
    );
  } finally {
    az.restore();
  }
});

Deno.test("create does not treat AnotherOperationInProgress as already exists", async () => {
  const az = fakeAz(routes([
    ["ad group create", fail("ERROR: (Conflict) AnotherOperationInProgress")],
  ]));
  try {
    const { context, writes } = fakeContext({});
    await assertRejects(
      () =>
        run(
          model,
          "create",
          { displayName: "AV", mailNickname: "av", dryRun: false },
          context,
        ),
      Error,
      "AnotherOperationInProgress",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("update with dryRun=false PATCHes Graph and verifies read-back", async () => {
  const az = fakeAz(routes([
    ["account get-access-token", TOKEN],
    ["ad group show --group AV", ok({ id: "GID", securityEnabled: false })],
    [
      "ad group show --group GID",
      ok({ id: "GID", securityEnabled: true, description: "d" }),
    ],
  ]));
  const f = fakeFetch(() => new Response(null, { status: 204 }));
  try {
    const { context, writes } = fakeContext({});
    await run(model, "update", {
      group: "AV",
      securityEnabled: true,
      description: "d",
      dryRun: false,
    }, context);
    assertEquals(f.calls.length, 1);
    assertEquals(f.calls[0].method, "PATCH");
    assertEquals(
      f.calls[0].url,
      "https://graph.microsoft.com/v1.0/groups/GID",
    );
    assertEquals(f.calls[0].headers["authorization"], "Bearer fake-token");
    assertEquals(JSON.parse(f.calls[0].body!), {
      securityEnabled: true,
      description: "d",
    });
    assertEquals(writes[0].data.securityEnabled, true);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("update rejects an empty patch before calling az", async () => {
  const az = fakeAz(() => ok({}));
  try {
    const { context } = fakeContext({});
    await assertRejects(
      () => run(model, "update", { group: "AV" }, context),
      Error,
      "at least one of",
    );
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("update surfaces a Graph HTTP error", async () => {
  const az = fakeAz(routes([
    ["account get-access-token", TOKEN],
    ["ad group show", ok({ id: "GID" })],
  ]));
  const f = fakeFetch(() => json({ error: { code: "Forbidden" } }, 403));
  try {
    const { context, writes } = fakeContext({});
    await assertRejects(
      () =>
        run(model, "update", {
          group: "AV",
          displayName: "New",
          dryRun: false,
        }, context),
      Error,
      "returned HTTP 403",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("update fails when read-back does not match the patch", async () => {
  const az = fakeAz(routes([
    ["account get-access-token", TOKEN],
    ["ad group show", ok({ id: "GID", displayName: "Old" })],
  ]));
  const f = fakeFetch(() => new Response(null, { status: 204 }));
  try {
    const { context } = fakeContext({});
    await assertRejects(
      () =>
        run(model, "update", {
          group: "AV",
          displayName: "New",
          dryRun: false,
        }, context),
      Error,
      "reads back as",
    );
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("delete sends group delete; not-found is idempotent; other errors throw", async () => {
  const az = fakeAz((_a, i) =>
    i === 0
      ? ok()
      : i === 1
      ? fail("ERROR: ResourceNotFound")
      : fail("ERROR: denied")
  );
  try {
    const { context } = fakeContext({});
    await run(
      model,
      "delete",
      { group: "AV", dryRun: false, confirm: true },
      context,
    );
    assertEquals(az.calls[0].slice(0, 5), [
      "ad",
      "group",
      "delete",
      "--group",
      "AV",
    ]);
    await run(
      model,
      "delete",
      { group: "AV", dryRun: false, confirm: true },
      context,
    );
    await assertRejects(
      () =>
        run(
          model,
          "delete",
          { group: "AV", dryRun: false, confirm: true },
          context,
        ),
      Error,
      "denied",
    );
  } finally {
    az.restore();
  }
});

Deno.test("directory-access check passes and fails with az", async () => {
  const check = (model as unknown as {
    checks: Record<
      string,
      { execute: (c: unknown) => Promise<{ pass: boolean; errors?: string[] }> }
    >;
  }).checks["directory-access"];
  const az = fakeAz((_a, i) =>
    i === 0 ? ok({ id: "me" }) : fail("ERROR: login")
  );
  try {
    assertEquals((await check.execute({})).pass, true);
    assertEquals(az.calls[0].slice(0, 3), ["ad", "signed-in-user", "show"]);
    const r = await check.execute({});
    assertEquals(r.pass, false);
    assertEquals(r.errors?.[0].includes("No Entra directory access"), true);
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: addMember and create plan by default", async () => {
  const plan = await assertGate({
    model,
    method: "addMember",
    args: { group: "AV", memberId: "00000000-0000-0000-0000-000000000001" },
    globalArgs: {},
  });
  assertEquals(
    (plan.calls as Array<{ args: string[] }>)[0].args.slice(0, 4),
    ["ad", "group", "member", "add"],
  );
  await assertGate({
    model,
    method: "create",
    args: { displayName: "Acme AV", mailNickname: "acme-av" },
    az: () => ok({ id: "00000000-0000-0000-0000-000000000002" }),
    globalArgs: {},
  });
});

Deno.test("gate: removeMember and delete need dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "removeMember",
    args: { group: "AV", memberId: "00000000-0000-0000-0000-000000000001" },
    destructive: true,
    globalArgs: {},
  });
  await assertGate({
    model,
    method: "delete",
    args: { group: "AV" },
    destructive: true,
    globalArgs: {},
  });
});
