import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { FakeTime } from "jsr:@std/testing@1.0.16/time";
import { model } from "./vm.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  flag,
  methodNames,
  ok,
  routes,
  run as runRaw,
  SUB,
} from "./_test_fakes_b.ts";
import { assertGate } from "./_test_gates.ts";

/**
 * The tests below exercise the live path, so they run with dryRun false (and
 * confirm true, which schemas without a confirm flag simply strip). The
 * dry-run default itself is covered by the assertGate tests at the end.
 */
const run: typeof runRaw = (m, method, args, ctx) =>
  runRaw(m, method, { dryRun: false, confirm: true, ...args }, ctx);

const RG = "rg-acme";
const VM = {
  id: "/subscriptions/x/vm/vm-web",
  name: "VM-Web",
  location: "eastus2",
  resourceGroup: RG,
};
const RUNNING = { statuses: [{ code: "PowerState/running" }] };

/**
 * Stateful fake az for create: `vm show` is not found until `vm create` has
 * run, then returns the VM; readiness polls see it running at once.
 */
function createAz(createReply = ok({})) {
  let created = false;
  return (a: string[]) => {
    if (a[0] === "vm" && a[1] === "create") {
      if ((createReply.code ?? 0) === 0) created = true;
      return createReply;
    }
    if (a.includes("get-instance-view")) return ok(RUNNING);
    if (a[0] === "vm" && a[1] === "show") {
      return created ? ok(VM) : fail(
        "ERROR: (ResourceNotFound) The Resource 'Microsoft.Compute/virtualMachines/vm-web' under resource group 'rg-acme' was not found.",
      );
    }
    return fail(`unexpected: ${a.join(" ")}`);
  };
}

/** Fake az covering the VM read-back routes plus a reply for the action. */
function vmRoutes(action: string, reply = ok({})) {
  return routes([
    ["vm get-instance-view", ok(RUNNING)],
    ["vm show", ok(VM)],
    [action, reply],
  ]);
}

Deno.test("vm exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "assignIdentity",
    "create",
    "deallocate",
    "delete",
    "get",
    "getInstanceView",
    "list",
    "listSizes",
    "resize",
    "restart",
    "runCommand",
    "start",
    "stop",
    "sync",
  ]);
});

Deno.test("list without a resource group lists the whole subscription", async () => {
  const az = fakeAz(() =>
    ok([
      {
        id: "/x/vm-a",
        name: "VM-A",
        location: "eastus2",
        resourceGroup: "RG-ONE",
      },
      {
        id: "/x/vm-b",
        name: "vm-b",
        location: "eastus2",
        resourceGroup: "rg-two",
      },
      {
        id: "/x/vm-b2",
        name: "vm-b",
        location: "eastus2",
        resourceGroup: "rg-one",
      },
    ])
  );
  try {
    const { context, writes } = fakeContext();
    const res = await run(model, "list", {}, context);
    assertEquals(az.commands, ["az"]);
    assertEquals(az.calls[0], [
      "vm",
      "list",
      "--show-details",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    // Same-named VMs in different resource groups get distinct instances.
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["vm", "rg-one--vm-a"],
      ["vm", "rg-two--vm-b"],
      ["vm", "rg-one--vm-b"],
    ]);
    assertEquals(res.dataHandles?.length, 3);
  } finally {
    az.restore();
  }
});

Deno.test("list scopes to the argument, else the global resource group", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: "rg-g",
    });
    await run(model, "list", { resourceGroup: RG }, context);
    await run(model, "list", {}, context);
    assertEquals(flag(az.calls[0], "--resource-group"), RG);
    assertEquals(flag(az.calls[1], "--resource-group"), "rg-g");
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
  Deno.test(`${method} shows the VM with details and writes it`, async () => {
    const az = fakeAz(() => ok(VM));
    try {
      const { context, writes } = fakeContext();
      await run(model, method, { name: "VM-Web", resourceGroup: RG }, context);
      assertEquals(az.calls[0], [
        "vm",
        "show",
        "--name",
        "VM-Web",
        "--resource-group",
        RG,
        "--show-details",
        "--output",
        "json",
        "--subscription",
        SUB,
      ]);
      assertEquals(writes[0].spec, "vm");
      assertEquals(writes[0].name, "rg-acme--vm-web");
      assertEquals(writes[0].data.id, VM.id);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} requires a resource group and sends nothing without one`, async () => {
    const az = fakeAz(() => ok(VM));
    try {
      const { context } = fakeContext();
      await assertRejects(
        () => run(model, method, { name: "vm-web" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
    } finally {
      az.restore();
    }
  });
}

Deno.test("getInstanceView writes the instanceView spec", async () => {
  const az = fakeAz(() => ok({ name: "vm-web", ...RUNNING }));
  try {
    const { context, writes } = fakeContext({
      subscriptionId: SUB,
      resourceGroup: RG,
    });
    await run(model, "getInstanceView", { name: "vm-web" }, context);
    assertEquals(az.calls[0].slice(0, 6), [
      "vm",
      "get-instance-view",
      "--name",
      "vm-web",
      "--resource-group",
      RG,
    ]);
    assertEquals(writes[0].spec, "instanceView");
    assertEquals(writes[0].data.statuses, RUNNING.statuses);
  } finally {
    az.restore();
  }
});

Deno.test("getInstanceView surfaces a not-found VM", async () => {
  const az = fakeAz(() => fail("ERROR: ResourceNotFound"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () =>
        run(
          model,
          "getInstanceView",
          { name: "x", resourceGroup: RG },
          context,
        ),
      Error,
      "ResourceNotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("create builds the full argv, polls readiness and writes the VM", async () => {
  const az = fakeAz(createAz());
  try {
    const { context, writes, logs } = fakeContext();
    await run(model, "create", {
      name: "vm-web",
      resourceGroup: RG,
      location: "eastus2",
      image: "Canonical:ubuntu-24_04-lts:server:latest",
      adminUsername: "alice",
      sshKeyValue: "ssh-ed25519 AAAATEST alice@example.com",
      vnetName: "vnet-acme",
      subnetName: "snet-app",
      nsgName: "nsg-app",
      publicIpAddress: "",
      osDiskSizeGb: 64,
      dataDiskSizes: [128, 256],
      tags: { env: "test" },
    }, context);
    const c = az.calls[1];
    assertEquals(c.slice(0, 2), ["vm", "create"]);
    assertEquals(flag(c, "--size"), "Standard_B2s");
    assertEquals(
      flag(c, "--image"),
      "Canonical:ubuntu-24_04-lts:server:latest",
    );
    assertEquals(flag(c, "--admin-username"), "alice");
    assertEquals(
      flag(c, "--ssh-key-value"),
      "ssh-ed25519 AAAATEST alice@example.com",
    );
    assertEquals(flag(c, "--vnet-name"), "vnet-acme");
    assertEquals(flag(c, "--subnet"), "snet-app");
    assertEquals(flag(c, "--nsg"), "nsg-app");
    assertEquals(flag(c, "--public-ip-address"), "");
    assertEquals(flag(c, "--os-disk-size-gb"), "64");
    const d = c.indexOf("--data-disk-sizes-gb");
    assertEquals(c.slice(d + 1, d + 3), ["128", "256"]);
    assertEquals(flag(c, "--tags"), "env=test");
    assertEquals(c.includes("--admin-password"), false);
    assertEquals(c.includes("--generate-ssh-keys"), false);
    assertEquals(az.calls.map((a) => a[1]), [
      "show",
      "create",
      "get-instance-view",
      "show",
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [[
      "vm",
      "rg-acme--vm-web",
    ]]);
    assertEquals(logs.filter((l) => l.level === "warning").length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("create never logs the admin password and passes it only as a flag", async () => {
  const az = fakeAz(createAz());
  try {
    const { context, logs } = fakeContext();
    await run(model, "create", {
      name: "vm-win",
      resourceGroup: RG,
      location: "eastus2",
      image: "MicrosoftWindowsServer:WindowsServer:2022-datacenter-g2:latest",
      adminUsername: "alice",
      adminPassword: "Fake-Pw-2",
      generateSshKeys: true,
    }, context);
    assertEquals(flag(az.calls[1], "--admin-password"), "Fake-Pw-2");
    assert(az.calls[1].includes("--generate-ssh-keys"));
    assertEquals(JSON.stringify(logs).includes("Fake-Pw-2"), false);
  } finally {
    az.restore();
  }
});

Deno.test("create rejects missing required args and surfaces an az failure", async () => {
  const { context } = fakeContext();
  await assertRejects(() =>
    run(model, "create", { name: "vm", resourceGroup: RG }, context)
  );
  const az = fakeAz(createAz(fail("ERROR: SkuNotAvailable")));
  try {
    await assertRejects(
      () =>
        run(model, "create", {
          name: "vm",
          resourceGroup: RG,
          location: "eastus2",
          image: "img",
          adminUsername: "alice",
        }, context),
      Error,
      "SkuNotAvailable",
    );
    assertEquals(az.calls.map((a) => a[1]), ["show", "create"]);
  } finally {
    az.restore();
  }
});

Deno.test("delete sends --yes --no-wait and optional force deletion", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes } = fakeContext();
    const res = await run(model, "delete", {
      name: "vm-old",
      resourceGroup: RG,
    }, context);
    assertEquals(az.calls[0].slice(0, 8), [
      "vm",
      "delete",
      "--name",
      "vm-old",
      "--resource-group",
      RG,
      "--yes",
      "--no-wait",
    ]);
    assertEquals(az.calls[0].includes("--force-deletion"), false);
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
    await run(model, "delete", {
      name: "vm-old",
      resourceGroup: RG,
      forceDeleteDataDisks: true,
    }, context);
    assertEquals(flag(az.calls[1], "--force-deletion"), "true");
  } finally {
    az.restore();
  }
});

Deno.test("delete requires a resource group and surfaces az failures", async () => {
  const az = fakeAz(() => fail("ERROR: ScopeLocked"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "delete", { name: "vm" }, context),
      Error,
      "resourceGroup is required",
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "delete", { name: "vm", resourceGroup: RG }, context),
      Error,
      "ScopeLocked",
    );
  } finally {
    az.restore();
  }
});

Deno.test("start runs the start verb, polls, re-reads and writes the VM", async () => {
  const az = fakeAz(vmRoutes("vm start"));
  try {
    const { context, writes } = fakeContext();
    await run(model, "start", { name: "vm-web", resourceGroup: RG }, context);
    assertEquals(az.calls[0].slice(0, 6), [
      "vm",
      "start",
      "--name",
      "vm-web",
      "--resource-group",
      RG,
    ]);
    assertEquals(az.calls.map((a) => a[1]), [
      "start",
      "get-instance-view",
      "show",
    ]);
    assertEquals(writes[0].name, "rg-acme--vm-web");
  } finally {
    az.restore();
  }
});

Deno.test("start records reached:true when the VM reports running", async () => {
  const az = fakeAz(vmRoutes("vm start"));
  try {
    const { context, writes } = fakeContext();
    await run(model, "start", {
      name: "vm-web",
      resourceGroup: RG,
      dryRun: false,
    }, context);
    const t = writes.find((w) => w.spec === "powerTransition")!;
    assertEquals(t.name, "rg-acme--vm-web--start");
    assertEquals(t.data.reached, true);
  } finally {
    az.restore();
  }
});

Deno.test("start records reached:false and warns when the poll times out", async () => {
  const az = fakeAz(routes([
    [
      "vm get-instance-view",
      ok({ statuses: [{ code: "PowerState/starting" }] }),
    ],
    ["vm show", ok({ ...VM, powerState: "VM starting" })],
    ["vm start", ok({})],
  ]));
  const time = new FakeTime();
  try {
    const { context, writes, logs } = fakeContext();
    const p = run(model, "start", {
      name: "vm-web",
      resourceGroup: RG,
      dryRun: false,
    }, context);
    await time.tickAsync(130_000);
    await p;
    const t = writes.find((w) => w.spec === "powerTransition")!;
    assertEquals(t.data.reached, false);
    assertEquals(t.data.observedPowerState, "VM starting");
    assertEquals(
      logs.some((l) =>
        l.level === "info" && l.message.startsWith("WARNING:") &&
        l.message.includes("did not report PowerState/running")
      ),
      true,
    );
  } finally {
    time.restore();
    az.restore();
  }
});

Deno.test("start does not claim success when the VM never reports running; a cancelled run stops polling", async () => {
  const az = fakeAz(routes([
    [
      "vm get-instance-view",
      ok({ statuses: [{ code: "PowerState/starting" }] }),
    ],
    ["vm show", ok({ ...VM, powerState: "VM starting" })],
    ["vm start", ok({})],
  ]));
  const ctl = new AbortController();
  try {
    const { context, writes, logs } = fakeContext();
    // Abort shortly after the start is sent: the poll must stop with an error
    // rather than run its full 120s.
    const ctx = { ...context, signal: ctl.signal };
    const p = run(model, "start", {
      name: "vm-web",
      resourceGroup: RG,
      dryRun: false,
    }, ctx);
    setTimeout(() => ctl.abort(), 20);
    await assertRejects(() => p, Error, "cancelled");
    assertEquals(writes.some((w) => w.spec === "powerTransition"), false);
    assertEquals(
      logs.some((l) => /is running/.test(l.message)),
      false,
      "never logs running",
    );
  } finally {
    az.restore();
  }
});

for (const verb of ["stop", "restart"]) {
  Deno.test(`${verb} runs the verb then re-reads the VM`, async () => {
    const az = fakeAz(vmRoutes(`vm ${verb}`));
    try {
      const { context, writes } = fakeContext();
      await run(model, verb, { name: "vm-web", resourceGroup: RG }, context);
      assertEquals(az.calls[0].slice(0, 6), [
        "vm",
        verb,
        "--name",
        "vm-web",
        "--resource-group",
        RG,
      ]);
      assertEquals(az.calls[1].slice(0, 2), ["vm", "show"]);
      assertEquals(writes[0].spec, "vm");
    } finally {
      az.restore();
    }
  });
}

for (const verb of ["start", "stop", "restart", "deallocate"]) {
  Deno.test(`${verb} surfaces an az failure without writing`, async () => {
    const az = fakeAz(
      vmRoutes(`vm ${verb}`, fail("ERROR: OperationNotAllowed")),
    );
    try {
      const { context, writes } = fakeContext();
      await assertRejects(
        () => run(model, verb, { name: "vm-web", resourceGroup: RG }, context),
        Error,
        "OperationNotAllowed",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

Deno.test("deallocate adds --hibernate only when asked", async () => {
  const az = fakeAz(vmRoutes("vm deallocate"));
  try {
    const { context } = fakeContext();
    await run(
      model,
      "deallocate",
      { name: "vm-web", resourceGroup: RG },
      context,
    );
    await run(model, "deallocate", {
      name: "vm-web",
      resourceGroup: RG,
      hibernate: true,
    }, context);
    assertEquals(az.calls[0].includes("--hibernate"), false);
    assertEquals(flag(az.calls[2], "--hibernate"), "true");
  } finally {
    az.restore();
  }
});

Deno.test("resize passes the new size and writes the VM", async () => {
  const az = fakeAz(vmRoutes("vm resize"));
  try {
    const { context, writes } = fakeContext();
    await run(model, "resize", {
      name: "vm-web",
      size: "Standard_D4s_v5",
      resourceGroup: RG,
    }, context);
    assertEquals(az.calls[0].slice(0, 2), ["vm", "resize"]);
    assertEquals(flag(az.calls[0], "--size"), "Standard_D4s_v5");
    assertEquals(writes[0].name, "rg-acme--vm-web");
  } finally {
    az.restore();
  }
});

Deno.test("resize requires size and surfaces az failures", async () => {
  const { context } = fakeContext();
  await assertRejects(() =>
    run(model, "resize", { name: "vm", resourceGroup: RG }, context)
  );
  const az = fakeAz(vmRoutes("vm resize", fail("ERROR: AllocationFailed")));
  try {
    await assertRejects(
      () =>
        run(
          model,
          "resize",
          { name: "vm", size: "X", resourceGroup: RG },
          context,
        ),
      Error,
      "AllocationFailed",
    );
  } finally {
    az.restore();
  }
});

Deno.test("listSizes queries the location and logs the count without writing", async () => {
  const az = fakeAz(() =>
    ok([{ name: "Standard_B2s" }, { name: "Standard_D2s_v5" }])
  );
  try {
    const { context, writes, logs } = fakeContext();
    const res = await run(model, "listSizes", { location: "eastus2" }, context);
    assertEquals(az.calls[0].slice(0, 4), [
      "vm",
      "list-sizes",
      "--location",
      "eastus2",
    ]);
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
    assertEquals((logs[0].props as { count: number }).count, 2);
  } finally {
    az.restore();
  }
});

Deno.test("listSizes rejects a missing location and surfaces az failures", async () => {
  const { context } = fakeContext();
  await assertRejects(() => run(model, "listSizes", {}, context));
  const az = fakeAz(() => fail("ERROR: InvalidLocation"));
  try {
    await assertRejects(
      () => run(model, "listSizes", { location: "nowhere" }, context),
      Error,
      "InvalidLocation",
    );
  } finally {
    az.restore();
  }
});

Deno.test("runCommand invokes the run-command with scripts and writes the result", async () => {
  const az = fakeAz(() => ok({ value: [{ message: "hello" }] }));
  try {
    const { context, writes } = fakeContext();
    await run(model, "runCommand", {
      name: "vm-web",
      resourceGroup: RG,
      scripts: ["echo hello", "uptime"],
    }, context);
    const c = az.calls[0];
    assertEquals(c.slice(0, 3), ["vm", "run-command", "invoke"]);
    assertEquals(flag(c, "--command-id"), "RunShellScript");
    const s = c.indexOf("--scripts");
    assertEquals(c.slice(s + 1, s + 3), ["echo hello", "uptime"]);
    assertEquals(writes[0].spec, "runCommandResult");
    assertEquals(writes[0].name, "rg-acme--vm-web");
    assertEquals(writes[0].data.value, [{ message: "hello" }]);
    assertEquals(writes[0].data.commandId, "RunShellScript");
    // The script itself is never stored.
    assert(!JSON.stringify(writes[0].data).includes("echo hello"));
  } finally {
    az.restore();
  }
});

Deno.test("runCommand passes '@' script lines through but still guards the VM name", async () => {
  const az = fakeAz(() => ok({ value: [] }));
  try {
    const { context } = fakeContext();
    const scripts = ["@echo off", "$h=@{a=1}"];
    await run(model, "runCommand", {
      name: "vm-web",
      resourceGroup: RG,
      commandId: "RunPowerShellScript",
      scripts,
      dryRun: false,
    }, context);
    const c = az.calls[0];
    const s = c.indexOf("--scripts");
    assertEquals(c.slice(s + 1, s + 3), scripts);
    await assertRejects(
      () =>
        run(model, "runCommand", {
          name: "@vm.txt",
          resourceGroup: RG,
          scripts: ["uptime"],
          dryRun: false,
        }, context),
      Error,
      "the value of --name starts with '@'",
    );
    assertEquals(az.calls.length, 1);
  } finally {
    az.restore();
  }
});

Deno.test("runCommand writes nothing on empty output and rejects missing scripts", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes } = fakeContext();
    const res = await run(model, "runCommand", {
      name: "vm-web",
      resourceGroup: RG,
      commandId: "RunPowerShellScript",
      scripts: ["Get-Date"],
    }, context);
    assertEquals(flag(az.calls[0], "--command-id"), "RunPowerShellScript");
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
    await assertRejects(() =>
      run(model, "runCommand", { name: "vm", resourceGroup: RG }, context)
    );
  } finally {
    az.restore();
  }
});

Deno.test("runCommand surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: VMAgentStatusCommunicationError"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () =>
        run(model, "runCommand", {
          name: "vm",
          resourceGroup: RG,
          scripts: ["true"],
        }, context),
      Error,
      "VMAgentStatusCommunicationError",
    );
  } finally {
    az.restore();
  }
});

Deno.test("assignIdentity assigns system identity, plus user identities when given", async () => {
  const az = fakeAz(vmRoutes("vm identity assign"));
  try {
    const { context, writes, logs } = fakeContext();
    await run(
      model,
      "assignIdentity",
      { name: "vm-web", resourceGroup: RG },
      context,
    );
    assertEquals(az.calls[0].slice(0, 7), [
      "vm",
      "identity",
      "assign",
      "--name",
      "vm-web",
      "--resource-group",
      RG,
    ]);
    assertEquals(az.calls[0].includes("--identities"), false);
    assertEquals(az.calls[1].slice(0, 2), ["vm", "show"]);
    assertEquals(writes[0].name, "rg-acme--vm-web");
    assertStringIncludes(logs[0].message, "Assigned managed identity");

    const uai =
      "/subscriptions/x/resourceGroups/rg/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-acme";
    await run(model, "assignIdentity", {
      name: "vm-web",
      resourceGroup: RG,
      userAssignedIdentities: [uai],
    }, context);
    assertEquals(flag(az.calls[2], "--identities"), uai);
  } finally {
    az.restore();
  }
});

Deno.test("assignIdentity surfaces an az failure without writing", async () => {
  const az = fakeAz(
    vmRoutes("vm identity assign", fail("ERROR: AuthorizationFailed")),
  );
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(
          model,
          "assignIdentity",
          { name: "vm", resourceGroup: RG },
          context,
        ),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

/** Fake az for gate runs: readiness polls see a running VM at once. */
const gateAz = (a: string[]) =>
  a.includes("get-instance-view") ? ok(RUNNING) : ok(VM);

Deno.test("gate: create plans by default and redacts the admin password", async () => {
  const plan = await assertGate({
    model,
    method: "create",
    args: {
      name: "vm-web",
      resourceGroup: RG,
      location: "eastus2",
      image: "Canonical:ubuntu-24_04-lts:server:latest",
      adminUsername: "azureuser",
      adminPassword: "Fake-Pw-3",
    },
    az: createAz(),
  });
  const argv = (plan.calls as Array<{ args: string[] }>)[0].args;
  assertEquals(flag(argv, "--admin-password"), "<redacted>");
  assert(!JSON.stringify(plan).includes("Fake-Pw-3"));
});

Deno.test("gate: delete needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "delete",
    args: { name: "vm-web", resourceGroup: RG },
    destructive: true,
    az: gateAz,
  });
});

for (
  const method of ["start", "stop", "restart", "deallocate", "assignIdentity"]
) {
  Deno.test(`gate: ${method} plans by default`, async () => {
    await assertGate({
      model,
      method,
      args: { name: "vm-web", resourceGroup: RG },
      az: gateAz,
    });
  });
}

Deno.test("gate: resize plans by default", async () => {
  await assertGate({
    model,
    method: "resize",
    args: { name: "vm-web", resourceGroup: RG, size: "Standard_D4s_v5" },
    az: gateAz,
  });
});

Deno.test("gate: runCommand records the script lines and runs nothing by default", async () => {
  const plan = await assertGate({
    model,
    method: "runCommand",
    args: { name: "vm-web", resourceGroup: RG, scripts: ["uptime"] },
    az: gateAz,
  });
  const argv = (plan.calls as Array<{ args: string[] }>)[0].args;
  assertEquals(argv.slice(0, 3), ["vm", "run-command", "invoke"]);
  assertEquals(flag(argv, "--scripts"), "<redacted>");
});

Deno.test("gate: runCommand plan redacts every script line, including secrets", async () => {
  const { context, writes } = fakeContext();
  const az = fakeAz(() => ok({}));
  try {
    await runRaw(model, "runCommand", {
      name: "vm-web",
      resourceGroup: RG,
      scripts: [
        "export TOKEN=s3cr3t-value",
        'curl -H "x: $TOKEN" https://example.com',
      ],
    }, context);
    assertEquals(az.calls.length, 0);
    const text = JSON.stringify(writes[0].data);
    assert(!text.includes("s3cr3t-value"));
    assert(!text.includes("example.com"));
    const argv = (writes[0].data.calls as Array<{ args: string[] }>)[0].args;
    assertEquals(argv.filter((a) => a === "<redacted>").length, 2);
    // the flags after the script list are kept
    assertEquals(flag(argv, "--subscription"), SUB);
  } finally {
    az.restore();
  }
});

Deno.test("runCommand scripts argument is marked sensitive", () => {
  const shape = (model.methods.runCommand.arguments as unknown as {
    shape: { scripts: { meta: () => { sensitive?: boolean } } };
  }).shape;
  assertEquals(shape.scripts.meta()?.sensitive, true);
});

Deno.test("runCommand plan redacts a script line that looks like an az flag and every line after it", async () => {
  const { context, writes } = fakeContext();
  const az = fakeAz(() => ok({}));
  try {
    await runRaw(model, "runCommand", {
      name: "vm-web",
      resourceGroup: RG,
      commandId: "RunShellScript",
      scripts: ["-- comment", "--SECRET_FLAGLIKE", "SECRET_LINE"],
    }, context);
    assertEquals(az.calls.length, 0);
    const plan = writes.find((w) => w.spec === "plannedChange")!;
    const text = JSON.stringify(plan.data);
    for (const s of ["-- comment", "SECRET_FLAGLIKE", "SECRET_LINE"]) {
      assert(!text.includes(s), `${s} must not be planned`);
    }
    const argv = (plan.data.calls as Array<{ args: string[] }>)[0].args;
    assertEquals(argv.filter((a) => a === "<redacted>").length, 3);
    assertEquals(plan.data.target, `${RG}/vm-web`);
  } finally {
    az.restore();
  }
});

Deno.test("runCommand live failure keeps script text out of the thrown error", async () => {
  const az = fakeAz(() =>
    fail(
      "ERROR: unrecognized arguments: -- comment SECRET_LINE",
    )
  );
  try {
    const { context } = fakeContext();
    const err = await assertRejects(
      () =>
        run(model, "runCommand", {
          name: "vm",
          resourceGroup: RG,
          scripts: ["-- comment", "SECRET_LINE"],
        }, context),
      Error,
      "unrecognized arguments",
    );
    assert(!err.message.includes("SECRET_LINE"));
    assert(!err.message.includes("-- comment"));
    assertStringIncludes(err.message, "<redacted>");
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// create over an existing VM: realistic `az vm show --show-details` output.
// ---------------------------------------------------------------------------

/** What `az vm show --show-details` returns for an existing VM. */
const LIVE_VM = {
  id:
    `/subscriptions/${SUB}/resourceGroups/rg-acme/providers/Microsoft.Compute/virtualMachines/vm-web`,
  name: "vm-web",
  type: "Microsoft.Compute/virtualMachines",
  location: "eastus2",
  resourceGroup: "rg-acme",
  provisioningState: "Succeeded",
  powerState: "VM running",
  vmId: "00000000-0000-0000-0000-000000000001",
  hardwareProfile: { vmSize: "Standard_D4s_v5" },
  storageProfile: {
    imageReference: {
      publisher: "Canonical",
      offer: "ubuntu-24_04-lts",
      sku: "server",
      version: "latest",
      exactVersion: "24.04.202612010",
    },
    osDisk: { osType: "Linux", diskSizeGb: 30 },
    dataDisks: [],
  },
  osProfile: { computerName: "vm-web", adminUsername: "alice" },
  networkProfile: {
    networkInterfaces: [{ id: "/subscriptions/x/nic/vm-webVMNic" }],
  },
  tags: { env: "test", owner: "platform-team" },
};

const BASE = {
  name: "vm-web",
  resourceGroup: RG,
  location: "East US 2",
  image: "Canonical:ubuntu-24_04-lts:server:latest",
  adminUsername: "alice",
  adminPassword: "Fake-Pw-9",
};

function existingAz(live: unknown = LIVE_VM) {
  return (a: string[]) => {
    if (a[0] === "vm" && a[1] === "show") return ok(live);
    if (a[0] === "vm" && a[1] === "update") return ok(live);
    return fail(`unexpected: ${a.join(" ")}`);
  };
}

Deno.test("create over an existing VM with matching declared fields sends nothing (a bare re-run keeps a non-default size)", async () => {
  const az = fakeAz(existingAz());
  try {
    const { context, writes } = fakeContext();
    // No size supplied: the Standard_B2s create default must not be compared
    // against the live Standard_D4s_v5 (no downgrade planned).
    await run(model, "create", { ...BASE, tags: { env: "test" } }, context);
    assertEquals(az.calls.map((a) => a.slice(0, 2).join(" ")), ["vm show"]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [[
      "vm",
      "rg-acme--vm-web",
    ]]);

    const dry = fakeContext();
    await runRaw(model, "create", BASE, dry.context);
    const plan = dry.writes[0].data as { calls: unknown[]; note: string };
    assertEquals(plan.calls, []);
    assertStringIncludes(plan.note, "No change");
    assert(!JSON.stringify(dry.writes).includes("Fake-Pw-9"));
  } finally {
    az.restore();
  }
});

Deno.test("create over an existing VM: a supplied different size is refused, never re-created", async () => {
  const az = fakeAz(existingAz());
  try {
    const dry = fakeContext();
    await runRaw(
      model,
      "create",
      { ...BASE, size: "Standard_B2s" },
      dry.context,
    );
    const plan = dry.writes[0].data as { calls: unknown[]; note: string };
    assertEquals(plan.calls, []);
    assertStringIncludes(plan.note, "Refused");
    assertStringIncludes(plan.note, "resize");

    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "create", { ...BASE, size: "Standard_B2s" }, context),
      Error,
      "use the resize method",
    );
    assert(!az.calls.some((a) => a[1] === "create"));
  } finally {
    az.restore();
  }
});

Deno.test("create over an existing VM: a different image or location is refused", async () => {
  const az = fakeAz(existingAz());
  try {
    const { context } = fakeContext();
    await assertRejects(
      () =>
        run(model, "create", {
          ...BASE,
          image: "Canonical:ubuntu-22_04-lts:server:latest",
        }, context),
      Error,
      "image cannot change",
    );
    await assertRejects(
      () => run(model, "create", { ...BASE, location: "westeurope" }, context),
      Error,
      "location cannot change",
    );
    assert(!az.calls.some((a) => a[1] === "create" || a[1] === "update"));
  } finally {
    az.restore();
  }
});

Deno.test("create over an existing VM: a declared tag diff updates only that tag, with confirm", async () => {
  const az = fakeAz(existingAz());
  try {
    const refused = fakeContext();
    await assertRejects(
      () =>
        runRaw(model, "create", {
          ...BASE,
          tags: { env: "prod" },
          dryRun: false,
        }, refused.context),
      Error,
      "needs confirm: true",
    );
    assertEquals(az.calls.filter((a) => a[1] !== "show").length, 0);

    const { context } = fakeContext();
    await run(model, "create", { ...BASE, tags: { env: "prod" } }, context);
    const upd = az.calls.find((a) => a[1] === "update")!;
    assertEquals(upd.slice(0, 6), [
      "vm",
      "update",
      "--name",
      "vm-web",
      "--resource-group",
      "rg-acme",
    ]);
    assertEquals(flag(upd, "--set"), "tags.env=prod");
    assert(upd.includes("--force-string"));
    assert(!az.calls.some((a) => a[1] === "create"));
  } finally {
    az.restore();
  }
});

Deno.test("create fails closed when the VM read fails for a reason other than not-found", async () => {
  const az = fakeAz(() => fail("ERROR: (AuthorizationFailed) no read access"));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () => run(model, "create", BASE, context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes, []);
  } finally {
    az.restore();
  }
});

Deno.test("create then a same-args re-run: the second run sends no write", async () => {
  let created = false;
  const az = fakeAz((a) => {
    if (a[1] === "create") {
      created = true;
      return ok({});
    }
    if (a.includes("get-instance-view")) return ok(RUNNING);
    if (a[1] === "show") {
      return created
        ? ok({ ...LIVE_VM, hardwareProfile: { vmSize: "Standard_B2s" } })
        : fail("ERROR: (ResourceNotFound) not found");
    }
    return fail(`unexpected: ${a.join(" ")}`);
  });
  try {
    await run(model, "create", BASE, fakeContext().context);
    const first = az.calls.length;
    await run(model, "create", BASE, fakeContext().context);
    assertEquals(az.calls.slice(first).map((a) => a[1]), ["show"]);
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// create over an existing VM: admin username, disk sizes, primary NIC
// (subnet, NSG, public IP) and image aliases.
// ---------------------------------------------------------------------------

const NIC_ID =
  `/subscriptions/${SUB}/resourceGroups/rg-acme/providers/Microsoft.Network/networkInterfaces/vm-webVMNic`;

/** A VM with an OS disk of 64 GB and two data disks, and a primary NIC. */
const LIVE_VM_FULL = {
  ...LIVE_VM,
  storageProfile: {
    ...LIVE_VM.storageProfile,
    osDisk: { osType: "Linux", diskSizeGb: 64, name: "vm-web_OsDisk_1" },
    dataDisks: [
      { lun: 0, diskSizeGb: 256, name: "vm-web_disk2" },
      { lun: 1, diskSizeGb: 128, name: "vm-web_disk3" },
    ],
  },
  networkProfile: {
    networkInterfaces: [{ id: NIC_ID, primary: true, resourceGroup: RG }],
  },
};

/** What `az network nic show --ids` returns for that VM's primary NIC. */
const LIVE_NIC = {
  id: NIC_ID,
  name: "vm-webVMNic",
  type: "Microsoft.Network/networkInterfaces",
  location: "eastus2",
  resourceGroup: RG,
  provisioningState: "Succeeded",
  etag: 'W/"00000000-0000-0000-0000-000000000002"',
  primary: true,
  networkSecurityGroup: {
    id:
      `/subscriptions/${SUB}/resourceGroups/rg-acme/providers/Microsoft.Network/networkSecurityGroups/nsg-web`,
  },
  ipConfigurations: [{
    name: "ipconfigvm-web",
    primary: true,
    privateIPAddress: "10.0.1.4",
    privateIPAllocationMethod: "Dynamic",
    subnet: {
      id:
        `/subscriptions/${SUB}/resourceGroups/rg-acme/providers/Microsoft.Network/virtualNetworks/vnet-app/subnets/snet-web`,
    },
    publicIPAddress: {
      id:
        `/subscriptions/${SUB}/resourceGroups/rg-acme/providers/Microsoft.Network/publicIPAddresses/pip-web`,
    },
  }],
};

const NET = {
  vnetName: "vnet-app",
  subnetName: "snet-web",
  nsgName: "nsg-web",
  publicIpAddress: "pip-web",
};

function fullAz(
  nicReply: () => ReturnType<typeof ok> = () => ok(LIVE_NIC),
  live: unknown = LIVE_VM_FULL,
) {
  return (a: string[]) => {
    if (a[0] === "vm" && a[1] === "show") return ok(live);
    if (a[0] === "network" && a[1] === "nic" && a[2] === "show") {
      return nicReply();
    }
    return fail(`unexpected: ${a.join(" ")}`);
  };
}

const writeVerbs = (calls: string[][]) =>
  calls.filter((a) => a[1] === "create" || a[1] === "update");

Deno.test("create over an existing VM compares the admin username and refuses a different one", async () => {
  const az = fakeAz(fullAz());
  try {
    const same = fakeContext();
    await run(
      model,
      "create",
      { ...BASE, adminUsername: "ALICE" },
      same.context,
    );
    assertEquals(writeVerbs(az.calls), []);

    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "create", { ...BASE, adminUsername: "bob" }, context),
      Error,
      "adminUsername cannot change",
    );
    assertEquals(writeVerbs(az.calls), []);
  } finally {
    az.restore();
  }
});

Deno.test("create over an existing VM compares the OS disk size when supplied", async () => {
  const az = fakeAz(fullAz());
  try {
    await run(
      model,
      "create",
      { ...BASE, osDiskSizeGb: 64 },
      fakeContext().context,
    );
    assertEquals(writeVerbs(az.calls), []);

    const dry = fakeContext();
    await runRaw(model, "create", { ...BASE, osDiskSizeGb: 128 }, dry.context);
    const plan = dry.writes[0].data as { calls: unknown[]; note: string };
    assertEquals(plan.calls, []);
    assertStringIncludes(plan.note, "Refused");
    assertStringIncludes(plan.note, "osDiskSizeGb");

    await assertRejects(
      () =>
        run(
          model,
          "create",
          { ...BASE, osDiskSizeGb: 128 },
          fakeContext().context,
        ),
      Error,
      "osDiskSizeGb cannot change",
    );
    assertEquals(writeVerbs(az.calls), []);
  } finally {
    az.restore();
  }
});

Deno.test("create over an existing VM compares the sorted data disk sizes when supplied", async () => {
  const az = fakeAz(fullAz());
  try {
    // Same sizes in a different order converge.
    await run(
      model,
      "create",
      { ...BASE, dataDiskSizes: [128, 256] },
      fakeContext().context,
    );
    assertEquals(writeVerbs(az.calls), []);

    for (const sizes of [[128], [128, 512], [128, 256, 64]]) {
      await assertRejects(
        () =>
          run(
            model,
            "create",
            { ...BASE, dataDiskSizes: sizes },
            fakeContext().context,
          ),
        Error,
        "dataDiskSizes cannot change",
      );
    }
    assertEquals(writeVerbs(az.calls), []);
  } finally {
    az.restore();
  }
});

Deno.test("create reads the primary NIC only when network args are declared, and converges when they match", async () => {
  const az = fakeAz(fullAz());
  try {
    await run(model, "create", BASE, fakeContext().context);
    assertEquals(az.calls.map((a) => a.slice(0, 3).join(" ")), [
      "vm show --name",
    ]);

    const { context, writes } = fakeContext();
    await run(model, "create", { ...BASE, ...NET }, context);
    const nicCall = az.calls.find((a) => a[1] === "nic")!;
    assertEquals(nicCall.slice(0, 5), [
      "network",
      "nic",
      "show",
      "--ids",
      NIC_ID,
    ]);
    assertEquals(writeVerbs(az.calls), []);
    // Only the VM is stored; the NIC read is used for the comparison only.
    assertEquals(writes.map((w) => w.spec), ["vm"]);
  } finally {
    az.restore();
  }
});

Deno.test("create over an existing VM refuses a different subnet, VNet, NSG or public IP", async () => {
  const az = fakeAz(fullAz());
  try {
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { vnetName: "vnet-app", subnetName: "snet-db" },
        "subnetName cannot change",
      ],
      [
        { vnetName: "vnet-other", subnetName: "snet-web" },
        "vnetName cannot change",
      ],
      [{ nsgName: "nsg-other" }, "nsgName cannot change"],
      [{ publicIpAddress: "pip-other" }, "publicIpAddress cannot change"],
      [{ publicIpAddress: "" }, "publicIpAddress cannot change"],
    ];
    for (const [net, msg] of cases) {
      await assertRejects(
        () => run(model, "create", { ...BASE, ...net }, fakeContext().context),
        Error,
        msg,
      );
    }
    assertEquals(writeVerbs(az.calls), []);
  } finally {
    az.restore();
  }
});

Deno.test("create treats an empty publicIpAddress as no public IP when the NIC has none", async () => {
  const noPip = {
    ...LIVE_NIC,
    ipConfigurations: [{
      ...LIVE_NIC.ipConfigurations[0],
      publicIPAddress: undefined,
    }],
  };
  const az = fakeAz(fullAz(() => ok(noPip)));
  try {
    await run(
      model,
      "create",
      { ...BASE, publicIpAddress: "" },
      fakeContext().context,
    );
    assertEquals(writeVerbs(az.calls), []);
  } finally {
    az.restore();
  }
});

Deno.test("create refuses declared network args when the primary NIC cannot be read (not found or none)", async () => {
  const notFound = fakeAz(
    fullAz(() =>
      fail(
        "ERROR: (ResourceNotFound) The Resource 'vm-webVMNic' was not found.",
      )
    ),
  );
  try {
    await assertRejects(
      () =>
        run(
          model,
          "create",
          { ...BASE, vnetName: "vnet-app", subnetName: "snet-web" },
          fakeContext().context,
        ),
      Error,
      "vnetName cannot change",
    );
    // The VM still reads as existing: create is never sent.
    assertEquals(writeVerbs(notFound.calls), []);
  } finally {
    notFound.restore();
  }

  const noNic = fakeAz(
    fullAz(undefined, {
      ...LIVE_VM_FULL,
      networkProfile: { networkInterfaces: [] },
    }),
  );
  try {
    const dry = fakeContext();
    await runRaw(model, "create", { ...BASE, nsgName: "nsg-web" }, dry.context);
    const plan = dry.writes[0].data as { calls: unknown[]; note: string };
    assertEquals(plan.calls, []);
    assertStringIncludes(plan.note, "Refused");
    assertStringIncludes(plan.note, "no readable primary NIC");
    assert(!noNic.calls.some((a) => a[1] === "nic"), "no NIC id, no NIC read");
  } finally {
    noNic.restore();
  }
});

Deno.test("create fails closed when the NIC read fails for a reason other than not-found", async () => {
  const az = fakeAz(
    fullAz(() =>
      fail("ERROR: (AuthorizationFailed) no read access on the NIC")
    ),
  );
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () => run(model, "create", { ...BASE, ...NET }, context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(writeVerbs(az.calls), []);
    assertEquals(writes, []);
  } finally {
    az.restore();
  }
});

Deno.test("create does not compare an image alias, but does compare a full URN", async () => {
  const az = fakeAz(fullAz());
  try {
    // An alias for a different image is not compared (documented), so it
    // converges on the existing VM rather than being re-created.
    await run(
      model,
      "create",
      { ...BASE, image: "Ubuntu2204" },
      fakeContext().context,
    );
    assertEquals(writeVerbs(az.calls), []);
    await assertRejects(
      () =>
        run(model, "create", {
          ...BASE,
          image: "Canonical:0001-com-ubuntu-server-jammy:22_04-lts-gen2:latest",
        }, fakeContext().context),
      Error,
      "image cannot change",
    );
    assertStringIncludes(
      model.methods.create.description,
      "Image aliases such as Ubuntu2204 are not compared",
    );
  } finally {
    az.restore();
  }
});

Deno.test("create then a same-args re-run with network and disk args: the second run sends only reads", async () => {
  let created = false;
  const az = fakeAz((a) => {
    if (a[0] === "vm" && a[1] === "create") {
      created = true;
      return ok({});
    }
    if (a.includes("get-instance-view")) return ok(RUNNING);
    if (a[0] === "vm" && a[1] === "show") {
      return created
        ? ok({
          ...LIVE_VM_FULL,
          hardwareProfile: { vmSize: "Standard_D4s_v5" },
        })
        : fail("ERROR: (ResourceNotFound) not found");
    }
    if (a[1] === "nic") return ok(LIVE_NIC);
    return fail(`unexpected: ${a.join(" ")}`);
  });
  const args = {
    ...BASE,
    ...NET,
    size: "Standard_D4s_v5",
    osDiskSizeGb: 64,
    dataDiskSizes: [256, 128],
    tags: { env: "test" },
  };
  try {
    await run(model, "create", args, fakeContext().context);
    assert(az.calls.some((a) => a[0] === "vm" && a[1] === "create"));
    const first = az.calls.length;
    await run(model, "create", args, fakeContext().context);
    assertEquals(
      az.calls.slice(first).map((a) => `${a[0]} ${a[1]} ${a[2]}`),
      ["vm show --name", "network nic show"],
    );
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// Network args given as full ARM ids, and the VNet's resource group.
// ---------------------------------------------------------------------------

const HUB_SUBNET_ID =
  `/subscriptions/${SUB}/resourceGroups/rg-hub/providers/Microsoft.Network/virtualNetworks/vnet-hub/subnets/snet-shared`;
const HUB_NSG_ID =
  `/subscriptions/${SUB}/resourceGroups/rg-hub/providers/Microsoft.Network/networkSecurityGroups/nsg-shared`;
const HUB_PIP_ID =
  `/subscriptions/${SUB}/resourceGroups/rg-hub/providers/Microsoft.Network/publicIPAddresses/pip-shared`;

/** A spoke VM whose NIC sits in a hub VNet, NSG and public IP in rg-hub. */
const HUB_NIC = {
  ...LIVE_NIC,
  networkSecurityGroup: { id: HUB_NSG_ID },
  ipConfigurations: [{
    ...LIVE_NIC.ipConfigurations[0],
    subnet: { id: HUB_SUBNET_ID },
    publicIPAddress: { id: HUB_PIP_ID },
  }],
};

Deno.test("create compares network args given as full ids against the NIC's full ids, ignoring case", async () => {
  const az = fakeAz(fullAz(() => ok(HUB_NIC)));
  try {
    await run(model, "create", {
      ...BASE,
      vnetName: "vnet-hub",
      subnetName: HUB_SUBNET_ID.toUpperCase(),
      nsgName: HUB_NSG_ID,
      publicIpAddress: HUB_PIP_ID.toLowerCase(),
    }, fakeContext().context);
    assertEquals(writeVerbs(az.calls), []);
  } finally {
    az.restore();
  }
});

Deno.test("create refuses a full id that names a same-named resource in another resource group", async () => {
  const az = fakeAz(fullAz(() => ok(HUB_NIC)));
  try {
    const other = (id: string) => id.replace("/rg-hub/", "/rg-other/");
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ subnetName: other(HUB_SUBNET_ID) }, "subnetId cannot change"],
      [{ nsgName: other(HUB_NSG_ID) }, "nsgId cannot change"],
      [{ publicIpAddress: other(HUB_PIP_ID) }, "publicIpId cannot change"],
    ];
    for (const [net, msg] of cases) {
      await assertRejects(
        () => run(model, "create", { ...BASE, ...net }, fakeContext().context),
        Error,
        msg,
      );
    }
    assertEquals(writeVerbs(az.calls), []);
  } finally {
    az.restore();
  }
});

Deno.test("create pins a declared vnetName to the VM's resource group, so a same-named VNet elsewhere does not match", async () => {
  // The NIC's VNet is vnet-hub in rg-hub; the VM is in rg-acme.
  const az = fakeAz(fullAz(() => ok(HUB_NIC)));
  try {
    await assertRejects(
      () =>
        run(model, "create", {
          ...BASE,
          vnetName: "vnet-hub",
          subnetName: "snet-shared",
        }, fakeContext().context),
      Error,
      "vnetResourceGroup cannot change",
    );
    // With the subnet given as an id, the id's group is the expected one.
    await run(model, "create", {
      ...BASE,
      vnetName: "vnet-hub",
      subnetName: HUB_SUBNET_ID,
    }, fakeContext().context);
    assertEquals(writeVerbs(az.calls), []);
  } finally {
    az.restore();
  }
});

Deno.test("create matches a declared vnetName in the VM's own resource group by name", async () => {
  const az = fakeAz(fullAz());
  try {
    await run(model, "create", { ...BASE, ...NET }, fakeContext().context);
    assertEquals(writeVerbs(az.calls), []);
  } finally {
    az.restore();
  }
});

Deno.test('create passes --nsg "" for an explicit empty nsgName and a re-run against a NIC without an NSG converges', async () => {
  const noNsg = { ...LIVE_NIC, networkSecurityGroup: undefined };
  let created = false;
  const az = fakeAz((a) => {
    if (a.includes("get-instance-view")) return ok(RUNNING);
    if (a[0] === "vm" && a[1] === "show") {
      return created ? ok(LIVE_VM_FULL) : fail("ERROR: (ResourceNotFound) x");
    }
    if (a[0] === "vm" && a[1] === "create") {
      created = true;
      return ok({});
    }
    if (a[1] === "nic") return ok(noNsg);
    return ok({});
  });
  try {
    await run(
      model,
      "create",
      { ...BASE, nsgName: "", dryRun: false },
      fakeContext().context,
    );
    const create = az.calls.find((a) => a[0] === "vm" && a[1] === "create")!;
    const i = create.indexOf("--nsg");
    assertEquals(create[i + 1], "");
    const before = az.calls.length;
    await run(
      model,
      "create",
      { ...BASE, nsgName: "", dryRun: false },
      fakeContext().context,
    );
    assertEquals(writeVerbs(az.calls.slice(before)), []);
  } finally {
    az.restore();
  }
});

Deno.test("create sends --vnet-name only with a subnet name, never with a full subnet id", async () => {
  for (
    const [net, expectVnet] of [
      [{ vnetName: "vnet-app", subnetName: "snet-web" }, true],
      [{ vnetName: "vnet-hub", subnetName: HUB_SUBNET_ID }, false],
      [{ subnetName: HUB_SUBNET_ID }, false],
    ] as Array<[Record<string, unknown>, boolean]>
  ) {
    const az = fakeAz(createAz());
    try {
      await run(
        model,
        "create",
        { ...BASE, ...net, dryRun: false },
        fakeContext().context,
      );
      const create = az.calls.find((a) => a[0] === "vm" && a[1] === "create")!;
      assertEquals(create.includes("--vnet-name"), expectVnet);
      if (expectVnet) {
        assertEquals(create[create.indexOf("--vnet-name") + 1], "vnet-app");
        assertEquals(create[create.indexOf("--subnet") + 1], "snet-web");
      } else {
        assertEquals(create[create.indexOf("--subnet") + 1], HUB_SUBNET_ID);
      }
    } finally {
      az.restore();
    }
  }
});

Deno.test("create rejects a subnet name without vnetName and vnetName without subnetName before any call", async () => {
  const az = fakeAz(createAz());
  try {
    await assertRejects(
      () =>
        run(
          model,
          "create",
          { ...BASE, subnetName: "snet-web" },
          fakeContext().context,
        ),
      Error,
      "subnetName given as a name needs vnetName",
    );
    await assertRejects(
      () =>
        run(
          model,
          "create",
          { ...BASE, vnetName: "vnet-app" },
          fakeContext().context,
        ),
      Error,
      "vnetName needs subnetName",
    );
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});
