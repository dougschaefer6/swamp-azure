import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./firewall.ts";
import { assertGate } from "./_test_gates.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  methodNames,
  ok,
  routes,
  run,
} from "./_test_fakes_a.ts";
import type { AzReply } from "./_test_fakes_a.ts";

const NOT_FOUND = "ERROR: (ResourceNotFound) The Resource was not found.";

/** A `show` reply that is not-found on the first read, then `r`. */
function absentThen(r: AzReply): () => AzReply {
  let n = 0;
  return () => (n++ === 0 ? fail(NOT_FOUND) : r);
}

/**
 * Gate fake for a converging create: `show` is not-found until a create has
 * been sent, then returns `record`.
 */
function createGateAz(record: unknown): (a: string[]) => AzReply {
  let created = false;
  return (a) => {
    if (a.includes("create")) {
      created = true;
      return ok({});
    }
    if (a.includes("show")) return created ? ok(record) : fail(NOT_FOUND);
    return ok({});
  };
}

/** Run a gated method live (dryRun false, confirm true): the pre-gate path. */
function runLive(
  m: unknown,
  method: string,
  args: Record<string, unknown>,
  context: Record<string, unknown>,
) {
  return run(m, method, { ...args, dryRun: false, confirm: true }, context);
}

const G = { subscriptionId: "sub-1", resourceGroup: "rg-g" };
const SUB = ["--output", "json", "--subscription", "sub-1"];
const RCG = ["network", "firewall", "policy", "rule-collection-group"];
const RCG_SHOW = [
  ...RCG,
  "show",
  "--name",
  "rcg1",
  "--policy-name",
  "pol1",
  "--resource-group",
  "rg-g",
  ...SUB,
];

/** A complete firewall or policy record, as az returns it. */
function rec(name: string, extra: Record<string, unknown> = {}) {
  return {
    id: `id-${name}`,
    name,
    location: "eastus2",
    resourceGroup: "rg-g",
    ...extra,
  };
}

Deno.test("firewall exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "addFilterCollection",
    "addNatCollection",
    "addRule",
    "create",
    "createPolicy",
    "createRuleCollectionGroup",
    "delete",
    "deleteRuleCollectionGroup",
    "get",
    "getPolicy",
    "getRuleCollectionGroup",
    "list",
    "listPolicies",
    "listRuleCollectionGroups",
    "removeCollection",
    "removeRule",
    "sync",
    "syncPolicy",
  ]);
});

for (
  const [method, verb, spec] of [
    ["list", ["network", "firewall", "list"], "firewall"],
    ["listPolicies", ["network", "firewall", "policy", "list"], "policy"],
  ] as const
) {
  Deno.test(`${method} lists by resource group and writes each`, async () => {
    const az = fakeAz(() =>
      ok([
        rec("FW-Hub", { resourceGroup: "rg-a" }),
        rec("fw2", { resourceGroup: "rg-b" }),
      ])
    );
    try {
      const { context, writes } = fakeContext(G);
      const res = await run(model, method, { resourceGroup: "rg-a" }, context);
      assertEquals(az.calls[0], [...verb, "--resource-group", "rg-a", ...SUB]);
      assertEquals(writes.map((w) => [w.spec, w.name]), [
        [spec, `rg-a--${spec}--fw-hub`],
        [spec, `rg-b--${spec}--fw2`],
      ]);
      assertEquals(res.dataHandles?.length, 2);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} lists subscription-wide and fails on az error`, async () => {
    let n = 0;
    const az = fakeAz(() => (n++ === 0 ? ok([]) : fail("ERROR: throttled")));
    try {
      const { context, writes } = fakeContext({ subscriptionId: "sub-1" });
      await run(model, method, {}, context);
      assertEquals(az.calls[0], [...verb, ...SUB]);
      await assertRejects(
        () => run(model, method, {}, context),
        Error,
        "throttled",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

for (
  const [method, verb, spec] of [
    ["get", ["network", "firewall", "show"], "firewall"],
    ["sync", ["network", "firewall", "show"], "firewall"],
    ["getPolicy", ["network", "firewall", "policy", "show"], "policy"],
    ["syncPolicy", ["network", "firewall", "policy", "show"], "policy"],
  ] as const
) {
  Deno.test(`${method} shows by name and writes it`, async () => {
    const az = fakeAz(() => ok(rec("Hub", { threatIntelMode: "Alert" })));
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { name: "Hub" }, context);
      assertEquals(az.calls[0], [
        ...verb,
        "--name",
        "Hub",
        "--resource-group",
        "rg-g",
        ...SUB,
      ]);
      assertEquals(writes, [{
        spec,
        name: `rg-g--${spec}--hub`,
        data: rec("Hub", { threatIntelMode: "Alert" }),
      }]);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires a resource group and fails on az error`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const noRg = fakeContext({ subscriptionId: "sub-1" });
      await assertRejects(
        () => run(model, method, { name: "x" }, noRg.context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      const { context, writes } = fakeContext(G);
      await assertRejects(
        () => run(model, method, { name: "x" }, context),
        Error,
        "ResourceNotFound",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

Deno.test("create builds AZFW_VNet args with defaults, options, then re-reads", async () => {
  const az = fakeAz(routes([
    ["firewall create", ok({})],
    [
      "firewall show",
      absentThen(ok(rec("fw", { provisioningState: "Succeeded" }))),
    ],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await runLive(model, "create", {
      name: "fw",
      location: "eastus",
      vnetName: "hub",
      publicIpAddress: "pip",
      firewallPolicy: "pol",
      threatIntelMode: "Deny",
      tags: { env: "prod" },
    }, context);
    assertEquals(az.calls[0].slice(0, 3), ["network", "firewall", "show"]);
    assertEquals(az.calls[1], [
      "network",
      "firewall",
      "create",
      "--name",
      "fw",
      "--resource-group",
      "rg-g",
      "--location",
      "eastus",
      "--vnet-name",
      "hub",
      "--conf-name",
      "fw-ipconfig",
      "--public-ip",
      "pip",
      "--sku",
      "AZFW_VNet",
      "--tier",
      "Standard",
      "--firewall-policy",
      "pol",
      "--threat-intel-mode",
      "Deny",
      "--tags",
      "env=prod",
      ...SUB,
    ]);
    assertEquals(az.calls[2].slice(0, 3), ["network", "firewall", "show"]);
    assertEquals(writes[0].data.provisioningState, "Succeeded");
  } finally {
    az.restore();
  }
});

Deno.test("create rejects bad tier and stops when az create fails", async () => {
  const az = fakeAz(() => fail("ERROR: SubnetNotFound"));
  try {
    const { context, writes } = fakeContext(G);
    const base = {
      name: "fw",
      location: "eastus",
      vnetName: "hub",
      publicIpAddress: "pip",
    };
    await assertRejects(() =>
      runLive(model, "create", { ...base, skuTier: "Ultra" }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => runLive(model, "create", base, context),
      Error,
      "SubnetNotFound",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("delete deletes the firewall without --yes (az rejects it)", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context } = fakeContext(G);
    const res = await runLive(model, "delete", { name: "fw" }, context);
    assertEquals(az.calls[0], [
      "network",
      "firewall",
      "delete",
      "--name",
      "fw",
      "--resource-group",
      "rg-g",
      ...SUB,
    ]);
    assertEquals(res.dataHandles, []);
  } finally {
    az.restore();
  }
});

Deno.test("delete fails on az error", async () => {
  const az = fakeAz(() => fail("ERROR: InUse"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () => runLive(model, "delete", { name: "fw" }, context),
      Error,
      "InUse",
    );
  } finally {
    az.restore();
  }
});

Deno.test("listRuleCollectionGroups writes policy--group names", async () => {
  const az = fakeAz(() => ok([{ name: "DNAT" }, { name: "Net" }]));
  try {
    const { context, writes } = fakeContext(G);
    await run(
      model,
      "listRuleCollectionGroups",
      { policyName: "Pol1" },
      context,
    );
    assertEquals(az.calls[0], [
      ...RCG,
      "list",
      "--policy-name",
      "Pol1",
      "--resource-group",
      "rg-g",
      ...SUB,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["ruleCollectionGroup", "rg-g--policy--pol1--rcg--dnat"],
      ["ruleCollectionGroup", "rg-g--policy--pol1--rcg--net"],
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("listRuleCollectionGroups fails on az error", async () => {
  const az = fakeAz(() => fail("ERROR: policy missing"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "listRuleCollectionGroups", { policyName: "p" }, context),
      Error,
      "policy missing",
    );
  } finally {
    az.restore();
  }
});

Deno.test("getRuleCollectionGroup shows and writes the group", async () => {
  const az = fakeAz(() => ok({ name: "rcg1", priority: 200 }));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "getRuleCollectionGroup", {
      name: "rcg1",
      policyName: "pol1",
    }, context);
    assertEquals(az.calls[0], RCG_SHOW);
    assertEquals(writes[0].name, "rg-g--policy--pol1--rcg--rcg1");
    assertEquals(writes[0].data.priority, 200);
  } finally {
    az.restore();
  }
});

Deno.test("getRuleCollectionGroup validates args and fails on az error", async () => {
  const az = fakeAz(() => fail("ERROR: not found"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(() =>
      run(model, "getRuleCollectionGroup", { name: "rcg1" }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        run(model, "getRuleCollectionGroup", {
          name: "rcg1",
          policyName: "pol1",
        }, context),
      Error,
      "not found",
    );
  } finally {
    az.restore();
  }
});

Deno.test("createRuleCollectionGroup creates with priority then re-reads", async () => {
  const az = fakeAz(routes([
    ["rule-collection-group create", ok({})],
    [
      "rule-collection-group show",
      absentThen(ok({ name: "rcg1", priority: 300 })),
    ],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await runLive(model, "createRuleCollectionGroup", {
      name: "rcg1",
      policyName: "pol1",
      priority: 300,
    }, context);
    assertEquals(az.calls[0], RCG_SHOW);
    assertEquals(az.calls[1], [
      ...RCG,
      "create",
      "--name",
      "rcg1",
      "--policy-name",
      "pol1",
      "--resource-group",
      "rg-g",
      "--priority",
      "300",
      ...SUB,
    ]);
    assertEquals(az.calls[2], RCG_SHOW);
    assertEquals(writes[0].name, "rg-g--policy--pol1--rcg--rcg1");
  } finally {
    az.restore();
  }
});

Deno.test("createRuleCollectionGroup requires priority and fails on az error", async () => {
  const az = fakeAz(() => fail("ERROR: priority conflict"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(() =>
      runLive(model, "createRuleCollectionGroup", {
        name: "rcg1",
        policyName: "pol1",
      }, context)
    );
    await assertRejects(
      () =>
        runLive(model, "createRuleCollectionGroup", {
          name: "rcg1",
          policyName: "pol1",
          priority: 100,
        }, context),
      Error,
      "priority conflict",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("deleteRuleCollectionGroup deletes with --yes", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes } = fakeContext(G);
    const res = await runLive(model, "deleteRuleCollectionGroup", {
      name: "rcg1",
      policyName: "pol1",
    }, context);
    assertEquals(az.calls[0], [
      ...RCG,
      "delete",
      "--name",
      "rcg1",
      "--policy-name",
      "pol1",
      "--resource-group",
      "rg-g",
      "--yes",
      ...SUB,
    ]);
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("deleteRuleCollectionGroup fails on az error", async () => {
  const az = fakeAz(() => fail("ERROR: denied"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () =>
        runLive(model, "deleteRuleCollectionGroup", {
          name: "rcg1",
          policyName: "pol1",
        }, context),
      Error,
      "denied",
    );
  } finally {
    az.restore();
  }
});

const FILTER_ARGS = {
  rcgName: "rcg1",
  policyName: "pol1",
  collectionName: "allow-web",
  collectionPriority: 400,
  actionType: "Allow",
};

Deno.test("addFilterCollection adds with an inert seed rule, removes it, re-reads", async () => {
  const az = fakeAz(routes([
    ["add-filter-collection", ok({})],
    ["collection rule remove", ok({})],
    ["rule-collection-group show", ok({ name: "rcg1" })],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await runLive(model, "addFilterCollection", FILTER_ARGS, context);
    assertEquals(az.calls.length, 3);
    assertEquals(az.calls[0], [
      ...RCG,
      "collection",
      "add-filter-collection",
      "--rcg-name",
      "rcg1",
      "--policy-name",
      "pol1",
      "--resource-group",
      "rg-g",
      "--name",
      "allow-web",
      "--collection-priority",
      "400",
      "--action",
      "Allow",
      "--rule-type",
      "NetworkRule",
      "--rule-name",
      "placeholder",
      "--source-addresses",
      "192.0.2.1",
      "--dest-addr",
      "198.51.100.1",
      "--destination-ports",
      "1",
      "--ip-protocols",
      "UDP",
      ...SUB,
    ]);
    assertEquals(az.calls[1], [
      ...RCG,
      "collection",
      "rule",
      "remove",
      "--rcg-name",
      "rcg1",
      "--policy-name",
      "pol1",
      "--resource-group",
      "rg-g",
      "--collection-name",
      "allow-web",
      "--name",
      "placeholder",
      ...SUB,
    ]);
    assertEquals(az.calls[2], RCG_SHOW);
    assertEquals(writes[0].name, "rg-g--policy--pol1--rcg--rcg1");
  } finally {
    az.restore();
  }
});

Deno.test("addFilterCollection rejects bad action and surfaces placeholder-removal failure", async () => {
  const az = fakeAz(routes([
    ["add-filter-collection", ok({})],
    ["collection rule remove", fail("ERROR: remove failed")],
    ["collection remove", ok()],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(() =>
      runLive(model, "addFilterCollection", {
        ...FILTER_ARGS,
        actionType: "DNAT",
      }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => runLive(model, "addFilterCollection", FILTER_ARGS, context),
      Error,
      "remove failed",
    );
    // add, failed seed removal, then the rollback that removes the collection
    assertEquals(az.calls.length, 3);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

const NAT_ARGS = {
  rcgName: "rcg1",
  policyName: "pol1",
  collectionName: "dnat",
  collectionPriority: 100,
  ruleName: "rdp",
  sourceAddresses: ["192.0.2.4", "198.51.100.8"],
  destinationAddresses: ["192.0.2.1"],
  destinationPorts: ["3390"],
  translatedAddress: "198.51.100.4",
  translatedPort: "3389",
};

Deno.test("addNatCollection builds DNAT args with default TCP then re-reads", async () => {
  const az = fakeAz(routes([
    ["add-nat-collection", ok({})],
    ["rule-collection-group show", ok({ name: "rcg1" })],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await runLive(model, "addNatCollection", NAT_ARGS, context);
    assertEquals(az.calls[0], [
      ...RCG,
      "collection",
      "add-nat-collection",
      "--rcg-name",
      "rcg1",
      "--policy-name",
      "pol1",
      "--resource-group",
      "rg-g",
      "--name",
      "dnat",
      "--collection-priority",
      "100",
      "--action",
      "DNAT",
      "--rule-name",
      "rdp",
      "--source-addresses",
      "192.0.2.4",
      "198.51.100.8",
      "--dest-addr",
      "192.0.2.1",
      "--destination-ports",
      "3390",
      "--translated-address",
      "198.51.100.4",
      "--translated-port",
      "3389",
      "--ip-protocols",
      "TCP",
      ...SUB,
    ]);
    assertEquals(az.calls[1], RCG_SHOW);
    assertEquals(writes.length, 1);
  } finally {
    az.restore();
  }
});

Deno.test("addNatCollection rejects ICMP and fails on az error", async () => {
  const az = fakeAz(() => fail("ERROR: bad port"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(() =>
      runLive(model, "addNatCollection", {
        ...NAT_ARGS,
        ipProtocols: ["ICMP"],
      }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => runLive(model, "addNatCollection", NAT_ARGS, context),
      Error,
      "bad port",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("addRule includes only the optional flags provided", async () => {
  const az = fakeAz(routes([
    ["collection rule add", ok({})],
    ["rule-collection-group show", ok({ name: "rcg1" })],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    const base = {
      rcgName: "rcg1",
      policyName: "pol1",
      collectionName: "c1",
      ruleName: "r1",
      sourceAddresses: ["*"],
    };
    await runLive(model, "addRule", {
      ...base,
      ruleType: "ApplicationRule",
      targetFqdns: ["example.com", "contoso.com"],
      protocols: ["Https=443"],
    }, context);
    const prefix = [
      ...RCG,
      "collection",
      "rule",
      "add",
      "--rcg-name",
      "rcg1",
      "--policy-name",
      "pol1",
      "--resource-group",
      "rg-g",
      "--collection-name",
      "c1",
    ];
    assertEquals(az.calls[0], [
      ...prefix,
      "--rule-type",
      "ApplicationRule",
      "--name",
      "r1",
      "--source-addresses",
      "*",
      "--target-fqdns",
      "example.com",
      "contoso.com",
      "--protocols",
      "Https=443",
      ...SUB,
    ]);
    assertEquals(az.calls[1], RCG_SHOW);
    await runLive(model, "addRule", {
      ...base,
      ruleType: "NatRule",
      destinationAddresses: ["192.0.2.1"],
      destinationPorts: ["443"],
      ipProtocols: ["TCP"],
      translatedAddress: "198.51.100.5",
      translatedPort: "8443",
    }, context);
    assertEquals(az.calls[2], [
      ...prefix,
      "--rule-type",
      "NatRule",
      "--name",
      "r1",
      "--source-addresses",
      "*",
      "--dest-addr",
      "192.0.2.1",
      "--destination-ports",
      "443",
      "--ip-protocols",
      "TCP",
      "--translated-address",
      "198.51.100.5",
      "--translated-port",
      "8443",
      ...SUB,
    ]);
    assertEquals(writes.length, 2);
  } finally {
    az.restore();
  }
});

Deno.test("addRule rejects unknown rule type and fails on az error", async () => {
  const az = fakeAz(() => fail("ERROR: collection not found"));
  try {
    const { context, writes } = fakeContext(G);
    const base = {
      rcgName: "rcg1",
      policyName: "pol1",
      collectionName: "c1",
      ruleName: "r1",
      sourceAddresses: ["*"],
    };
    await assertRejects(() =>
      runLive(model, "addRule", { ...base, ruleType: "Bogus" }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        runLive(
          model,
          "addRule",
          { ...base, ruleType: "NetworkRule" },
          context,
        ),
      Error,
      "collection not found",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("removeRule removes the rule then re-reads", async () => {
  const az = fakeAz(routes([
    ["collection rule remove", ok({})],
    ["rule-collection-group show", ok({ name: "rcg1" })],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await runLive(model, "removeRule", {
      rcgName: "rcg1",
      policyName: "pol1",
      collectionName: "c1",
      ruleName: "r1",
    }, context);
    assertEquals(az.calls[0], [
      ...RCG,
      "collection",
      "rule",
      "remove",
      "--rcg-name",
      "rcg1",
      "--policy-name",
      "pol1",
      "--resource-group",
      "rg-g",
      "--collection-name",
      "c1",
      "--name",
      "r1",
      ...SUB,
    ]);
    assertEquals(az.calls[1], RCG_SHOW);
    assertEquals(writes.length, 1);
  } finally {
    az.restore();
  }
});

Deno.test("removeRule fails on az error without re-reading", async () => {
  const az = fakeAz(() => fail("ERROR: (AnotherOperationInProgress) busy"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        runLive(model, "removeRule", {
          rcgName: "rcg1",
          policyName: "pol1",
          collectionName: "c1",
          ruleName: "r1",
        }, context),
      Error,
      "AnotherOperationInProgress",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("removeCollection removes the collection then re-reads", async () => {
  const az = fakeAz(routes([
    ["collection remove", ok({})],
    ["rule-collection-group show", ok({ name: "rcg1" })],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await runLive(model, "removeCollection", {
      rcgName: "rcg1",
      policyName: "pol1",
      collectionName: "c1",
    }, context);
    assertEquals(az.calls[0], [
      ...RCG,
      "collection",
      "remove",
      "--rcg-name",
      "rcg1",
      "--policy-name",
      "pol1",
      "--resource-group",
      "rg-g",
      "--name",
      "c1",
      ...SUB,
    ]);
    assertEquals(az.calls[1], RCG_SHOW);
    assertEquals(writes[0].name, "rg-g--policy--pol1--rcg--rcg1");
  } finally {
    az.restore();
  }
});

Deno.test("removeCollection fails on az error", async () => {
  const az = fakeAz(() => fail("ERROR: locked"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () =>
        runLive(model, "removeCollection", {
          rcgName: "rcg1",
          policyName: "pol1",
          collectionName: "c1",
        }, context),
      Error,
      "locked",
    );
  } finally {
    az.restore();
  }
});

Deno.test("createPolicy creates with SKU, threat intel and tags then re-reads", async () => {
  const az = fakeAz(routes([
    ["policy create", ok({})],
    ["policy show", absentThen(ok(rec("pol1", { sku: { tier: "Premium" } })))],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await runLive(model, "createPolicy", {
      name: "pol1",
      location: "eastus",
      skuTier: "Premium",
      threatIntelMode: "Alert",
      tags: { a: "1" },
    }, context);
    assertEquals(az.calls[1], [
      "network",
      "firewall",
      "policy",
      "create",
      "--name",
      "pol1",
      "--resource-group",
      "rg-g",
      "--location",
      "eastus",
      "--sku",
      "Premium",
      "--threat-intel-mode",
      "Alert",
      "--tags",
      "a=1",
      ...SUB,
    ]);
    assertEquals(writes, [{
      spec: "policy",
      name: "rg-g--policy--pol1",
      data: rec("pol1", { sku: { tier: "Premium" } }),
    }]);
  } finally {
    az.restore();
  }
});

Deno.test("createPolicy defaults to Standard and fails on az error", async () => {
  const az = fakeAz(routes([
    ["policy show", fail(NOT_FOUND)],
    ["policy create", fail("ERROR: quota")],
  ]));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        runLive(
          model,
          "createPolicy",
          { name: "p", location: "eastus" },
          context,
        ),
      Error,
      "quota",
    );
    assertEquals(az.calls[1].slice(10, 12), ["--sku", "Standard"]);
    assertEquals(az.calls.length, 2);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

const GATE_RCG = { rcgName: "rcg-a", policyName: "pol-a", resourceGroup: "rg" };

const FW_GATED: Array<[string, Record<string, unknown>, boolean]> = [
  ["create", {
    name: "fw-a",
    resourceGroup: "rg",
    location: "eastus2",
    vnetName: "vnet-a",
    publicIpAddress: "pip-a",
  }, false],
  ["delete", { name: "fw-a", resourceGroup: "rg" }, true],
  ["createRuleCollectionGroup", {
    name: "rcg-a",
    policyName: "pol-a",
    resourceGroup: "rg",
    priority: 200,
  }, false],
  ["deleteRuleCollectionGroup", {
    name: "rcg-a",
    policyName: "pol-a",
    resourceGroup: "rg",
  }, true],
  ["addNatCollection", {
    ...GATE_RCG,
    collectionName: "nat-a",
    collectionPriority: 100,
    ruleName: "dnat-a",
    sourceAddresses: ["*"],
    destinationAddresses: ["198.51.100.5"],
    destinationPorts: ["443"],
    translatedAddress: "192.0.2.10",
    translatedPort: "443",
  }, false],
  ["addRule", {
    ...GATE_RCG,
    collectionName: "net-a",
    ruleType: "NetworkRule",
    ruleName: "r-a",
    sourceAddresses: ["192.0.2.0/24"],
    destinationAddresses: ["198.51.100.0/24"],
    destinationPorts: ["443"],
    ipProtocols: ["TCP"],
  }, false],
  [
    "removeRule",
    { ...GATE_RCG, collectionName: "net-a", ruleName: "r-a" },
    true,
  ],
  ["removeCollection", { ...GATE_RCG, collectionName: "net-a" }, true],
  ["createPolicy", {
    name: "pol-a",
    resourceGroup: "rg",
    location: "eastus2",
  }, false],
];

const CONVERGING = new Set([
  "create",
  "createRuleCollectionGroup",
  "createPolicy",
]);

for (const [method, args, destructive] of FW_GATED) {
  Deno.test(`gate: ${method} ${destructive ? "needs dryRun false and confirm true" : "plans by default"}`, async () => {
    await assertGate({
      model,
      method,
      args,
      destructive,
      // Every live path re-reads the firewall, policy or group it changed;
      // a converging create first finds nothing, then creates.
      az: CONVERGING.has(method)
        ? createGateAz(rec(String(args.name)))
        : (a) =>
          a.includes("show")
            ? ok(rec(String(args.rcgName ?? args.name)))
            : ok({}),
    });
  });
}

Deno.test("gate: addFilterCollection plans both the seeded add and the seed removal", async () => {
  const plan = await assertGate({
    model,
    method: "addFilterCollection",
    args: {
      ...GATE_RCG,
      collectionName: "net-b",
      collectionPriority: 300,
      actionType: "Allow",
    },
    az: (a) => a.includes("show") ? ok(rec("rcg-a")) : ok({}),
    minCalls: 2,
  });
  const calls = plan.calls as Array<{ args: string[] }>;
  assertEquals(calls.length, 2);
  assertEquals(calls[0].args.includes("add-filter-collection"), true);
  assertEquals(calls[1].args.slice(5, 7), ["rule", "remove"]);
});

// --- idempotent removals ---

for (
  const [method, args, rereads] of [
    ["delete", { name: "fw" }, false],
    ["deleteRuleCollectionGroup", { name: "rcg1", policyName: "pol1" }, false],
    ["removeRule", {
      rcgName: "rcg1",
      policyName: "pol1",
      collectionName: "c1",
      ruleName: "r1",
    }, true],
    ["removeCollection", {
      rcgName: "rcg1",
      policyName: "pol1",
      collectionName: "c1",
    }, true],
  ] as const
) {
  Deno.test(`${method} of an absent target succeeds; a missing resource group does not`, async () => {
    let missingRg = false;
    const az = fakeAz((a) => {
      if (missingRg) {
        return fail(
          "ERROR: (ResourceGroupNotFound) Resource group 'rg-g' could not be found.",
        );
      }
      return a.includes("show")
        ? ok({ name: "rcg1" })
        : fail("ERROR: (NotFound) The resource was not found.");
    });
    try {
      const { context, writes, logs } = fakeContext(G);
      await runLive(model, method, args, context);
      assertEquals(
        logs.some((l) => l.message.includes("already absent")),
        true,
      );
      assertEquals(
        logs.some((l) => /^(Deleted|Removed)/.test(l.message)),
        false,
      );
      // Rule and collection removals re-read the group they changed.
      assertEquals(writes.length, rereads ? 1 : 0);
      missingRg = true;
      await assertRejects(
        () => runLive(model, method, args, context),
        Error,
        "ResourceGroupNotFound",
      );
    } finally {
      az.restore();
    }
  });
}

Deno.test("dry-run plans of same-named objects in different resource groups do not overwrite each other", async () => {
  const az = fakeAz(() => ok(null));
  try {
    const names: string[] = [];
    for (const resourceGroup of ["rg-a", "rg-b"]) {
      const { context, writes } = fakeContext({
        subscriptionId: "00000000-0000-0000-0000-000000000000",
      });
      await run(model, "createPolicy", {
        ...{ name: "pol-a", location: "eastus2" },
        resourceGroup,
      }, context);
      const plan = writes.find((w) => w.spec === "plannedChange")!;
      assertEquals(
        plan.data.target,
        `${resourceGroup}/${({ name: "pol-a", location: "eastus2" }).name}`,
      );
      names.push(plan.name);
    }
    assertEquals(new Set(names).size, 2);
  } finally {
    az.restore();
  }
});

// --- read-before-write: creates never blindly replace an existing object ---

const RCG_ARGS = { name: "rcg1", policyName: "pol1", priority: 300 };
const LIVE_RCG = {
  name: "rcg1",
  priority: 300,
  ruleCollections: [{ name: "net-a", rules: [{ name: "r1" }] }],
};

Deno.test("createRuleCollectionGroup leaves an existing matching group alone (no write)", async () => {
  const az = fakeAz(routes([["rule-collection-group show", ok(LIVE_RCG)]]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createRuleCollectionGroup", {
      ...RCG_ARGS,
      dryRun: false,
    }, context);
    assertEquals(az.calls.length, 1, "only the read");
    assertEquals(writes[0].spec, "ruleCollectionGroup");
    assertEquals(
      (writes[0].data.ruleCollections as unknown[]).length,
      1,
      "collections kept",
    );

    const dry = fakeContext(G);
    await run(model, "createRuleCollectionGroup", RCG_ARGS, dry.context);
    const plan = dry.writes[0];
    assertEquals(plan.spec, "plannedChange");
    assertEquals(plan.data.calls, []);
  } finally {
    az.restore();
  }
});

Deno.test("createRuleCollectionGroup with a different priority needs confirm and updates, never re-creates", async () => {
  const az = fakeAz(routes([
    ["rule-collection-group show", ok(LIVE_RCG)],
    ["rule-collection-group update", ok({})],
  ]));
  try {
    const args = { ...RCG_ARGS, priority: 400 };
    const dry = fakeContext(G);
    await run(model, "createRuleCollectionGroup", args, dry.context);
    const plan = dry.writes[0].data;
    assertEquals(plan.destructive, true);
    assertEquals((plan.current as Record<string, unknown>).priority, 300);
    assertEquals(
      String(plan.note).includes("priority: 300 -> 400"),
      true,
    );
    const planned = (plan.calls as Array<{ args: string[] }>)[0].args;
    assertEquals(planned.includes("update"), true);
    assertEquals(planned.includes("create"), false);

    const refused = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "createRuleCollectionGroup", {
          ...args,
          dryRun: false,
        }, refused.context),
      Error,
      "confirm: true",
    );
    assertEquals(
      az.calls.some((c) => c.includes("update") || c.includes("create")),
      false,
      "nothing sent without confirm",
    );

    const live = fakeContext(G);
    await run(model, "createRuleCollectionGroup", {
      ...args,
      dryRun: false,
      confirm: true,
    }, live.context);
    const sent = az.calls.filter((c) => c.includes("update"));
    assertEquals(sent.length, 1);
    assertEquals(az.calls.some((c) => c.includes("create")), false);
  } finally {
    az.restore();
  }
});

Deno.test("createRuleCollectionGroup fails closed when the read fails for any reason but not-found", async () => {
  const az = fakeAz(() => fail("ERROR: (AuthorizationFailed) no access"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "createRuleCollectionGroup", {
          ...RCG_ARGS,
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(az.calls.length, 1, "no write after a failed read");
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("createPolicy: same -> no write; a threat-intel change -> policy update with confirm; a tier change -> refused", async () => {
  const live = rec("pol1", {
    sku: { tier: "Standard" },
    location: "eastus",
    threatIntelMode: "Alert",
  });
  const az = fakeAz(
    routes([["policy show", ok(live)], ["policy update", ok({})]]),
  );
  try {
    const same = fakeContext(G);
    await run(model, "createPolicy", {
      name: "pol1",
      location: "East US",
      dryRun: false,
    }, same.context);
    assertEquals(az.calls.length, 1, "only the read");

    await assertRejects(
      () =>
        run(model, "createPolicy", {
          name: "pol1",
          location: "eastus",
          threatIntelMode: "Deny",
          dryRun: false,
        }, fakeContext(G).context),
      Error,
      "confirm: true",
    );
    await run(model, "createPolicy", {
      name: "pol1",
      location: "eastus",
      threatIntelMode: "Deny",
      dryRun: false,
      confirm: true,
    }, fakeContext(G).context);
    const upd = az.calls.find((c) => c.includes("update"))!;
    assertEquals(upd.slice(0, 4), ["network", "firewall", "policy", "update"]);
    assertEquals(upd[upd.indexOf("--threat-intel-mode") + 1], "Deny");

    await assertRejects(
      () =>
        run(model, "createPolicy", {
          name: "pol1",
          location: "eastus",
          skuTier: "Premium",
          dryRun: false,
          confirm: true,
        }, fakeContext(G).context),
      Error,
      "tier cannot change in place",
    );
    assertEquals(az.calls.some((c) => c.includes("create")), false);
  } finally {
    az.restore();
  }
});

Deno.test("firewall and policy records never share an instance name", async () => {
  const az = fakeAz(() => ok(rec("Hub")));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "get", { name: "Hub" }, context);
    await run(model, "getPolicy", { name: "Hub" }, context);
    assertEquals(writes.map((w) => w.name), [
      "rg-g--firewall--hub",
      "rg-g--policy--hub",
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("create rejects skuTier Basic before any call; createPolicy still accepts it", async () => {
  const az = fakeAz(() => ({
    code: 1,
    stderr: "ERROR: (ResourceNotFound) gone",
  }));
  try {
    const { context } = fakeContext({
      subscriptionId: "sub",
      resourceGroup: "rg-acme",
    });
    await assertRejects(() =>
      run(model, "create", {
        name: "fw-acme",
        location: "eastus",
        vnetName: "vnet-acme",
        publicIpAddress: "pip-acme",
        skuTier: "Basic",
      }, context)
    );
    assertEquals(az.calls.length, 0);
    const res = await run(model, "createPolicy", {
      name: "fwp-acme",
      location: "eastus",
      skuTier: "Basic",
    }, context);
    assertEquals(Array.isArray(res.dataHandles), true);
  } finally {
    az.restore();
  }
});
