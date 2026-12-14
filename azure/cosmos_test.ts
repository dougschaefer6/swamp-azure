import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./cosmos.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  methodNames,
  ok,
  run,
} from "./_test_fakes_a.ts";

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

const G = { subscriptionId: "sub-1", resourceGroup: "rg-global" };

Deno.test("cosmos exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "get",
    "list",
    "listContainers",
    "listDatabases",
    "sync",
  ]);
});

Deno.test("list writes every account in the resource group", async () => {
  const az = fakeAz(() => ok([arm("Cos-1")]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], [
      "cosmosdb",
      "list",
      "--resource-group",
      "rg-global",
      "--output",
      "json",
      "--subscription",
      "sub-1",
    ]);
    assertEquals(writes, [{
      spec: "account",
      name: "cos-1",
      data: arm("Cos-1"),
    }]);
  } finally {
    az.restore();
  }
});

Deno.test("list surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: denied"));
  try {
    const { context } = fakeContext({ subscriptionId: "sub-1" });
    await assertRejects(() => run(model, "list", {}, context), Error, "denied");
    assertEquals(az.calls[0].includes("--resource-group"), false);
  } finally {
    az.restore();
  }
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows an account and writes it`, async () => {
    const az = fakeAz(() => ok(arm("Cos", { kind: "GlobalDocumentDB" })));
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { name: "Cos", resourceGroup: "rg-m" }, context);
      assertEquals(az.calls[0].slice(0, 6), [
        "cosmosdb",
        "show",
        "--name",
        "Cos",
        "--resource-group",
        "rg-m",
      ]);
      assertEquals(writes[0].name, "cos");
      assertEquals(writes[0].data.kind, "GlobalDocumentDB");
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} needs a resource group and fails on az error`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const { context: noRg } = fakeContext({ subscriptionId: "sub-1" });
      await assertRejects(
        () => run(model, method, { name: "c" }, noRg),
        Error,
        "resourceGroup is required",
      );
      const { context } = fakeContext(G);
      await assertRejects(
        () => run(model, method, { name: "c" }, context),
        Error,
        "ResourceNotFound",
      );
    } finally {
      az.restore();
    }
  });
}

Deno.test("listDatabases names records account-database, falling back to id", async () => {
  const az = fakeAz(() => ok([{ id: "Orders" }, arm("inv", { id: "x" })]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listDatabases", { accountName: "cos" }, context);
    assertEquals(az.calls[0].slice(0, 8), [
      "cosmosdb",
      "sql",
      "database",
      "list",
      "--account-name",
      "cos",
      "--resource-group",
      "rg-global",
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["database", "cos--orders"],
      ["database", "cos--inv"],
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("listDatabases validates and surfaces az errors", async () => {
  const az = fakeAz(() => fail("ERROR: NotFound"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(() => run(model, "listDatabases", {}, context));
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "listDatabases", { accountName: "c" }, context),
      Error,
      "NotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("listContainers passes account and database, names account-db-container", async () => {
  const az = fakeAz(() => ok([{ id: "Items" }]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listContainers", {
      accountName: "cos",
      databaseName: "orders",
    }, context);
    assertEquals(az.calls[0].slice(0, 10), [
      "cosmosdb",
      "sql",
      "container",
      "list",
      "--account-name",
      "cos",
      "--database-name",
      "orders",
      "--resource-group",
      "rg-global",
    ]);
    assertEquals(writes, [{
      spec: "container",
      name: "cos--orders--items",
      data: { id: "Items" },
    }]);
  } finally {
    az.restore();
  }
});

Deno.test("listContainers validates and surfaces az errors", async () => {
  const az = fakeAz(() => fail("ERROR: NotFound"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(() =>
      run(model, "listContainers", { accountName: "c" }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        run(model, "listContainers", {
          accountName: "c",
          databaseName: "d",
        }, context),
      Error,
      "NotFound",
    );
  } finally {
    az.restore();
  }
});
