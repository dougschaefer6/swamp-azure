/**
 * Create-over-existing tests for the converging creates of the route table,
 * route, bastion, load balancer, NAT gateway, public IP and private endpoint
 * models, against REALISTIC `az ... show` output: top-level `type`, etag,
 * provisioningState, resourceGuid, server-defaulted fields, child
 * configuration (routes, pools, rules, ipConfigurations) and tags the caller
 * did not declare.
 *
 * Each site is checked for the five outcomes of `convergeCreate`:
 * - same (only undeclared server fields differ): no write;
 * - updatable diff: a targeted `update` call (never the create PUT) that
 *   needs confirm live and is planned as destructive;
 * - non-updatable diff: refused (dry run plans zero calls with a "Refused"
 *   note; live throws before any write);
 * - read error other than not-found: throws, nothing written;
 * - absent: create.
 *
 * Test-only; placeholder values only.
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model as routeTable } from "./route_table.ts";
import { model as bastion } from "./bastion.ts";
import { model as loadBalancer } from "./load_balancer.ts";
import { model as natGateway } from "./nat_gateway.ts";
import { model as publicIp } from "./public_ip.ts";
import { model as privateEndpoint } from "./private_endpoint.ts";
import {
  type AzReply,
  fail,
  fakeAz,
  fakeContext,
  flag,
  ok,
  run,
  SUB,
} from "./_test_fakes_b.ts";

const RG = "rg-net";
const G = { subscriptionId: SUB, resourceGroup: RG };
const NOT_FOUND = "ERROR: (ResourceNotFound) The Resource was not found.";
const DENIED = "ERROR: (AuthorizationFailed) The client does not have access.";
const NET =
  `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Network`;
const GUID = "00000000-0000-0000-0000-000000000001";

/** Fields every realistic ARM network resource carries. */
const arm = (kind: string, name: string) => ({
  id: `${NET}/${kind}/${name}`,
  name,
  type: `Microsoft.Network/${kind}`,
  location: "eastus2",
  resourceGroup: RG,
  etag: 'W/"00000000-0000-0000-0000-00000000abcd"',
  provisioningState: "Succeeded",
  resourceGuid: GUID,
});

const ROUTE_TABLE = {
  ...arm("routeTables", "rt1"),
  disableBgpRoutePropagation: false,
  routes: [{
    ...arm("routeTables/rt1/routes", "default"),
    addressPrefix: "0.0.0.0/0",
    nextHopType: "VirtualAppliance",
    nextHopIpAddress: "192.0.2.4",
  }],
  subnets: [{ id: `${NET}/virtualNetworks/vnet-hub/subnets/app` }],
  tags: { env: "test", owner: "ops" },
};

const ROUTE = {
  ...arm("routeTables/rt1/routes", "default"),
  addressPrefix: "0.0.0.0/0",
  nextHopType: "VirtualAppliance",
  nextHopIpAddress: "192.0.2.4",
  hasBgpOverride: false,
};

const BASTION = {
  ...arm("bastionHosts", "bas1"),
  sku: { name: "Basic" },
  scaleUnits: 2,
  enableTunneling: false,
  dnsName: "bst-00000000.bastion.azure.com",
  ipConfigurations: [{
    name: "IpConf",
    privateIPAllocationMethod: "Dynamic",
    subnet: {
      id: `${NET}/virtualNetworks/vnet-hub/subnets/AzureBastionSubnet`,
    },
    publicIPAddress: { id: `${NET}/publicIPAddresses/pip-bastion` },
  }],
  tags: { env: "test", costCenter: "cc-1" },
};

const LB = {
  ...arm("loadBalancers", "lb1"),
  sku: { name: "Standard", tier: "Regional" },
  frontendIPConfigurations: [{
    name: "fe1",
    privateIPAllocationMethod: "Dynamic",
    publicIPAddress: { id: `${NET}/publicIPAddresses/pip-lb` },
  }],
  backendAddressPools: [{ name: "pool1" }],
  loadBalancingRules: [{ name: "http", frontendPort: 80, backendPort: 80 }],
  probes: [{ name: "probe80", port: 80, protocol: "Tcp" }],
  inboundNatRules: [],
  tags: { env: "test", owner: "ops" },
};

const NAT = {
  ...arm("natGateways", "nat1"),
  sku: { name: "Standard" },
  idleTimeoutInMinutes: 4,
  publicIpAddresses: [{ id: `${NET}/publicIPAddresses/pip-nat` }],
  subnets: [{ id: `${NET}/virtualNetworks/vnet-hub/subnets/app` }],
  tags: { env: "test", owner: "ops" },
};

const PIP = {
  ...arm("publicIPAddresses", "pip1"),
  sku: { name: "Standard", tier: "Regional" },
  publicIPAllocationMethod: "Static",
  publicIPAddressVersion: "IPv4",
  ipAddress: "198.51.100.10",
  idleTimeoutInMinutes: 4,
  ipTags: [],
  ddosSettings: { protectionMode: "VirtualNetworkInherited" },
  ipConfiguration: {
    id: `${NET}/networkInterfaces/nic1/ipConfigurations/ipconfig1`,
  },
  tags: { env: "test", owner: "ops" },
};

const TARGET =
  `/subscriptions/${SUB}/resourceGroups/rg-data/providers/Microsoft.Storage/storageAccounts/stacme`;

const PE = {
  ...arm("privateEndpoints", "pe1"),
  subnet: { id: `${NET}/virtualNetworks/vnet-hub/subnets/pe` },
  privateLinkServiceConnections: [{
    name: "pe1-conn",
    privateLinkServiceId: TARGET,
    groupIds: ["blob"],
    privateLinkServiceConnectionState: { status: "Approved" },
  }],
  manualPrivateLinkServiceConnections: [],
  networkInterfaces: [{ id: `${NET}/networkInterfaces/pe1.nic.0000` }],
  customDnsConfigs: [],
  tags: { env: "test", owner: "ops" },
};

interface Site {
  label: string;
  model: unknown;
  method: string;
  /** az noun path, e.g. ["network", "route-table"]. */
  noun: string[];
  existing: Record<string, unknown>;
  /** Args that match `existing` exactly on every declared field. */
  same: Record<string, unknown>;
  /** Same args with one updatable field changed, and the flag it sends. */
  updatable: { args: Record<string, unknown>; flag: string; value: string };
  /** Same args with one field that only a full PUT could change. */
  fixed: Record<string, unknown>;
  /** The child configuration named in a refusal. */
  child: string;
}

const SITES: Site[] = [
  {
    label: "route table create",
    model: routeTable,
    method: "create",
    noun: ["network", "route-table"],
    existing: ROUTE_TABLE,
    same: { name: "rt1", location: "East US 2", tags: { env: "test" } },
    updatable: {
      args: { name: "rt1", location: "eastus2", tags: { env: "prod" } },
      flag: "--set",
      value: "tags.env=prod",
    },
    fixed: { name: "rt1", location: "westus3" },
    child: "routes",
  },
  {
    label: "route create",
    model: routeTable,
    method: "createRoute",
    noun: ["network", "route-table", "route"],
    existing: ROUTE,
    same: {
      routeTableName: "rt1",
      routeName: "default",
      addressPrefix: "0.0.0.0/0",
      nextHopType: "VirtualAppliance",
      nextHopIpAddress: "192.0.2.4",
    },
    updatable: {
      args: {
        routeTableName: "rt1",
        routeName: "default",
        addressPrefix: "0.0.0.0/0",
        nextHopType: "VirtualAppliance",
        nextHopIpAddress: "192.0.2.5",
      },
      flag: "--next-hop-ip-address",
      value: "192.0.2.5",
    },
    fixed: {},
    child: "",
  },
  {
    label: "bastion create",
    model: bastion,
    method: "create",
    noun: ["network", "bastion"],
    existing: BASTION,
    same: {
      name: "bas1",
      location: "eastus2",
      vnetName: "vnet-hub",
      publicIpAddress: "pip-bastion",
      sku: "Basic",
      tags: { env: "test" },
    },
    updatable: {
      args: {
        name: "bas1",
        location: "eastus2",
        vnetName: "vnet-hub",
        publicIpAddress: `${NET}/publicIPAddresses/pip-bastion`,
        sku: "Standard",
      },
      flag: "--sku",
      value: "name=Standard",
    },
    fixed: {
      name: "bas1",
      location: "eastus2",
      vnetName: "vnet-spoke",
      publicIpAddress: "pip-bastion",
      sku: "Basic",
    },
    child: "IP configuration",
  },
  {
    label: "load balancer create",
    model: loadBalancer,
    method: "create",
    noun: ["network", "lb"],
    existing: LB,
    same: {
      name: "lb1",
      location: "eastus2",
      sku: "Standard",
      frontendIpName: "fe1",
      publicIpAddress: "pip-lb",
      tags: { owner: "ops" },
    },
    updatable: {
      args: { name: "lb1", location: "eastus2", tags: { owner: "netops" } },
      flag: "--set",
      value: "tags.owner=netops",
    },
    fixed: {
      name: "lb1",
      location: "eastus2",
      frontendIpName: "fe1",
      publicIpAddress: "pip-other",
    },
    child: "backend pools",
  },
  {
    label: "NAT gateway create",
    model: natGateway,
    method: "create",
    noun: ["network", "nat", "gateway"],
    existing: NAT,
    same: {
      name: "nat1",
      location: "eastus2",
      idleTimeout: 4,
      publicIpAddresses: ["pip-nat"],
      tags: { env: "test" },
    },
    updatable: {
      args: { name: "nat1", location: "eastus2", idleTimeout: 10 },
      flag: "--idle-timeout",
      value: "10",
    },
    fixed: { name: "nat1", location: "eastus2", zone: ["1"] },
    child: "subnet associations",
  },
  {
    label: "public IP create",
    model: publicIp,
    method: "create",
    noun: ["network", "public-ip"],
    existing: PIP,
    same: {
      name: "pip1",
      location: "eastus2",
      sku: "Standard",
      allocation: "Static",
      tags: { env: "test" },
    },
    updatable: {
      args: {
        name: "pip1",
        location: "eastus2",
        sku: "Standard",
        allocation: "Static",
        dnsName: "acme-app",
      },
      flag: "--dns-name",
      value: "acme-app",
    },
    fixed: {
      name: "pip1",
      location: "eastus2",
      sku: "Standard",
      allocation: "Static",
      version: "IPv6",
    },
    child: "NIC, gateway or load balancer",
  },
  {
    label: "private endpoint create",
    model: privateEndpoint,
    method: "create",
    noun: ["network", "private-endpoint"],
    existing: PE,
    same: {
      name: "pe1",
      location: "eastus2",
      vnetName: "vnet-hub",
      subnetName: "pe",
      privateLinkResourceId: TARGET,
      groupIds: ["blob"],
      tags: { env: "test" },
    },
    updatable: {
      args: {
        name: "pe1",
        location: "eastus2",
        vnetName: "vnet-hub",
        subnetName: "pe",
        privateLinkResourceId: TARGET,
        groupIds: ["blob"],
        tags: { env: "prod" },
      },
      flag: "--set",
      value: "tags.env=prod",
    },
    fixed: {
      name: "pe1",
      location: "eastus2",
      vnetName: "vnet-hub",
      subnetName: "pe",
      privateLinkResourceId: TARGET,
      groupIds: ["file"],
    },
    child: "private link service connection",
  },
];

/** The az verb of an argv for this noun path (the token after the noun). */
const verbOf = (s: Site, argv: string[]) => argv[s.noun.length];

function existingAz(s: Site, onShow: () => AzReply = () => ok(s.existing)) {
  return fakeAz((a) => verbOf(s, a) === "show" ? onShow() : ok(s.existing));
}

for (const s of SITES) {
  Deno.test(`${s.label}: realistic matching resource -> no write`, async () => {
    const az = existingAz(s);
    try {
      const live = fakeContext(G);
      await run(s.model, s.method, {
        ...s.same,
        dryRun: false,
      }, live.context);
      assertEquals(az.calls.map((c) => verbOf(s, c)), ["show"]);
      const plan = fakeContext(G);
      await run(s.model, s.method, s.same, plan.context);
      assertEquals(plan.writes[0].spec, "plannedChange");
      assertEquals(plan.writes[0].data.calls, []);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${s.label}: updatable diff -> targeted update needing confirm, never the create`, async () => {
    const az = existingAz(s);
    try {
      const dry = fakeContext(G);
      await run(s.model, s.method, s.updatable.args, dry.context);
      const plan = dry.writes[0].data;
      assertEquals(plan.destructive, true);
      const planned = (plan.calls as Array<{ args: string[] }>)[0].args;
      assertEquals(verbOf(s, planned), "update");
      assert(planned.includes(s.updatable.value), planned.join(" "));
      assert(plan.current !== undefined);

      const refused = fakeContext(G);
      await assertRejects(
        () =>
          run(s.model, s.method, {
            ...s.updatable.args,
            dryRun: false,
          }, refused.context),
        Error,
        "confirm",
      );
      assertEquals(az.calls.filter((c) => verbOf(s, c) !== "show"), []);

      const applied = fakeContext(G);
      await run(s.model, s.method, {
        ...s.updatable.args,
        dryRun: false,
        confirm: true,
      }, applied.context);
      const writes = az.calls.filter((c) => verbOf(s, c) !== "show");
      assertEquals(writes.map((c) => verbOf(s, c)), ["update"]);
      assertEquals(
        flag(writes[0], s.updatable.flag) === s.updatable.value ||
          writes[0].includes(s.updatable.value),
        true,
      );
    } finally {
      az.restore();
    }
  });

  if (s.child) {
    Deno.test(`${s.label}: a field only a full PUT could change is refused`, async () => {
      const az = existingAz(s);
      try {
        const dry = fakeContext(G);
        await run(s.model, s.method, s.fixed, dry.context);
        const plan = dry.writes[0].data;
        assertEquals(plan.calls, []);
        assertStringIncludes(String(plan.note), "Refused");
        assertStringIncludes(String(plan.note), s.child);

        const live = fakeContext(G);
        await assertRejects(
          () =>
            run(s.model, s.method, {
              ...s.fixed,
              dryRun: false,
              confirm: true,
            }, live.context),
          Error,
          s.child,
        );
        assertEquals(az.calls.filter((c) => verbOf(s, c) !== "show"), []);
        assertEquals(live.writes.length, 0);
      } finally {
        az.restore();
      }
    });
  }

  Deno.test(`${s.label}: a read error other than not-found throws with no write`, async () => {
    const az = existingAz(s, () => fail(DENIED));
    try {
      const { context, writes } = fakeContext(G);
      await assertRejects(
        () =>
          run(s.model, s.method, {
            ...s.same,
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

  Deno.test(`${s.label}: absent -> create`, async () => {
    let created = false;
    const az = fakeAz((a) => {
      if (verbOf(s, a) === "show") {
        return created ? ok(s.existing) : fail(NOT_FOUND);
      }
      if (verbOf(s, a) === "create") created = true;
      return ok(s.existing);
    });
    try {
      const { context } = fakeContext(G);
      await run(s.model, s.method, { ...s.same, dryRun: false }, context);
      assertEquals(az.calls.map((c) => verbOf(s, c)), [
        "show",
        "create",
        "show",
      ]);
    } finally {
      az.restore();
    }
  });
}

Deno.test("a tag-only diff on a route table with routes sends route-table update, never the create PUT", async () => {
  const az = existingAz(SITES[0]);
  try {
    const { context, writes } = fakeContext(G);
    await run(routeTable, "create", {
      name: "rt1",
      location: "eastus2",
      tags: { costCenter: "cc-9" },
      dryRun: false,
      confirm: true,
    }, context);
    const sent = az.calls.filter((c) => c[2] !== "show");
    assertEquals(sent.length, 1);
    assertEquals(sent[0].slice(0, 3), ["network", "route-table", "update"]);
    assertEquals(flag(sent[0], "--set"), "tags.costCenter=cc-9");
    assert(sent[0].includes("--force-string"), "tag values stay strings");
    assertEquals(sent[0].includes("create"), false);
    assertEquals(sent[0].includes("--location"), false);
    // The stored record is the re-read table, routes intact.
    const rec = writes.find((w) => w.spec === "routeTable")!.data;
    assertEquals((rec.routes as unknown[]).length, 1);
  } finally {
    az.restore();
  }
});

Deno.test("bastion: a different public IP is a difference, not a silent match", async () => {
  const s = SITES[2];
  const az = existingAz(s);
  try {
    const { context, writes } = fakeContext(G);
    await run(bastion, "create", {
      name: "bas1",
      location: "eastus2",
      vnetName: "vnet-hub",
      publicIpAddress: "pip-other",
      sku: "Basic",
    }, context);
    const plan = writes[0].data;
    assertStringIncludes(String(plan.note), "publicIp");
    assertStringIncludes(String(plan.note), "Refused");
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// Schema defaults are create-time defaults, not declarations: a bare re-run
// (sku/allocation omitted) against a resource with a non-default value
// converges with no write and plans no downgrade; a supplied value still
// diffs.
// ---------------------------------------------------------------------------

const DEFAULTED: Array<{
  label: string;
  base: string;
  omit: string[];
  existing: Record<string, unknown>;
  supplied: Record<string, unknown>;
}> = [
  {
    label: "bastion sku",
    base: "bastion create",
    omit: ["sku"],
    existing: { sku: { name: "Standard" } },
    supplied: { sku: "Basic" },
  },
  {
    label: "public IP sku and allocation",
    base: "public IP create",
    omit: ["sku", "allocation"],
    existing: {
      sku: { name: "Basic", tier: "Regional" },
      publicIPAllocationMethod: "Dynamic",
    },
    supplied: { sku: "Standard" },
  },
  {
    label: "load balancer sku",
    base: "load balancer create",
    omit: ["sku"],
    existing: { sku: { name: "Gateway", tier: "Regional" } },
    supplied: { sku: "Standard" },
  },
];

for (const d of DEFAULTED) {
  Deno.test(`${d.label}: omitted keeps what exists (no downgrade); supplied still diffs`, async () => {
    const s = SITES.find((x) => x.label === d.base)!;
    const existing = { ...s.existing, ...d.existing };
    const az = fakeAz(() => ok(existing));
    try {
      const bare = { ...s.same };
      for (const k of d.omit) delete bare[k];
      const plan = fakeContext(G);
      await run(s.model, s.method, bare, plan.context);
      assertEquals(plan.writes[0].data.calls, [], "no downgrade planned");
      assertStringIncludes(String(plan.writes[0].data.note), "No change");

      const live = fakeContext(G);
      await run(s.model, s.method, { ...bare, dryRun: false }, live.context);
      assertEquals(az.calls.map((c) => verbOf(s, c)), ["show", "show"]);

      const sup = fakeContext(G);
      await run(s.model, s.method, { ...bare, ...d.supplied }, sup.context);
      const note = String(sup.writes[0].data.note);
      assert(
        note.includes("differs") || note.includes("Refused"),
        `a supplied value is still compared: ${note}`,
      );
    } finally {
      az.restore();
    }
  });
}
