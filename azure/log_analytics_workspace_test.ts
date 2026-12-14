import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./log_analytics_workspace.ts";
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

Deno.test("log_analytics_workspace exposes the expected methods", () => {
  assertEquals(methodNames(model), ["get", "list", "sync"]);
});

Deno.test("list scopes to the method resource group over the global one", async () => {
  const az = fakeAz(() => ok([arm("WS-A"), arm("ws-b")]));
  try {
    const { context, writes } = fakeContext(G);
    const res = await run(model, "list", { resourceGroup: "rg-x" }, context);
    assertEquals(az.calls[0], [
      "monitor",
      "log-analytics",
      "workspace",
      "list",
      "--resource-group",
      "rg-x",
      "--output",
      "json",
      "--subscription",
      "sub-1",
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["workspace", "rg-test--ws-a"],
      ["workspace", "rg-test--ws-b"],
    ]);
    assertEquals(res.dataHandles?.length, 2);
  } finally {
    az.restore();
  }
});

Deno.test("list without any resource group lists the subscription", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context, writes } = fakeContext({ subscriptionId: "sub-1" });
    await run(model, "list", {}, context);
    assertEquals(az.calls[0].includes("--resource-group"), false);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("list surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: AuthorizationFailed"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () => run(model, "list", {}, context),
      Error,
      "AuthorizationFailed",
    );
  } finally {
    az.restore();
  }
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows the workspace and writes it`, async () => {
    const az = fakeAz(() => ok(arm("Ws1", { customerId: "c-1" })));
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { name: "Ws1" }, context);
      assertEquals(az.calls[0], [
        "monitor",
        "log-analytics",
        "workspace",
        "show",
        "--name",
        "Ws1",
        "--resource-group",
        "rg-global",
        "--output",
        "json",
        "--subscription",
        "sub-1",
      ]);
      assertEquals(writes, [{
        spec: "workspace",
        name: "rg-global--ws1",
        data: arm("Ws1", { customerId: "c-1" }),
      }]);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires a resource group and fails on az error`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const { context: noRg } = fakeContext({ subscriptionId: "sub-1" });
      await assertRejects(
        () => run(model, method, { name: "w" }, noRg),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      const { context, writes } = fakeContext(G);
      await assertRejects(
        () => run(model, method, { name: "w" }, context),
        Error,
        "ResourceNotFound",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}
