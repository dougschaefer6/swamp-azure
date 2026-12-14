import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./eventgrid.ts";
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
const SOURCE =
  "/subscriptions/sub-1/resourceGroups/rg/providers/Microsoft.EventGrid/topics/t1";

Deno.test("eventgrid exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "getTopic",
    "listSubscriptions",
    "listSystemTopics",
    "listTopics",
    "syncTopic",
  ]);
});

for (
  const [method, noun, spec] of [
    ["listTopics", "topic", "topic"],
    ["listSystemTopics", "system-topic", "systemTopic"],
  ] as const
) {
  Deno.test(`${method} lists ${noun}s in the resource group`, async () => {
    const az = fakeAz(() => ok([arm("T-1"), arm("t-2")]));
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { resourceGroup: "rg-m" }, context);
      assertEquals(az.calls[0], [
        "eventgrid",
        noun,
        "list",
        "--resource-group",
        "rg-m",
        "--output",
        "json",
        "--subscription",
        "sub-1",
      ]);
      assertEquals(writes.map((w) => [w.spec, w.name]), [
        [spec, "rg-test--t-1"],
        [spec, "rg-test--t-2"],
      ]);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} lists the subscription without a group and surfaces az errors`, async () => {
    const az = fakeAz((_a, i) => i === 0 ? ok([]) : fail("ERROR: denied"));
    try {
      const { context } = fakeContext({ subscriptionId: "sub-1" });
      await run(model, method, {}, context);
      assertEquals(az.calls[0].includes("--resource-group"), false);
      await assertRejects(
        () => run(model, method, {}, context),
        Error,
        "denied",
      );
    } finally {
      az.restore();
    }
  });
}

for (const method of ["getTopic", "syncTopic"]) {
  Deno.test(`${method} shows a topic and writes it`, async () => {
    const az = fakeAz(() => ok(arm("Orders", { endpoint: "https://e" })));
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { name: "Orders" }, context);
      assertEquals(az.calls[0], [
        "eventgrid",
        "topic",
        "show",
        "--name",
        "Orders",
        "--resource-group",
        "rg-global",
        "--output",
        "json",
        "--subscription",
        "sub-1",
      ]);
      assertEquals(writes[0].spec, "topic");
      assertEquals(writes[0].name, "rg-global--orders");
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} needs a resource group and fails on az error`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const { context: noRg } = fakeContext({ subscriptionId: "sub-1" });
      await assertRejects(
        () => run(model, method, { name: "t" }, noRg),
        Error,
        "resourceGroup is required",
      );
      const { context, writes } = fakeContext(G);
      await assertRejects(
        () => run(model, method, { name: "t" }, context),
        Error,
        "ResourceNotFound",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

Deno.test("listSubscriptions passes the source resource id", async () => {
  const az = fakeAz(() => ok([arm("Sub-A")]));
  try {
    const { context, writes } = fakeContext(G);
    await run(
      model,
      "listSubscriptions",
      { sourceResourceId: SOURCE },
      context,
    );
    assertEquals(az.calls[0], [
      "eventgrid",
      "event-subscription",
      "list",
      "--source-resource-id",
      SOURCE,
      "--output",
      "json",
      "--subscription",
      "sub-1",
    ]);
    assertEquals(writes, [{
      spec: "subscription",
      name: "rg--t1--sub-a",
      data: arm("Sub-A"),
    }]);
  } finally {
    az.restore();
  }
});

Deno.test("listSubscriptions strips endpoint query strings and redacts secret keys before writing", async () => {
  const raw = arm("Sub-W", {
    destination: {
      endpointType: "WebHook",
      endpointUrl: "https://hooks.example.com/ingest?code=SECRET_CODE&sig=SIG1",
      endpointBaseUrl: "https://hooks.example.com/ingest",
    },
    deliveryWithResourceIdentity: {
      destination: {
        endpointUrl: "https://hooks.example.com/other?token=SECRET_TOKEN",
        azureActiveDirectoryApplicationIdOrUri: "api://example",
      },
    },
    clientSecret: "FAKE-SECRET",
  });
  const az = fakeAz(() => ok([raw]));
  try {
    const { context, writes } = fakeContext(G);
    await run(
      model,
      "listSubscriptions",
      { sourceResourceId: SOURCE },
      context,
    );
    const stored = JSON.stringify(writes[0].data);
    for (
      const secret of ["SECRET_CODE", "SIG1", "SECRET_TOKEN", "FAKE-SECRET"]
    ) {
      assertEquals(
        stored.includes(secret),
        false,
        `${secret} must not be stored`,
      );
    }
    const dest = writes[0].data.destination as Record<string, unknown>;
    assertEquals(dest.endpointUrl, "https://hooks.example.com/ingest");
    assertEquals(dest.endpointType, "WebHook");
    assertEquals(writes[0].data.clientSecret, "<redacted>");
  } finally {
    az.restore();
  }
});

Deno.test("listSubscriptions requires a source id and surfaces az errors", async () => {
  const az = fakeAz(() => fail("ERROR: InvalidResourceId"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(() => run(model, "listSubscriptions", {}, context));
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "listSubscriptions", { sourceResourceId: "x" }, context),
      Error,
      "InvalidResourceId",
    );
  } finally {
    az.restore();
  }
});
