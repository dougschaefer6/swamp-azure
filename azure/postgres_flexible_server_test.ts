import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./postgres_flexible_server.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  methodNames,
  ok,
  run,
  SUB,
} from "./_test_fakes_b.ts";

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

Deno.test("postgres_flexible_server exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "get",
    "list",
    "listDatabases",
    "listFirewallRules",
    "sync",
  ]);
});

Deno.test("list without a resource group lists the whole subscription", async () => {
  const az = fakeAz(() => ok([arm("PG-One"), arm("pg-two")]));
  try {
    const { context, writes } = fakeContext();
    const res = await run(model, "list", {}, context);
    assertEquals(az.commands, ["az"]);
    assertEquals(az.calls[0], [
      "postgres",
      "flexible-server",
      "list",
      ...SUFFIX,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["server", "pg-one"],
      ["server", "pg-two"],
    ]);
    assertEquals(res.dataHandles?.length, 2);
  } finally {
    az.restore();
  }
});

Deno.test("list uses the global resource group when no argument is given", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg-g",
    });
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], [
      "postgres",
      "flexible-server",
      "list",
      "--resource-group",
      "rg-g",
      ...SUFFIX,
    ]);
    await run(model, "list", { resourceGroup: "rg-arg" }, context);
    assertEquals(az.calls[1][4], "rg-arg");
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

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows one server and writes it`, async () => {
    const az = fakeAz(() => ok(arm("Pg-Main", { id: "pg-id" })));
    try {
      const { context, writes } = fakeContext();
      await run(
        model,
        method,
        { name: "Pg-Main", resourceGroup: "rg" },
        context,
      );
      assertEquals(az.calls[0], [
        "postgres",
        "flexible-server",
        "show",
        "--name",
        "Pg-Main",
        "--resource-group",
        "rg",
        ...SUFFIX,
      ]);
      assertEquals(writes[0].spec, "server");
      assertEquals(writes[0].name, "pg-main");
      assertEquals(writes[0].data.id, "pg-id");
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires a resource group and surfaces failures`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const { context } = fakeContext();
      await assertRejects(
        () => run(model, method, { name: "pg" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      await assertRejects(
        () => run(model, method, { name: "pg", resourceGroup: "rg" }, context),
        Error,
        "ResourceNotFound",
      );
    } finally {
      az.restore();
    }
  });
}

Deno.test("listDatabases writes server--db instance names", async () => {
  const az = fakeAz(() =>
    ok([{ id: "d1", name: "postgres" }, { id: "d2", name: "AppDb" }])
  );
  try {
    const { context, writes } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg",
    });
    await run(model, "listDatabases", { serverName: "pg1" }, context);
    assertEquals(az.calls[0], [
      "postgres",
      "flexible-server",
      "db",
      "list",
      "--server-name",
      "pg1",
      "--resource-group",
      "rg",
      ...SUFFIX,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["database", "pg1--postgres"],
      ["database", "pg1--appdb"],
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("listDatabases requires a server name and resource group", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext();
    await assertRejects(() => run(model, "listDatabases", {}, context));
    await assertRejects(
      () => run(model, "listDatabases", { serverName: "pg1" }, context),
      Error,
      "resourceGroup is required",
    );
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("listFirewallRules passes --name and writes each rule", async () => {
  const az = fakeAz(() =>
    ok([{
      id: "r1",
      name: "AllowOffice",
      startIpAddress: "192.0.2.1",
      endIpAddress: "192.0.2.10",
    }])
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "listFirewallRules", {
      serverName: "pg1",
      resourceGroup: "rg",
    }, context);
    assertEquals(az.calls[0], [
      "postgres",
      "flexible-server",
      "firewall-rule",
      "list",
      "--server-name",
      "pg1",
      "--resource-group",
      "rg",
      ...SUFFIX,
    ]);
    assertEquals(writes[0].spec, "firewallRule");
    assertEquals(writes[0].name, "pg1--allowoffice");
    assertEquals(writes[0].data.startIpAddress, "192.0.2.1");
  } finally {
    az.restore();
  }
});

Deno.test("listFirewallRules surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: ServerNotFound"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(model, "listFirewallRules", {
          serverName: "pg1",
          resourceGroup: "rg",
        }, context),
      Error,
      "ServerNotFound",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});
