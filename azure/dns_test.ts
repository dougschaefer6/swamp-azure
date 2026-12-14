import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./dns.ts";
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

/** Placeholder `az network dns zone show` record with the required fields. */
function zone(name: string, extra: Record<string, unknown> = {}) {
  return { id: `/zones/${name}`, name, resourceGroup: "rg-g", ...extra };
}

/** Placeholder record-set record with the required fields. */
function recordSet(name: string, extra: Record<string, unknown> = {}) {
  return { name, type: "Microsoft.Network/dnszones/A", ...extra };
}

const ZONE_NOT_FOUND =
  "ERROR: (ResourceNotFound) The Resource 'Microsoft.Network/dnszones/contoso.com' under resource group 'rg-g' was not found.";

/** `dns zone show` reports not-found until a create/update has run. */
function zoneLifecycle(record: Record<string, unknown>) {
  let created = false;
  return (args: string[]) => {
    if (args[3] === "show") return created ? ok(record) : fail(ZONE_NOT_FOUND);
    created = true;
    return ok({});
  };
}

/** Realistic `az network dns zone show` output for an existing zone. */
function liveZone(tags: Record<string, string>) {
  return {
    etag: "00000000-0000-0000-0000-000000000000",
    id:
      "/subscriptions/sub-1/resourceGroups/rg-g/providers/Microsoft.Network/dnszones/contoso.com",
    location: "global",
    maxNumberOfRecordSets: 10000,
    name: "contoso.com",
    nameServers: ["ns1-01.azure-dns.com."],
    numberOfRecordSets: 12,
    resourceGroup: "rg-g",
    tags,
    type: "Microsoft.Network/dnszones",
    zoneType: "Public",
  };
}

Deno.test("dns exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "createRecord",
    "createZone",
    "deleteRecord",
    "deleteRecordSet",
    "deleteZone",
    "exportZone",
    "getRecord",
    "getZone",
    "listRecords",
    "listZones",
    "syncZone",
  ]);
});

Deno.test("listZones scopes to the resource group and writes zones", async () => {
  const az = fakeAz(() => ok([zone("Contoso.COM"), zone("example.com")]));
  try {
    const { context, writes } = fakeContext(G);
    const res = await run(
      model,
      "listZones",
      { resourceGroup: "rg-a" },
      context,
    );
    assertEquals(az.calls[0], [
      "network",
      "dns",
      "zone",
      "list",
      "--resource-group",
      "rg-a",
      ...SUB,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["zone", "rg-g--contoso.com"],
      ["zone", "rg-g--example.com"],
    ]);
    assertEquals(res.dataHandles?.length, 2);
  } finally {
    az.restore();
  }
});

Deno.test("listZones lists subscription-wide without a resource group", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext({ subscriptionId: "sub-1" });
    await run(model, "listZones", {}, context);
    assertEquals(az.calls[0], ["network", "dns", "zone", "list", ...SUB]);
  } finally {
    az.restore();
  }
});

Deno.test("listZones surfaces a non-zero az exit", async () => {
  const az = fakeAz(() => fail("ERROR: AuthorizationFailed"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "listZones", {}, context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

for (const method of ["getZone", "syncZone"]) {
  Deno.test(`${method} shows the zone and writes it`, async () => {
    const az = fakeAz(routes([
      [
        "network dns zone show",
        ok(zone("example.com", { numberOfRecordSets: 3 })),
      ],
    ]));
    try {
      const { context, writes } = fakeContext(G);
      await run(model, method, { name: "Example.COM" }, context);
      assertEquals(az.calls[0], [
        "network",
        "dns",
        "zone",
        "show",
        "--name",
        "Example.COM",
        "--resource-group",
        "rg-g",
        ...SUB,
      ]);
      assertEquals(writes, [{
        spec: "zone",
        name: "rg-g--example.com",
        data: zone("example.com", { numberOfRecordSets: 3 }),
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
        () => run(model, method, { name: "example.com" }, noRg.context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
      const { context, writes } = fakeContext(G);
      await assertRejects(
        () => run(model, method, { name: "example.com" }, context),
        Error,
        "ResourceNotFound",
      );
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

Deno.test("createZone creates with location and tags then re-reads", async () => {
  const az = fakeAz(
    zoneLifecycle(zone("contoso.com", { nameServers: ["ns1"] })),
  );
  try {
    const { context, writes } = fakeContext(G);
    await runLive(model, "createZone", {
      name: "contoso.com",
      location: "global",
      tags: { env: "prod", owner: "ops" },
    }, context);
    assertEquals(az.calls[0].slice(0, 4), ["network", "dns", "zone", "show"]);
    assertEquals(az.calls[1], [
      "network",
      "dns",
      "zone",
      "create",
      "--name",
      "contoso.com",
      "--resource-group",
      "rg-g",
      "--location",
      "global",
      "--tags",
      "env=prod",
      "owner=ops",
      ...SUB,
    ]);
    assertEquals(az.calls[2].slice(0, 4), ["network", "dns", "zone", "show"]);
    assertEquals(writes[0].data.nameServers, ["ns1"]);
  } finally {
    az.restore();
  }
});

Deno.test("createZone fails without re-reading when create fails", async () => {
  const az = fakeAz(() => fail("ERROR: Conflict"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => runLive(model, "createZone", { name: "contoso.com" }, context),
      Error,
      "Conflict",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("deleteZone deletes with --yes", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes } = fakeContext(G);
    const res = await runLive(
      model,
      "deleteZone",
      { name: "contoso.com" },
      context,
    );
    assertEquals(az.calls[0], [
      "network",
      "dns",
      "zone",
      "delete",
      "--name",
      "contoso.com",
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

Deno.test("deleteZone fails on az error and validates name", async () => {
  const az = fakeAz(() => fail("ERROR: locked"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(() => runLive(model, "deleteZone", {}, context));
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => runLive(model, "deleteZone", { name: "contoso.com" }, context),
      Error,
      "locked",
    );
  } finally {
    az.restore();
  }
});

Deno.test("listRecords writes zone--name--type instance names", async () => {
  const az = fakeAz(() =>
    ok([
      { name: "www", type: "Microsoft.Network/dnszones/A" },
      { name: "@", type: "Microsoft.Network/dnszones/MX" },
    ])
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listRecords", { zoneName: "example.com" }, context);
    assertEquals(az.calls[0], [
      "network",
      "dns",
      "record-set",
      "list",
      "--zone-name",
      "example.com",
      "--resource-group",
      "rg-g",
      ...SUB,
    ]);
    assertEquals(writes.map((w) => w.name), [
      "rg-g--example.com--www--a",
      "rg-g--example.com--@--mx",
    ]);
    assertEquals(writes[0].spec, "recordSet");
  } finally {
    az.restore();
  }
});

Deno.test("listRecords surfaces az failure", async () => {
  const az = fakeAz(() => fail("ERROR: zone not found"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () => run(model, "listRecords", { zoneName: "example.com" }, context),
      Error,
      "zone not found",
    );
  } finally {
    az.restore();
  }
});

Deno.test("getRecord uses the lowercased record type verb", async () => {
  const az = fakeAz(() => ok(recordSet("www", { ttl: 300 })));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "getRecord", {
      zoneName: "example.com",
      name: "www",
      recordType: "CNAME",
    }, context);
    assertEquals(az.calls[0], [
      "network",
      "dns",
      "record-set",
      "cname",
      "show",
      "--zone-name",
      "example.com",
      "--name",
      "www",
      "--resource-group",
      "rg-g",
      ...SUB,
    ]);
    assertEquals(writes[0].name, "rg-g--example.com--www--cname");
    assertEquals(writes[0].data.ttl, 300);
  } finally {
    az.restore();
  }
});

Deno.test("getRecord rejects an unknown record type and az failure", async () => {
  const az = fakeAz(() => fail("ERROR: not found"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(() =>
      run(model, "getRecord", {
        zoneName: "example.com",
        name: "www",
        recordType: "CAA",
      }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        run(model, "getRecord", {
          zoneName: "example.com",
          name: "www",
          recordType: "A",
        }, context),
      Error,
      "not found",
    );
  } finally {
    az.restore();
  }
});

const VALUE_FLAGS: Array<[string, Record<string, unknown>, string[]]> = [
  ["A", {}, ["--ipv4-address", "V"]],
  ["AAAA", {}, ["--ipv6-address", "V"]],
  ["MX", {}, ["--exchange", "V", "--preference", "10"]],
  ["MX", { preference: 5 }, ["--exchange", "V", "--preference", "5"]],
  ["TXT", {}, ["--value", "V"]],
  ["NS", {}, ["--nsdname", "V"]],
  ["SRV", {}, [
    "--priority",
    "0",
    "--weight",
    "0",
    "--port",
    "0",
    "--target",
    "V",
  ]],
  ["SRV", { priority: 1, weight: 2, port: 443 }, [
    "--priority",
    "1",
    "--weight",
    "2",
    "--port",
    "443",
    "--target",
    "V",
  ]],
  ["PTR", {}, ["--ptrdname", "V"]],
];

Deno.test("createRecord builds type-specific add-record args", async () => {
  const az = fakeAz(() => ok(recordSet("r")));
  try {
    const { context, writes } = fakeContext(G);
    for (const [type, extra, flags] of VALUE_FLAGS) {
      await runLive(model, "createRecord", {
        zoneName: "example.com",
        name: "r",
        recordType: type,
        value: "V",
        ...extra,
      }, context);
      const call = az.calls[az.calls.length - 1];
      assertEquals(call, [
        "network",
        "dns",
        "record-set",
        type.toLowerCase(),
        "add-record",
        "--zone-name",
        "example.com",
        "--record-set-name",
        "r",
        "--resource-group",
        "rg-g",
        ...flags,
        ...SUB,
      ]);
    }
    assertEquals(writes.length, VALUE_FLAGS.length);
    assertEquals(writes[0].name, "rg-g--example.com--r--a");
  } finally {
    az.restore();
  }
});

Deno.test("createRecord passes --ttl and fails on az error", async () => {
  let n = 0;
  const az = fakeAz(() =>
    n++ === 0 ? ok(recordSet("r")) : fail("ERROR: bad ip")
  );
  try {
    const { context, writes } = fakeContext(G);
    const base = {
      zoneName: "example.com",
      name: "r",
      recordType: "A",
      value: "1",
    };
    await runLive(model, "createRecord", { ...base, ttl: 60 }, context);
    assertEquals(az.calls[0].slice(11, 13), ["--ttl", "60"]);
    await assertRejects(
      () => runLive(model, "createRecord", base, context),
      Error,
      "bad ip",
    );
    assertEquals(writes.length, 1);
    await assertRejects(() =>
      runLive(model, "createRecord", { ...base, recordType: "SOA" }, context)
    );
    assertEquals(az.calls.length, 2);
  } finally {
    az.restore();
  }
});

Deno.test("deleteRecord builds type-specific remove-record args", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes } = fakeContext(G);
    for (const [type, extra, flags] of VALUE_FLAGS) {
      const res = await runLive(model, "deleteRecord", {
        zoneName: "example.com",
        name: "r",
        recordType: type,
        value: "V",
        ...extra,
      }, context);
      assertEquals(res.dataHandles, []);
      assertEquals(az.calls[az.calls.length - 1], [
        "network",
        "dns",
        "record-set",
        type.toLowerCase(),
        "remove-record",
        "--zone-name",
        "example.com",
        "--record-set-name",
        "r",
        "--resource-group",
        "rg-g",
        ...flags,
        ...SUB,
      ]);
    }
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("deletes are idempotent: an absent target is success", async () => {
  const az = fakeAz(() =>
    fail("ERROR: (NotFound) The resource record 'r' does not exist")
  );
  try {
    const { context, writes, logs } = fakeContext(G);
    const cases: Array<[string, Record<string, unknown>]> = [
      ["deleteZone", { name: "example.com" }],
      ["deleteRecord", {
        zoneName: "example.com",
        name: "r",
        recordType: "TXT",
        value: "v",
      }],
      ["deleteRecordSet", {
        zoneName: "example.com",
        name: "r",
        recordType: "TXT",
      }],
    ];
    for (const [method, args] of cases) {
      const res = await runLive(model, method, args, context);
      assertEquals(res.dataHandles, []);
    }
    assertEquals(az.calls.length, 3);
    assertEquals(writes.length, 0);
    assertEquals(
      logs.filter((l) => l.message.includes("already absent")).length,
      3,
    );
  } finally {
    az.restore();
  }
});

Deno.test("deletes do not mistake a missing resource group for an absent target", async () => {
  const az = fakeAz(() =>
    fail(
      "ERROR: (ResourceGroupNotFound) Resource group 'rg-g' could not be found.",
    )
  );
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () => runLive(model, "deleteZone", { name: "example.com" }, context),
      Error,
      "ResourceGroupNotFound",
    );
  } finally {
    az.restore();
  }
});

Deno.test("deleteRecord fails on az error", async () => {
  const az = fakeAz(() => fail("ERROR: Conflict: zone is locked"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () =>
        runLive(model, "deleteRecord", {
          zoneName: "example.com",
          name: "r",
          recordType: "TXT",
          value: "v",
        }, context),
      Error,
      "zone is locked",
    );
  } finally {
    az.restore();
  }
});

Deno.test("deleteRecordSet deletes with --yes", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context } = fakeContext(G);
    await runLive(model, "deleteRecordSet", {
      zoneName: "example.com",
      name: "old",
      recordType: "TXT",
      resourceGroup: "rg-x",
    }, context);
    assertEquals(az.calls[0], [
      "network",
      "dns",
      "record-set",
      "txt",
      "delete",
      "--zone-name",
      "example.com",
      "--name",
      "old",
      "--resource-group",
      "rg-x",
      "--yes",
      ...SUB,
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("deleteRecordSet fails on az error", async () => {
  const az = fakeAz(() => fail("ERROR: denied"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () =>
        runLive(model, "deleteRecordSet", {
          zoneName: "example.com",
          name: "old",
          recordType: "A",
        }, context),
      Error,
      "denied",
    );
  } finally {
    az.restore();
  }
});

Deno.test("exportZone returns raw zone-file text without --output json", async () => {
  const zoneText = "$ORIGIN example.com.\n@ 3600 IN A 192.0.2.4\n";
  const az = fakeAz(() => ok(zoneText));
  try {
    const { context, writes } = fakeContext(G);
    const res = await run(
      model,
      "exportZone",
      { zoneName: "example.com" },
      context,
    );
    assertEquals(az.commands, ["az"]);
    assertEquals(az.calls[0], [
      "network",
      "dns",
      "zone",
      "export",
      "--name",
      "example.com",
      "--resource-group",
      "rg-g",
      "--subscription",
      "sub-1",
    ]);
    assertEquals(res.zoneFile, zoneText.trim());
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("exportZone throws with stderr on non-zero exit", async () => {
  const az = fakeAz(() => fail("ERROR: zone missing"));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () => run(model, "exportZone", { zoneName: "example.com" }, context),
      Error,
      "az network dns zone export failed: ERROR: zone missing",
    );
  } finally {
    az.restore();
  }
});

Deno.test("exportZone refuses an @file-shaped zone name before spawning az", async () => {
  const az = fakeAz(() => ok(""));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () => run(model, "exportZone", { zoneName: "@zone.txt" }, context),
      Error,
      "the value of --name starts with '@'",
    );
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

// --- dry-run-by-default gate ---

Deno.test("gate: createZone plans by default and creates only with dryRun false", async () => {
  await assertGate({
    model,
    method: "createZone",
    args: { name: "contoso.com", resourceGroup: "rg" },
    az: zoneLifecycle(zone("contoso.com")),
  });
});

Deno.test("gate: createRecord plans the exact add-record argv", async () => {
  const plan = await assertGate({
    model,
    method: "createRecord",
    args: {
      zoneName: "contoso.com",
      name: "www",
      recordType: "A",
      value: "192.0.2.10",
      resourceGroup: "rg",
    },
    az: () => ok(recordSet("www")),
  });
  const argv = (plan.calls as Array<{ args: string[] }>)[0].args;
  assertEquals(argv.slice(0, 5), [
    "network",
    "dns",
    "record-set",
    "a",
    "add-record",
  ]);
});

for (
  const [method, args] of [
    ["deleteZone", { name: "contoso.com", resourceGroup: "rg" }],
    ["deleteRecord", {
      zoneName: "contoso.com",
      name: "www",
      recordType: "A",
      value: "192.0.2.10",
      resourceGroup: "rg",
    }],
    ["deleteRecordSet", {
      zoneName: "contoso.com",
      name: "www",
      recordType: "A",
      resourceGroup: "rg",
    }],
  ] as const
) {
  Deno.test(`gate: ${method} needs dryRun false and confirm true`, async () => {
    await assertGate({ model, method, args: { ...args }, destructive: true });
  });
}

Deno.test("exportZone passes a cancellation signal to its own az process and honours it", async () => {
  let seen: AbortSignal | undefined;
  const original = Object.getOwnPropertyDescriptor(Deno, "Command");
  class FakeCommand {
    constructor(_cmd: string, opts: { signal?: AbortSignal }) {
      seen = opts.signal;
    }
    output() {
      return Promise.resolve({
        code: 0,
        success: true,
        stdout: new TextEncoder().encode("$ORIGIN example.com."),
        stderr: new Uint8Array(),
      });
    }
  }
  Object.defineProperty(Deno, "Command", {
    value: FakeCommand,
    configurable: true,
    writable: true,
  });
  try {
    const { context } = fakeContext(G);
    const ok1 = await run(model, "exportZone", { zoneName: "example.com" }, {
      ...context,
    });
    assertEquals(ok1.zoneFile, "$ORIGIN example.com.");
    assertEquals(seen instanceof AbortSignal, true);
    const ac = new AbortController();
    ac.abort();
    await assertRejects(
      () =>
        run(model, "exportZone", { zoneName: "example.com" }, {
          ...context,
          signal: ac.signal,
        }),
      Error,
      "was cancelled",
    );
  } finally {
    if (original) Object.defineProperty(Deno, "Command", original);
  }
});

Deno.test("same-named zones in two resource groups keep separate records and plans", async () => {
  const az = fakeAz(() =>
    ok([
      zone("example.com", { resourceGroup: "rg-a" }),
      zone("example.com", { resourceGroup: "rg-b" }),
    ])
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listZones", {}, context);
    assertEquals(writes.map((w) => w.name), [
      "rg-a--example.com",
      "rg-b--example.com",
    ]);
    const a = fakeContext(G);
    await run(model, "createZone", {
      name: "example.com",
      resourceGroup: "rg-a",
    }, a.context);
    const b = fakeContext(G);
    await run(model, "createZone", {
      name: "example.com",
      resourceGroup: "rg-b",
    }, b.context);
    assertEquals(a.writes[0].data.target, "rg-a/example.com");
    assertEquals(b.writes[0].data.target, "rg-b/example.com");
    assert(a.writes[0].name !== b.writes[0].name);
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// CNAME: set-record through read-before-write. The fake az below accepts only
// the verbs the real CLI has for cname (create/delete/list/remove-record/
// set-record/show/update), so a wrong verb fails exactly as it would live.
// ---------------------------------------------------------------------------

const CNAME_VERBS = new Set([
  "create",
  "delete",
  "list",
  "remove-record",
  "set-record",
  "show",
  "update",
]);

function cnameAz(existing: Record<string, unknown> | "absent" | "denied") {
  return (args: string[]) => {
    if (args[3] === "cname" && !CNAME_VERBS.has(args[4])) {
      return fail(
        `ERROR: '${args[4]}' is misspelled or not recognized by the system.`,
        2,
      );
    }
    if (args[4] === "show") {
      if (existing === "absent") {
        return fail(
          "ERROR: (NotFound) The resource record 'www' does not exist",
        );
      }
      if (existing === "denied") {
        return fail("ERROR: (AuthorizationFailed) denied");
      }
      return ok(existing);
    }
    if (args[4] === "set-record") {
      return ok(recordSet("www", {
        type: "Microsoft.Network/dnszones/CNAME",
        CNAMERecord: { cname: args[args.indexOf("--cname") + 1] },
      }));
    }
    return fail(`unexpected ${args.join(" ")}`);
  };
}

const CNAME_ARGS = {
  zoneName: "example.com",
  name: "www",
  recordType: "CNAME",
  value: "app.example.net",
};

Deno.test("createRecord CNAME: creates with set-record against a CLI without add-record", async () => {
  const az = fakeAz(cnameAz("absent"));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createRecord", {
      ...CNAME_ARGS,
      ttl: 300,
      dryRun: false,
    }, context);
    assertEquals(az.calls.length, 2);
    assertEquals(az.calls[1], [
      "network",
      "dns",
      "record-set",
      "cname",
      "set-record",
      "--zone-name",
      "example.com",
      "--record-set-name",
      "www",
      "--resource-group",
      "rg-g",
      "--cname",
      "app.example.net",
      "--ttl",
      "300",
      ...SUB,
    ]);
    assertEquals(writes[0].name, "rg-g--example.com--www--cname");
    assertEquals(
      (writes[0].data.CNAMERecord as { cname: string }).cname,
      "app.example.net",
    );
  } finally {
    az.restore();
  }
});

Deno.test("createRecord CNAME: the same target sends nothing", async () => {
  const az = fakeAz(cnameAz(recordSet("www", {
    CNAMERecord: { cname: "APP.example.net." },
    TTL: 3600,
  })));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createRecord", { ...CNAME_ARGS, dryRun: false }, context);
    assertEquals(az.calls.length, 1, "only the read");
    assertEquals(writes[0].spec, "recordSet");
  } finally {
    az.restore();
  }
});

Deno.test("createRecord CNAME: a different target needs confirm", async () => {
  const az = fakeAz(cnameAz(recordSet("www", {
    CNAMERecord: { cname: "old.example.net" },
  })));
  try {
    const dry = fakeContext(G);
    await run(model, "createRecord", CNAME_ARGS, dry.context);
    const plan = dry.writes.find((w) => w.spec === "plannedChange")!;
    assertEquals(plan.data.destructive, true);
    assert(String(plan.data.note).includes("old.example.net"));
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "createRecord", { ...CNAME_ARGS, dryRun: false }, context),
      Error,
      "confirm",
    );
    assertEquals(az.calls.filter((c) => c[4] === "set-record").length, 0);
    assertEquals(writes.length, 0);
    await runLive(model, "createRecord", CNAME_ARGS, context);
    assertEquals(az.calls.filter((c) => c[4] === "set-record").length, 1);
  } finally {
    az.restore();
  }
});

Deno.test("createRecord CNAME: a target change with no declared ttl keeps the current TTL", async () => {
  const az = fakeAz(cnameAz(recordSet("www", {
    TTL: 300,
    CNAMERecord: { cname: "old.example.net" },
  })));
  try {
    const { context } = fakeContext(G);
    await runLive(model, "createRecord", CNAME_ARGS, context);
    const set = az.calls.find((c) => c[4] === "set-record")!;
    assertEquals(set[set.indexOf("--cname") + 1], "app.example.net");
    assertEquals(set[set.indexOf("--ttl") + 1], "300");

    // A declared ttl is sent as declared.
    const declared = fakeContext(G);
    await runLive(
      model,
      "createRecord",
      { ...CNAME_ARGS, ttl: 60 },
      declared.context,
    );
    const set2 = az.calls.filter((c) => c[4] === "set-record")[1];
    assertEquals(set2[set2.indexOf("--ttl") + 1], "60");
    assertEquals(set2.filter((a) => a === "--ttl").length, 1);
  } finally {
    az.restore();
  }
});

Deno.test("createRecord CNAME: a failed read stops before any write", async () => {
  const az = fakeAz(cnameAz("denied"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => runLive(model, "createRecord", CNAME_ARGS, context),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// --- createZone over an existing zone (realistic az dns zone show) ---

Deno.test("createZone over an existing zone: matching or undeclared tags send nothing", async () => {
  for (const tags of [{ env: "prod" }, undefined]) {
    const az = fakeAz(() => ok(liveZone({ env: "prod", owner: "ops" })));
    try {
      const { context, writes } = fakeContext(G);
      await runLive(model, "createZone", {
        name: "contoso.com",
        ...(tags ? { tags } : {}),
      }, context);
      assertEquals(az.calls.length, 1, "only the read");
      assertEquals(writes[0].spec, "zone");
    } finally {
      az.restore();
    }
  }
});

Deno.test("createZone over a zone with a different tag updates only the tag, with confirm, never re-creating it", async () => {
  const az = fakeAz(() => ok(liveZone({ env: "dev" })));
  try {
    const dry = fakeContext(G);
    await run(model, "createZone", {
      name: "contoso.com",
      tags: { env: "prod" },
    }, dry.context);
    const plan = dry.writes[0].data as {
      destructive: boolean;
      calls: Array<{ args: string[] }>;
    };
    assertEquals(plan.destructive, true);
    assertEquals(plan.calls[0].args.slice(0, 4), [
      "network",
      "dns",
      "zone",
      "update",
    ]);
    assertEquals(
      plan.calls[0].args[plan.calls[0].args.indexOf("--set") + 1],
      "tags.env=prod",
    );
    await assertRejects(
      () =>
        run(model, "createZone", {
          name: "contoso.com",
          tags: { env: "prod" },
          dryRun: false,
        }, fakeContext(G).context),
      Error,
      "confirm",
    );
    await runLive(model, "createZone", {
      name: "contoso.com",
      tags: { env: "prod" },
    }, fakeContext(G).context);
    const verbs = az.calls.map((c) => c[3]);
    assertEquals(verbs.includes("create"), false);
    assertEquals(verbs.filter((v) => v === "update").length, 1);
  } finally {
    az.restore();
  }
});

Deno.test("createZone fails closed on a read error", async () => {
  const az = fakeAz(() => fail("ERROR: (AuthorizationFailed) denied"));
  try {
    await assertRejects(
      () =>
        runLive(
          model,
          "createZone",
          { name: "contoso.com" },
          fakeContext(G).context,
        ),
      Error,
      "AuthorizationFailed",
    );
    assertEquals(az.calls.length, 1);
  } finally {
    az.restore();
  }
});

Deno.test("createRecord CNAME over a realistic record set with a different target plans only set-record", async () => {
  const az = fakeAz(cnameAz({
    CNAMERecord: { cname: "old.example.net" },
    TTL: 3600,
    etag: "00000000-0000-0000-0000-000000000000",
    fqdn: "www.example.com.",
    id:
      "/subscriptions/sub-1/resourceGroups/rg-g/providers/Microsoft.Network/dnszones/example.com/CNAME/www",
    name: "www",
    provisioningState: "Succeeded",
    resourceGroup: "rg-g",
    targetResource: {},
    type: "Microsoft.Network/dnszones/CNAME",
  }));
  try {
    const dry = fakeContext(G);
    await run(model, "createRecord", CNAME_ARGS, dry.context);
    const plan = dry.writes[0].data as { calls: Array<{ args: string[] }> };
    assertEquals(plan.calls.length, 1);
    assertEquals(plan.calls[0].args[4], "set-record");
  } finally {
    az.restore();
  }
});
