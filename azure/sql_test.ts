import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./sql.ts";
import {
  type AzFake,
  type AzHandler,
  type AzReply,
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

const RG = { subscriptionId: SUB, resourceGroup: "rg-data" };

const SERVER_NOT_FOUND =
  "ERROR: (ResourceNotFound) The Resource 'Microsoft.Sql/servers/x' under resource group 'rg' was not found.";

/** `sql server show` reports not-found until a create or update has run. */
function lifecycle(
  record: Record<string, unknown>,
): (args: string[]) => AzReply {
  let created = false;
  return (args) => {
    if (args[2] === "show") {
      return created ? ok(record) : fail(SERVER_NOT_FOUND);
    }
    created = true;
    return ok(record);
  };
}

/** Realistic `az sql server show` output (server defaults, extra tags). */
const liveServer = (over: Record<string, unknown> = {}) => ({
  administratorLogin: "sqladmin",
  administrators: null,
  federatedClientId: null,
  fullyQualifiedDomainName: "sql-new.database.windows.net",
  id:
    `/subscriptions/${SUB}/resourceGroups/rg-data/providers/Microsoft.Sql/servers/sql-new`,
  identity: null,
  kind: "v12.0",
  location: "eastus2",
  minimalTlsVersion: "1.2",
  name: "sql-new",
  publicNetworkAccess: "Disabled",
  resourceGroup: "rg-data",
  restrictOutboundNetworkAccess: "Disabled",
  state: "Ready",
  tags: { env: "test", costCenter: "cc-1" },
  type: "Microsoft.Sql/servers",
  version: "12.0",
  ...over,
});

Deno.test("sql exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "createDatabase",
    "createServer",
    "deleteDatabase",
    "deleteServer",
    "getDatabase",
    "getServer",
    "listDatabases",
    "listServers",
    "syncDatabase",
    "syncServer",
  ]);
});

Deno.test("listServers scopes to the resource group and writes each server", async () => {
  await withAz(() => ok([arm("SQL-Acme")]), async (az) => {
    const { context, writes } = fakeContext(RG);
    await run(model, "listServers", {}, context);
    assertEquals(az.calls[0], [
      "sql",
      "server",
      "list",
      "--resource-group",
      "rg-data",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [["server", "sql-acme"]]);
  });
});

Deno.test("listServers is subscription-wide without a group; failure surfaces", async () => {
  await withAz(() => ok([]), async (az) => {
    const { context } = fakeContext();
    await run(model, "listServers", {}, context);
    assertEquals(az.calls[0].includes("--resource-group"), false);
  });
  await withAz(() => fail("ERROR: AuthorizationFailed"), async () => {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "listServers", {}, context),
      Error,
      "AuthorizationFailed",
    );
  });
});

for (const method of ["getServer", "syncServer"]) {
  Deno.test(`${method} shows the server and writes it`, async () => {
    await withAz(
      () =>
        ok(arm("sql-acme", {
          fullyQualifiedDomainName: "sql-acme.example.com",
        })),
      async (az) => {
        const { context, writes } = fakeContext(RG);
        await run(model, method, { name: "SQL-Acme" }, context);
        assertEquals(az.calls[0].slice(0, 7), [
          "sql",
          "server",
          "show",
          "--name",
          "SQL-Acme",
          "--resource-group",
          "rg-data",
        ]);
        assertEquals(writes[0].spec, "server");
        assertEquals(writes[0].name, "sql-acme");
      },
    );
  });

  Deno.test(`${method} requires a resource group and surfaces failures`, async () => {
    await withAz(() => ok({}), async (az) => {
      const { context } = fakeContext();
      await assertRejects(
        () => run(model, method, { name: "s" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
    });
    await withAz(() => fail("ERROR: ResourceNotFound"), async () => {
      const { context } = fakeContext(RG);
      await assertRejects(
        () => run(model, method, { name: "s" }, context),
        Error,
        "ResourceNotFound",
      );
    });
  });
}

for (const method of ["getDatabase", "syncDatabase"]) {
  Deno.test(`${method} shows the database and writes server--db`, async () => {
    await withAz(() => ok(arm("appdb")), async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(
        model,
        method,
        { name: "AppDb", serverName: "sql-acme" },
        context,
      );
      assertEquals(az.calls[0].slice(0, 9), [
        "sql",
        "db",
        "show",
        "--name",
        "AppDb",
        "--server",
        "sql-acme",
        "--resource-group",
        "rg-data",
      ]);
      assertEquals(writes[0].spec, "database");
      assertEquals(writes[0].name, "sql-acme--appdb");
    });
  });

  Deno.test(`${method} rejects a missing server name and surfaces failures`, async () => {
    await withAz(() => ok({}), async (az) => {
      const { context } = fakeContext(RG);
      await assertRejects(() => run(model, method, { name: "db" }, context));
      assertEquals(az.calls.length, 0);
    });
    await withAz(() => fail("ERROR: DatabaseDoesNotExist"), async () => {
      const { context } = fakeContext(RG);
      await assertRejects(
        () => run(model, method, { name: "db", serverName: "s" }, context),
        Error,
        "DatabaseDoesNotExist",
      );
    });
  });
}

Deno.test("createServer builds admin, TLS, network and tag flags", async () => {
  await withAz(lifecycle(arm("sql-new")), async (az) => {
    const { context, writes } = fakeContext(RG);
    await run(model, "createServer", {
      name: "sql-new",
      location: "eastus2",
      adminUser: "sqladmin",
      adminPassword: "Fake-Pw-1",
      minimalTlsVersion: "1.2",
      publicNetworkAccess: "Disabled",
      tags: { env: "test" },
    }, context);
    assertEquals(az.calls[0].slice(0, 3), ["sql", "server", "show"]);
    const c = az.calls[1];
    assertEquals(c.slice(0, 3), ["sql", "server", "create"]);
    assertEquals(flag(c, "--location"), "eastus2");
    assertEquals(flag(c, "--admin-user"), "sqladmin");
    assertEquals(flag(c, "--admin-password"), "Fake-Pw-1");
    assertEquals(flag(c, "--minimal-tls-version"), "1.2");
    assertEquals(flag(c, "--public-network-access"), "Disabled");
    assertEquals(flag(c, "--tags"), "env=test");
    assertEquals(flag(c, "--subscription"), SUB);
    assertEquals(writes[0].name, "sql-new");
  });
});

Deno.test("createServer accepts TLS 1.3 and plans it", async () => {
  await withAz(lifecycle({}), async (az) => {
    const { context, writes } = fakeContext(RG);
    await runRaw(model, "createServer", {
      name: "s13",
      location: "x",
      adminUser: "u",
      adminPassword: "Fake-Pw-1",
      minimalTlsVersion: "1.3",
    }, context);
    assertEquals(az.calls.length, 1, "dry run only reads");
    assertEquals(az.calls[0].slice(0, 3), ["sql", "server", "show"]);
    const calls = writes[0].data.calls as Array<{ args: string[] }>;
    assertEquals(flag(calls[0].args, "--minimal-tls-version"), "1.3");
  });
});

Deno.test("createServer rejects a bad TLS version and surfaces az failures without leaking the password", async () => {
  const base = {
    name: "s",
    location: "x",
    adminUser: "u",
    adminPassword: "Fake-Pw-1",
  };
  await withAz(() => ok({}), async (az) => {
    const { context } = fakeContext(RG);
    await assertRejects(() =>
      run(model, "createServer", { ...base, minimalTlsVersion: "1.1" }, context)
    );
    await assertRejects(() =>
      run(model, "createServer", { ...base, minimalTlsVersion: "1.0" }, context)
    );
    assertEquals(az.calls.length, 0);
  });
  await withAz(() => fail("ERROR: NameAlreadyExists"), async () => {
    const { context } = fakeContext(RG);
    const err = await assertRejects(
      () => run(model, "createServer", base, context),
      Error,
      "NameAlreadyExists",
    );
    assertEquals(err.message.includes("Fake-Pw-1"), false);
  });
});

Deno.test("deleteServer sends --yes and writes nothing; failure surfaces", async () => {
  await withAz(() => ok(), async (az) => {
    const { context, writes } = fakeContext(RG);
    const res = await run(model, "deleteServer", { name: "sql-old" }, context);
    assertEquals(az.calls[0].slice(0, 8), [
      "sql",
      "server",
      "delete",
      "--name",
      "sql-old",
      "--resource-group",
      "rg-data",
      "--yes",
    ]);
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
  });
  await withAz(() => fail("ERROR: boom"), async () => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () => run(model, "deleteServer", { name: "s" }, context),
      Error,
      "boom",
    );
  });
});

Deno.test("listDatabases writes server--db instances", async () => {
  await withAz(
    () => ok([arm("master"), arm("AppDb")]),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "listDatabases", { serverName: "sql-acme" }, context);
      assertEquals(az.calls[0].slice(0, 7), [
        "sql",
        "db",
        "list",
        "--server",
        "sql-acme",
        "--resource-group",
        "rg-data",
      ]);
      assertEquals(writes.map((w) => w.name), [
        "sql-acme--master",
        "sql-acme--appdb",
      ]);
    },
  );
});

Deno.test("listDatabases requires a resource group and surfaces failures", async () => {
  const { context } = fakeContext();
  await assertRejects(
    () => run(model, "listDatabases", { serverName: "s" }, context),
    Error,
    "resourceGroup is required",
  );
  await withAz(() => fail("ERROR: ParentResourceNotFound"), async () => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () => run(model, "listDatabases", { serverName: "s" }, context),
      Error,
      "ParentResourceNotFound",
    );
  });
});

Deno.test("createDatabase converts GB to bytes and passes edition, compute and zone flags", async () => {
  await withAz(lifecycle(arm("appdb")), async (az) => {
    const { context, writes } = fakeContext(RG);
    await run(model, "createDatabase", {
      name: "appdb",
      serverName: "sql-acme",
      edition: "GeneralPurpose",
      computeModel: "Serverless",
      maxSizeGb: 2,
      zoneRedundant: false,
      tags: { env: "test" },
    }, context);
    assertEquals(az.calls[0].slice(0, 3), ["sql", "db", "show"]);
    const c = az.calls[1];
    assertEquals(c.slice(0, 3), ["sql", "db", "create"]);
    assertEquals(flag(c, "--server"), "sql-acme");
    assertEquals(flag(c, "--edition"), "GeneralPurpose");
    assertEquals(flag(c, "--compute-model"), "Serverless");
    assertEquals(flag(c, "--max-size"), "2147483648");
    assertEquals(flag(c, "--zone-redundant"), "false");
    assertEquals(flag(c, "--tags"), "env=test");
    assertEquals(writes[0].name, "sql-acme--appdb");
  });
});

Deno.test("createDatabase omits unset options, rejects a bad edition and surfaces failures", async () => {
  await withAz(lifecycle(arm("db")), async (az) => {
    const { context } = fakeContext(RG);
    await run(
      model,
      "createDatabase",
      { name: "db", serverName: "s" },
      context,
    );
    for (
      const f of [
        "--edition",
        "--compute-model",
        "--max-size",
        "--zone-redundant",
        "--tags",
      ]
    ) {
      assertEquals(az.calls[1].includes(f), false, f);
    }
    await assertRejects(() =>
      run(model, "createDatabase", {
        name: "db",
        serverName: "s",
        edition: "Gold",
      }, context)
    );
    assertEquals(az.calls.length, 2);
  });
  await withAz(() => fail("ERROR: ElasticPoolNotFound"), async () => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () =>
        run(model, "createDatabase", { name: "db", serverName: "s" }, context),
      Error,
      "ElasticPoolNotFound",
    );
  });
});

Deno.test("deleteDatabase sends --yes and writes nothing; failure surfaces", async () => {
  await withAz(() => ok(), async (az) => {
    const { context, writes } = fakeContext(RG);
    const res = await run(model, "deleteDatabase", {
      name: "db",
      serverName: "s",
    }, context);
    assertEquals(az.calls[0].slice(0, 3), ["sql", "db", "delete"]);
    assertEquals(flag(az.calls[0], "--server"), "s");
    assertEquals(az.calls[0].includes("--yes"), true);
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
  });
  await withAz(() => fail("ERROR: boom"), async () => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () =>
        run(model, "deleteDatabase", { name: "db", serverName: "s" }, context),
      Error,
      "boom",
    );
  });
});

// --- dry-run-by-default gate ---

Deno.test("gate: createServer plans by default and redacts the admin password", async () => {
  const plan = await assertGate({
    model,
    method: "createServer",
    args: {
      name: "sql-new",
      resourceGroup: "rg",
      location: "eastus2",
      adminUser: "sqladmin",
      adminPassword: "Fake-Pw-1",
    },
    az: lifecycle(arm("sql-new", {}, "rg")),
  });
  assertEquals(JSON.stringify(plan).includes("Fake-Pw-1"), false);
});

Deno.test("createServer dry run keeps the admin password out of the plan and the logs", async () => {
  await withAz(lifecycle(arm("sql-new", {}, "rg")), async (az) => {
    const { context, writes, logs } = fakeContext(RG);
    await runRaw(model, "createServer", {
      name: "sql-new",
      location: "eastus2",
      adminUser: "sqladmin",
      adminPassword: "Fake-Pw-1",
    }, context);
    assertEquals(az.calls.length, 1, "only the read");
    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "plannedChange");
    const args = (writes[0].data.calls as Array<{ args: string[] }>)[0].args;
    assertEquals(flag(args, "--admin-password"), "<redacted>");
    assertEquals(JSON.stringify(writes).includes("Fake-Pw-1"), false);
    assertEquals(JSON.stringify(logs).includes("Fake-Pw-1"), false);
  });
});

Deno.test("gate: deleteServer needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "deleteServer",
    args: { name: "sql-new", resourceGroup: "rg" },
    destructive: true,
  });
});

Deno.test("gate: createDatabase plans by default", async () => {
  await assertGate({
    model,
    method: "createDatabase",
    args: { name: "appdb", serverName: "sql-acme", resourceGroup: "rg" },
    az: lifecycle(arm("appdb", {}, "rg")),
  });
});

Deno.test("gate: deleteDatabase needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "deleteDatabase",
    args: { name: "appdb", serverName: "sql-acme", resourceGroup: "rg" },
    destructive: true,
  });
});

// --- createServer over an existing server (realistic az sql server show) ---

const SERVER_ARGS = {
  name: "sql-new",
  location: "East US 2",
  adminUser: "sqladmin",
  adminPassword: "Fake-Pw-1",
  minimalTlsVersion: "1.2",
  publicNetworkAccess: "Disabled",
};

Deno.test("createServer over a matching server sends nothing and never compares or stores the password", async () => {
  for (const extra of [{ tags: { env: "test" } }, {}]) {
    await withAz(() => ok(liveServer()), async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "createServer", { ...SERVER_ARGS, ...extra }, context);
      assertEquals(az.calls.length, 1, "only the read");
      assertEquals(writes[0].spec, "server");
      assertEquals(JSON.stringify(writes).includes("Fake-Pw-1"), false);
    });
  }
});

Deno.test("createServer over a server with a different TLS floor updates only that setting and needs confirm", async () => {
  await withAz(() => ok(liveServer()), async (az) => {
    const plan = fakeContext(RG);
    await runRaw(model, "createServer", {
      ...SERVER_ARGS,
      minimalTlsVersion: "1.3",
    }, plan.context);
    const rec = plan.writes[0].data as {
      destructive: boolean;
      calls: Array<{ args: string[] }>;
    };
    assertEquals(rec.destructive, true);
    const upd = rec.calls[0].args;
    assertEquals(upd.slice(0, 3), ["sql", "server", "update"]);
    assertEquals(flag(upd, "--minimal-tls-version"), "1.3");
    assertEquals(upd.includes("--admin-password"), false);
    await assertRejects(
      () =>
        runRaw(model, "createServer", {
          ...SERVER_ARGS,
          minimalTlsVersion: "1.3",
          dryRun: false,
        }, fakeContext(RG).context),
      Error,
      "confirm",
    );
    await run(model, "createServer", {
      ...SERVER_ARGS,
      minimalTlsVersion: "1.3",
    }, fakeContext(RG).context);
    const verbs = az.calls.map((a) => a[2]);
    assertEquals(verbs.includes("create"), false, "never the create PUT");
    assertEquals(verbs.filter((v) => v === "update").length, 1);
  });
});

Deno.test("createServer over a server with another admin login is refused", async () => {
  await withAz(
    () => ok(liveServer({ administratorLogin: "otheradmin" })),
    async (az) => {
      await assertRejects(
        () => run(model, "createServer", SERVER_ARGS, fakeContext(RG).context),
        Error,
        "databases, firewall rules",
      );
      assertEquals(az.calls.every((a) => a[2] === "show"), true);
    },
  );
});

Deno.test("createServer fails closed on a read error", async () => {
  await withAz(
    () => fail("ERROR: (AuthorizationFailed) denied"),
    async (az) => {
      await assertRejects(
        () => run(model, "createServer", SERVER_ARGS, fakeContext(RG).context),
        Error,
        "AuthorizationFailed",
      );
      assertEquals(az.calls.length, 1);
    },
  );
});

// --- createDatabase over an existing database (realistic az sql db show) ---

/** Realistic `az sql db show` output: server defaults and extra tags. */
const liveDb = (over: Record<string, unknown> = {}) => ({
  id:
    "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-data/providers/Microsoft.Sql/servers/sql-acme/databases/appdb",
  name: "appdb",
  type: "Microsoft.Sql/servers/databases",
  location: "eastus",
  resourceGroup: "rg-data",
  kind: "v12.0,user,vcore,serverless",
  edition: "GeneralPurpose",
  currentServiceObjectiveName: "GP_S_Gen5_2",
  maxSizeBytes: 34359738368,
  zoneRedundant: false,
  status: "Online",
  collation: "SQL_Latin1_General_CP1_CI_AS",
  autoPauseDelay: 60,
  tags: { env: "test", owner: "data-team" },
  ...over,
});

function existingDb(record = liveDb()) {
  return (args: string[]): AzReply =>
    args[2] === "show" || args[2] === "update"
      ? ok(record)
      : fail(`unexpected: ${args.join(" ")}`);
}

const DB = { name: "appdb", serverName: "sql-acme" };

Deno.test("createDatabase over a matching existing database sends nothing", async () => {
  await withAz(existingDb(), async (az) => {
    const { context, writes } = fakeContext(RG);
    await run(model, "createDatabase", {
      ...DB,
      edition: "GeneralPurpose",
      computeModel: "Serverless",
      maxSizeGb: 32,
      tags: { env: "test" },
    }, context);
    assertEquals(az.calls.map((a) => a[2]), ["show"]);
    assertEquals(writes[0].spec, "database");
    assertEquals(writes[0].name, "sql-acme--appdb");
    // A bare re-run (nothing declared) also converges.
    await run(model, "createDatabase", DB, fakeContext(RG).context);
    assertEquals(az.calls.map((a) => a[2]), ["show", "show"]);
  });
});

Deno.test("createDatabase over an existing database updates only the differing fields, with confirm", async () => {
  await withAz(existingDb(), async (az) => {
    await assertRejects(
      () =>
        runRaw(model, "createDatabase", {
          ...DB,
          maxSizeGb: 64,
          tags: { env: "prod" },
          dryRun: false,
        }, fakeContext(RG).context),
      Error,
      "needs confirm: true",
    );
    await run(model, "createDatabase", {
      ...DB,
      maxSizeGb: 64,
      tags: { env: "prod" },
    }, fakeContext(RG).context);
    const upd = az.calls.find((a) => a[2] === "update")!;
    assertEquals(upd.slice(0, 3), ["sql", "db", "update"]);
    assertEquals(flag(upd, "--max-size"), String(64 * 1073741824));
    assertEquals(flag(upd, "--set"), "tags.env=prod");
    assertEquals(upd.includes("--force-string"), true);
    assertEquals(upd.includes("--edition"), false);
    assertEquals(az.calls.some((a) => a[2] === "create"), false);
  });
});

Deno.test("createDatabase refuses a move into Hyperscale and fails closed on a read error", async () => {
  await withAz(existingDb(), async (az) => {
    const dry = fakeContext(RG);
    await runRaw(model, "createDatabase", {
      ...DB,
      edition: "Hyperscale",
    }, dry.context);
    const plan = dry.writes[0].data as { calls: unknown[]; note: string };
    assertEquals(plan.calls, []);
    assertEquals(plan.note.startsWith("Refused:"), true);
    await assertRejects(
      () =>
        run(
          model,
          "createDatabase",
          { ...DB, edition: "Hyperscale" },
          fakeContext(RG).context,
        ),
      Error,
      "Hyperscale",
    );
    assertEquals(az.calls.every((a) => a[2] === "show"), true);
  });
  await withAz(
    () => fail("ERROR: (AuthorizationFailed) denied"),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await assertRejects(
        () => run(model, "createDatabase", DB, context),
        Error,
        "AuthorizationFailed",
      );
      assertEquals(az.calls.length, 1);
      assertEquals(writes, []);
    },
  );
});

Deno.test("createDatabase then a same-args re-run sends no second write", async () => {
  await withAz(lifecycle(liveDb()), async (az) => {
    const args = { ...DB, edition: "GeneralPurpose", maxSizeGb: 32 };
    await run(model, "createDatabase", args, fakeContext(RG).context);
    const first = az.calls.length;
    await run(model, "createDatabase", args, fakeContext(RG).context);
    assertEquals(az.calls.slice(first).map((a) => a[2]), ["show"]);
  });
});
