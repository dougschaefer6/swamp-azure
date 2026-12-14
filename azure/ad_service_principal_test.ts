import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./ad_service_principal.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  fakeFetch,
  type FetchCall,
  json,
  methodNames,
  ok,
  routes,
  run,
} from "./_test_fakes_a.ts";

const GRAPH = "https://graph.microsoft.com/v1.0";
const SP = "sp-1";
const JOB = "job-1";
const JOB_URL = `${GRAPH}/servicePrincipals/${SP}/synchronization/jobs/${JOB}`;

const tokenAz = () =>
  fakeAz(
    routes([["account get-access-token", ok({ accessToken: "fake-token" })]]),
  );

function schemaFixture(): Record<string, unknown> {
  return {
    directories: [
      {
        name: "customappsso",
        objects: [{ name: "User", attributes: [{ name: "userName" }] }],
      },
    ],
    synchronizationRules: [
      {
        objectMappings: [
          {
            sourceObjectName: "User",
            targetObjectName: "urn:user",
            enabled: true,
            attributeMappings: [
              {
                targetAttributeName: "userName",
                source: { expression: "[userPrincipalName]" },
              },
            ],
          },
          {
            sourceObjectName: "Group",
            targetObjectName: "urn:group",
            enabled: true,
          },
        ],
      },
    ],
  };
}

/** Graph fake serving the schema on GET and a configurable PUT status. */
function schemaGraph(putStatus = 204) {
  return fakeFetch((c: FetchCall) => {
    if (c.method === "PUT") {
      return putStatus === 204
        ? new Response(null, { status: 204 })
        : json({ error: { code: "BadRequest" } }, putStatus);
    }
    return json(schemaFixture());
  });
}

Deno.test("ad_service_principal exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "addSynchronizationAttribute",
    "addSynchronizationAttributeMapping",
    "get",
    "getSynchronizationSchema",
    "list",
    "listAppRoleAssignments",
    "listCredentials",
    "listOwners",
    "listSynchronizationJobs",
    "restartSynchronizationJob",
    "sync",
  ]);
});

Deno.test("list builds the bounding flag in precedence order", async () => {
  const az = fakeAz(() => ok([{ id: "S1" }]));
  try {
    const { context, writes } = fakeContext({});
    await run(model, "list", { all: true, displayName: "x" }, context);
    await run(model, "list", { displayName: "x", filter: "f" }, context);
    await run(model, "list", { filter: "f", spn: "s" }, context);
    await run(model, "list", { spn: "s" }, context);
    assertEquals(az.calls.map((c) => c.slice(3, 5)), [
      ["--all", "--output"],
      ["--display-name", "x"],
      ["--filter", "f"],
      ["--spn", "s"],
    ]);
    assertEquals(writes[0], {
      spec: "servicePrincipal",
      name: "s1",
      data: { id: "S1" },
    });
  } finally {
    az.restore();
  }
});

Deno.test("list refuses an unbounded query and surfaces az errors", async () => {
  const az = fakeAz(() => fail("ERROR: denied"));
  try {
    const { context } = fakeContext({});
    await assertRejects(
      () => run(model, "list", {}, context),
      Error,
      "Provide one of all, displayName, filter, or spn",
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "list", { all: true }, context),
      Error,
      "denied",
    );
  } finally {
    az.restore();
  }
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows an SP and writes it`, async () => {
    const az = fakeAz(routes([["ad sp show --id app-1", ok({ id: "OBJ" })]]));
    try {
      const { context, writes } = fakeContext({});
      await run(model, method, { id: "app-1" }, context);
      assertEquals(writes[0].name, "obj");
      assertEquals(az.calls[0].includes("--subscription"), false);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} rejects missing id and az failure`, async () => {
    const az = fakeAz(() => fail("ERROR: not found"));
    try {
      const { context } = fakeContext({});
      await assertRejects(() => run(model, method, {}, context));
      await assertRejects(
        () => run(model, method, { id: "x" }, context),
        Error,
        "az ad sp failed",
      );
    } finally {
      az.restore();
    }
  });
}

Deno.test("listCredentials passes --cert and writes credential metadata", async () => {
  const az = fakeAz(() => ok([{ keyId: "K1", endDateTime: "2027-01-01" }]));
  try {
    const { context, writes } = fakeContext({});
    await run(model, "listCredentials", { id: "x", cert: true }, context);
    assertEquals(az.calls[0].slice(0, 7), [
      "ad",
      "sp",
      "credential",
      "list",
      "--id",
      "x",
      "--cert",
    ]);
    assertEquals(writes[0].spec, "credential");
    assertEquals(writes[0].name, "k1");
  } finally {
    az.restore();
  }
});

Deno.test("listCredentials fails on az error", async () => {
  const az = fakeAz(() => fail("ERROR: nope"));
  try {
    const { context } = fakeContext({});
    await assertRejects(
      () => run(model, "listCredentials", { id: "x" }, context),
      Error,
      "nope",
    );
  } finally {
    az.restore();
  }
});

Deno.test("listOwners writes owners; fails on az error", async () => {
  const az = fakeAz((_a, i) => i === 0 ? ok([{ id: "O1" }]) : fail("ERROR: x"));
  try {
    const { context, writes } = fakeContext({});
    await run(model, "listOwners", { id: "x" }, context);
    assertEquals(az.calls[0].slice(0, 6), [
      "ad",
      "sp",
      "owner",
      "list",
      "--id",
      "x",
    ]);
    assertEquals(writes[0], {
      spec: "owner",
      name: "x--o1",
      data: { id: "O1" },
    });
    await assertRejects(() => run(model, "listOwners", { id: "x" }, context));
  } finally {
    az.restore();
  }
});

Deno.test("listAppRoleAssignments follows nextLink and writes assignments", async () => {
  const az = tokenAz();
  const f = fakeFetch((_c, i) =>
    i === 0
      ? json({
        value: [{ id: "A1", principalId: "P1" }],
        "@odata.nextLink":
          `${GRAPH}/servicePrincipals/${SP}/appRoleAssignedTo?$skiptoken=z`,
      })
      : json({ value: [{ id: "A2", principalId: "P2" }] })
  );
  try {
    const { context, writes } = fakeContext({});
    await run(model, "listAppRoleAssignments", { id: SP }, context);
    assertEquals(f.calls.map((c) => c.url), [
      `${GRAPH}/servicePrincipals/${SP}/appRoleAssignedTo`,
      `${GRAPH}/servicePrincipals/${SP}/appRoleAssignedTo?$skiptoken=z`,
    ]);
    assertEquals(f.calls[0].headers["authorization"], "Bearer fake-token");
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["appRoleAssignment", "a1"],
      ["appRoleAssignment", "a2"],
    ]);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("listAppRoleAssignments fails on HTTP error", async () => {
  const az = tokenAz();
  const f = fakeFetch(() => json({}, 403));
  try {
    const { context, writes } = fakeContext({});
    await assertRejects(
      () => run(model, "listAppRoleAssignments", { id: SP }, context),
      Error,
      "(HTTP 403)",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("listSynchronizationJobs writes jobs and treats 404 as none when the SP exists", async () => {
  const az = tokenAz();
  const f = fakeFetch((c, i) =>
    i === 0
      ? json({ value: [{ id: "J1" }] })
      : c.url.includes("$select=id")
      ? json({ id: SP })
      : json({}, 404)
  );
  try {
    const { context, writes } = fakeContext({});
    await run(model, "listSynchronizationJobs", { id: SP }, context);
    assertEquals(
      f.calls[0].url,
      `${GRAPH}/servicePrincipals/${SP}/synchronization/jobs`,
    );
    assertEquals(writes, [{
      spec: "synchronizationJob",
      name: "j1",
      data: { id: "J1" },
    }]);
    const r = await run(model, "listSynchronizationJobs", { id: SP }, context);
    assertEquals(r.dataHandles, []);
    assertEquals(f.calls[2].url, `${GRAPH}/servicePrincipals/${SP}?$select=id`);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("listSynchronizationJobs fails when the service principal itself is missing", async () => {
  const az = tokenAz();
  const f = fakeFetch(() => json({}, 404));
  try {
    const { context, writes } = fakeContext({});
    await assertRejects(
      () => run(model, "listSynchronizationJobs", { id: SP }, context),
      Error,
      "could not be read (HTTP 404)",
    );
    assertEquals(writes.length, 0);
    assertEquals(f.calls.length, 2);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("listSynchronizationJobs fails on other HTTP errors", async () => {
  const az = tokenAz();
  const f = fakeFetch(() => json({}, 500));
  try {
    const { context } = fakeContext({});
    await assertRejects(
      () => run(model, "listSynchronizationJobs", { id: SP }, context),
      Error,
      "(HTTP 500)",
    );
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("getSynchronizationSchema writes the schema; fails on non-200", async () => {
  const az = tokenAz();
  const f = fakeFetch((_c, i) =>
    i === 0 ? json(schemaFixture()) : json({ error: "x" }, 404)
  );
  try {
    const { context, writes } = fakeContext({});
    await run(
      model,
      "getSynchronizationSchema",
      { id: SP, jobId: JOB },
      context,
    );
    assertEquals(f.calls[0].url, `${JOB_URL}/schema`);
    assertEquals(writes[0].spec, "synchronizationSchema");
    assertEquals(writes[0].name, JOB);
    assertEquals(writes[0].data, schemaFixture());
    await assertRejects(
      () =>
        run(model, "getSynchronizationSchema", { id: SP, jobId: JOB }, context),
      Error,
      "Graph get synchronization schema failed",
    );
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("addSynchronizationAttribute dry-run default sends no PUT", async () => {
  const az = tokenAz();
  const f = schemaGraph();
  try {
    const { context, writes, logs } = fakeContext({});
    await run(model, "addSynchronizationAttribute", {
      id: SP,
      jobId: JOB,
      attributeName: "officelocation",
    }, context);
    assertEquals(f.calls.map((c) => c.method), ["GET"]);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "plannedChange");
    const calls = writes[0].data.calls as Array<
      { method: string; url: string; body: Record<string, unknown> }
    >;
    assertEquals(calls.length, 1);
    assertEquals(calls[0].method, "PUT");
    assertEquals(calls[0].url, `${JOB_URL}/schema`);
    const dirs = calls[0].body.directories as Array<
      { objects: Array<{ attributes: Array<{ name: string }> }> }
    >;
    assertEquals(
      dirs[0].objects[0].attributes.map((a) => a.name).includes(
        "officelocation",
      ),
      true,
    );
    assertEquals(
      logs.some((l) => l.message.startsWith("Dry run:")),
      true,
    );
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("addSynchronizationAttribute with dryRun=false PUTs the extended schema", async () => {
  const az = tokenAz();
  const f = schemaGraph();
  try {
    const { context } = fakeContext({});
    await run(model, "addSynchronizationAttribute", {
      id: SP,
      jobId: JOB,
      attributeName: "officelocation",
      type: "String",
      dryRun: false,
    }, context);
    assertEquals(f.calls.map((c) => c.method), ["GET", "PUT", "GET"]);
    assertEquals(f.calls[1].url, `${JOB_URL}/schema`);
    const put = JSON.parse(f.calls[1].body!);
    const attrs = put.directories[0].objects[0].attributes;
    assertEquals(attrs.length, 2);
    assertEquals(attrs[1].name, "officelocation");
    assertEquals(attrs[1].type, "String");
    assertEquals(attrs[1].mutability, "ReadWrite");
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("addSynchronizationAttribute is idempotent for an existing attribute", async () => {
  const az = tokenAz();
  const f = schemaGraph();
  try {
    const { context } = fakeContext({});
    await run(model, "addSynchronizationAttribute", {
      id: SP,
      jobId: JOB,
      attributeName: "USERNAME",
      dryRun: false,
    }, context);
    assertEquals(f.calls.map((c) => c.method), ["GET"]);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("addSynchronizationAttribute fails on unknown directory/object and PUT error", async () => {
  const az = tokenAz();
  const f = schemaGraph(400);
  try {
    const { context } = fakeContext({});
    await assertRejects(
      () =>
        run(model, "addSynchronizationAttribute", {
          id: SP,
          jobId: JOB,
          attributeName: "a",
          directoryName: "nope",
        }, context),
      Error,
      "Directory 'nope' not in schema; have: customappsso",
    );
    await assertRejects(
      () =>
        run(model, "addSynchronizationAttribute", {
          id: SP,
          jobId: JOB,
          attributeName: "a",
          objectName: "Device",
        }, context),
      Error,
      "Object 'Device' not in directory",
    );
    await assertRejects(
      () =>
        run(model, "addSynchronizationAttribute", {
          id: SP,
          jobId: JOB,
          attributeName: "a",
          dryRun: false,
        }, context),
      Error,
      "Graph schema update failed (HTTP 400)",
    );
    await assertRejects(() =>
      run(model, "addSynchronizationAttribute", {
        id: SP,
        jobId: JOB,
        attributeName: "a",
        type: "Float",
      }, context)
    );
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("addSynchronizationAttributeMapping dry-run default sends no PUT", async () => {
  const az = tokenAz();
  const f = schemaGraph();
  try {
    const { context, writes } = fakeContext({});
    await run(model, "addSynchronizationAttributeMapping", {
      id: SP,
      jobId: JOB,
      sourceAttribute: "physicalDeliveryOfficeName",
      targetAttribute: "officelocation",
    }, context);
    assertEquals(f.calls.map((c) => c.method), ["GET"]);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "plannedChange");
    const calls = writes[0].data.calls as Array<
      { method: string; url: string; body: string }
    >;
    assertEquals(calls[0].method, "PUT");
    assertEquals(calls[0].url, `${JOB_URL}/schema`);
    assertEquals(
      JSON.stringify(calls[0].body).includes("[physicalDeliveryOfficeName]"),
      true,
    );
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("addSynchronizationAttributeMapping with dryRun=false PUTs the mapping", async () => {
  const az = tokenAz();
  const f = schemaGraph();
  try {
    const { context } = fakeContext({});
    await run(model, "addSynchronizationAttributeMapping", {
      id: SP,
      jobId: JOB,
      sourceAttribute: "physicalDeliveryOfficeName",
      targetAttribute: "officelocation",
      flowType: "ObjectAddOnly",
      dryRun: false,
    }, context);
    assertEquals(f.calls.map((c) => c.method), ["GET", "PUT", "GET"]);
    const put = JSON.parse(f.calls[1].body!);
    const maps =
      put.synchronizationRules[0].objectMappings[0].attributeMappings;
    assertEquals(maps.length, 2);
    assertEquals(maps[1].targetAttributeName, "officelocation");
    assertEquals(maps[1].flowType, "ObjectAddOnly");
    assertEquals(maps[1].source.expression, "[physicalDeliveryOfficeName]");
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("addSynchronizationAttributeMapping is idempotent for a mapped target", async () => {
  const az = tokenAz();
  const f = schemaGraph();
  try {
    const { context } = fakeContext({});
    await run(model, "addSynchronizationAttributeMapping", {
      id: SP,
      jobId: JOB,
      sourceAttribute: "mail",
      targetAttribute: "userName",
      dryRun: false,
    }, context);
    assertEquals(f.calls.map((c) => c.method), ["GET"]);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("addSynchronizationAttributeMapping fails on ambiguous mapping and PUT error", async () => {
  const az = tokenAz();
  const f = schemaGraph(500);
  try {
    const { context } = fakeContext({});
    await assertRejects(
      () =>
        run(model, "addSynchronizationAttributeMapping", {
          id: SP,
          jobId: JOB,
          sourceAttribute: "a",
          targetAttribute: "b",
          targetObjectName: "missing",
        }, context),
      Error,
      "found 0",
    );
    await assertRejects(
      () =>
        run(model, "addSynchronizationAttributeMapping", {
          id: SP,
          jobId: JOB,
          sourceAttribute: "a",
          targetAttribute: "b",
          dryRun: false,
        }, context),
      Error,
      "Graph schema update failed (HTTP 500)",
    );
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("restartSynchronizationJob dry-run default only reads the job", async () => {
  const az = tokenAz();
  const f = fakeFetch(() => json({ id: JOB, status: { code: "Active" } }));
  try {
    const { context, writes } = fakeContext({});
    await run(
      model,
      "restartSynchronizationJob",
      { id: SP, jobId: JOB },
      context,
    );
    assertEquals(f.calls.length, 1);
    assertEquals(f.calls[0].method, "GET");
    assertEquals(f.calls[0].url, JOB_URL);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "plannedChange");
    assertEquals(writes[0].data.calls, [{
      kind: "http",
      method: "POST",
      url: `${JOB_URL}/restart`,
      body: { criteria: { resetScope: "Full" } },
    }]);
    assertEquals(writes[0].data.current, {
      id: JOB,
      status: { code: "Active" },
    });
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("restartSynchronizationJob dryRun=false POSTs restart then re-reads", async () => {
  const az = tokenAz();
  const f = fakeFetch((c) =>
    c.method === "POST"
      ? new Response(null, { status: 204 })
      : json({ id: JOB })
  );
  try {
    const { context, writes } = fakeContext({});
    await run(model, "restartSynchronizationJob", {
      id: SP,
      jobId: JOB,
      resetScope: "Watermark",
      dryRun: false,
    }, context);
    assertEquals(f.calls.map((c) => [c.method, c.url]), [
      ["POST", `${JOB_URL}/restart`],
      ["GET", JOB_URL],
    ]);
    assertEquals(JSON.parse(f.calls[0].body!), {
      criteria: { resetScope: "Watermark" },
    });
    assertEquals(writes[0].data, { id: JOB });
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("restartSynchronizationJob fails on dry-run read, restart, and re-read errors", async () => {
  const az = tokenAz();
  let mode = "read";
  const f = fakeFetch((c) => {
    if (mode === "read") return json({}, 404);
    if (mode === "post") return json({ error: "x" }, 409);
    return c.method === "POST"
      ? new Response(null, { status: 204 })
      : json({}, 500);
  });
  try {
    const { context, writes } = fakeContext({});
    await assertRejects(
      () =>
        run(
          model,
          "restartSynchronizationJob",
          { id: SP, jobId: JOB },
          context,
        ),
      Error,
      "failed (HTTP 404)",
    );
    mode = "post";
    const e = await assertRejects(
      () =>
        run(model, "restartSynchronizationJob", {
          id: SP,
          jobId: JOB,
          dryRun: false,
          confirm: true,
        }, context),
      Error,
    );
    assertStringIncludes(e.message, "Graph restart failed");
    mode = "reread";
    await assertRejects(
      () =>
        run(model, "restartSynchronizationJob", {
          id: SP,
          jobId: JOB,
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "re-reading job failed (HTTP 500)",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("sync-schema dry runs plan no call when nothing would change", async () => {
  const az = tokenAz();
  const f = schemaGraph();
  try {
    const { context, writes } = fakeContext({});
    await run(model, "addSynchronizationAttribute", {
      id: SP,
      jobId: JOB,
      attributeName: "USERNAME",
    }, context);
    await run(model, "addSynchronizationAttributeMapping", {
      id: SP,
      jobId: JOB,
      sourceAttribute: "userPrincipalName",
      targetAttribute: "userName",
    }, context);
    assertEquals(f.calls.map((c) => c.method), ["GET", "GET"]);
    assertEquals(writes.map((w) => w.spec), [
      "plannedChange",
      "plannedChange",
    ]);
    assertEquals(writes[0].data.calls, []);
    assertEquals(writes[1].data.calls, []);
    assertEquals(String(writes[0].data.note).startsWith("no change"), true);
  } finally {
    az.restore();
    f.restore();
  }
});

Deno.test("restartSynchronizationJob with resetScope Full needs confirm live; plan is destructive", async () => {
  const az = tokenAz();
  const f = fakeFetch((c) =>
    c.method === "POST"
      ? new Response(null, { status: 204 })
      : json({ id: JOB })
  );
  try {
    const refused = fakeContext({});
    await assertRejects(
      () =>
        run(model, "restartSynchronizationJob", {
          id: SP,
          jobId: JOB,
          dryRun: false,
        }, refused.context),
      Error,
      "confirm",
    );
    assertEquals(f.calls.length, 0, "refused before any Graph call");
    assertEquals(refused.writes.length, 0);

    const dry = fakeContext({});
    await run(model, "restartSynchronizationJob", {
      id: SP,
      jobId: JOB,
    }, dry.context);
    assertEquals(dry.writes[0].data.destructive, true);
    const narrow = fakeContext({});
    await run(model, "restartSynchronizationJob", {
      id: SP,
      jobId: JOB,
      resetScope: "Watermark",
    }, narrow.context);
    assertEquals(narrow.writes[0].data.destructive, false);

    const before = f.calls.length;
    const confirmed = fakeContext({});
    await run(model, "restartSynchronizationJob", {
      id: SP,
      jobId: JOB,
      dryRun: false,
      confirm: true,
    }, confirmed.context);
    assertEquals(f.calls.slice(before).map((c) => c.method), ["POST", "GET"]);
  } finally {
    az.restore();
    f.restore();
  }
});
