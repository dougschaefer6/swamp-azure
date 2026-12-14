/**
 * Create-over-existing tests for every converging create in the firewall,
 * nsg, vnet and vwan models, driven by REALISTIC `az ... show` output: the
 * top-level ARM `type`, server-populated fields (provisioningState, etag,
 * resourceGuid), child configuration, and tags nobody declared.
 *
 * For each site:
 * - same: the live object matches -> only the read is sent, the existing
 *   object is recorded, a dry run plans zero calls;
 * - update: a declared field differs -> a targeted `update` (never the
 *   create PUT) carrying only the differing field, refused live without
 *   confirm, sent with confirm;
 * - refuse: a difference no update can apply -> the dry-run plan says
 *   "Refused" with zero calls, a live run (even with confirm) throws after
 *   the read and sends nothing else;
 * - read error -> throws after the read, nothing written;
 * - absent -> create, then re-read.
 *
 * Test-only; placeholder data (192.0.2.0/24, 198.51.100.0/24, zero GUIDs).
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model as firewall } from "./firewall.ts";
import { model as nsg } from "./nsg.ts";
import { model as vnet } from "./vnet.ts";
import { model as vwan } from "./vwan.ts";
import { fail, fakeAz, fakeContext, ok, run, SUB } from "./_test_fakes_b.ts";

const RG = "rg-net";
const NET =
  `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Network`;
const NOT_FOUND = "ERROR: (ResourceNotFound) The Resource was not found.";
const GUID = "00000000-0000-0000-0000-000000000001";

/** Server-populated fields every ARM network object carries. */
function arm(type: string, path: string, name: string) {
  return {
    id: `${NET}/${path}`,
    name,
    type,
    etag: 'W/"00000000-0000-0000-0000-000000000002"',
    provisioningState: "Succeeded",
    resourceGroup: RG,
  };
}

interface Site {
  label: string;
  model: unknown;
  method: string;
  /** Spec the existing object is recorded under. */
  spec: string;
  args: Record<string, unknown>;
  /** Realistic az show output that matches `args`. */
  existing: Record<string, unknown>;
  /** The create argv prefix (`network vnet create`). */
  createVerb: string[];
  /** A differing declared field that a targeted update applies. */
  update?: {
    args: Record<string, unknown>;
    verb: string[];
    /** Argument pairs (or single tokens) the update must carry. */
    carries: string[];
    /** Flags the update must NOT carry (child config it must not touch). */
    never?: string[];
  };
  /** A differing declared field no update can apply. */
  refuse?: { args: Record<string, unknown>; field: string };
}

const SITES: Site[] = [
  {
    label: "nsg create",
    model: nsg,
    method: "create",
    spec: "nsg",
    args: {
      name: "nsg-web",
      resourceGroup: RG,
      location: "eastus2",
      tags: { env: "test" },
    },
    existing: {
      ...arm(
        "Microsoft.Network/networkSecurityGroups",
        "networkSecurityGroups/nsg-web",
        "nsg-web",
      ),
      location: "eastus2",
      resourceGuid: GUID,
      securityRules: [{ name: "Allow-HTTPS", priority: 100 }],
      defaultSecurityRules: [{ name: "AllowVnetInBound" }],
      tags: { env: "test", owner: "ops" },
    },
    createVerb: ["network", "nsg", "create"],
    update: {
      args: { tags: { env: "prod" } },
      verb: ["network", "nsg", "update"],
      carries: ["--set", "tags.env=prod", "--force-string"],
      never: ["--location"],
    },
    refuse: { args: { location: "westus" }, field: "location" },
  },
  {
    label: "nsg createRule",
    model: nsg,
    method: "createRule",
    spec: "rule",
    args: {
      nsgName: "nsg-web",
      ruleName: "Allow-HTTPS",
      priority: 100,
      direction: "Inbound",
      access: "Allow",
      protocol: "Tcp",
      destinationPortRanges: ["443"],
      resourceGroup: RG,
    },
    existing: {
      ...arm(
        "Microsoft.Network/networkSecurityGroups/securityRules",
        "networkSecurityGroups/nsg-web/securityRules/Allow-HTTPS",
        "Allow-HTTPS",
      ),
      priority: 100,
      direction: "Inbound",
      access: "Allow",
      protocol: "Tcp",
      sourceAddressPrefix: "*",
      sourceAddressPrefixes: [],
      sourcePortRange: "*",
      sourcePortRanges: [],
      destinationAddressPrefix: "*",
      destinationAddressPrefixes: [],
      destinationPortRange: "443",
      destinationPortRanges: [],
    },
    createVerb: ["network", "nsg", "rule", "create"],
    update: {
      args: { access: "Deny" },
      verb: ["network", "nsg", "rule", "update"],
      carries: ["--access", "Deny"],
      never: ["--priority", "--protocol"],
    },
  },
  {
    label: "vnet create",
    model: vnet,
    method: "create",
    spec: "vnet",
    args: {
      name: "vnet-app",
      resourceGroup: RG,
      location: "eastus2",
      addressPrefixes: ["192.0.2.0/24"],
      tags: { env: "test" },
    },
    existing: {
      ...arm(
        "Microsoft.Network/virtualNetworks",
        "virtualNetworks/vnet-app",
        "vnet-app",
      ),
      location: "eastus2",
      resourceGuid: GUID,
      addressSpace: { addressPrefixes: ["192.0.2.0/24"] },
      subnets: [{
        name: "default",
        addressPrefix: "192.0.2.0/26",
        id: `${NET}/virtualNetworks/vnet-app/subnets/default`,
      }],
      virtualNetworkPeerings: [],
      enableDdosProtection: false,
      tags: { env: "test", costCenter: "cc-1" },
    },
    createVerb: ["network", "vnet", "create"],
    update: {
      args: { tags: { env: "prod" } },
      verb: ["network", "vnet", "update"],
      carries: ["--set", "tags.env=prod", "--force-string"],
      never: ["--address-prefixes"],
    },
    refuse: {
      args: { addressPrefixes: ["198.51.100.0/24"] },
      field: "addressPrefixes",
    },
  },
  {
    label: "vnet createSubnet",
    model: vnet,
    method: "createSubnet",
    spec: "subnet",
    args: {
      vnetName: "vnet-app",
      subnetName: "web",
      addressPrefix: "192.0.2.0/26",
      nsgName: "nsg-web",
      resourceGroup: RG,
    },
    existing: {
      ...arm(
        "Microsoft.Network/virtualNetworks/subnets",
        "virtualNetworks/vnet-app/subnets/web",
        "web",
      ),
      addressPrefix: "192.0.2.0/26",
      networkSecurityGroup: { id: `${NET}/networkSecurityGroups/NSG-Web` },
      routeTable: { id: `${NET}/routeTables/rt-web` },
      serviceEndpoints: [{ service: "Microsoft.Storage" }],
      delegations: [],
      privateEndpointNetworkPolicies: "Disabled",
    },
    createVerb: ["network", "vnet", "subnet", "create"],
    update: {
      args: { nsgName: "nsg-other" },
      verb: ["network", "vnet", "subnet", "update"],
      carries: ["--network-security-group", "nsg-other"],
      // The route table, prefix and service endpoints are never sent.
      never: ["--route-table", "--address-prefixes", "--service-endpoints"],
    },
  },
  {
    label: "vnet createPeering",
    model: vnet,
    method: "createPeering",
    spec: "peering",
    args: {
      vnetName: "vnet-app",
      peeringName: "to-hub",
      remoteVnetId:
        `/subscriptions/${SUB}/resourceGroups/rg-hub/providers/Microsoft.Network/virtualNetworks/vnet-hub`,
      allowForwardedTraffic: true,
      resourceGroup: RG,
    },
    existing: {
      ...arm(
        "Microsoft.Network/virtualNetworks/virtualNetworkPeerings",
        "virtualNetworks/vnet-app/virtualNetworkPeerings/to-hub",
        "to-hub",
      ),
      peeringState: "Connected",
      peeringSyncLevel: "FullyInSync",
      // ARM may return the remote id with different casing.
      remoteVirtualNetwork: {
        id:
          `/subscriptions/${SUB}/resourceGroups/RG-HUB/providers/Microsoft.Network/virtualNetworks/vnet-hub`,
      },
      remoteAddressSpace: { addressPrefixes: ["198.51.100.0/24"] },
      allowVirtualNetworkAccess: true,
      allowForwardedTraffic: true,
      allowGatewayTransit: false,
      useRemoteGateways: false,
    },
    createVerb: ["network", "vnet", "peering", "create"],
    update: {
      args: { allowForwardedTraffic: false },
      verb: ["network", "vnet", "peering", "update"],
      carries: ["--set", "allowForwardedTraffic=false"],
      never: ["--remote-vnet"],
    },
    refuse: {
      args: {
        remoteVnetId:
          `/subscriptions/${SUB}/resourceGroups/rg-hub/providers/Microsoft.Network/virtualNetworks/vnet-other`,
      },
      field: "remoteVnetId",
    },
  },
  {
    label: "firewall create",
    model: firewall,
    method: "create",
    spec: "firewall",
    args: {
      name: "fw-hub",
      resourceGroup: RG,
      location: "eastus2",
      vnetName: "vnet-hub",
      publicIpAddress: "pip-fw",
      firewallPolicy: "fwp-hub",
      tags: { env: "test" },
    },
    existing: {
      ...arm(
        "Microsoft.Network/azureFirewalls",
        "azureFirewalls/fw-hub",
        "fw-hub",
      ),
      location: "eastus2",
      // What `firewall create --conf-name fw-hub-ipconfig --vnet-name
      // vnet-hub --public-ip pip-fw --sku AZFW_VNet --tier Standard
      // --firewall-policy fwp-hub` produces.
      sku: { name: "AZFW_VNet", tier: "Standard" },
      threatIntelMode: "Alert",
      firewallPolicy: { id: `${NET}/firewallPolicies/fwp-hub` },
      ipConfigurations: [{
        ...arm(
          "Microsoft.Network/azureFirewalls/azureFirewallIpConfigurations",
          "azureFirewalls/fw-hub/azureFirewallIpConfigurations/fw-hub-ipconfig",
          "fw-hub-ipconfig",
        ),
        privateIPAddress: "192.0.2.4",
        subnet: {
          id: `${NET}/virtualNetworks/vnet-hub/subnets/AzureFirewallSubnet`,
          resourceGroup: RG,
        },
        publicIPAddress: {
          id: `${NET}/publicIPAddresses/pip-fw`,
          resourceGroup: RG,
        },
      }],
      hubIPAddresses: null,
      additionalProperties: {},
      applicationRuleCollections: [],
      natRuleCollections: [],
      networkRuleCollections: [],
      tags: { env: "test", owner: "ops" },
    },
    createVerb: ["network", "firewall", "create"],
    update: {
      args: { firewallPolicy: "fwp-other" },
      verb: ["network", "firewall", "update"],
      carries: ["--firewall-policy", "fwp-other"],
      never: ["--public-ip", "--vnet-name"],
    },
    refuse: { args: { publicIpAddress: "pip-other" }, field: "publicIp" },
  },
  {
    label: "firewall createPolicy",
    model: firewall,
    method: "createPolicy",
    spec: "policy",
    args: {
      name: "fwp-hub",
      resourceGroup: RG,
      location: "eastus2",
      threatIntelMode: "Alert",
    },
    existing: {
      ...arm(
        "Microsoft.Network/firewallPolicies",
        "firewallPolicies/fwp-hub",
        "fwp-hub",
      ),
      location: "eastus2",
      sku: { tier: "Standard" },
      threatIntelMode: "Alert",
      ruleCollectionGroups: [{
        id: `${NET}/firewallPolicies/fwp-hub/ruleCollectionGroups/rcg-app`,
      }],
      firewalls: [{ id: `${NET}/azureFirewalls/fw-hub` }],
      tags: { owner: "ops" },
    },
    createVerb: ["network", "firewall", "policy", "create"],
    update: {
      args: { threatIntelMode: "Deny" },
      verb: ["network", "firewall", "policy", "update"],
      carries: ["--threat-intel-mode", "Deny"],
      never: ["--sku"],
    },
    refuse: { args: { skuTier: "Premium" }, field: "tier" },
  },
  {
    label: "firewall createRuleCollectionGroup",
    model: firewall,
    method: "createRuleCollectionGroup",
    spec: "ruleCollectionGroup",
    args: {
      name: "rcg-app",
      policyName: "fwp-hub",
      priority: 200,
      resourceGroup: RG,
    },
    existing: {
      ...arm(
        "Microsoft.Network/FirewallPolicies/RuleCollectionGroups",
        "firewallPolicies/fwp-hub/ruleCollectionGroups/rcg-app",
        "rcg-app",
      ),
      priority: 200,
      ruleCollections: [{
        name: "allow-web",
        priority: 100,
        ruleCollectionType: "FirewallPolicyFilterRuleCollection",
        rules: [{ name: "r1", ruleType: "NetworkRule" }],
      }],
    },
    createVerb: [
      "network",
      "firewall",
      "policy",
      "rule-collection-group",
      "create",
    ],
    update: {
      args: { priority: 300 },
      verb: [
        "network",
        "firewall",
        "policy",
        "rule-collection-group",
        "update",
      ],
      carries: ["--priority", "300"],
    },
  },
  {
    label: "vwan create",
    model: vwan,
    method: "create",
    spec: "vwan",
    args: {
      name: "wan-1",
      resourceGroup: RG,
      location: "eastus2",
      type: "Standard",
      tags: { env: "test" },
    },
    existing: {
      ...arm("Microsoft.Network/virtualWans", "virtualWans/wan-1", "wan-1"),
      location: "eastus2",
      // The ARM type is "Microsoft.Network/virtualWans"; the WAN's own type
      // is typePropertiesType. Reading `type` would report a false diff.
      typePropertiesType: "Standard",
      allowBranchToBranchTraffic: true,
      disableVpnEncryption: false,
      virtualHubs: [{ id: `${NET}/virtualHubs/hub-1` }],
      vpnSites: [],
      tags: { env: "test", owner: "ops" },
    },
    createVerb: ["network", "vwan", "create"],
    update: {
      args: { tags: { env: "prod" } },
      verb: ["network", "vwan", "update"],
      carries: ["--set", "tags.env=prod", "--force-string"],
    },
    refuse: { args: { location: "westus" }, field: "location" },
  },
  {
    label: "vwan createHub",
    model: vwan,
    method: "createHub",
    spec: "virtualHub",
    args: {
      name: "hub-1",
      resourceGroup: RG,
      location: "eastus2",
      vwanName: "wan-1",
      addressPrefix: "192.0.2.0/24",
      sku: "Standard",
    },
    existing: {
      ...arm("Microsoft.Network/virtualHubs", "virtualHubs/hub-1", "hub-1"),
      location: "eastus2",
      addressPrefix: "192.0.2.0/24",
      sku: "Standard",
      virtualWan: { id: `${NET}/virtualWans/wan-1` },
      routingState: "Provisioned",
      virtualRouterAsn: 65515,
      virtualRouterIps: ["192.0.2.68", "192.0.2.69"],
      hubRoutingPreference: "ExpressRoute",
      tags: { owner: "ops" },
    },
    createVerb: ["network", "vhub", "create"],
    update: {
      args: { sku: "Basic" },
      verb: ["network", "vhub", "update"],
      carries: ["--sku", "Basic"],
      never: ["--address-prefix", "--vwan"],
    },
    refuse: {
      args: { addressPrefix: "198.51.100.0/24" },
      field: "addressPrefix",
    },
  },
  {
    label: "vwan createHubConnection",
    model: vwan,
    method: "createHubConnection",
    spec: "hubConnection",
    args: {
      name: "conn-a",
      hubName: "hub-1",
      remoteVnetId:
        `/subscriptions/${SUB}/resourceGroups/rg-spoke/providers/Microsoft.Network/virtualNetworks/vnet-a`,
      internetSecurity: true,
      resourceGroup: RG,
    },
    existing: {
      ...arm(
        "Microsoft.Network/virtualHubs/hubVirtualNetworkConnections",
        "virtualHubs/hub-1/hubVirtualNetworkConnections/conn-a",
        "conn-a",
      ),
      remoteVirtualNetwork: {
        id:
          `/subscriptions/${SUB}/resourceGroups/rg-spoke/providers/Microsoft.Network/virtualNetworks/vnet-a`,
      },
      enableInternetSecurity: true,
      allowHubToRemoteVnetTransit: true,
      routingConfiguration: {
        associatedRouteTable: {
          id: `${NET}/virtualHubs/hub-1/hubRouteTables/defaultRouteTable`,
        },
      },
    },
    createVerb: ["network", "vhub", "connection", "create"],
    refuse: {
      args: { internetSecurity: false },
      field: "enableInternetSecurity",
    },
  },
  {
    label: "vwan createVpnSite",
    model: vwan,
    method: "createVpnSite",
    spec: "vpnSite",
    args: {
      name: "site-1",
      resourceGroup: RG,
      location: "eastus2",
      vwanName: "wan-1",
      ipAddress: "198.51.100.10",
      addressPrefixes: ["192.0.2.128/25"],
    },
    existing: {
      ...arm("Microsoft.Network/vpnSites", "vpnSites/site-1", "site-1"),
      location: "eastus2",
      virtualWan: { id: `${NET}/virtualWans/wan-1` },
      ipAddress: "198.51.100.10",
      addressSpace: { addressPrefixes: ["192.0.2.128/25"] },
      deviceProperties: { linkSpeedInMbps: 0 },
      isSecuritySite: false,
      vpnSiteLinks: [],
      tags: { owner: "ops" },
    },
    createVerb: ["network", "vpn-site", "create"],
    update: {
      args: { ipAddress: "198.51.100.11" },
      verb: ["network", "vpn-site", "update"],
      carries: ["--ip-address", "198.51.100.11"],
      never: ["--virtual-wan", "--location"],
    },
    refuse: { args: { location: "westus" }, field: "location" },
  },
];

/** az fake: `show` answers per `mode`; create/update record and succeed. */
function fakeFor(
  existing: Record<string, unknown>,
  mode: "exists" | "absent" | "error",
) {
  let created = false;
  return fakeAz((a) => {
    if (a.includes("show")) {
      if (mode === "error") return fail("ERROR: (AuthorizationFailed) denied");
      if (mode === "absent" && !created) return fail(NOT_FOUND);
      return ok(existing);
    }
    if (a.includes("create")) created = true;
    return ok({});
  });
}

const G = { subscriptionId: SUB, resourceGroup: RG };

function hasVerb(call: string[], verb: string[]): boolean {
  return verb.every((v, i) => call[i] === v);
}

for (const site of SITES) {
  Deno.test(`${site.label}: an existing object that matches is left alone (only the read is sent)`, async () => {
    const az = fakeFor(site.existing, "exists");
    try {
      const live = fakeContext(G);
      await run(
        site.model,
        site.method,
        { ...site.args, dryRun: false },
        live.context,
      );
      assertEquals(az.calls.length, 1, "only the read");
      assertEquals(live.writes.length, 1);
      assertEquals(live.writes[0].spec, site.spec);

      const dry = fakeContext(G);
      await run(site.model, site.method, site.args, dry.context);
      const plan = dry.writes[0];
      assertEquals(plan.spec, "plannedChange");
      assertEquals(plan.data.calls, []);
      assertStringIncludes(String(plan.data.note), "No change");
    } finally {
      az.restore();
    }
  });

  if (site.update) {
    const u = site.update;
    Deno.test(`${site.label}: a differing field is applied with a targeted update, never the create, and only with confirm`, async () => {
      const az = fakeFor(site.existing, "exists");
      try {
        const args = { ...site.args, ...u.args };
        const dry = fakeContext(G);
        await run(site.model, site.method, args, dry.context);
        const plan = dry.writes[0].data;
        assertEquals(plan.destructive, true);
        assert(plan.current !== undefined, "plan records current state");
        const planned = (plan.calls as Array<{ args: string[] }>)[0].args;
        assert(hasVerb(planned, u.verb), `planned ${planned.join(" ")}`);

        await assertRejects(
          () =>
            run(
              site.model,
              site.method,
              { ...args, dryRun: false },
              fakeContext(G).context,
            ),
          Error,
          "confirm: true",
        );
        assertEquals(az.calls.length, 2, "two reads, no write");

        await run(
          site.model,
          site.method,
          { ...args, dryRun: false, confirm: true },
          fakeContext(G).context,
        );
        const writesSent = az.calls.filter((c) => !c.includes("show"));
        assertEquals(writesSent.length, 1);
        const call = writesSent[0];
        assert(hasVerb(call, u.verb), `sent ${call.join(" ")}`);
        assertEquals(call.includes("create"), false);
        for (let i = 0; i < u.carries.length; i += 2) {
          const at = call.indexOf(u.carries[i]);
          assert(at >= 0, `${u.carries[i]} in ${call.join(" ")}`);
          if (u.carries[i + 1] !== undefined) {
            assertEquals(call[at + 1], u.carries[i + 1]);
          }
        }
        for (const f of u.never ?? []) {
          assertEquals(call.includes(f), false, `${f} must not be sent`);
        }
      } finally {
        az.restore();
      }
    });
  }

  if (site.refuse) {
    const r = site.refuse;
    Deno.test(`${site.label}: a difference no update can apply is refused, even with confirm`, async () => {
      const az = fakeFor(site.existing, "exists");
      try {
        const args = { ...site.args, ...r.args };
        const dry = fakeContext(G);
        await run(site.model, site.method, args, dry.context);
        const plan = dry.writes[0].data;
        assertStringIncludes(String(plan.note), "Refused");
        assertStringIncludes(String(plan.note), r.field);
        assertEquals(plan.calls, []);

        const live = fakeContext(G);
        await assertRejects(
          () =>
            run(
              site.model,
              site.method,
              { ...args, dryRun: false, confirm: true },
              live.context,
            ),
          Error,
          "Nothing was sent",
        );
        assertEquals(az.calls.every((c) => c.includes("show")), true);
        assertEquals(live.writes.length, 0);
      } finally {
        az.restore();
      }
    });
  }

  Deno.test(`${site.label}: a read error other than not-found fails closed`, async () => {
    const az = fakeFor(site.existing, "error");
    try {
      const { context, writes } = fakeContext(G);
      await assertRejects(
        () =>
          run(site.model, site.method, {
            ...site.args,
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

  Deno.test(`${site.label}: an absent object is created, then re-read`, async () => {
    const az = fakeFor(site.existing, "absent");
    try {
      const { context, writes } = fakeContext(G);
      await run(
        site.model,
        site.method,
        { ...site.args, dryRun: false },
        context,
      );
      assertEquals(az.calls.length, 3, "read, create, re-read");
      assert(hasVerb(az.calls[1], site.createVerb), az.calls[1].join(" "));
      assertEquals(writes[0].spec, site.spec);
    } finally {
      az.restore();
    }
  });
}

// ---------------------------------------------------------------------------
// Second run: what a create produced must read back as "same".
// ---------------------------------------------------------------------------

Deno.test("firewall create passes --conf-name, and a second run with the same args sends nothing", async () => {
  const fw = SITES.find((s) => s.label === "firewall create")!;
  // First run: absent -> create (with the ipconfig name) -> re-read.
  let created = false;
  const az = fakeAz((a) => {
    if (a.includes("show")) {
      return created ? ok(fw.existing) : fail(NOT_FOUND);
    }
    created = true;
    return ok(fw.existing);
  });
  try {
    await run(
      firewall,
      "create",
      { ...fw.args, dryRun: false },
      fakeContext(G).context,
    );
    const create = az.calls.find((c) => c.includes("create"))!;
    const i = create.indexOf("--conf-name");
    assert(i >= 0, create.join(" "));
    assertEquals(create[i + 1], "fw-hub-ipconfig");
    assertEquals(create[create.indexOf("--tier") + 1], "Standard");

    // Second run with identical args: one read, no write.
    const before = az.calls.length;
    const second = fakeContext(G);
    await run(
      firewall,
      "create",
      { ...fw.args, dryRun: false },
      second.context,
    );
    assertEquals(az.calls.length - before, 1, "only the read");
    assertEquals(second.writes[0].spec, "firewall");
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// Schema defaults are create-time defaults, not declarations: a bare re-run
// against a non-default resource converges instead of planning a downgrade.
// ---------------------------------------------------------------------------

const DEFAULTED: Array<{
  label: string;
  model: unknown;
  method: string;
  base: string;
  args: Record<string, unknown>;
  existing: Record<string, unknown>;
  supplied: Record<string, unknown>;
}> = [
  {
    label: "firewall create skuTier",
    model: firewall,
    method: "create",
    base: "firewall create",
    args: {},
    existing: { sku: { name: "AZFW_VNet", tier: "Premium" } },
    supplied: { skuTier: "Standard" },
  },
  {
    label: "firewall createPolicy skuTier",
    model: firewall,
    method: "createPolicy",
    base: "firewall createPolicy",
    args: {},
    existing: { sku: { tier: "Premium" } },
    supplied: { skuTier: "Standard" },
  },
  {
    label: "vwan create type",
    model: vwan,
    method: "create",
    base: "vwan create",
    args: { type: undefined },
    existing: { typePropertiesType: "Basic" },
    supplied: { type: "Standard" },
  },
];

for (const d of DEFAULTED) {
  Deno.test(`${d.label}: omitted means "keep what exists"; supplied still diffs`, async () => {
    const site = SITES.find((s) => s.label === d.base)!;
    const existing = { ...site.existing, ...d.existing };
    const args = { ...site.args, ...d.args };
    for (const k of Object.keys(d.supplied)) delete args[k];
    const az = fakeFor(existing, "exists");
    try {
      const bare = fakeContext(G);
      await run(d.model, d.method, args, bare.context);
      assertEquals(bare.writes[0].data.calls, [], "no downgrade planned");
      assertStringIncludes(String(bare.writes[0].data.note), "No change");

      const live = fakeContext(G);
      await run(d.model, d.method, { ...args, dryRun: false }, live.context);
      assertEquals(az.calls.every((c) => c.includes("show")), true);

      const sup = fakeContext(G);
      await run(d.model, d.method, { ...args, ...d.supplied }, sup.context);
      const note = String(sup.writes[0].data.note);
      assert(
        note.includes("Refused") || note.includes("differs"),
        `a supplied differing value is still compared: ${note}`,
      );
    } finally {
      az.restore();
    }
  });
}
