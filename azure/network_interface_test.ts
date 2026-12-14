import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./network_interface.ts";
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

const NIC = {
  id:
    "/subscriptions/0/resourceGroups/rg-net/providers/x/networkInterfaces/Nic-A",
  name: "Nic-A",
  location: "eastus2",
  resourceGroup: "rg-net",
  macAddress: "00-00-5E-00-53-01",
  ipConfigurations: [{
    name: "ipconfig1",
    privateIPAddress: "192.0.2.10",
    subnet: { id: "/subscriptions/0/resourceGroups/rg-net/x/subnets/snet-a" },
    publicIPAddress: {
      id: "/subscriptions/0/x/publicIPAddresses/pip-a",
      sku: { name: "Standard" },
    },
  }],
  networkSecurityGroup: {
    id: "/subscriptions/0/x/networkSecurityGroups/nsg-a",
    tags: {},
  },
};

Deno.test("network_interface is read-only: list, get, sync", () => {
  assertEquals(methodNames(model), ["get", "list", "sync"]);
});

Deno.test("list scopes to the resource group and writes each NIC", async () => {
  const az = fakeAz(() => ok([NIC, { ...NIC, name: "nic-b" }]));
  try {
    const { context, writes, logs } = fakeContext();
    const res = await run(model, "list", { resourceGroup: "rg-net" }, context);
    assertEquals(az.commands, ["az"]);
    assertEquals(az.calls[0], [
      "network",
      "nic",
      "list",
      "--resource-group",
      "rg-net",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["networkInterface", "rg-net--nic-a"],
      ["networkInterface", "rg-net--nic-b"],
    ]);
    assertEquals(writes[0].data.macAddress, NIC.macAddress);
    assertEquals(res.dataHandles?.length, 2);
    assertEquals((logs[1].props as { count: number }).count, 2);
  } finally {
    az.restore();
  }
});

Deno.test("list uses the global resource group, else the whole subscription", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg-g",
    });
    await run(model, "list", {}, context);
    assertEquals(flag(az.calls[0], "--resource-group"), "rg-g");
    const { context: c2 } = fakeContext();
    await run(model, "list", {}, c2);
    assertEquals(az.calls[1].includes("--resource-group"), false);
  } finally {
    az.restore();
  }
});

Deno.test("list surfaces an az failure", async () => {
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
  Deno.test(`${method} shows one NIC and writes it`, async () => {
    const az = fakeAz(() => ok(NIC));
    try {
      const { context, writes } = fakeContext();
      await run(
        model,
        method,
        { name: "Nic-A", resourceGroup: "rg-net" },
        context,
      );
      assertEquals(az.calls[0], [
        "network",
        "nic",
        "show",
        "--name",
        "Nic-A",
        "--resource-group",
        "rg-net",
        "--output",
        "json",
        "--subscription",
        SUB,
      ]);
      assertEquals(writes[0].spec, "networkInterface");
      assertEquals(writes[0].name, "rg-net--nic-a");
      assertEquals(writes[0].data.id, NIC.id);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires a resource group and surfaces not-found`, async () => {
    const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
    try {
      const { context, writes } = fakeContext();
      await assertRejects(
        () => run(model, method, { name: "Nic-A" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      await assertRejects(() => run(model, method, {}, context));
      await assertRejects(
        () => run(model, method, { name: "x", resourceGroup: "rg" }, context),
        Error,
        "ResourceNotFound",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

Deno.test("list keeps the nested fields the baseline audit reads, verbatim", async () => {
  const az = fakeAz(() => ok([NIC]));
  try {
    const { context, writes } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(writes[0].data.ipConfigurations, NIC.ipConfigurations);
    assertEquals(writes[0].data.networkSecurityGroup, NIC.networkSecurityGroup);
  } finally {
    az.restore();
  }
});

Deno.test("list keys same-named NICs in different resource groups apart", async () => {
  const az = fakeAz(() =>
    ok([
      { ...NIC, resourceGroup: "rg-a" },
      { ...NIC, resourceGroup: "rg-b" },
    ])
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(writes.map((w) => w.name), ["rg-a--nic-a", "rg-b--nic-a"]);
  } finally {
    az.restore();
  }
});
