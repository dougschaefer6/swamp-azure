/**
 * Regression tests for the 2026-12-14 hardening fixes in models whose main
 * test files live elsewhere: CLI flags az actually accepts, idempotent
 * deletes, a truncated ARM pager, argument validation, a partial audit that
 * says it is partial, and abortable Cost Management backoff.
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model as keyVault } from "./key_vault.ts";
import { model as loadBalancer } from "./load_balancer.ts";
import { model as managedIdentity } from "./managed_identity.ts";
import { model as aiFoundry } from "./ai_foundry.ts";
import { model as monitor } from "./monitor.ts";
import { model as cost } from "./cost.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  fakeFetch,
  flag,
  json,
  ok,
  routes,
  run,
  SUB,
} from "./_test_fakes_b.ts";

const G = { subscriptionId: SUB, resourceGroup: "rg-acme" };

Deno.test("key vault delete does not pass --yes, which az keyvault delete rejects", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context } = fakeContext(G);
    await run(keyVault, "delete", {
      name: "kv-acme",
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(az.calls[0].slice(0, 4), [
      "keyvault",
      "delete",
      "--name",
      "kv-acme",
    ]);
    assertEquals(az.calls[0].includes("--yes"), false);
  } finally {
    az.restore();
  }
});

for (
  const [label, m, verb] of [
    ["load balancer", loadBalancer, ["network", "lb", "delete"]],
    ["managed identity", managedIdentity, ["identity", "delete"]],
  ] as const
) {
  Deno.test(`${label} delete sends no --yes and treats an absent resource as success`, async () => {
    const az = fakeAz(() =>
      fail("ERROR: (ResourceNotFound) The Resource was not found.")
    );
    try {
      const { context, logs, writes } = fakeContext(G);
      const res = await run(m, "delete", {
        name: "acme-x",
        dryRun: false,
        confirm: true,
      }, context);
      assertEquals(az.calls[0].slice(0, verb.length), [...verb]);
      assertEquals(az.calls[0].includes("--yes"), false);
      if (m === loadBalancer) {
        // load balancer delete records the outcome in a deletion record.
        assertEquals(res.dataHandles?.length, 1);
        assertEquals(writes[0].spec, "deletion");
        assertEquals(writes[0].data.outcome, "alreadyAbsent");
      } else {
        assertEquals(res.dataHandles, []);
      }
      assert(logs.some((l) => l.message.includes("already absent")));
    } finally {
      az.restore();
    }
  });

  Deno.test(`${label} delete still surfaces other failures`, async () => {
    const az = fakeAz(() => fail("ERROR: AuthorizationFailed"));
    try {
      const { context } = fakeContext(G);
      await assertRejects(
        () =>
          run(m, "delete", {
            name: "acme-x",
            dryRun: false,
            confirm: true,
          }, context),
        Error,
        "AuthorizationFailed",
      );
    } finally {
      az.restore();
    }
  });
}

Deno.test("ai_foundry listProjects encodes the account name and flags a truncated pager", async () => {
  let page = 0;
  const az = fakeAz(() => {
    page++;
    return ok({
      value: [{ id: `/s/p${page}`, name: `p${page}` }],
      nextLink: `https://management.azure.com/next?page=${page}`,
    });
  });
  try {
    const { context, writes, logs } = fakeContext(G);
    const res = await run(aiFoundry, "listProjects", {
      accountName: "acme ai/x",
    }, context);
    const url = flag(az.calls[0], "--url") ?? "";
    assertStringIncludes(url, "/accounts/acme%20ai%2Fx/projects?api-version=");
    assertStringIncludes(url, "/resourceGroups/rg-acme/");
    assertEquals(az.calls.length, 50);
    assertEquals(writes.length, 51, "50 projects plus the listRun record");
    assertEquals(res.truncated, true);
    assert(logs.some((l) => l.message.includes("TRUNCATED")));
  } finally {
    az.restore();
  }
});

Deno.test("ai_foundry listConnections reports truncated=false when the pager finishes", async () => {
  const az = fakeAz(() => ok({ value: [{ id: "/s/c1", name: "c1" }] }));
  try {
    const { context, writes, logs } = fakeContext(G);
    const res = await run(aiFoundry, "listConnections", {
      accountName: "acme-ai",
    }, context);
    assertEquals(res.truncated, false);
    assertEquals(writes[0].name, "rg-acme--acme-ai--c1");
    assertEquals(logs.some((l) => l.message.includes("TRUNCATED")), false);
  } finally {
    az.restore();
  }
});

Deno.test("monitor setDiagnosticSetting rejects an empty logCategories before any call", async () => {
  const az = fakeAz(() => ok({}));
  try {
    const { context } = fakeContext(G);
    const base = {
      resourceId: "/subscriptions/x/resourceGroups/rg/providers/A/b/c",
      workspaceId: "/subscriptions/x/resourceGroups/rg/providers/W/w/law",
    };
    await assertRejects(() =>
      run(
        monitor,
        "setDiagnosticSetting",
        { ...base, logCategories: [] },
        context,
      )
    );
    await assertRejects(() =>
      run(
        monitor,
        "setDiagnosticSetting",
        { ...base, logCategories: [""] },
        context,
      )
    );
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

const FW =
  "/subscriptions/x/resourceGroups/rg-acme/providers/Microsoft.Network/azureFirewalls/fw-a";

Deno.test("cost auditNetworkSpend records a per-firewall failure as partial instead of complete", async () => {
  const az = fakeAz(routes([
    ["get-access-token", ok({ accessToken: "fake-token" })],
    [
      "network firewall list",
      ok([
        {
          id: FW,
          name: "fw-a",
          sku: { tier: "Standard" },
          firewallPolicy: { id: "/subscriptions/x/policies/pol-a" },
        },
      ]),
    ],
    ["network vpn-gateway list", ok([])],
  ]));
  const http = fakeFetch((call) =>
    call.url.includes("ruleCollectionGroups")
      ? new Response("boom", { status: 500 })
      : json({ value: [{ id: "diag" }] })
  );
  try {
    const { context, writes, logs } = fakeContext(G);
    await run(cost, "auditNetworkSpend", {}, context);
    const data = writes[0].data;
    assertEquals(data.complete, false);
    const skipped = data.skipped as Array<{ scope: string; error: string }>;
    assertEquals(skipped.map((s) => s.scope), ["firewall/fw-a"]);
    assertStringIncludes(skipped[0].error, "500");
    assert(
      logs.some((l) => l.level === "info" && l.message.includes("INCOMPLETE")),
    );
  } finally {
    http.restore();
    az.restore();
  }
});

Deno.test("cost auditNetworkSpend is complete when every part ran, and names the real window", async () => {
  const az = fakeAz(routes([
    ["network firewall list", ok([])],
    [
      "network vpn-gateway list",
      ok([{
        id: "/subscriptions/x/gw/gw-a",
        name: "gw-a",
        vpnGatewayScaleUnit: 4,
        connections: [],
      }]),
    ],
    [
      "monitor metrics list",
      ok({
        value: [{
          timeseries: [{
            data: [{ maximum: 1_000_000 }],
            metadatavalues: [],
          }],
        }],
      }),
    ],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await run(cost, "auditNetworkSpend", { days: 7 }, context);
    const data = writes[0].data;
    assertEquals(data.complete, true);
    assertEquals(data.skipped, []);
    const findings = data.findings as Array<
      { category: string; detail: string }
    >;
    const oversized = findings.find((f) =>
      f.category === "vpn-gateway-oversized"
    );
    assert(oversized, "expected a vpn-gateway-oversized finding");
    assertStringIncludes(oversized.detail, "over the last 7 days");
    assertEquals(oversized.detail.includes("30 days"), false);
  } finally {
    az.restore();
  }
});

Deno.test("cost queryCosts stops its 429 backoff as soon as the run is aborted", async () => {
  const az = fakeAz(routes([
    ["get-access-token", ok({ accessToken: "fake-token" })],
  ]));
  const http = fakeFetch(() => new Response("throttled", { status: 429 }));
  try {
    const { context } = fakeContext(G);
    const ctl = new AbortController();
    context.signal = ctl.signal;
    const started = Date.now();
    const p = run(cost, "queryCosts", {}, context);
    setTimeout(() => ctl.abort(new Error("cancelled by test")), 20);
    await assertRejects(() => p, Error, "cancelled by test");
    assert(Date.now() - started < 5_000);
    assertEquals(http.calls.length, 1);
  } finally {
    http.restore();
    az.restore();
  }
});
