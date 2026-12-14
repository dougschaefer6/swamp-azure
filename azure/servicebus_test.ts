import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./servicebus.ts";
import {
  type AzFake,
  type AzHandler,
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

const RG = { subscriptionId: SUB, resourceGroup: "rg-msg" };

Deno.test("servicebus exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "getNamespace",
    "listNamespaces",
    "listQueues",
    "listSubscriptions",
    "listTopics",
    "syncNamespace",
  ]);
});

Deno.test("listNamespaces scopes to the resource group and writes each namespace", async () => {
  await withAz(() => ok([arm("SB-Acme")]), async (az) => {
    const { context, writes } = fakeContext(RG);
    const res = await run(model, "listNamespaces", {}, context);
    assertEquals(az.calls[0], [
      "servicebus",
      "namespace",
      "list",
      "--resource-group",
      "rg-msg",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [[
      "namespace",
      "sb-acme",
    ]]);
    assertEquals(res.dataHandles?.length, 1);
  });
});

Deno.test("listNamespaces without a resource group is subscription-wide; failure surfaces", async () => {
  await withAz(() => ok([]), async (az) => {
    const { context } = fakeContext();
    await run(model, "listNamespaces", {}, context);
    assertEquals(az.calls[0].includes("--resource-group"), false);
  });
  await withAz(() => fail("ERROR: AuthorizationFailed"), async () => {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "listNamespaces", {}, context),
      Error,
      "AuthorizationFailed",
    );
  });
});

for (const method of ["getNamespace", "syncNamespace"]) {
  Deno.test(`${method} shows one namespace and writes it`, async () => {
    await withAz(
      () => ok(arm("sb-acme", { sku: arm("Standard") })),
      async (az) => {
        const { context, writes } = fakeContext(RG);
        await run(model, method, { name: "SB-Acme" }, context);
        assertEquals(az.calls[0].slice(0, 7), [
          "servicebus",
          "namespace",
          "show",
          "--name",
          "SB-Acme",
          "--resource-group",
          "rg-msg",
        ]);
        assertEquals(writes[0].spec, "namespace");
        assertEquals(writes[0].name, "sb-acme");
      },
    );
  });

  Deno.test(`${method} requires a resource group and surfaces az failures`, async () => {
    await withAz(() => ok({}), async (az) => {
      const { context } = fakeContext();
      await assertRejects(
        () => run(model, method, { name: "sb" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
    });
    await withAz(() => fail("ERROR: ResourceNotFound"), async () => {
      const { context } = fakeContext(RG);
      await assertRejects(
        () => run(model, method, { name: "sb" }, context),
        Error,
        "ResourceNotFound",
      );
    });
  });
}

Deno.test("listQueues writes namespace-queue instances with depth data", async () => {
  await withAz(
    () => ok([arm("Orders", { messageCount: 3 }), arm("audit")]),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "listQueues", { namespaceName: "sb-acme" }, context);
      assertEquals(az.calls[0].slice(0, 7), [
        "servicebus",
        "queue",
        "list",
        "--namespace-name",
        "sb-acme",
        "--resource-group",
        "rg-msg",
      ]);
      assertEquals(writes.map((w) => [w.spec, w.name]), [
        ["queue", "sb-acme--orders"],
        ["queue", "sb-acme--audit"],
      ]);
      assertEquals(writes[0].data.messageCount, 3);
    },
  );
});

Deno.test("listTopics writes namespace-topic instances", async () => {
  await withAz(
    () => ok([arm("events", { subscriptionCount: 2 })]),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "listTopics", { namespaceName: "sb-acme" }, context);
      assertEquals(az.calls[0].slice(0, 5), [
        "servicebus",
        "topic",
        "list",
        "--namespace-name",
        "sb-acme",
      ]);
      assertEquals(writes.map((w) => [w.spec, w.name]), [[
        "topic",
        "sb-acme--events",
      ]]);
    },
  );
});

Deno.test("listSubscriptions passes the topic and writes namespace-topic-sub instances", async () => {
  await withAz(() => ok([arm("Billing")]), async (az) => {
    const { context, writes } = fakeContext(RG);
    await run(model, "listSubscriptions", {
      namespaceName: "sb-acme",
      topicName: "events",
    }, context);
    assertEquals(az.calls[0].slice(0, 11), [
      "servicebus",
      "topic",
      "subscription",
      "list",
      "--namespace-name",
      "sb-acme",
      "--topic-name",
      "events",
      "--resource-group",
      "rg-msg",
      "--output",
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["subscription", "sb-acme--events--billing"],
    ]);
  });
});

for (
  const [method, args] of [
    ["listQueues", { namespaceName: "sb" }],
    ["listTopics", { namespaceName: "sb" }],
    ["listSubscriptions", { namespaceName: "sb", topicName: "t" }],
  ] as Array<[string, Record<string, unknown>]>
) {
  Deno.test(`${method} rejects missing arguments and surfaces az failures`, async () => {
    await withAz(() => ok([]), async (az) => {
      const { context } = fakeContext(RG);
      await assertRejects(() => run(model, method, {}, context));
      const noRg = fakeContext();
      await assertRejects(
        () => run(model, method, args, noRg.context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
    });
    await withAz(() => fail("ERROR: NamespaceNotFound"), async () => {
      const { context, writes } = fakeContext(RG);
      await assertRejects(
        () => run(model, method, args, context),
        Error,
        "NamespaceNotFound",
      );
      assertEquals(writes.length, 0);
    });
  });
}
