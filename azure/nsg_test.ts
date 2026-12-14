import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./nsg.ts";
import { assertGate } from "./_test_gates.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  flag,
  methodNames,
  ok,
  routes,
  run,
  SUB,
} from "./_test_fakes_b.ts";
import type { AzReply } from "./_test_fakes_b.ts";

const NSG = {
  id: "nsg-id",
  name: "NSG-Web",
  location: "eastus2",
  resourceGroup: "rg",
};
/** A complete security-rule record, as az returns it. */
function rule(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    priority: 100,
    direction: "Inbound",
    access: "Allow",
    protocol: "Tcp",
    ...extra,
  };
}
const TAIL = ["--output", "json", "--subscription", SUB];
const NOT_FOUND = "ERROR: (NotFound) Security rule r was not found.";

/** az fake for a converging createRule: show is not-found until created. */
function createRuleAz(record: unknown): (a: string[]) => AzReply {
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

Deno.test("nsg exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "applyRuleSet",
    "create",
    "createRule",
    "delete",
    "deleteRule",
    "get",
    "getRule",
    "list",
    "listRules",
    "sync",
    "updateRule",
  ]);
});

Deno.test("list scopes to a resource group and writes each NSG", async () => {
  const az = fakeAz(() => ok([NSG, { ...NSG, name: "nsg-b" }]));
  try {
    const { context, writes } = fakeContext();
    const res = await run(model, "list", { resourceGroup: "rg" }, context);
    assertEquals(az.commands, ["az"]);
    assertEquals(az.calls[0], [
      "network",
      "nsg",
      "list",
      "--resource-group",
      "rg",
      ...TAIL,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["nsg", "rg--nsg-web"],
      ["nsg", "rg--nsg-b"],
    ]);
    assertEquals(res.dataHandles?.length, 2);
  } finally {
    az.restore();
  }
});

Deno.test("list without a resource group is subscription-wide; failures surface", async () => {
  const az = fakeAz((_a, i) => i === 0 ? ok([]) : fail("ERROR: Forbidden"));
  try {
    const { context } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(az.calls[0].includes("--resource-group"), false);
    await assertRejects(
      () => run(model, "list", {}, context),
      Error,
      "Forbidden",
    );
  } finally {
    az.restore();
  }
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows one NSG and writes it`, async () => {
    const az = fakeAz(() => ok(NSG));
    try {
      const { context, writes } = fakeContext({
        subscriptionId: SUB,
        resourceGroup: "rg-g",
      });
      await run(model, method, { name: "NSG-Web" }, context);
      assertEquals(az.calls[0], [
        "network",
        "nsg",
        "show",
        "--name",
        "NSG-Web",
        "--resource-group",
        "rg-g",
        ...TAIL,
      ]);
      assertEquals(writes[0].spec, "nsg");
      assertEquals(writes[0].name, "rg-g--nsg-web");
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires a resource group and surfaces not-found`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const { context } = fakeContext();
      await assertRejects(
        () => run(model, method, { name: "n" }, context),
        Error,
        "resourceGroup is required",
      );
      await assertRejects(
        () => run(model, method, { name: "n", resourceGroup: "rg" }, context),
        Error,
        "ResourceNotFound",
      );
    } finally {
      az.restore();
    }
  });
}

Deno.test("create reads first, passes location and tags, then re-reads the NSG", async () => {
  const az = fakeAz(createRuleAz(NSG));
  try {
    const { context, writes } = fakeContext();
    await run(model, "create", {
      name: "NSG-Web",
      resourceGroup: "rg",
      location: "eastus2",
      tags: { env: "test" },
      dryRun: false,
    }, context);
    assertEquals(az.calls[0].slice(0, 3), ["network", "nsg", "show"]);
    assertEquals(az.calls[1], [
      "network",
      "nsg",
      "create",
      "--name",
      "NSG-Web",
      "--resource-group",
      "rg",
      "--location",
      "eastus2",
      "--tags",
      "env=test",
      ...TAIL,
    ]);
    assertEquals(az.calls[2].slice(0, 3), ["network", "nsg", "show"]);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].data.id, "nsg-id");
  } finally {
    az.restore();
  }
});

Deno.test("create rejects a missing location and surfaces az failure", async () => {
  const az = fakeAz(() => fail("ERROR: QuotaExceeded"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(() =>
      run(model, "create", {
        name: "n",
        resourceGroup: "rg",
        dryRun: false,
      }, context)
    );
    await assertRejects(
      () =>
        run(model, "create", {
          name: "n",
          resourceGroup: "rg",
          location: "x",
          dryRun: false,
        }, context),
      Error,
      "QuotaExceeded",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("delete sends no --yes (az rejects it); failures surface", async () => {
  const az = fakeAz((_a, i) =>
    i === 0 ? ok() : fail("ERROR: InUseNetworkSecurityGroupCannotBeDeleted")
  );
  try {
    const { context, writes } = fakeContext();
    const res = await run(
      model,
      "delete",
      { name: "n", resourceGroup: "rg", dryRun: false, confirm: true },
      context,
    );
    assertEquals(az.calls[0], [
      "network",
      "nsg",
      "delete",
      "--name",
      "n",
      "--resource-group",
      "rg",
      ...TAIL,
    ]);
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
    await assertRejects(
      () =>
        run(model, "delete", {
          name: "n",
          resourceGroup: "rg",
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "InUseNetworkSecurityGroup",
    );
  } finally {
    az.restore();
  }
});

Deno.test("listRules writes each rule as <nsg>--<rule>", async () => {
  const az = fakeAz(() =>
    ok([rule("Allow-HTTPS"), rule("Deny-All", { priority: 4096 })])
  );
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "listRules",
      { nsgName: "NSG-Web", resourceGroup: "rg" },
      context,
    );
    assertEquals(az.calls[0], [
      "network",
      "nsg",
      "rule",
      "list",
      "--nsg-name",
      "NSG-Web",
      "--resource-group",
      "rg",
      ...TAIL,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["rule", "rg--nsg-web--allow-https"],
      ["rule", "rg--nsg-web--deny-all"],
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("listRules requires a resource group and surfaces failures", async () => {
  const az = fakeAz(() => fail("ERROR: NotFound"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "listRules", { nsgName: "n" }, context),
      Error,
      "resourceGroup is required",
    );
    await assertRejects(
      () =>
        run(model, "listRules", { nsgName: "n", resourceGroup: "rg" }, context),
      Error,
      "NotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("getRule shows one rule and writes it", async () => {
  const az = fakeAz(() => ok(rule("Allow-HTTPS")));
  try {
    const { context, writes } = fakeContext();
    await run(model, "getRule", {
      nsgName: "NSG-Web",
      ruleName: "Allow-HTTPS",
      resourceGroup: "rg",
    }, context);
    assertEquals(az.calls[0], [
      "network",
      "nsg",
      "rule",
      "show",
      "--nsg-name",
      "NSG-Web",
      "--name",
      "Allow-HTTPS",
      "--resource-group",
      "rg",
      ...TAIL,
    ]);
    assertEquals(writes[0].name, "rg--nsg-web--allow-https");
  } finally {
    az.restore();
  }
});

Deno.test("getRule validates args and surfaces failures", async () => {
  const az = fakeAz(() => fail("ERROR: SecurityRuleNotFound"));
  try {
    const { context } = fakeContext();
    await assertRejects(() =>
      run(model, "getRule", { nsgName: "n", resourceGroup: "rg" }, context)
    );
    await assertRejects(
      () =>
        run(model, "getRule", {
          nsgName: "n",
          ruleName: "r",
          resourceGroup: "rg",
        }, context),
      Error,
      "SecurityRuleNotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("createRule builds the full rule argv", async () => {
  const az = fakeAz(createRuleAz(rule("Allow-HTTPS")));
  try {
    const { context, writes } = fakeContext();
    await run(model, "createRule", {
      nsgName: "NSG-Web",
      ruleName: "Allow-HTTPS",
      priority: 100,
      direction: "Inbound",
      access: "Allow",
      protocol: "Tcp",
      resourceGroup: "rg",
      sourceAddressPrefixes: ["192.0.2.0/24"],
      sourcePortRanges: ["*"],
      dryRun: false,
      destinationAddressPrefixes: ["198.51.100.10"],
      destinationPortRanges: ["443"],
      description: "web",
    }, context);
    assertEquals(az.calls[0].slice(0, 4), ["network", "nsg", "rule", "show"]);
    assertEquals(az.calls[1], [
      "network",
      "nsg",
      "rule",
      "create",
      "--nsg-name",
      "NSG-Web",
      "--name",
      "Allow-HTTPS",
      "--priority",
      "100",
      "--direction",
      "Inbound",
      "--access",
      "Allow",
      "--protocol",
      "Tcp",
      "--resource-group",
      "rg",
      "--source-address-prefixes",
      "192.0.2.0/24",
      "--source-port-ranges",
      "*",
      "--destination-address-prefixes",
      "198.51.100.10",
      "--destination-port-ranges",
      "443",
      "--description",
      "web",
      ...TAIL,
    ]);
    assertEquals(writes[0].spec, "rule");
    assertEquals(writes[0].name, "rg--nsg-web--allow-https");
  } finally {
    az.restore();
  }
});

Deno.test("createRule rejects invalid enums and surfaces az failure", async () => {
  const az = fakeAz((a) =>
    a.includes("show") ? fail(NOT_FOUND) : fail("ERROR: SecurityRuleConflict")
  );
  try {
    const { context, writes } = fakeContext();
    const base = {
      nsgName: "n",
      ruleName: "r",
      priority: 100,
      direction: "Inbound",
      access: "Allow",
      protocol: "Tcp",
      resourceGroup: "rg",
      dryRun: false,
    };
    await assertRejects(() =>
      run(model, "createRule", { ...base, direction: "Sideways" }, context)
    );
    await assertRejects(() =>
      run(model, "createRule", { ...base, access: "Maybe" }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "createRule", base, context),
      Error,
      "SecurityRuleConflict",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("updateRule only sends the fields provided", async () => {
  const az = fakeAz(() => ok(rule("r")));
  try {
    const { context, writes } = fakeContext();
    await run(model, "updateRule", {
      nsgName: "n",
      ruleName: "r",
      resourceGroup: "rg",
      dryRun: false,
    }, context);
    assertEquals(az.calls[0], [
      "network",
      "nsg",
      "rule",
      "update",
      "--nsg-name",
      "n",
      "--name",
      "r",
      "--resource-group",
      "rg",
      ...TAIL,
    ]);
    await run(model, "updateRule", {
      nsgName: "n",
      ruleName: "r",
      resourceGroup: "rg",
      dryRun: false,
      priority: 0,
      access: "Deny",
      protocol: "Udp",
      sourceAddressPrefixes: ["192.0.2.1"],
      sourcePortRanges: ["53"],
      destinationAddressPrefixes: ["198.51.100.1"],
      destinationPortRanges: ["53"],
      description: "dns",
    }, context);
    const a = az.calls[1];
    assertEquals(flag(a, "--priority"), "0");
    assertEquals(flag(a, "--access"), "Deny");
    assertEquals(flag(a, "--protocol"), "Udp");
    assertEquals(flag(a, "--source-address-prefixes"), "192.0.2.1");
    assertEquals(flag(a, "--source-port-ranges"), "53");
    assertEquals(flag(a, "--destination-address-prefixes"), "198.51.100.1");
    assertEquals(flag(a, "--destination-port-ranges"), "53");
    assertEquals(flag(a, "--description"), "dns");
    assertEquals(writes[1].name, "rg--n--r");
  } finally {
    az.restore();
  }
});

Deno.test("updateRule requires a resource group and surfaces failures", async () => {
  const az = fakeAz(() => fail("ERROR: SecurityRuleNotFound"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "updateRule", { nsgName: "n", ruleName: "r" }, context),
      Error,
      "resourceGroup is required",
    );
    await assertRejects(
      () =>
        run(model, "updateRule", {
          nsgName: "n",
          ruleName: "r",
          resourceGroup: "rg",
          dryRun: false,
        }, context),
      Error,
      "SecurityRuleNotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("deleteRule sends no --yes (az rejects it) and writes nothing; failures surface", async () => {
  const az = fakeAz((_a, i) => i === 0 ? ok() : fail("ERROR: Locked"));
  try {
    const { context, writes } = fakeContext();
    const args = {
      nsgName: "n",
      ruleName: "r",
      resourceGroup: "rg",
      dryRun: false,
      confirm: true,
    };
    const res = await run(model, "deleteRule", args, context);
    assertEquals(az.calls[0], [
      "network",
      "nsg",
      "rule",
      "delete",
      "--nsg-name",
      "n",
      "--name",
      "r",
      "--resource-group",
      "rg",
      ...TAIL,
    ]);
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
    await assertRejects(
      () => run(model, "deleteRule", args, context),
      Error,
      "Locked",
    );
  } finally {
    az.restore();
  }
});

// --- applyRuleSet ---

const LIVE = [
  {
    // Identical to the declaration apart from scalar-vs-list and casing.
    name: "Allow-HTTPS",
    priority: 100,
    direction: "Inbound",
    access: "Allow",
    protocol: "TCP",
    sourceAddressPrefix: "192.0.2.0/24",
    destinationPortRange: "443",
    destinationAddressPrefix: "*",
    sourcePortRange: "*",
  },
  {
    name: "Allow-SSH",
    priority: 110,
    direction: "Inbound",
    access: "Allow",
    protocol: "Tcp",
    sourceAddressPrefix: "*",
    destinationPortRange: "22",
    destinationAddressPrefix: "*",
    sourcePortRange: "*",
  },
  {
    name: "Legacy-RDP",
    priority: 200,
    direction: "Inbound",
    access: "Allow",
    protocol: "Tcp",
  },
];

const DECLARED = [
  {
    name: "Allow-HTTPS",
    priority: 100,
    protocol: "Tcp",
    sourceAddressPrefixes: ["192.0.2.0/24"],
    destinationPortRanges: ["443"],
  },
  {
    name: "allow-ssh",
    priority: 110,
    protocol: "Tcp",
    sourceAddressPrefixes: ["198.51.100.0/24"],
    destinationPortRanges: ["22"],
  },
  {
    name: "Deny-All",
    priority: 4000,
    access: "Deny",
    description: "x".repeat(200),
  },
];

Deno.test("applyRuleSet defaults to a dry run that sends no mutating call", async () => {
  const az = fakeAz(routes([["rule list", ok(LIVE)]]));
  try {
    const { context, writes, logs } = fakeContext();
    const res = await run(model, "applyRuleSet", {
      nsgName: "NSG-Web",
      resourceGroup: "rg",
      rules: DECLARED,
    }, context);
    assertEquals(az.calls.length, 1);
    assertEquals(az.calls[0].slice(0, 4), ["network", "nsg", "rule", "list"]);
    assertEquals(writes.length, 2);
    assertEquals(writes[0].spec, "ruleSetResult");
    // The dry run also records the exact calls it would send.
    assertEquals(writes[1].spec, "plannedChange");
    const planned = writes[1].data.calls as Array<{ args: string[] }>;
    assertEquals(planned.map((c) => `${c.args[3]} ${c.args[7]}`), [
      "create Deny-All",
      "update allow-ssh",
    ]);
    assertEquals(writes[0].name, "rg--nsg-web--ruleset");
    const d = writes[0].data;
    assertEquals(d.dryRun, true);
    assertEquals(d.pruneUndeclared, false);
    assertEquals(d.toCreate, ["Deny-All"]);
    assertEquals(d.toUpdate, ["allow-ssh"]);
    assertEquals(d.unchanged, ["Allow-HTTPS"]);
    assertEquals(
      (d.undeclared as Array<{ name: string }>).map((u) => u.name),
      ["Legacy-RDP"],
    );
    assertEquals(d.applied, []);
    assertEquals(d.priorityConflicts, []);
    assertEquals(res.dataHandles?.length, 2);
    const summary = logs.find((l) =>
      (l.props as { mode?: string } | undefined)?.mode !== undefined
    );
    assertStringIncludes(
      String((summary?.props as { mode: string }).mode),
      "DRY RUN",
    );
  } finally {
    az.restore();
  }
});

Deno.test("applyRuleSet applies creates, then updates, then prunes", async () => {
  const az = fakeAz(routes([
    ["rule list", ok(LIVE)],
    ["rule create", ok({})],
    ["rule update", ok({})],
    ["rule delete", ok()],
  ]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "applyRuleSet", {
      nsgName: "NSG-Web",
      resourceGroup: "rg",
      rules: DECLARED,
      dryRun: false,
      confirm: true,
      pruneUndeclared: true,
    }, context);
    const verbs = az.calls.map((c) => c[3]);
    assertEquals(verbs, ["list", "create", "update", "delete"]);
    const create = az.calls[1];
    assertEquals(create.slice(0, 10), [
      "network",
      "nsg",
      "rule",
      "create",
      "--nsg-name",
      "NSG-Web",
      "--name",
      "Deny-All",
      "--resource-group",
      "rg",
    ]);
    assertEquals(flag(create, "--priority"), "4000");
    assertEquals(flag(create, "--direction"), "Inbound");
    assertEquals(flag(create, "--access"), "Deny");
    assertEquals(flag(create, "--protocol"), "*");
    assertEquals(flag(create, "--description")?.length, 140);
    assertEquals(
      flag(az.calls[2], "--source-address-prefixes"),
      "198.51.100.0/24",
    );
    assertEquals(flag(az.calls[3], "--name"), "Legacy-RDP");
    assertEquals(az.calls[3].includes("--yes"), false);
    assertEquals(writes[0].data.applied, [
      "created Deny-All",
      "updated allow-ssh",
      "deleted Legacy-RDP",
    ]);
    assertEquals(writes[0].data.failed, []);
  } finally {
    az.restore();
  }
});

Deno.test("applyRuleSet without prune never deletes undeclared rules", async () => {
  const az = fakeAz(routes([
    ["rule list", ok(LIVE)],
    ["rule create", ok({})],
    ["rule update", ok({})],
  ]));
  try {
    const { context } = fakeContext();
    await run(model, "applyRuleSet", {
      nsgName: "n",
      resourceGroup: "rg",
      rules: DECLARED,
      dryRun: false,
    }, context);
    assertEquals(az.calls.some((c) => c[3] === "delete"), false);
  } finally {
    az.restore();
  }
});

Deno.test("applyRuleSet writes the result then throws when a rule fails", async () => {
  const az = fakeAz(routes([
    ["rule list", ok([])],
    ["--name Deny-All", fail("ERROR: SecurityRuleConflict")],
    ["rule create", ok({})],
  ]));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(model, "applyRuleSet", {
          nsgName: "n",
          resourceGroup: "rg",
          rules: DECLARED,
          dryRun: false,
        }, context),
      Error,
      "failed for 1 rule(s) on n: Deny-All",
    );
    assertEquals(writes.length, 1);
    assertEquals(writes[0].data.applied, [
      "created Allow-HTTPS",
      "created allow-ssh",
    ]);
    const failed = writes[0].data.failed as Array<
      { rule: string; error: string }
    >;
    assertEquals(failed[0].rule, "Deny-All");
    assertStringIncludes(failed[0].error, "SecurityRuleConflict");
  } finally {
    az.restore();
  }
});

Deno.test("applyRuleSet validates the rule set and surfaces a list failure", async () => {
  const az = fakeAz(() => fail("ERROR: NotFound"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(() =>
      run(model, "applyRuleSet", {
        nsgName: "n",
        resourceGroup: "rg",
        rules: [],
      }, context)
    );
    await assertRejects(
      () =>
        run(model, "applyRuleSet", { nsgName: "n", rules: DECLARED }, context),
      Error,
      "resourceGroup is required",
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        run(model, "applyRuleSet", {
          nsgName: "n",
          resourceGroup: "rg",
          rules: DECLARED,
        }, context),
      Error,
      "NotFound",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: create plans by default and creates only with dryRun false", async () => {
  const plan = await assertGate({
    model,
    method: "create",
    args: { name: "NSG-Web", resourceGroup: "rg", location: "eastus2" },
    az: createRuleAz(NSG),
  });
  assertEquals((plan.calls as Array<{ args: string[] }>)[0].args.slice(0, 3), [
    "network",
    "nsg",
    "create",
  ]);
});

Deno.test("gate: delete needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "delete",
    args: { name: "NSG-Web", resourceGroup: "rg" },
    destructive: true,
  });
});

Deno.test("gate: createRule and updateRule plan by default", async () => {
  await assertGate({
    model,
    method: "createRule",
    args: {
      nsgName: "n",
      ruleName: "r",
      priority: 100,
      direction: "Inbound",
      access: "Allow",
      protocol: "Tcp",
      resourceGroup: "rg",
    },
    az: createRuleAz(rule("r")),
  });
  await assertGate({
    model,
    method: "updateRule",
    args: { nsgName: "n", ruleName: "r", resourceGroup: "rg", priority: 200 },
    az: () => ok(rule("r")),
  });
});

Deno.test("gate: deleteRule needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "deleteRule",
    args: { nsgName: "n", ruleName: "r", resourceGroup: "rg" },
    destructive: true,
  });
});

Deno.test("applyRuleSet: a live prune without confirm is refused before any write", async () => {
  const az = fakeAz(routes([["rule list", ok(LIVE)]]));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(model, "applyRuleSet", {
          nsgName: "NSG-Web",
          resourceGroup: "rg",
          rules: DECLARED,
          dryRun: false,
          pruneUndeclared: true,
        }, context),
      Error,
      "confirm",
    );
    // Only the read happened: no create, update or delete was spawned.
    assertEquals(az.calls.map((c) => c[3]), ["list"]);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("applyRuleSet: prune needs no confirm when nothing is undeclared, nor without pruneUndeclared", async () => {
  const az = fakeAz(routes([
    ["rule list", ok(LIVE)],
    ["rule create", ok({})],
    ["rule update", ok({})],
    ["rule delete", ok()],
  ]));
  try {
    const { context } = fakeContext();
    // pruneUndeclared false: creates/updates still apply without confirm.
    await run(model, "applyRuleSet", {
      nsgName: "NSG-Web",
      resourceGroup: "rg",
      rules: DECLARED,
      dryRun: false,
    }, context);
    assertEquals(az.calls.map((c) => c[3]), ["list", "create", "update"]);
    // A dry run with prune still plans without confirm.
    await run(model, "applyRuleSet", {
      nsgName: "NSG-Web",
      resourceGroup: "rg",
      rules: DECLARED,
      pruneUndeclared: true,
    }, context);
    assertEquals(az.calls.slice(3).map((c) => c[3]), ["list"]);
  } finally {
    az.restore();
  }
});

// --- review fixes: description drift, priority reuse, idempotent deletes ---

/** A live rule matching its declaration in every field ruleDiffers compares. */
const HTTPS_LIVE = {
  name: "Allow-HTTPS",
  priority: 100,
  direction: "Inbound",
  access: "Allow",
  protocol: "Tcp",
  sourceAddressPrefix: "192.0.2.0/24",
  destinationPortRange: "443",
  destinationAddressPrefix: "*",
  sourcePortRange: "*",
};
const HTTPS_DECLARED = {
  name: "Allow-HTTPS",
  priority: 100,
  protocol: "Tcp",
  sourceAddressPrefixes: ["192.0.2.0/24"],
  destinationPortRanges: ["443"],
};

Deno.test("applyRuleSet treats a description change as drift", async () => {
  const az = fakeAz(routes([[
    "rule list",
    ok([{ ...HTTPS_LIVE, description: "old text" }]),
  ]]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "applyRuleSet", {
      nsgName: "NSG-Web",
      resourceGroup: "rg",
      rules: [{ ...HTTPS_DECLARED, description: "new text" }],
    }, context);
    assertEquals(writes[0].data.toUpdate, ["Allow-HTTPS"]);
  } finally {
    az.restore();
  }
});

Deno.test("applyRuleSet converges a declared rule with no description against a live rule that has one", async () => {
  // ruleArgs sends no --description for such a rule, so an update could never
  // clear the live text; comparing it would be drift on every run.
  const az = fakeAz(routes([[
    "rule list",
    ok([{ ...HTTPS_LIVE, description: "set by hand" }]),
  ]]));
  try {
    const { context, writes } = fakeContext();
    const declared = { ...HTTPS_DECLARED } as Record<string, unknown>;
    delete declared.description;
    await run(model, "applyRuleSet", {
      nsgName: "NSG-Web",
      resourceGroup: "rg",
      rules: [declared],
      dryRun: false,
    }, context);
    const result = writes.find((w) => w.spec === "ruleSetResult")?.data ??
      writes[0].data;
    assertEquals(result.unchanged, ["Allow-HTTPS"]);
    assertEquals(result.toUpdate, []);
    assertEquals(
      az.calls.filter((c) => c.includes("update") || c.includes("create"))
        .length,
      0,
      "no mutating call: the rule set has converged",
    );
  } finally {
    az.restore();
  }
  const az2 = fakeAz(routes([["rule list", ok([HTTPS_LIVE])]]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "applyRuleSet", {
      nsgName: "NSG-Web",
      resourceGroup: "rg",
      rules: [HTTPS_DECLARED],
    }, context);
    assertEquals(writes[0].data.unchanged, ["Allow-HTTPS"]);
  } finally {
    az2.restore();
  }
});

Deno.test("applyRuleSet prunes an undeclared holder of a reused priority before the create", async () => {
  const az = fakeAz(routes([
    ["rule list", ok([{ ...HTTPS_LIVE, name: "Legacy-Web" }])],
    ["rule delete", ok()],
    ["rule create", ok({})],
  ]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "applyRuleSet", {
      nsgName: "NSG-Web",
      resourceGroup: "rg",
      rules: [HTTPS_DECLARED],
      pruneUndeclared: true,
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(
      az.calls.slice(1).map((c) => `${c[3]} ${c[7]}`),
      ["delete Legacy-Web", "create Allow-HTTPS"],
    );
    assertEquals(writes[0].data.applied, [
      "deleted Legacy-Web",
      "created Allow-HTTPS",
    ]);
    assertEquals(writes[0].data.failed, []);
  } finally {
    az.restore();
  }
});

Deno.test("applyRuleSet reports a priority held by an undeclared rule when not pruning", async () => {
  const az = fakeAz(routes([
    ["rule list", ok([{ ...HTTPS_LIVE, name: "Legacy-Web" }])],
    ["rule create", ok({})],
  ]));
  try {
    const { context, writes, logs } = fakeContext();
    // Dry run: the conflict is in the result and the plan sends nothing for it.
    await run(model, "applyRuleSet", {
      nsgName: "NSG-Web",
      resourceGroup: "rg",
      rules: [HTTPS_DECLARED],
    }, context);
    assertEquals(writes[0].data.priorityConflicts, [{
      rule: "Allow-HTTPS",
      direction: "Inbound",
      priority: 100,
      heldBy: "Legacy-Web",
    }]);
    assertEquals(writes[1].data.calls, []);
    assertEquals(
      logs.some((l) => l.level === "info" && l.message.startsWith("WARNING:")),
      true,
    );
    // Live: the blocked create is never attempted, is recorded, and fails the run.
    await assertRejects(
      () =>
        run(model, "applyRuleSet", {
          nsgName: "NSG-Web",
          resourceGroup: "rg",
          rules: [HTTPS_DECLARED],
          dryRun: false,
        }, context),
      Error,
      "Allow-HTTPS",
    );
    assertEquals(az.calls.filter((c) => c[3] === "create").length, 0);
    const live = writes[2].data;
    assertEquals(
      (live.failed as Array<{ rule: string }>)[0].rule,
      "Allow-HTTPS",
    );
  } finally {
    az.restore();
  }
});

Deno.test("applyRuleSet moves a declared rule off a priority before creating on it", async () => {
  const az = fakeAz(routes([
    ["rule list", ok([HTTPS_LIVE])],
    ["rule create", ok({})],
    ["rule update", ok({})],
  ]));
  try {
    const { context } = fakeContext();
    await run(model, "applyRuleSet", {
      nsgName: "NSG-Web",
      resourceGroup: "rg",
      rules: [
        { ...HTTPS_DECLARED, name: "Allow-New", priority: 100 },
        { ...HTTPS_DECLARED, priority: 150 },
      ],
      dryRun: false,
    }, context);
    assertEquals(
      az.calls.slice(1).map((c) => `${c[3]} ${c[7]}`),
      ["update Allow-HTTPS", "create Allow-New"],
    );
  } finally {
    az.restore();
  }
});

for (
  const [method, args] of [
    ["delete", { name: "NSG-Web", resourceGroup: "rg" }],
    ["deleteRule", { nsgName: "NSG-Web", ruleName: "r", resourceGroup: "rg" }],
  ] as const
) {
  Deno.test(`${method} of an absent target succeeds; a missing resource group does not`, async () => {
    const az = fakeAz((_a, i) =>
      i === 0
        ? fail("ERROR: (ResourceNotFound) The resource was not found.")
        : fail(
          "ERROR: (ResourceGroupNotFound) Resource group 'rg' could not be found.",
        )
    );
    try {
      const { context, logs } = fakeContext();
      const res = await run(model, method, {
        ...args,
        dryRun: false,
        confirm: true,
      }, context);
      assertEquals(res.dataHandles, []);
      assertEquals(
        logs.some((l) => l.message.includes("already absent")),
        true,
      );
      await assertRejects(
        () =>
          run(
            model,
            method,
            { ...args, dryRun: false, confirm: true },
            context,
          ),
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
      await run(model, "create", {
        ...{ name: "NSG-Web", location: "eastus2" },
        resourceGroup,
      }, context);
      const plan = writes.find((w) => w.spec === "plannedChange")!;
      assertEquals(
        plan.data.target,
        `${resourceGroup}/${({ name: "NSG-Web", location: "eastus2" }).name}`,
      );
      names.push(plan.name);
    }
    assertEquals(new Set(names).size, 2);
  } finally {
    az.restore();
  }
});

// --- createRule reads first: never silently rewrites an existing rule ---

const DENY_RULE = rule("r", {
  access: "Deny",
  sourceAddressPrefix: "*",
  sourcePortRange: "*",
  destinationAddressPrefix: "*",
  destinationPortRange: "443",
});
const RULE_ARGS = {
  nsgName: "n",
  ruleName: "r",
  priority: 100,
  direction: "Inbound",
  access: "Deny",
  protocol: "Tcp",
  resourceGroup: "rg",
  destinationPortRanges: ["443"],
};

Deno.test("createRule leaves an existing identical rule alone (no write)", async () => {
  const az = fakeAz((a) => a.includes("show") ? ok(DENY_RULE) : ok({}));
  try {
    const { context, writes } = fakeContext();
    await run(model, "createRule", { ...RULE_ARGS, dryRun: false }, context);
    assertEquals(az.calls.length, 1, "only the read");
    assertEquals(writes[0].spec, "rule");
  } finally {
    az.restore();
  }
});

Deno.test("createRule turning a Deny rule into Allow needs confirm; the plan shows current and the diff", async () => {
  const az = fakeAz((a) => a.includes("show") ? ok(DENY_RULE) : ok({}));
  try {
    const args = { ...RULE_ARGS, access: "Allow" };
    const dry = fakeContext();
    await run(model, "createRule", args, dry.context);
    const plan = dry.writes[0].data;
    assertEquals(plan.destructive, true);
    assertEquals((plan.current as Record<string, unknown>).access, "Deny");
    assertStringIncludes(String(plan.note), 'access: "Deny" -> "Allow"');

    await assertRejects(
      () =>
        run(
          model,
          "createRule",
          { ...args, dryRun: false },
          fakeContext().context,
        ),
      Error,
      "confirm: true",
    );
    assertEquals(az.calls.some((c) => c.includes("create")), false);

    await run(model, "createRule", {
      ...args,
      dryRun: false,
      confirm: true,
    }, fakeContext().context);
    // The change is applied with `rule update` carrying only the differing
    // field; the create PUT is never re-sent.
    assertEquals(az.calls.filter((c) => c.includes("create")).length, 0);
    const upd = az.calls.find((c) => c.includes("update"))!;
    assertEquals(upd.slice(0, 4), ["network", "nsg", "rule", "update"]);
    assertEquals(upd.includes("--access"), true);
    assertEquals(upd[upd.indexOf("--access") + 1], "Allow");
    assertEquals(upd.includes("--priority"), false);
  } finally {
    az.restore();
  }
});

Deno.test("createRule fails closed on a read error other than not-found", async () => {
  const az = fakeAz(() => fail("ERROR: (AuthorizationFailed) denied"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(model, "createRule", {
          ...RULE_ARGS,
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("applyRuleSet converges a declared empty description against a live rule that has one", async () => {
  // An empty description sends no --description, exactly like an absent one,
  // so it must not be compared either.
  const az = fakeAz(routes([[
    "rule list",
    ok([{ ...HTTPS_LIVE, description: "set by hand" }]),
  ]]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "applyRuleSet", {
      nsgName: "NSG-Web",
      resourceGroup: "rg",
      rules: [{ ...HTTPS_DECLARED, description: "" }],
      dryRun: false,
    }, context);
    const result = writes.find((w) => w.spec === "ruleSetResult")!.data;
    assertEquals(result.unchanged, ["Allow-HTTPS"]);
    assertEquals(
      az.calls.filter((c) => c.includes("update") || c.includes("create"))
        .length,
      0,
    );
  } finally {
    az.restore();
  }
});
