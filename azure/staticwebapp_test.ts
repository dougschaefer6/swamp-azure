import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./staticwebapp.ts";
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

const RG = { subscriptionId: SUB, resourceGroup: "rg-web" };
const SITE_ID =
  "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-web/providers/Microsoft.Web/staticSites/acme-site";

Deno.test("staticwebapp is read-only and exposes the expected methods", () => {
  assertEquals(methodNames(model), ["get", "list", "listEnvironments", "sync"]);
});

Deno.test("list scopes to the resource group and writes each site", async () => {
  await withAz(
    () => ok([arm("Acme-Site", { defaultHostname: "acme.example.com" })]),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      const res = await run(model, "list", {}, context);
      assertEquals(az.calls[0], [
        "staticwebapp",
        "list",
        "--resource-group",
        "rg-web",
        "--output",
        "json",
        "--subscription",
        SUB,
      ]);
      assertEquals(writes.map((w) => [w.spec, w.name]), [[
        "site",
        "rg-test--acme-site",
      ]]);
      assertEquals(res.dataHandles?.length, 1);
    },
  );
});

Deno.test("list is subscription-wide without a group; failure surfaces", async () => {
  await withAz(() => ok([]), async (az) => {
    const { context } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(az.calls[0].includes("--resource-group"), false);
  });
  await withAz(() => fail("ERROR: AuthorizationFailed"), async () => {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "list", {}, context),
      Error,
      "AuthorizationFailed",
    );
  });
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows the site, with the group only when one is known`, async () => {
    await withAz(() => ok(arm("acme-site")), async (az) => {
      const withRg = fakeContext(RG);
      await run(model, method, { name: "Acme-Site" }, withRg.context);
      assertEquals(az.calls[0].slice(0, 6), [
        "staticwebapp",
        "show",
        "--name",
        "Acme-Site",
        "--resource-group",
        "rg-web",
      ]);
      assertEquals(withRg.writes[0].spec, "site");
      assertEquals(withRg.writes[0].name, "rg-test--acme-site");

      const noRg = fakeContext();
      await run(model, method, { name: "acme-site" }, noRg.context);
      assertEquals(az.calls[1].includes("--resource-group"), false);
      assertEquals(az.calls[1].slice(-2), ["--subscription", SUB]);
    });
  });

  Deno.test(`${method} rejects a missing name and surfaces az failures`, async () => {
    await withAz(() => ok({}), async (az) => {
      const { context } = fakeContext(RG);
      await assertRejects(() => run(model, method, {}, context));
      assertEquals(az.calls.length, 0);
    });
    await withAz(() => fail("ERROR: ResourceNotFound"), async () => {
      const { context, writes } = fakeContext(RG);
      await assertRejects(
        () => run(model, method, { name: "x" }, context),
        Error,
        "ResourceNotFound",
      );
      assertEquals(writes.length, 0);
    });
  });
}

Deno.test("listEnvironments names instances by env name, then buildId, then default", async () => {
  await withAz(
    () =>
      ok([
        arm("Production", {}, "rg-web"),
        { id: `${SITE_ID}/builds/42`, buildId: "42" },
        { id: `${SITE_ID}/builds/default` },
      ]),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "listEnvironments", { name: "acme-site" }, context);
      assertEquals(az.calls[0].slice(0, 7), [
        "staticwebapp",
        "environment",
        "list",
        "--name",
        "acme-site",
        "--resource-group",
        "rg-web",
      ]);
      assertEquals(writes.map((w) => [w.spec, w.name]), [
        ["environment", "rg-web--acme-site--production"],
        ["environment", "rg-web--acme-site--42"],
        ["environment", "rg-web--acme-site--default"],
      ]);
    },
  );
});

Deno.test("listEnvironments rejects a missing name and surfaces failures", async () => {
  await withAz(() => ok([]), async (az) => {
    const { context } = fakeContext(RG);
    await assertRejects(() => run(model, "listEnvironments", {}, context));
    assertEquals(az.calls.length, 0);
  });
  await withAz(() => fail("ERROR: boom"), async () => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () => run(model, "listEnvironments", { name: "x" }, context),
      Error,
      "boom",
    );
  });
});
