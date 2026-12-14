import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./vnet.ts";
import { assertGate } from "./_test_gates.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  flag,
  methodNames,
  ok,
  run,
  SUB,
} from "./_test_fakes_b.ts";

/** Run arguments with the dry-run gate turned off (the live path). */
const live = (a: Record<string, unknown>) => ({ ...a, dryRun: false });
/** Live, confirmed delete arguments. */
const liveDelete = (a: Record<string, unknown>) => ({
  ...a,
  dryRun: false,
  confirm: true,
});

const RG = "rg-net";
const REMOTE =
  "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-hub/providers/Microsoft.Network/virtualNetworks/vnet-hub";

/** A complete VNet record, as az returns it. */
function vnetRec(name: string, extra: Record<string, unknown> = {}) {
  return {
    id: `vnet-${name}`,
    name,
    location: "eastus2",
    resourceGroup: RG,
    addressSpace: { addressPrefixes: ["192.0.2.0/24"] },
    ...extra,
  };
}

/** A complete subnet record. */
function subnetRec(name: string, extra: Record<string, unknown> = {}) {
  return { id: `s-${name}`, name, addressPrefix: "192.0.2.0/26", ...extra };
}

/** A complete peering record. */
function peeringRec(name: string, extra: Record<string, unknown> = {}) {
  return {
    id: `p-${name}`,
    name,
    peeringState: "Connected",
    remoteVirtualNetwork: { id: REMOTE },
    ...extra,
  };
}

/** Argv tail every az call carries: output format and the subscription. */
const TAIL = ["--output", "json", "--subscription", SUB];

const NOT_FOUND = "ERROR: (ResourceNotFound) The Resource was not found.";

/**
 * az fake for a converging create: `show` of a name is not-found until that
 * name has been created, then returns `rec(name)`. `failCreate` makes a
 * matching create fail.
 */
function absentUntilCreated(
  rec: (name: string) => unknown,
  failCreate?: (a: string[]) => string | undefined,
): (a: string[]) => ReturnType<typeof ok> {
  const created = new Set<string>();
  return (a) => {
    const name = flag(a, "--name") ?? "";
    if (a.includes("create")) {
      const err = failCreate?.(a);
      if (err) return fail(err);
      created.add(name);
      return ok({});
    }
    if (a.includes("show")) {
      return created.has(name) ? ok(rec(name)) : fail(NOT_FOUND);
    }
    return ok({});
  };
}

/** The create call among recorded az calls. */
function createCall(calls: string[][]): string[] {
  const c = calls.find((x) => x.includes("create"));
  if (!c) throw new Error("no create call");
  return c;
}

Deno.test("vnet exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "create",
    "createPeering",
    "createSubnet",
    "delete",
    "deletePeering",
    "deleteSubnet",
    "get",
    "getSubnet",
    "list",
    "listPeerings",
    "listSubnets",
    "sync",
    "updateSubnet",
  ]);
});

// --- VNet ---

Deno.test("list without a resource group lists across the subscription", async () => {
  const az = fakeAz(() =>
    ok([vnetRec("Vnet-A"), vnetRec("vnet-b", { resourceGroup: "rg-other" })])
  );
  try {
    const { context, writes } = fakeContext();
    const res = await run(model, "list", {}, context);
    assertEquals(az.commands, ["az"]);
    assertEquals(az.calls, [["network", "vnet", "list", ...TAIL]]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["vnet", "rg-net--vnet-a"],
      ["vnet", "rg-other--vnet-b"],
    ]);
    assertEquals(res.dataHandles?.length, 2);
  } finally {
    az.restore();
  }
});

Deno.test("list falls back to the global resource group, method arg wins", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg-global",
    });
    await run(model, "list", {}, context);
    await run(model, "list", { resourceGroup: RG }, context);
    assertEquals(flag(az.calls[0], "--resource-group"), "rg-global");
    assertEquals(flag(az.calls[1], "--resource-group"), RG);
  } finally {
    az.restore();
  }
});

Deno.test("list surfaces an az failure and writes nothing", async () => {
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
  Deno.test(`${method} shows the vnet and writes it`, async () => {
    const az = fakeAz(() => ok(vnetRec("Vnet-App")));
    try {
      const { context, writes } = fakeContext();
      await run(
        model,
        method,
        { name: "Vnet-App", resourceGroup: RG },
        context,
      );
      assertEquals(az.calls[0], [
        "network",
        "vnet",
        "show",
        "--name",
        "Vnet-App",
        "--resource-group",
        RG,
        ...TAIL,
      ]);
      assertEquals(writes, [{
        spec: "vnet",
        name: "rg-net--vnet-app",
        data: vnetRec("Vnet-App"),
      }]);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires a resource group and sends nothing without one`, async () => {
    const az = fakeAz(() => ok({}));
    try {
      const { context } = fakeContext();
      await assertRejects(
        () => run(model, method, { name: "v" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
    } finally {
      az.restore();
    }
  });
}

Deno.test("create reads first, builds the full argv, then records the re-read VNet", async () => {
  const az = fakeAz(absentUntilCreated((n) => vnetRec(n)));
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "create",
      live({
        name: "vnet-new",
        resourceGroup: RG,
        location: "eastus2",
        addressPrefixes: ["192.0.2.0/24", "198.51.100.0/24"],
        subnetName: "default",
        subnetPrefix: "192.0.2.0/26",
        tags: { env: "test" },
      }),
      context,
    );
    assertEquals(az.calls[0].slice(0, 3), ["network", "vnet", "show"]);
    assertEquals(createCall(az.calls), [
      "network",
      "vnet",
      "create",
      "--name",
      "vnet-new",
      "--resource-group",
      RG,
      "--location",
      "eastus2",
      "--address-prefixes",
      "192.0.2.0/24",
      "198.51.100.0/24",
      "--subnet-name",
      "default",
      "--subnet-prefix",
      "192.0.2.0/26",
      "--tags",
      "env=test",
      ...TAIL,
    ]);
    assertEquals(writes[0].name, "rg-net--vnet-new");
    assertEquals(writes[0].data, vnetRec("vnet-new"));
  } finally {
    az.restore();
  }
});

Deno.test("create omits optional flags and records the re-read VNet", async () => {
  const az = fakeAz(absentUntilCreated((n) => vnetRec(n)));
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "create",
      live({
        name: "v",
        resourceGroup: RG,
        location: "westus",
        addressPrefixes: ["192.0.2.0/24"],
      }),
      context,
    );
    for (const f of ["--subnet-name", "--subnet-prefix", "--tags"]) {
      assertEquals(createCall(az.calls).includes(f), false);
    }
    assertEquals(writes[0].data, vnetRec("v"));
  } finally {
    az.restore();
  }
});

Deno.test("create rejects missing addressPrefixes and surfaces az failures", async () => {
  const { context } = fakeContext();
  await assertRejects(() =>
    run(
      model,
      "create",
      live({ name: "v", resourceGroup: RG, location: "x" }),
      context,
    )
  );
  const az = fakeAz(() => fail("ERROR: NetcfgInvalidAddressPrefix"));
  try {
    await assertRejects(
      () =>
        run(
          model,
          "create",
          live({
            name: "v",
            resourceGroup: RG,
            location: "x",
            addressPrefixes: ["bad"],
          }),
          context,
        ),
      Error,
      "NetcfgInvalidAddressPrefix",
    );
  } finally {
    az.restore();
  }
});

Deno.test("delete sends no --yes (az rejects it) and writes nothing", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes, logs } = fakeContext();
    const res = await run(
      model,
      "delete",
      liveDelete({ name: "v", resourceGroup: RG }),
      context,
    );
    assertEquals(az.calls[0], [
      "network",
      "vnet",
      "delete",
      "--name",
      "v",
      "--resource-group",
      RG,
      ...TAIL,
    ]);
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
    assertStringIncludes(logs[logs.length - 1].message, "Deleted VNet");
  } finally {
    az.restore();
  }
});

Deno.test("delete surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: InUseSubnetCannotBeDeleted"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () =>
        run(
          model,
          "delete",
          liveDelete({ name: "v", resourceGroup: RG }),
          context,
        ),
      Error,
      "InUseSubnetCannotBeDeleted",
    );
  } finally {
    az.restore();
  }
});

// --- Subnets ---

Deno.test("listSubnets writes one subnet per entry keyed vnet--subnet", async () => {
  const az = fakeAz(() => ok([subnetRec("Web"), subnetRec("db")]));
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "listSubnets",
      { vnetName: "Vnet-App", resourceGroup: RG },
      context,
    );
    assertEquals(az.calls[0], [
      "network",
      "vnet",
      "subnet",
      "list",
      "--vnet-name",
      "Vnet-App",
      "--resource-group",
      RG,
      ...TAIL,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["subnet", "rg-net--vnet-app--web"],
      ["subnet", "rg-net--vnet-app--db"],
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("listSubnets surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () =>
        run(
          model,
          "listSubnets",
          { vnetName: "v", resourceGroup: RG },
          context,
        ),
      Error,
      "ResourceNotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("getSubnet shows one subnet and writes it", async () => {
  const az = fakeAz(() => ok(subnetRec("web")));
  try {
    const { context, writes } = fakeContext();
    await run(model, "getSubnet", {
      vnetName: "v",
      subnetName: "web",
      resourceGroup: RG,
    }, context);
    assertEquals(az.calls[0], [
      "network",
      "vnet",
      "subnet",
      "show",
      "--vnet-name",
      "v",
      "--name",
      "web",
      "--resource-group",
      RG,
      ...TAIL,
    ]);
    assertEquals(writes[0], {
      spec: "subnet",
      name: "rg-net--v--web",
      data: subnetRec("web"),
    });
  } finally {
    az.restore();
  }
});

Deno.test("getSubnet rejects a missing subnetName before calling az", async () => {
  const az = fakeAz(() => ok({}));
  try {
    const { context } = fakeContext();
    await assertRejects(() =>
      run(model, "getSubnet", { vnetName: "v", resourceGroup: RG }, context)
    );
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("createSubnet passes prefix and optional NSG", async () => {
  const az = fakeAz(absentUntilCreated((n) => subnetRec(n)));
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "createSubnet",
      live({
        vnetName: "v",
        subnetName: "web",
        addressPrefix: "192.0.2.0/27",
        resourceGroup: RG,
        nsgName: "nsg-web",
      }),
      context,
    );
    assertEquals(createCall(az.calls), [
      "network",
      "vnet",
      "subnet",
      "create",
      "--vnet-name",
      "v",
      "--name",
      "web",
      "--address-prefixes",
      "192.0.2.0/27",
      "--resource-group",
      RG,
      "--network-security-group",
      "nsg-web",
      ...TAIL,
    ]);
    assertEquals(writes[0].name, "rg-net--v--web");
    await run(
      model,
      "createSubnet",
      live({
        vnetName: "v",
        subnetName: "db",
        addressPrefix: "192.0.2.32/27",
        resourceGroup: RG,
      }),
      context,
    );
    const dbCreate = az.calls.find((c) =>
      c.includes("create") && c.includes("db")
    )!;
    assertEquals(dbCreate.includes("--network-security-group"), false);
  } finally {
    az.restore();
  }
});

Deno.test("createSubnet surfaces an overlap failure", async () => {
  const az = fakeAz(() => fail("ERROR: NetcfgSubnetRangesOverlap"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(
          model,
          "createSubnet",
          live({
            vnetName: "v",
            subnetName: "web",
            addressPrefix: "192.0.2.0/27",
            resourceGroup: RG,
          }),
          context,
        ),
      Error,
      "NetcfgSubnetRangesOverlap",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("updateSubnet attaches NSG and route table, empty string detaches", async () => {
  const az = fakeAz(() => ok(subnetRec("web")));
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "updateSubnet",
      live({
        vnetName: "v",
        subnetName: "web",
        resourceGroup: RG,
        nsgName: "nsg-web",
        routeTableName: "rt-web",
      }),
      context,
    );
    // Attaching reads the subnet first (to detect a replace), then updates.
    assertEquals(az.calls[0].slice(0, 4), [
      "network",
      "vnet",
      "subnet",
      "show",
    ]);
    const updates = () => az.calls.filter((c) => c[3] === "update");
    assertEquals(flag(updates()[0], "--network-security-group"), "nsg-web");
    assertEquals(flag(updates()[0], "--route-table"), "rt-web");
    assertEquals(updates()[0].slice(0, 4), [
      "network",
      "vnet",
      "subnet",
      "update",
    ]);
    await run(
      model,
      "updateSubnet",
      liveDelete({
        vnetName: "v",
        subnetName: "web",
        resourceGroup: RG,
        nsgName: "",
      }),
      context,
    );
    assertEquals(flag(updates()[1], "--network-security-group"), "");
    assertEquals(updates()[1].includes("--route-table"), false);
    await run(
      model,
      "updateSubnet",
      live({
        vnetName: "v",
        subnetName: "web",
        resourceGroup: RG,
      }),
      context,
    );
    assertEquals(updates()[2].includes("--network-security-group"), false);
    assertEquals(writes.map((w) => w.name), [
      "rg-net--v--web",
      "rg-net--v--web",
      "rg-net--v--web",
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("updateSubnet surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: InvalidResourceReference"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () =>
        run(
          model,
          "updateSubnet",
          live({
            vnetName: "v",
            subnetName: "web",
            resourceGroup: RG,
            nsgName: "missing",
          }),
          context,
        ),
      Error,
      "InvalidResourceReference",
    );
  } finally {
    az.restore();
  }
});

Deno.test("deleteSubnet sends no --yes (az rejects it) and writes nothing", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes } = fakeContext();
    const res = await run(
      model,
      "deleteSubnet",
      liveDelete({
        vnetName: "v",
        subnetName: "web",
        resourceGroup: RG,
      }),
      context,
    );
    assertEquals(az.calls[0], [
      "network",
      "vnet",
      "subnet",
      "delete",
      "--vnet-name",
      "v",
      "--name",
      "web",
      "--resource-group",
      RG,
      ...TAIL,
    ]);
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("deleteSubnet requires a resource group", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context } = fakeContext();
    await assertRejects(
      () =>
        run(
          model,
          "deleteSubnet",
          liveDelete({ vnetName: "v", subnetName: "web" }),
          context,
        ),
      Error,
      "resourceGroup is required",
    );
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

// --- Peerings ---

Deno.test("listPeerings writes one peering per entry keyed vnet--peering", async () => {
  const az = fakeAz(() => ok([peeringRec("To-Hub")]));
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "listPeerings",
      { vnetName: "Spoke", resourceGroup: RG },
      context,
    );
    assertEquals(az.calls[0], [
      "network",
      "vnet",
      "peering",
      "list",
      "--vnet-name",
      "Spoke",
      "--resource-group",
      RG,
      ...TAIL,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [[
      "peering",
      "rg-net--spoke--to-hub",
    ]]);
  } finally {
    az.restore();
  }
});

Deno.test("listPeerings surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: boom"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () =>
        run(
          model,
          "listPeerings",
          { vnetName: "v", resourceGroup: RG },
          context,
        ),
      Error,
      "boom",
    );
  } finally {
    az.restore();
  }
});

Deno.test("createPeering passes the remote id and stringified booleans", async () => {
  const az = fakeAz(absentUntilCreated((n) => peeringRec(n)));
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "createPeering",
      live({
        vnetName: "spoke",
        peeringName: "to-hub",
        remoteVnetId: REMOTE,
        resourceGroup: RG,
        allowVnetAccess: true,
        allowForwardedTraffic: false,
        allowGatewayTransit: true,
      }),
      context,
    );
    assertEquals(createCall(az.calls), [
      "network",
      "vnet",
      "peering",
      "create",
      "--vnet-name",
      "spoke",
      "--name",
      "to-hub",
      "--remote-vnet",
      REMOTE,
      "--resource-group",
      RG,
      "--allow-vnet-access",
      "true",
      "--allow-forwarded-traffic",
      "false",
      "--allow-gateway-transit",
      "true",
      ...TAIL,
    ]);
    assertEquals(writes[0].name, "rg-net--spoke--to-hub");
  } finally {
    az.restore();
  }
});

Deno.test("createPeering omits unset flags and surfaces failures", async () => {
  const az = fakeAz(absentUntilCreated(
    (n) => peeringRec(n),
    (a) => a.includes("bad") ? "ERROR: RemoteVnetNotFound" : undefined,
  ));
  try {
    const { context } = fakeContext();
    await run(
      model,
      "createPeering",
      live({
        vnetName: "spoke",
        peeringName: "p",
        remoteVnetId: REMOTE,
        resourceGroup: RG,
      }),
      context,
    );
    for (
      const f of [
        "--allow-vnet-access",
        "--allow-forwarded-traffic",
        "--allow-gateway-transit",
      ]
    ) {
      assertEquals(createCall(az.calls).includes(f), false);
    }
    await assertRejects(
      () =>
        run(
          model,
          "createPeering",
          live({
            vnetName: "spoke",
            peeringName: "q",
            remoteVnetId: "bad",
            resourceGroup: RG,
          }),
          context,
        ),
      Error,
      "RemoteVnetNotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("deletePeering sends no --yes (az rejects it) and writes nothing", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes } = fakeContext();
    const res = await run(
      model,
      "deletePeering",
      liveDelete({
        vnetName: "spoke",
        peeringName: "to-hub",
        resourceGroup: RG,
      }),
      context,
    );
    assertEquals(az.calls[0], [
      "network",
      "vnet",
      "peering",
      "delete",
      "--vnet-name",
      "spoke",
      "--name",
      "to-hub",
      "--resource-group",
      RG,
      ...TAIL,
    ]);
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("deletePeering surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: boom"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () =>
        run(
          model,
          "deletePeering",
          liveDelete({
            vnetName: "spoke",
            peeringName: "to-hub",
            resourceGroup: RG,
          }),
          context,
        ),
      Error,
      "boom",
    );
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: model declares the plannedChange resource", () => {
  assertEquals(
    Object.keys((model as { resources: Record<string, unknown> }).resources)
      .includes("plannedChange"),
    true,
  );
});

Deno.test("gate: create plans by default and applies only with dryRun false", async () => {
  const plan = await assertGate({
    model,
    method: "create",
    args: {
      name: "vnet-test",
      resourceGroup: "rg",
      location: "eastus2",
      addressPrefixes: ["192.0.2.0/24"],
    },
    az: absentUntilCreated((n) => vnetRec(n)),
  });
  assertEquals(plan.method, "create");
});

Deno.test("gate: delete needs dryRun false and confirm true to run live", async () => {
  const plan = await assertGate({
    model,
    method: "delete",
    args: { name: "vnet-test", resourceGroup: "rg" },
    destructive: true,
  });
  assertEquals(plan.method, "delete");
});

Deno.test("gate: createSubnet plans by default and applies only with dryRun false", async () => {
  const plan = await assertGate({
    model,
    method: "createSubnet",
    args: {
      vnetName: "vnet-test",
      subnetName: "snet-test",
      resourceGroup: "rg",
      addressPrefix: "192.0.2.0/26",
    },
    az: absentUntilCreated((n) => subnetRec(n)),
  });
  assertEquals(plan.method, "createSubnet");
});

Deno.test("gate: updateSubnet plans by default and applies only with dryRun false", async () => {
  const plan = await assertGate({
    model,
    method: "updateSubnet",
    args: {
      vnetName: "vnet-test",
      subnetName: "snet-test",
      resourceGroup: "rg",
      nsgName: "nsg-test",
    },
    az: () => ok(subnetRec("snet-test")),
  });
  assertEquals(plan.method, "updateSubnet");
});

Deno.test("gate: deleteSubnet needs dryRun false and confirm true to run live", async () => {
  const plan = await assertGate({
    model,
    method: "deleteSubnet",
    args: {
      vnetName: "vnet-test",
      subnetName: "snet-test",
      resourceGroup: "rg",
    },
    destructive: true,
  });
  assertEquals(plan.method, "deleteSubnet");
});

Deno.test("gate: createPeering plans by default and applies only with dryRun false", async () => {
  const plan = await assertGate({
    model,
    method: "createPeering",
    args: {
      vnetName: "vnet-test",
      peeringName: "to-remote",
      resourceGroup: "rg",
      remoteVnetId:
        "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/vnet-remote",
    },
    az: absentUntilCreated((n) => peeringRec(n)),
  });
  assertEquals(plan.method, "createPeering");
});

Deno.test("gate: deletePeering needs dryRun false and confirm true to run live", async () => {
  const plan = await assertGate({
    model,
    method: "deletePeering",
    args: {
      vnetName: "vnet-test",
      peeringName: "to-remote",
      resourceGroup: "rg",
    },
    destructive: true,
  });
  assertEquals(plan.method, "deletePeering");
});

Deno.test("updateSubnet detach is destructive: needs confirm, plans as destructive", async () => {
  for (const detach of [{ nsgName: "" }, { routeTableName: "" }]) {
    await assertGate({
      model,
      method: "updateSubnet",
      args: { vnetName: "v", subnetName: "web", resourceGroup: RG, ...detach },
      destructive: true,
      az: () => ok(subnetRec("snet-test")),
    });
  }
  // Attaching stays non-destructive: live with dryRun false alone applies.
  const az = fakeAz(() => ok(subnetRec("web")));
  try {
    const { context } = fakeContext();
    await run(
      model,
      "updateSubnet",
      live({
        vnetName: "v",
        subnetName: "web",
        resourceGroup: RG,
        nsgName: "n",
      }),
      context,
    );
    assertEquals(az.calls.map((c) => c[3]), ["show", "update"]);
  } finally {
    az.restore();
  }
});

Deno.test("updateSubnet replacing an attached NSG or route table needs confirm and plans as destructive", async () => {
  const NSG_ID =
    "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-net/providers/Microsoft.Network/networkSecurityGroups/nsg-old";
  const RT_ID =
    "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-net/providers/Microsoft.Network/routeTables/rt-old";
  const attached = subnetRec("web", {
    networkSecurityGroup: { id: NSG_ID },
    routeTable: { id: RT_ID },
  });
  for (
    const change of [{ nsgName: "nsg-new" }, { routeTableName: "rt-new" }]
  ) {
    // Live without confirm: refused after the read, before any update.
    const az = fakeAz(() => ok(attached));
    try {
      const { context } = fakeContext();
      await assertRejects(
        () =>
          run(
            model,
            "updateSubnet",
            live({
              vnetName: "v",
              subnetName: "web",
              resourceGroup: RG,
              ...change,
            }),
            context,
          ),
        Error,
        "confirm: true",
      );
      assertEquals(az.calls.map((c) => c[3]), ["show"]);
    } finally {
      az.restore();
    }
    // Dry run: destructive plan carrying the current subnet.
    const az2 = fakeAz(() => ok(attached));
    try {
      const { context, writes } = fakeContext();
      await run(model, "updateSubnet", {
        vnetName: "v",
        subnetName: "web",
        resourceGroup: RG,
        ...change,
      }, context);
      assertEquals(writes[0].spec, "plannedChange");
      assertEquals(writes[0].data.destructive, true);
      assertStringIncludes(
        String(writes[0].data.note),
        "Replaces the attached",
      );
      assertEquals(az2.calls.map((c) => c[3]), ["show"]);
    } finally {
      az2.restore();
    }
    // Live with confirm: applies.
    const az3 = fakeAz(() => ok(attached));
    try {
      const { context } = fakeContext();
      await run(
        model,
        "updateSubnet",
        liveDelete({
          vnetName: "v",
          subnetName: "web",
          resourceGroup: RG,
          ...change,
        }),
        context,
      );
      assertEquals(az3.calls.map((c) => c[3]), ["show", "update"]);
    } finally {
      az3.restore();
    }
  }
  // Re-attaching the same NSG (by name or full id) is not a replace.
  const az4 = fakeAz(() => ok(attached));
  try {
    const { context } = fakeContext();
    await run(
      model,
      "updateSubnet",
      live({
        vnetName: "v",
        subnetName: "web",
        resourceGroup: RG,
        nsgName: NSG_ID,
        routeTableName: "RT-OLD",
      }),
      context,
    );
    assertEquals(az4.calls.map((c) => c[3]), ["show", "update"]);
  } finally {
    az4.restore();
  }
});

// --- idempotent deletes ---

for (
  const [method, args] of [
    ["delete", { name: "v", resourceGroup: RG }],
    ["deleteSubnet", { vnetName: "v", subnetName: "web", resourceGroup: RG }],
    ["deletePeering", { vnetName: "v", peeringName: "p", resourceGroup: RG }],
  ] as const
) {
  Deno.test(`${method} of an absent target succeeds; a missing resource group does not`, async () => {
    const az = fakeAz((_a, i) =>
      i === 0 ? fail("ERROR: (NotFound) Resource 'v' was not found.") : fail(
        "ERROR: (ResourceGroupNotFound) Resource group 'rg-net' could not be found.",
      )
    );
    try {
      const { context, logs, writes } = fakeContext();
      const res = await run(model, method, liveDelete(args), context);
      assertEquals(res.dataHandles, []);
      assertEquals(writes.length, 0);
      assertEquals(
        logs.some((l) => l.message.includes("already absent")),
        true,
      );
      await assertRejects(
        () => run(model, method, liveDelete(args), context),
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
        ...{
          name: "vnet-test",
          location: "eastus2",
          addressPrefixes: ["192.0.2.0/24"],
        },
        resourceGroup,
      }, context);
      const plan = writes.find((w) => w.spec === "plannedChange")!;
      assertEquals(
        plan.data.target,
        `${resourceGroup}/${
          ({
            name: "vnet-test",
            location: "eastus2",
            addressPrefixes: ["192.0.2.0/24"],
          }).name
        }`,
      );
      names.push(plan.name);
    }
    assertEquals(new Set(names).size, 2);
  } finally {
    az.restore();
  }
});

Deno.test("updateSubnet: a same-named NSG from another resource group is a replacement", async () => {
  const ATTACHED_ID =
    "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-net/providers/Microsoft.Network/networkSecurityGroups/nsg-web";
  const OTHER_RG_ID = ATTACHED_ID.replace("rg-net", "rg-other");
  const attached = subnetRec("web", {
    networkSecurityGroup: { id: ATTACHED_ID },
  });
  // Full id in another group: refused without confirm.
  const az = fakeAz(() => ok(attached));
  try {
    await assertRejects(
      () =>
        run(
          model,
          "updateSubnet",
          live({
            vnetName: "v",
            subnetName: "web",
            resourceGroup: RG,
            nsgName: OTHER_RG_ID,
          }),
          fakeContext().context,
        ),
      Error,
      "confirm: true",
    );
    assertEquals(az.calls.map((c) => c[3]), ["show"]);
  } finally {
    az.restore();
  }
  // The same full id in different case is not a replacement.
  const az2 = fakeAz(() => ok(attached));
  try {
    await run(
      model,
      "updateSubnet",
      live({
        vnetName: "v",
        subnetName: "web",
        resourceGroup: RG,
        nsgName: ATTACHED_ID.toUpperCase(),
      }),
      fakeContext().context,
    );
    assertEquals(az2.calls.map((c) => c[3]), ["show", "update"]);
  } finally {
    az2.restore();
  }
  // A bare name resolves in the subnet's own group: when the attached NSG of
  // that name lives in another group, it is a replacement.
  const fromOther = subnetRec("web", {
    networkSecurityGroup: { id: OTHER_RG_ID },
  });
  const az3 = fakeAz(() => ok(fromOther));
  try {
    await assertRejects(
      () =>
        run(
          model,
          "updateSubnet",
          live({
            vnetName: "v",
            subnetName: "web",
            resourceGroup: RG,
            nsgName: "nsg-web",
          }),
          fakeContext().context,
        ),
      Error,
      "confirm: true",
    );
  } finally {
    az3.restore();
  }
});
