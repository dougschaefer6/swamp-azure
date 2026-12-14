import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./topology.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  fakeFetch,
  flag,
  json,
  methodNames,
  ok,
  routes,
  run,
  SUB,
} from "./_test_fakes_b.ts";

const RG = "rg-acme";

Deno.test("topology exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "costEstimate",
    "exportTemplate",
    "generate",
    "inventory",
  ]);
});

// ---------------------------------------------------------------- inventory

Deno.test("inventory lists every type scoped to the group and writes typed items", async () => {
  const az = fakeAz(routes([
    ["vm list", ok([{ name: "vm-web", id: "/x/vm-web", location: "eastus2" }])],
    ["network vnet list", ok([{ name: "vnet-hub", resourceGroup: "rg-net" }])],
    [/./, ok([])],
  ]));
  try {
    const { context, writes, logs } = fakeContext();
    const res = await run(model, "inventory", { resourceGroup: RG }, context);
    assertEquals(az.calls.length, 16);
    for (const c of az.calls) {
      assertEquals(flag(c, "--subscription"), SUB);
      // Every type, bastion included, is scoped to the resource group.
      assertEquals(flag(c, "--resource-group"), RG);
    }
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["inventoryItem", `vm--${RG}--vm-web`],
      ["inventoryItem", "vnet--rg-net--vnet-hub"],
      ["inventoryRun", `inventory-${RG}`],
    ]);
    assertEquals(writes[2].data.complete, true);
    assertEquals(writes[2].data.failedListings, []);
    assertEquals(
      writes[0].data.resourceType,
      "Microsoft.Compute/virtualMachines",
    );
    assertEquals(writes[0].data.resourceGroup, RG);
    assertEquals(writes[0].data.azureId, "/x/vm-web");
    assertEquals(writes[1].data.resourceGroup, "rg-net");
    assertEquals(res.dataHandles?.length, 3);
    const done = logs.find((l) => l.message.startsWith("Inventory complete"));
    assertEquals((done?.props as { total: number }).total, 2);
  } finally {
    az.restore();
  }
});

Deno.test("inventory without a group scans the subscription and tolerates per-type failures", async () => {
  const az = fakeAz(routes([
    ["keyvault list", fail("ERROR: AuthorizationFailed")],
    ["disk list", ok([{ name: "disk-1" }])],
    [/./, ok([])],
  ]));
  try {
    const { context, writes, logs } = fakeContext();
    await run(model, "inventory", {}, context);
    assert(az.calls.every((c) => !c.includes("--resource-group")));
    assertEquals(writes.length, 2);
    assertEquals(writes[0].name, "disk--unknown--disk-1");
    assertEquals(writes[0].data.resourceGroup, "unknown");
    // The failed listing is recorded in data, not only logged.
    assertEquals(writes[1].spec, "inventoryRun");
    assertEquals(writes[1].data.complete, false);
    const failed = writes[1].data.failedListings as Array<
      { type: string; error: string }
    >;
    assertEquals(failed.map((x) => x.type), ["kv"]);
    assertStringIncludes(failed[0].error, "AuthorizationFailed");
    const warn = logs.filter((l) =>
      l.level === "info" && l.message.startsWith("WARNING:")
    );
    assertEquals(warn.length, 1);
    assertEquals((warn[0].props as { type: string }).type, "kv");
  } finally {
    az.restore();
  }
});

// ----------------------------------------------------------------- generate

Deno.test("generate for one group draws VNets, VMs, NSGs and writes the topology", async () => {
  const subnetId = "/subs/x/vnets/vnet-app/subnets/snet-web";
  const az = fakeAz(routes([
    [
      "network vnet list",
      ok([{
        name: "vnet-app",
        addressSpace: { addressPrefixes: ["192.0.2.0/24"] },
        subnets: [{
          id: subnetId,
          name: "snet-web",
          addressPrefix: "192.0.2.0/26",
          networkSecurityGroup: { id: "/subs/x/nsgs/nsg-web" },
        }],
      }]),
    ],
    ["network nsg list", ok([{ name: "nsg-web", securityRules: [{}, {}] }])],
    [
      "vm list",
      ok([{
        name: "vm-web",
        hardwareProfile: { vmSize: "Standard_B2s" },
        powerState: "VM running",
        privateIps: "192.0.2.10",
        publicIps: "198.51.100.7",
      }]),
    ],
    [/./, ok([])],
  ]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "generate", { resourceGroup: RG }, context);
    assertEquals(az.calls.length, 7);
    assert(az.calls.every((c) => flag(c, "--resource-group") === RG));
    assertEquals(writes[0].spec, "topology");
    assertEquals(writes[0].name, RG);
    const d = writes[0].data as {
      mermaid: string;
      resourceCounts: Record<string, number>;
      resourceGroup: string;
    };
    assertEquals(d.resourceGroup, RG);
    assertStringIncludes(d.mermaid, "graph LR");
    assertStringIncludes(
      d.mermaid,
      `subgraph vnet_vnet-app["vnet-app 192.0.2.0/24"]`,
    );
    assertStringIncludes(d.mermaid, "vm_vm-web[");
    assertStringIncludes(d.mermaid, "subnet_vnet-app_snet-web --> vm_vm-web");
    assertStringIncludes(d.mermaid, `pip_vm_vm-web["198.51.100.7"]:::pip`);
    assertStringIncludes(
      d.mermaid,
      `nsg_nsg-web -.->|"applied"| subnet_vnet-app_snet-web`,
    );
    assertStringIncludes(d.mermaid, "2 rules");
    assertEquals(d.resourceCounts.vnets, 1);
    assertEquals(d.resourceCounts.subnets, 1);
    assertEquals(d.resourceCounts.vms, 1);
    assertEquals(d.resourceCounts.nsgs, 1);
  } finally {
    az.restore();
  }
});

Deno.test("generate escapes quotes in resource names", async () => {
  const az = fakeAz(routes([
    ["network vnet list", ok([{ name: 'vnet"q', subnets: [] }])],
    [/./, ok([])],
  ]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "generate", { resourceGroup: RG }, context);
    const m = (writes[0].data as { mermaid: string }).mermaid;
    assertStringIncludes(m, "vnet#quot;q");
  } finally {
    az.restore();
  }
});

Deno.test("generate for one group surfaces an az failure without writing", async () => {
  const az = fakeAz(routes([
    ["network nsg list", fail("ERROR: ResourceGroupNotFound")],
    [/./, ok([])],
  ]));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () => run(model, "generate", { resourceGroup: RG }, context),
      Error,
      "ResourceGroupNotFound",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("generate without a group builds the subscription-wide hub-and-spoke diagram", async () => {
  const az = fakeAz(routes([
    ["group list", ok([{ name: "rg-hub" }, { name: "rg-spoke" }])],
    [/network vwan list .*rg-hub/, ok([{ name: "vwan-acme" }])],
    [
      /network vpn-site list .*rg-hub/,
      ok([{
        name: "site-branch",
        addressSpace: { addressPrefixes: ["198.51.100.0/24"] },
      }]),
    ],
    [
      /network vnet list .*rg-spoke/,
      ok([{
        name: "vnet-spoke",
        subnets: [{
          id: "/s/sn",
          name: "snet-a",
          addressPrefix: "192.0.2.0/25",
        }],
      }]),
    ],
    [/vm list .*rg-spoke/, ok([{ name: "vm-a" }])],
    // A per-group listing failure is tolerated (treated as empty).
    [/network nsg list .*rg-spoke/, fail("ERROR: throttled")],
    [/./, ok([])],
  ]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "generate", {}, context);
    assertEquals(az.calls[0].slice(0, 2), ["group", "list"]);
    assertEquals(az.calls.length, 1 + 2 * 7);
    assertEquals(writes[0].spec, "topology");
    assertEquals(writes[0].name, "subscription-wide");
    const d = writes[0].data as {
      mermaid: string;
      resourceCounts: Record<string, number>;
      resourceGroup: string;
    };
    assertEquals(d.resourceGroup, "subscription");
    assertStringIncludes(
      d.mermaid,
      `subgraph sub["Subscription ${SUB.substring(0, 8)}"]`,
    );
    assertStringIncludes(
      d.mermaid,
      `subgraph external["On-Premises / External"]`,
    );
    assertStringIncludes(d.mermaid, "vpn_site-branch[");
    assertStringIncludes(d.mermaid, "vwan_vwan-acme[");
    assertEquals(d.resourceCounts, {
      resourceGroups: 2,
      vnets: 1,
      vms: 1,
      firewalls: 0,
      nsgs: 0,
      vpnSites: 1,
    });
    // The failed listing is recorded and the diagram marked incomplete.
    const dd = writes[0].data as {
      complete: boolean;
      failedListings: Array<{ scope: string }>;
    };
    assertEquals(dd.complete, false);
    assertEquals(dd.failedListings.map((x) => x.scope), ["rg-spoke/nsg"]);
  } finally {
    az.restore();
  }
});

Deno.test("generate without a group fails when the group list fails", async () => {
  const az = fakeAz(() => fail("ERROR: SubscriptionNotFound"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () => run(model, "generate", {}, context),
      Error,
      "SubscriptionNotFound",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// ------------------------------------------------------------- costEstimate

Deno.test("costEstimate prices VMs via the retail API and sums known costs", async () => {
  const az = fakeAz(routes([
    [
      "vm list",
      ok([{
        name: "vm-web",
        location: "eastus2",
        hardwareProfile: { vmSize: "Standard_B2s" },
      }]),
    ],
    [
      "storage account list",
      ok([{
        name: "stacme",
        location: "eastus2",
        sku: { name: "Standard_LRS" },
      }]),
    ],
    ["sql server list", ok([{ name: "sql-acme" }])],
    [
      "sql db list",
      ok([
        { name: "master" },
        {
          name: "appdb",
          location: "eastus2",
          sku: { name: "S0", tier: "Standard" },
        },
      ]),
    ],
    [
      "network firewall list",
      ok([{
        name: "fw-hub",
        location: "eastus2",
        sku: { tier: "Premium" },
      }]),
    ],
  ]));
  const f = fakeFetch(() =>
    json({
      Items: [
        {
          productName: "Virtual Machines BS Series Windows",
          meterName: "B2s",
          type: "Consumption",
          retailPrice: 9,
        },
        {
          productName: "Virtual Machines BS Series",
          meterName: "B2s",
          type: "Consumption",
          retailPrice: 0.05,
        },
      ],
    })
  );
  try {
    const { context, writes } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: RG,
    });
    await run(model, "costEstimate", {}, context);
    assertEquals(f.calls.length, 1);
    const url = new URL(f.calls[0].url);
    assertEquals(
      url.origin + url.pathname,
      "https://prices.azure.com/api/retail/prices",
    );
    const filter = url.searchParams.get("$filter") ?? "";
    assertStringIncludes(filter, "armSkuName eq 'Standard_B2s'");
    assertStringIncludes(filter, "armRegionName eq 'eastus2'");
    assertEquals(f.calls[0].headers.authorization, undefined);
    const sqlDb = az.calls.find((c) => c[1] === "db")!;
    assertEquals(flag(sqlDb, "--server"), "sql-acme");
    assertEquals(writes[0].spec, "costEstimate");
    assertEquals(writes[0].name, RG);
    const d = writes[0].data as {
      currency: string;
      totalMonthly: number;
      items: Array<{ name: string; sku: string; estimatedMonthly: number }>;
    };
    assertEquals(d.currency, "USD");
    assertEquals(d.items.map((i) => [i.name, i.sku, i.estimatedMonthly]), [
      ["vm-web", "Standard_B2s", 36.5],
      ["stacme", "Standard_LRS", 0],
      ["sql-acme/appdb", "Standard / S0", 0],
      ["fw-hub", "Premium", 1095],
    ]);
    assertEquals(d.totalMonthly, 1131.5);
  } finally {
    f.restore();
    az.restore();
  }
});

Deno.test("costEstimate records zero when the pricing API is unreachable", async () => {
  const az = fakeAz(routes([
    [
      "vm list",
      ok([{
        name: "vm-a",
        location: "westus",
        hardwareProfile: { vmSize: "Standard_D2s_v5" },
      }]),
    ],
    ["network firewall list", ok([{ name: "fw", location: "westus" }])],
    [/./, ok([])],
  ]));
  const f = fakeFetch(() => Promise.reject(new TypeError("network down")));
  try {
    const { context, writes } = fakeContext();
    await run(model, "costEstimate", { resourceGroup: RG }, context);
    const d = writes[0].data as {
      totalMonthly: number;
      items: Array<{ name: string; sku: string; estimatedMonthly: number }>;
    };
    assertEquals(d.items.map((i) => [i.name, i.sku, i.estimatedMonthly]), [
      ["vm-a", "Standard_D2s_v5", 0],
      ["fw", "Standard", 912],
    ]);
    assertEquals(d.totalMonthly, 912);
    const dd = writes[0].data as {
      complete: boolean;
      pricingErrors: Array<{ name: string; error: string }>;
    };
    assertEquals(dd.complete, false);
    assertEquals(dd.pricingErrors.map((x) => x.name), ["vm-a"]);
  } finally {
    f.restore();
    az.restore();
  }
});

Deno.test("costEstimate requires a resource group and surfaces az failures", async () => {
  const az = fakeAz(() => fail("ERROR: AuthorizationFailed"));
  const f = fakeFetch(() => json({}));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () => run(model, "costEstimate", {}, context),
      Error,
      "resourceGroup is required",
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "costEstimate", { resourceGroup: RG }, context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(f.calls.length, 0);
    assertEquals(writes.length, 0);
  } finally {
    f.restore();
    az.restore();
  }
});

// ----------------------------------------------------------- exportTemplate

Deno.test("exportTemplate runs az group export and writes the template", async () => {
  const tpl = {
    $schema: "https://schema.management.azure.com/x",
    resources: [],
  };
  const az = fakeAz(() => ok(tpl));
  try {
    const { context, writes } = fakeContext();
    await run(model, "exportTemplate", { resourceGroup: "Rg-Acme" }, context);
    assertEquals(az.calls[0], [
      "group",
      "export",
      "--name",
      "Rg-Acme",
      "--include-comments",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    assertEquals(writes[0].spec, "armTemplate");
    assertEquals(writes[0].name, "rg-acme");
    assertEquals(writes[0].data.template, tpl);
    assertEquals(writes[0].data.resourceGroup, "Rg-Acme");
  } finally {
    az.restore();
  }
});

Deno.test("exportTemplate requires a resource group and surfaces az failures", async () => {
  const az = fakeAz(() => fail("ERROR: ExportTemplateCompletedWithErrors"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () => run(model, "exportTemplate", {}, context),
      Error,
      "resourceGroup is required",
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "exportTemplate", { resourceGroup: RG }, context),
      Error,
      "ExportTemplateCompletedWithErrors",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("costEstimate records a non-2xx pricing reply as an error, not a dropped VM", async () => {
  const az = fakeAz(routes([
    [
      "vm list",
      ok([{
        name: "vm-a",
        location: "westus",
        hardwareProfile: { vmSize: "Standard_D2s_v5" },
      }]),
    ],
    [/./, ok([])],
  ]));
  const f = fakeFetch(() => new Response("busy", { status: 503 }));
  try {
    const { context, writes } = fakeContext();
    await run(model, "costEstimate", { resourceGroup: RG }, context);
    const d = writes[0].data as {
      items: Array<{ name: string; estimatedMonthly: number }>;
      pricingErrors: Array<{ name: string; error: string }>;
      complete: boolean;
    };
    assertEquals(d.items.map((i) => [i.name, i.estimatedMonthly]), [
      ["vm-a", 0],
    ]);
    assertStringIncludes(d.pricingErrors[0].error, "503");
    assertEquals(d.complete, false);
  } finally {
    f.restore();
    az.restore();
  }
});

Deno.test("generate shows a VM version line only for a configured versionTagKey", async () => {
  const vm = {
    name: "vm-a",
    hardwareProfile: { vmSize: "Standard_B2s" },
    tags: { "app-version": "v9.1", "other-version": "x" },
  };
  for (
    const [args, expect] of [
      [{ resourceGroup: RG }, false],
      [{ versionTagKey: "app-version" }, true],
    ] as const
  ) {
    const az = fakeAz(routes([
      ["group list", ok([{ name: "rg-spoke" }])],
      [
        "network vnet list",
        ok([{ name: "vnet-s", subnets: [] }]),
      ],
      ["vm list", ok([vm])],
      [/./, ok([])],
    ]));
    try {
      const { context, writes } = fakeContext();
      await run(model, "generate", args, context);
      const mermaid = (writes[0].data as { mermaid: string }).mermaid;
      assertEquals(mermaid.includes("v9.1"), expect);
      assertEquals(mermaid.includes("other-version"), false);
    } finally {
      az.restore();
    }
  }
});

Deno.test("generate subscription-wide runs at most six az processes at once", async () => {
  let active = 0;
  let peak = 0;
  const groups = Array.from({ length: 5 }, (_, i) => ({ name: `rg-${i}` }));
  const orig = Object.getOwnPropertyDescriptor(Deno, "Command");
  class SlowCommand {
    #args: string[];
    constructor(_cmd: string, opts?: { args?: string[] }) {
      this.#args = opts?.args ?? [];
    }
    async output() {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 2));
      active--;
      const body = this.#args[0] === "group" ? groups : [];
      return {
        code: 0,
        success: true,
        stdout: new TextEncoder().encode(JSON.stringify(body)),
        stderr: new Uint8Array(),
      };
    }
  }
  Object.defineProperty(Deno, "Command", {
    value: SlowCommand,
    configurable: true,
    writable: true,
  });
  try {
    const { context, writes } = fakeContext();
    await run(model, "generate", {}, context);
    assertEquals(writes[0].name, "subscription-wide");
    assert(peak <= 6, `peak concurrency ${peak}`);
    assert(peak > 1);
  } finally {
    if (orig) Object.defineProperty(Deno, "Command", orig);
  }
});
