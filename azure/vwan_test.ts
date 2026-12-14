import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./vwan.ts";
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

/** Run a gated method live (dryRun false, confirm true): the pre-gate path. */
function runLive(
  m: unknown,
  method: string,
  args: Record<string, unknown>,
  context: Record<string, unknown>,
) {
  return run(m, method, { ...args, dryRun: false, confirm: true }, context);
}

const RG = "rg-wan";
const VNET_ID =
  "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-spoke/providers/Microsoft.Network/virtualNetworks/vnet-spoke";

/** A complete vWAN-family record (vwan, hub, site, gateway), as az returns it. */
function rec(name: string, extra: Record<string, unknown> = {}) {
  return {
    id: `id-${name}`,
    name,
    location: "eastus2",
    resourceGroup: RG,
    ...extra,
  };
}

/** A complete hub-connection record. */
function conn(name: string) {
  return { id: `id-${name}`, name };
}

/** Argv tail every az call carries: output format and the subscription. */
const TAIL = ["--output", "json", "--subscription", SUB];

/** Instance-name kind segment per spec. */
const KIND: Record<string, string> = {
  vwan: "vwan",
  virtualHub: "hub",
  vpnSite: "site",
  vpnGateway: "gateway",
};
const NOT_FOUND = "ERROR: (ResourceNotFound) The Resource was not found.";

/** az fake for a converging create: show is not-found until created. */
function createAz(
  record: unknown,
  extra: (a: string[]) => AzReply | undefined = () => undefined,
): (a: string[]) => AzReply {
  let created = false;
  return (a) => {
    const e = extra(a);
    if (e) return e;
    if (a.includes("create")) {
      created = true;
      return ok({});
    }
    if (a.includes("show")) return created ? ok(record) : fail(NOT_FOUND);
    return ok({});
  };
}

Deno.test("vwan exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "create",
    "createHub",
    "createHubConnection",
    "createVpnSite",
    "delete",
    "deleteHub",
    "deleteHubConnection",
    "deleteVpnSite",
    "get",
    "getHub",
    "getVpnGateway",
    "getVpnSite",
    "inventory",
    "list",
    "listHubConnections",
    "listHubs",
    "listVpnGateways",
    "listVpnSites",
    "setVpnGatewayScaleUnit",
  ]);
});

// --- list-style methods share one shape: optional RG, one write per item ---

const LISTS: Array<[string, string, string]> = [
  ["list", "vwan", "vwan"],
  ["listHubs", "vhub", "virtualHub"],
  ["listVpnSites", "vpn-site", "vpnSite"],
  ["listVpnGateways", "vpn-gateway", "vpnGateway"],
];

for (const [method, noun, spec] of LISTS) {
  Deno.test(`${method} lists across the subscription and writes each ${spec}`, async () => {
    const az = fakeAz(() =>
      ok([rec("Acme-East"), rec("acme-west", { resourceGroup: "rg-other" })])
    );
    try {
      const { context, writes } = fakeContext();
      const res = await run(model, method, {}, context);
      assertEquals(az.commands, ["az"]);
      assertEquals(az.calls, [["network", noun, "list", ...TAIL]]);
      assertEquals(writes.map((w) => [w.spec, w.name]), [
        [spec, `rg-wan--${KIND[spec]}--acme-east`],
        [spec, `rg-other--${KIND[spec]}--acme-west`],
      ]);
      assertEquals(res.dataHandles?.length, 2);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} scopes to the method or global resource group`, async () => {
    const az = fakeAz(() => ok([]));
    try {
      const { context } = fakeContext({
        subscriptionId: SUB,
        resourceGroup: "rg-global",
      });
      await run(model, method, {}, context);
      await run(model, method, { resourceGroup: RG }, context);
      assertEquals(flag(az.calls[0], "--resource-group"), "rg-global");
      assertEquals(flag(az.calls[1], "--resource-group"), RG);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} surfaces an az failure`, async () => {
    const az = fakeAz(() => fail("ERROR: AuthorizationFailed"));
    try {
      const { context, writes } = fakeContext();
      await assertRejects(
        () => run(model, method, {}, context),
        Error,
        "AuthorizationFailed",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

// --- show-style methods: name + RG required, one write ---

const GETS: Array<[string, string, string]> = [
  ["get", "vwan", "vwan"],
  ["getHub", "vhub", "virtualHub"],
  ["getVpnSite", "vpn-site", "vpnSite"],
  ["getVpnGateway", "vpn-gateway", "vpnGateway"],
];

for (const [method, noun, spec] of GETS) {
  Deno.test(`${method} shows one ${spec} and writes it`, async () => {
    const az = fakeAz(() => ok(rec("Acme-Hub")));
    try {
      const { context, writes } = fakeContext();
      await run(
        model,
        method,
        { name: "Acme-Hub", resourceGroup: RG },
        context,
      );
      assertEquals(az.calls[0], [
        "network",
        noun,
        "show",
        "--name",
        "Acme-Hub",
        "--resource-group",
        RG,
        ...TAIL,
      ]);
      assertEquals(writes, [{
        spec,
        name: `rg-wan--${KIND[spec]}--acme-hub`,
        data: rec("Acme-Hub"),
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
        () => run(model, method, { name: "x" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
    } finally {
      az.restore();
    }
  });
}

// --- delete-style methods: --yes only where az accepts it, nothing written ---

const DELETES: Array<[string, Record<string, unknown>, string[]]> = [
  ["delete", { name: "w" }, [
    "network",
    "vwan",
    "delete",
    "--name",
    "w",
    "--resource-group",
    RG,
  ]],
  ["deleteHub", { name: "h" }, [
    "network",
    "vhub",
    "delete",
    "--name",
    "h",
    "--resource-group",
    RG,
    "--yes",
  ]],
  [
    "deleteHubConnection",
    { name: "c", hubName: "h" },
    [
      "network",
      "vhub",
      "connection",
      "delete",
      "--name",
      "c",
      "--vhub-name",
      "h",
      "--resource-group",
      RG,
      "--yes",
    ],
  ],
  ["deleteVpnSite", { name: "s" }, [
    "network",
    "vpn-site",
    "delete",
    "--name",
    "s",
    "--resource-group",
    RG,
  ]],
];

for (const [method, args, argv] of DELETES) {
  Deno.test(`${method} sends the delete argv and writes nothing`, async () => {
    const az = fakeAz(() => ok());
    try {
      const { context, writes } = fakeContext();
      const res = await runLive(
        model,
        method,
        { ...args, resourceGroup: RG },
        context,
      );
      assertEquals(az.calls, [[...argv, ...TAIL]]);
      assertEquals(res.dataHandles, []);
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} surfaces an az failure`, async () => {
    const az = fakeAz(() => fail("ERROR: InUse"));
    try {
      const { context } = fakeContext();
      await assertRejects(
        () => runLive(model, method, { ...args, resourceGroup: RG }, context),
        Error,
        "InUse",
      );
    } finally {
      az.restore();
    }
  });
}

// --- create ---

Deno.test("create defaults type to Standard, then re-reads the vwan", async () => {
  const az = fakeAz(createAz(rec("acme-wan")));
  try {
    const { context, writes } = fakeContext();
    await runLive(model, "create", {
      name: "acme-wan",
      resourceGroup: RG,
      location: "eastus2",
      branchToBranch: false,
      tags: { env: "test" },
    }, context);
    assertEquals(az.calls[1], [
      "network",
      "vwan",
      "create",
      "--name",
      "acme-wan",
      "--resource-group",
      RG,
      "--location",
      "eastus2",
      "--type",
      "Standard",
      "--branch-to-branch-traffic",
      "false",
      "--tags",
      "env=test",
      ...TAIL,
    ]);
    assertEquals(az.calls[2].slice(0, 3), ["network", "vwan", "show"]);
    assertEquals(writes, [{
      spec: "vwan",
      name: "rg-wan--vwan--acme-wan",
      data: rec("acme-wan"),
    }]);
  } finally {
    az.restore();
  }
});

Deno.test("create rejects an invalid type and surfaces az failures without a re-read", async () => {
  const { context } = fakeContext();
  await assertRejects(() =>
    runLive(model, "create", {
      name: "w",
      resourceGroup: RG,
      location: "x",
      type: "Premium",
    }, context)
  );
  const az = fakeAz(() => fail("ERROR: QuotaExceeded"));
  try {
    await assertRejects(
      () =>
        runLive(
          model,
          "create",
          { name: "w", resourceGroup: RG, location: "x" },
          context,
        ),
      Error,
      "QuotaExceeded",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(az.calls[0].includes("--branch-to-branch-traffic"), false);
    assertEquals(az.calls[0].includes("--tags"), false);
  } finally {
    az.restore();
  }
});

Deno.test("createHub passes vwan, prefix, sku and tags, then re-reads the hub", async () => {
  const az = fakeAz(createAz(rec("acme-hub")));
  try {
    const { context, writes } = fakeContext();
    await runLive(model, "createHub", {
      name: "acme-hub",
      resourceGroup: RG,
      location: "eastus2",
      vwanName: "acme-wan",
      addressPrefix: "192.0.2.0/24",
      sku: "Standard",
      tags: { env: "test" },
    }, context);
    assertEquals(az.calls[1], [
      "network",
      "vhub",
      "create",
      "--name",
      "acme-hub",
      "--resource-group",
      RG,
      "--location",
      "eastus2",
      "--vwan",
      "acme-wan",
      "--address-prefix",
      "192.0.2.0/24",
      "--sku",
      "Standard",
      "--tags",
      "env=test",
      ...TAIL,
    ]);
    assertEquals(writes[0], {
      spec: "virtualHub",
      name: "rg-wan--hub--acme-hub",
      data: rec("acme-hub"),
    });
  } finally {
    az.restore();
  }
});

Deno.test("createHub rejects a missing addressPrefix and surfaces az failures", async () => {
  const { context } = fakeContext();
  await assertRejects(() =>
    runLive(model, "createHub", {
      name: "h",
      resourceGroup: RG,
      location: "x",
      vwanName: "w",
    }, context)
  );
  const az = fakeAz(() => fail("ERROR: VirtualHubAddressPrefixOverlap"));
  try {
    await assertRejects(
      () =>
        runLive(model, "createHub", {
          name: "h",
          resourceGroup: RG,
          location: "x",
          vwanName: "w",
          addressPrefix: "192.0.2.0/24",
        }, context),
      Error,
      "VirtualHubAddressPrefixOverlap",
    );
    assertEquals(az.calls[0].includes("--sku"), false);
  } finally {
    az.restore();
  }
});

// --- hub connections ---

Deno.test("listHubConnections writes one connection per entry keyed hub--conn", async () => {
  const az = fakeAz(() => ok([conn("To-Spoke")]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "listHubConnections", {
      hubName: "Hub",
      resourceGroup: RG,
    }, context);
    assertEquals(az.calls[0], [
      "network",
      "vhub",
      "connection",
      "list",
      "--vhub-name",
      "Hub",
      "--resource-group",
      RG,
      ...TAIL,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [[
      "hubConnection",
      "rg-wan--hub--hub--conn--to-spoke",
    ]]);
  } finally {
    az.restore();
  }
});

Deno.test("listHubConnections requires a resource group", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "listHubConnections", { hubName: "h" }, context),
      Error,
      "resourceGroup is required",
    );
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("createHubConnection passes the remote vnet and internet security flag", async () => {
  const az = fakeAz(createAz(conn("to-spoke")));
  try {
    const { context, writes } = fakeContext();
    await runLive(model, "createHubConnection", {
      name: "to-spoke",
      hubName: "hub",
      remoteVnetId: VNET_ID,
      resourceGroup: RG,
      internetSecurity: true,
    }, context);
    assertEquals(az.calls[1], [
      "network",
      "vhub",
      "connection",
      "create",
      "--name",
      "to-spoke",
      "--vhub-name",
      "hub",
      "--remote-vnet",
      VNET_ID,
      "--resource-group",
      RG,
      "--internet-security",
      "true",
      ...TAIL,
    ]);
    assertEquals(writes[0], {
      spec: "hubConnection",
      name: "rg-wan--hub--hub--conn--to-spoke",
      data: conn("to-spoke"),
    });
  } finally {
    az.restore();
  }
});

Deno.test("createHubConnection omits internet security when unset and surfaces failures", async () => {
  const az = fakeAz(() => fail("ERROR: RemoteVnetAlreadyConnected"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        runLive(model, "createHubConnection", {
          name: "c",
          hubName: "hub",
          remoteVnetId: VNET_ID,
          resourceGroup: RG,
        }, context),
      Error,
      "RemoteVnetAlreadyConnected",
    );
    assertEquals(az.calls[0].includes("--internet-security"), false);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// --- VPN sites ---

Deno.test("createVpnSite passes device, prefixes, link speed and tags", async () => {
  const az = fakeAz(createAz(rec("acme-branch")));
  try {
    const { context, writes, logs } = fakeContext();
    await runLive(model, "createVpnSite", {
      name: "acme-branch",
      resourceGroup: RG,
      location: "eastus2",
      vwanName: "acme-wan",
      ipAddress: "198.51.100.10",
      addressPrefixes: ["192.0.2.0/25", "192.0.2.128/25"],
      deviceVendor: "Acme",
      deviceModel: "AX-100",
      linkSpeedInMbps: 500,
      tags: { site: "branch" },
    }, context);
    assertEquals(az.calls[1], [
      "network",
      "vpn-site",
      "create",
      "--name",
      "acme-branch",
      "--resource-group",
      RG,
      "--location",
      "eastus2",
      "--virtual-wan",
      "acme-wan",
      "--ip-address",
      "198.51.100.10",
      "--address-prefixes",
      "192.0.2.0/25",
      "192.0.2.128/25",
      "--device-vendor",
      "Acme",
      "--device-model",
      "AX-100",
      "--link-speed",
      "500",
      "--tags",
      "site=branch",
      ...TAIL,
    ]);
    assertEquals(writes[0], {
      spec: "vpnSite",
      name: "rg-wan--site--acme-branch",
      data: rec("acme-branch"),
    });
    assertEquals(
      logs.some((l) =>
        l.message === "Created {what}" &&
        String((l.props as { what: string }).what).includes("acme-branch")
      ),
      true,
    );
  } finally {
    az.restore();
  }
});

Deno.test("createVpnSite omits optional flags and rejects a missing ipAddress", async () => {
  const az = fakeAz(createAz(rec("s")));
  try {
    const { context } = fakeContext();
    await runLive(model, "createVpnSite", {
      name: "s",
      resourceGroup: RG,
      location: "x",
      vwanName: "w",
      ipAddress: "198.51.100.1",
    }, context);
    for (
      const f of [
        "--address-prefixes",
        "--device-vendor",
        "--device-model",
        "--link-speed",
        "--tags",
      ]
    ) {
      assertEquals(az.calls[1].includes(f), false);
    }
    await assertRejects(() =>
      runLive(model, "createVpnSite", {
        name: "s",
        resourceGroup: RG,
        location: "x",
        vwanName: "w",
      }, context)
    );
    assertEquals(az.calls.length, 3, "read, create, re-read");
  } finally {
    az.restore();
  }
});

Deno.test("createVpnSite surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: InvalidIpAddress"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () =>
        runLive(model, "createVpnSite", {
          name: "s",
          resourceGroup: RG,
          location: "x",
          vwanName: "w",
          ipAddress: "bad",
        }, context),
      Error,
      "InvalidIpAddress",
    );
  } finally {
    az.restore();
  }
});

// --- setVpnGatewayScaleUnit ---

Deno.test("setVpnGatewayScaleUnit is a no-op when already at the target", async () => {
  const az = fakeAz(() => ok(rec("gw", { vpnGatewayScaleUnit: 2 })));
  try {
    const { context, writes, logs } = fakeContext();
    await runLive(model, "setVpnGatewayScaleUnit", {
      name: "gw",
      resourceGroup: RG,
      scaleUnit: 2,
    }, context);
    assertEquals(az.calls.length, 1);
    assertEquals(az.calls[0].slice(0, 3), ["network", "vpn-gateway", "show"]);
    assertEquals(az.calls.some((c) => c.includes("update")), false);
    assertEquals(writes[0], {
      spec: "vpnGateway",
      name: "rg-wan--gateway--gw",
      data: rec("gw", { vpnGatewayScaleUnit: 2 }),
    });
    assertStringIncludes(logs[0].message, "no change");
  } finally {
    az.restore();
  }
});

Deno.test("setVpnGatewayScaleUnit updates when the count differs and writes the result", async () => {
  const az = fakeAz(routes([
    ["vpn-gateway show", ok(rec("gw", { vpnGatewayScaleUnit: 4 }))],
    ["vpn-gateway update", ok(rec("gw", { vpnGatewayScaleUnit: 1 }))],
  ]));
  try {
    const { context, writes } = fakeContext();
    await runLive(model, "setVpnGatewayScaleUnit", {
      name: "gw",
      resourceGroup: RG,
      scaleUnit: 1,
    }, context);
    assertEquals(az.calls[1], [
      "network",
      "vpn-gateway",
      "update",
      "--name",
      "gw",
      "--resource-group",
      RG,
      "--scale-unit",
      "1",
      ...TAIL,
    ]);
    assertEquals(writes[0].data, rec("gw", { vpnGatewayScaleUnit: 1 }));
  } finally {
    az.restore();
  }
});

Deno.test("setVpnGatewayScaleUnit rejects a scale unit below 1 and surfaces update failures", async () => {
  const az = fakeAz(routes([
    ["vpn-gateway show", ok(rec("gw", { vpnGatewayScaleUnit: 1 }))],
    ["vpn-gateway update", fail("ERROR: AnotherOperationInProgress")],
  ]));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(() =>
      runLive(model, "setVpnGatewayScaleUnit", {
        name: "gw",
        resourceGroup: RG,
        scaleUnit: 0,
      }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        runLive(model, "setVpnGatewayScaleUnit", {
          name: "gw",
          resourceGroup: RG,
          scaleUnit: 3,
        }, context),
      Error,
      "AnotherOperationInProgress",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// --- inventory ---

Deno.test("inventory lists every vWAN object type and each hub's connections", async () => {
  const az = fakeAz(routes([
    [
      "vhub connection list",
      (a) => ok([conn(`conn-${flag(a, "--vhub-name")}`)]),
    ],
    ["vwan list", ok([rec("wan")])],
    ["vhub list", ok([rec("Hub-A"), rec("hub-b")])],
    ["vpn-site list", ok([rec("site")])],
    ["vpn-gateway list", ok([rec("gw")])],
  ]));
  try {
    const { context, writes, logs } = fakeContext();
    const res = await run(model, "inventory", { resourceGroup: RG }, context);
    for (const noun of ["vwan", "vhub", "vpn-site", "vpn-gateway"]) {
      const call = az.calls.find((c) => c[1] === noun && c[2] === "list");
      assertEquals(call, [
        "network",
        noun,
        "list",
        "--resource-group",
        RG,
        ...TAIL,
      ]);
    }
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["vwan", "rg-wan--vwan--wan"],
      ["virtualHub", "rg-wan--hub--hub-a"],
      ["hubConnection", "rg-wan--hub--hub-a--conn--conn-hub-a"],
      ["virtualHub", "rg-wan--hub--hub-b"],
      ["hubConnection", "rg-wan--hub--hub-b--conn--conn-hub-b"],
      ["vpnSite", "rg-wan--site--site"],
      ["vpnGateway", "rg-wan--gateway--gw"],
      ["inventoryRun", "rg-wan--_inventory"],
    ]);
    assertEquals(res.dataHandles?.length, 8);
    assertEquals(writes.at(-1)?.data.complete, true);
    assertEquals(writes.at(-1)?.data.skipped, []);
    const props = logs.findLast((l) => l.message.startsWith("vWAN inventory"))
      ?.props as Record<string, unknown>;
    assertEquals([props.vwans, props.hubs, props.sites, props.gateways], [
      1,
      2,
      1,
      1,
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("inventory requires a resource group, and records a failing listing as skipped instead of failing midway", async () => {
  const { context: bare } = fakeContext();
  await assertRejects(
    () => run(model, "inventory", {}, bare),
    Error,
    "resourceGroup is required",
  );
  const az = fakeAz(routes([
    ["vpn-site list", fail("ERROR: Throttled")],
    ["vhub connection list", fail("ERROR: (AuthorizationFailed) denied")],
    ["vhub list", ok([rec("hub-a")])],
    ["vpn-gateway list", ok([rec("gw")])],
    [/list/, ok([])],
  ]));
  try {
    const { context, writes, logs } = fakeContext();
    await run(model, "inventory", { resourceGroup: RG }, context);
    // Everything that could be listed was still written.
    assertEquals(
      writes.map((w) => w.spec),
      ["virtualHub", "vpnGateway", "inventoryRun"],
    );
    const runRec = writes.at(-1)!.data as {
      complete: boolean;
      skipped: Array<{ listing: string; error: string }>;
    };
    assertEquals(runRec.complete, false);
    assertEquals(runRec.skipped.map((x) => x.listing).sort(), [
      "vhub-connection:hub-a",
      "vpn-site",
    ]);
    assertStringIncludes(
      runRec.skipped.find((x) => x.listing === "vpn-site")!.error,
      "Throttled",
    );
    const warnings = logs.filter((l) =>
      l.level === "info" && l.message.startsWith("WARNING:")
    );
    assertEquals(warnings.length, 2);
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

const GATED_CREATES: Array<[string, Record<string, unknown>]> = [
  ["create", { name: "vwan-a", resourceGroup: RG, location: "eastus2" }],
  ["createHub", {
    name: "hub-a",
    resourceGroup: RG,
    location: "eastus2",
    vwanName: "vwan-a",
    addressPrefix: "198.51.100.0/24",
  }],
  ["createHubConnection", {
    name: "conn-a",
    hubName: "hub-a",
    remoteVnetId:
      "/subscriptions/x/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/vnet-a",
    resourceGroup: RG,
  }],
  ["createVpnSite", {
    name: "site-a",
    resourceGroup: RG,
    location: "eastus2",
    vwanName: "vwan-a",
    ipAddress: "192.0.2.1",
  }],
];

for (const [method, args] of GATED_CREATES) {
  Deno.test(`gate: ${method} plans by default and applies only with dryRun false`, async () => {
    await assertGate({
      model,
      method,
      args,
      az: createAz(
        method === "createHubConnection"
          ? conn(String(args.name))
          : rec(String(args.name)),
      ),
    });
  });
}

for (const [method, args] of DELETES) {
  Deno.test(`gate: ${method} needs dryRun false and confirm true`, async () => {
    await assertGate({
      model,
      method,
      args: { ...args, resourceGroup: RG },
      destructive: true,
    });
  });
}

Deno.test("gate: setVpnGatewayScaleUnit reads current state and plans the update", async () => {
  const plan = await assertGate({
    model,
    method: "setVpnGatewayScaleUnit",
    args: { name: "gw-a", resourceGroup: RG, scaleUnit: 2 },
    // A live scale change drops every tunnel: it needs confirm, decided
    // after the read of the current scale unit.
    destructive: true,
    refusalReads: true,
    az: (a) =>
      a.includes("show")
        ? ok(rec("gw-a", { vpnGatewayScaleUnit: 1 }))
        : ok(rec("gw-a", { vpnGatewayScaleUnit: 2 })),
  });
  assertEquals(
    (plan.current as Record<string, unknown>).vpnGatewayScaleUnit,
    1,
  );
});

// --- review fixes: idempotent deletes, shared-key redaction ---

for (const [method, args] of DELETES) {
  Deno.test(`${method} of an absent target succeeds; a missing resource group does not`, async () => {
    const az = fakeAz((_a, i) =>
      i === 0
        ? fail("ERROR: (ResourceNotFound) The resource was not found.")
        : fail(
          "ERROR: (ResourceGroupNotFound) Resource group 'rg-wan' could not be found.",
        )
    );
    try {
      const { context, writes, logs } = fakeContext();
      const res = await runLive(
        model,
        method,
        { ...args, resourceGroup: RG },
        context,
      );
      assertEquals(res.dataHandles, []);
      assertEquals(writes.length, 0);
      assertEquals(
        logs.some((l) => l.message.includes("already absent")),
        true,
      );
      await assertRejects(
        () => runLive(model, method, { ...args, resourceGroup: RG }, context),
        Error,
        "ResourceGroupNotFound",
      );
    } finally {
      az.restore();
    }
  });
}

/** A gateway whose connections carry a pre-shared key, as az returns them. */
function keyedGateway(scaleUnit = 1) {
  return rec("gw", {
    vpnGatewayScaleUnit: scaleUnit,
    connections: [{
      name: "to-branch",
      sharedKey: "PLACEHOLDER-PSK-0001",
      vpnLinkConnections: [{ name: "link", sharedKey: "PLACEHOLDER-PSK-0002" }],
    }],
  });
}

/** Every string in a value, depth-first. */
function strings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(strings);
  if (v && typeof v === "object") return Object.values(v).flatMap(strings);
  return [];
}

Deno.test("vpn gateway shared keys are redacted in every persisted record", async () => {
  const az = fakeAz(routes([
    ["vpn-gateway show", ok(keyedGateway(1))],
    ["vpn-gateway update", ok(keyedGateway(2))],
    ["vpn-gateway list", ok([keyedGateway(1)])],
    [/list/, ok([])],
  ]));
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "getVpnGateway",
      { name: "gw", resourceGroup: RG },
      context,
    );
    await run(model, "listVpnGateways", { resourceGroup: RG }, context);
    await run(model, "inventory", { resourceGroup: RG }, context);
    // Dry run: the plan's current state is redacted too.
    await run(model, "setVpnGatewayScaleUnit", {
      name: "gw",
      resourceGroup: RG,
      scaleUnit: 2,
    }, context);
    await run(model, "setVpnGatewayScaleUnit", {
      name: "gw",
      resourceGroup: RG,
      scaleUnit: 2,
      dryRun: false,
      confirm: true,
    }, context);
    // No-op path (already at target) writes the read state.
    await run(model, "setVpnGatewayScaleUnit", {
      name: "gw",
      resourceGroup: RG,
      scaleUnit: 1,
    }, context);
    // Five gateway-bearing records plus the inventoryRun record.
    assertEquals(writes.length, 7);
    for (const w of writes) {
      const all = strings(w.data);
      assertEquals(
        all.filter((x) => x.startsWith("PLACEHOLDER-PSK")),
        [],
        `${w.spec} ${w.name} leaked a shared key`,
      );
    }
    const gw = writes[0].data as { connections: Array<{ sharedKey: string }> };
    assertEquals(gw.connections[0].sharedKey, "<redacted>");
    const plan = writes.find((w) => w.spec === "plannedChange")!;
    assertStringIncludes(JSON.stringify(plan.data.current), "<redacted>");
  } finally {
    az.restore();
  }
});

Deno.test("dry-run plans of same-named objects in different resource groups do not overwrite each other", async () => {
  const az = fakeAz(() => ok(null));
  try {
    const names: string[] = [];
    for (const resourceGroup of ["rg-a", "rg-b"]) {
      const { context, writes } = fakeContext({
        subscriptionId: "00000000-0000-0000-0000-000000000000",
      });
      await run(model, "create", {
        ...{ name: "vwan-a", location: "eastus2" },
        resourceGroup,
      }, context);
      const plan = writes.find((w) => w.spec === "plannedChange")!;
      assertEquals(
        plan.data.target,
        `${resourceGroup}/${({ name: "vwan-a", location: "eastus2" }).name}`,
      );
      names.push(plan.name);
    }
    assertEquals(new Set(names).size, 2);
  } finally {
    az.restore();
  }
});

// --- read-before-write creates and the scale-unit confirm ---

const LIVE_HUB = rec("acme-hub", {
  addressPrefix: "192.0.2.0/24",
  virtualWan: {
    id:
      "/subscriptions/x/resourceGroups/rg-wan/providers/Microsoft.Network/virtualWans/acme-wan",
  },
  sku: "Standard",
});
const HUB_ARGS = {
  name: "acme-hub",
  resourceGroup: RG,
  location: "East US 2",
  vwanName: "acme-wan",
  addressPrefix: "192.0.2.0/24",
};

Deno.test("createHub leaves an existing matching hub alone (no write)", async () => {
  const az = fakeAz((a) => a.includes("show") ? ok(LIVE_HUB) : ok({}));
  try {
    const { context, writes } = fakeContext();
    await run(model, "createHub", { ...HUB_ARGS, dryRun: false }, context);
    assertEquals(az.calls.length, 1, "only the read");
    assertEquals(writes[0].name, "rg-wan--hub--acme-hub");
  } finally {
    az.restore();
  }
});

Deno.test("createHub refuses a different address prefix (no update can apply it) and never re-creates the hub", async () => {
  const az = fakeAz((a) => a.includes("show") ? ok(LIVE_HUB) : ok({}));
  try {
    const args = { ...HUB_ARGS, addressPrefix: "198.51.100.0/24" };
    const dry = fakeContext();
    await run(model, "createHub", args, dry.context);
    const plan = dry.writes[0].data;
    assertStringIncludes(String(plan.note), "Refused");
    assertStringIncludes(String(plan.note), "addressPrefix");
    assertStringIncludes(String(plan.note), "hub connections");
    assertEquals(plan.calls, []);
    assertEquals(
      (plan.current as Record<string, unknown>).addressPrefix,
      "192.0.2.0/24",
    );
    await assertRejects(
      () =>
        run(model, "createHub", {
          ...args,
          dryRun: false,
          confirm: true,
        }, fakeContext().context),
      Error,
      "cannot change in place",
    );
    assertEquals(
      az.calls.some((c) => c.includes("create") || c.includes("update")),
      false,
    );
  } finally {
    az.restore();
  }
});

Deno.test("createHub applies a SKU change with vhub update only, and only with confirm", async () => {
  const az = fakeAz((a) => a.includes("show") ? ok(LIVE_HUB) : ok({}));
  try {
    const args = { ...HUB_ARGS, sku: "Basic" };
    await assertRejects(
      () =>
        run(
          model,
          "createHub",
          { ...args, dryRun: false },
          fakeContext().context,
        ),
      Error,
      "confirm: true",
    );
    assertEquals(az.calls.some((c) => c.includes("update")), false);
    await run(model, "createHub", {
      ...args,
      dryRun: false,
      confirm: true,
    }, fakeContext().context);
    const upd = az.calls.find((c) => c.includes("update"))!;
    assertEquals(upd.slice(0, 3), ["network", "vhub", "update"]);
    assertEquals(upd[upd.indexOf("--sku") + 1], "Basic");
    assertEquals(upd.includes("--address-prefix"), false);
    assertEquals(az.calls.some((c) => c.includes("create")), false);
  } finally {
    az.restore();
  }
});

Deno.test("createVpnSite fails closed on a read error other than not-found", async () => {
  const az = fakeAz(() => fail("ERROR: (AuthorizationFailed) denied"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        runLive(model, "createVpnSite", {
          name: "s",
          resourceGroup: RG,
          location: "eastus2",
          vwanName: "w",
          ipAddress: "198.51.100.1",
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

Deno.test("createHubConnection compares the remote VNet id case-insensitively", async () => {
  const az = fakeAz((a) =>
    a.includes("show")
      ? ok({
        ...conn("to-spoke"),
        remoteVirtualNetwork: { id: VNET_ID.toLowerCase() },
      })
      : ok({})
  );
  try {
    const { context } = fakeContext();
    await run(model, "createHubConnection", {
      name: "to-spoke",
      hubName: "hub",
      remoteVnetId: VNET_ID,
      resourceGroup: RG,
      dryRun: false,
    }, context);
    assertEquals(az.calls.length, 1, "same VNet: nothing sent");
  } finally {
    az.restore();
  }
});

Deno.test("setVpnGatewayScaleUnit refuses a live change without confirm, after the read", async () => {
  const az = fakeAz(routes([
    ["vpn-gateway show", ok(rec("gw", { vpnGatewayScaleUnit: 4 }))],
    ["vpn-gateway update", ok(rec("gw", { vpnGatewayScaleUnit: 1 }))],
  ]));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(model, "setVpnGatewayScaleUnit", {
          name: "gw",
          resourceGroup: RG,
          scaleUnit: 1,
          dryRun: false,
        }, context),
      Error,
      "confirm: true",
    );
    assertEquals(az.calls.some((c) => c.includes("update")), false);
    assertEquals(writes.length, 0);
    const dry = fakeContext();
    await run(model, "setVpnGatewayScaleUnit", {
      name: "gw",
      resourceGroup: RG,
      scaleUnit: 1,
    }, dry.context);
    assertEquals(dry.writes[0].data.destructive, true);
  } finally {
    az.restore();
  }
});

Deno.test("a hub that shares its WAN's name never overwrites the WAN record", async () => {
  const az = fakeAz(() => ok(rec("acme")));
  try {
    const { context, writes } = fakeContext();
    await run(model, "get", { name: "acme", resourceGroup: RG }, context);
    await run(model, "getHub", { name: "acme", resourceGroup: RG }, context);
    assertEquals(writes.map((w) => w.name), [
      "rg-wan--vwan--acme",
      "rg-wan--hub--acme",
    ]);
  } finally {
    az.restore();
  }
});
