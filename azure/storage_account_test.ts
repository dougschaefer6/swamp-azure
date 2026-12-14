import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./storage_account.ts";
import {
  type AzFake,
  type AzHandler,
  fail,
  fakeAz,
  fakeContext,
  flag,
  methodNames,
  ok,
  routes,
  run as runRaw,
  runCheck,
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

async function withAz(
  handler: AzHandler,
  fn: (az: AzFake) => Promise<void>,
): Promise<void> {
  const az = fakeAz(handler);
  try {
    await fn(az);
  } finally {
    az.restore();
  }
}

const RG = { subscriptionId: SUB, resourceGroup: "rg-store" };

/** A placeholder `az storage account show` record with the required fields. */
const ACCT_NOT_FOUND =
  "ERROR: (ResourceNotFound) The Resource 'Microsoft.Storage/storageAccounts/x' under resource group 'rg-store' was not found.";

/** `storage account show` reports not-found until a create/update has run. */
function lifecycle(
  record: Record<string, unknown>,
): (args: string[]) => ReturnType<typeof ok> {
  let created = false;
  return (args) => {
    if (args[2] === "show") return created ? ok(record) : fail(ACCT_NOT_FOUND);
    created = true;
    return ok({});
  };
}

/** Realistic `az storage account show` output: server defaults, extra tags. */
function liveAcct(over: Record<string, unknown> = {}) {
  return {
    accessTier: "Hot",
    allowBlobPublicAccess: false,
    allowSharedKeyAccess: null,
    creationTime: "2026-01-01T00:00:00.000000+00:00",
    enableHttpsTrafficOnly: true,
    encryption: { keySource: "Microsoft.Storage" },
    id:
      `/subscriptions/${SUB}/resourceGroups/rg-store/providers/Microsoft.Storage/storageAccounts/acmestore3`,
    kind: "StorageV2",
    location: "eastus2",
    minimumTlsVersion: "TLS1_2",
    name: "acmestore3",
    networkRuleSet: { defaultAction: "Deny", ipRules: [] },
    primaryEndpoints: { blob: "https://acmestore3.blob.core.windows.net/" },
    provisioningState: "Succeeded",
    resourceGroup: "rg-store",
    sku: { name: "Standard_LRS", tier: "Standard" },
    tags: { env: "test", owner: "ops" },
    type: "Microsoft.Storage/storageAccounts",
    ...over,
  };
}

function acct(name: string, extra: Record<string, unknown> = {}) {
  return {
    id:
      `/subscriptions/${SUB}/resourceGroups/rg-store/providers/Microsoft.Storage/storageAccounts/${name}`,
    name,
    location: "eastus2",
    resourceGroup: "rg-store",
    kind: "StorageV2",
    sku: { name: "Standard_LRS", tier: "Standard" },
    ...extra,
  };
}

const BLOB_PROPS = {
  isVersioningEnabled: true,
  deleteRetentionPolicy: { enabled: true, days: 7 },
  containerDeleteRetentionPolicy: { enabled: false },
  changeFeed: null,
  restorePolicy: { enabled: false },
  someUndeclaredField: "dropped",
};

/** True when any recorded call is a mutating blob-service-properties update. */
function sentUpdate(az: AzFake): boolean {
  return az.calls.some((c) => c.includes("update"));
}

Deno.test("storage_account exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "create",
    "delete",
    "downloadBlob",
    "get",
    "getBlobServiceProperties",
    "grantUpload",
    "legalHold",
    "list",
    "listBlobs",
    "listContainers",
    "setBlobDataProtection",
    "sync",
    "uploadBlob",
  ]);
});

Deno.test("list scopes to the resource group and writes each account", async () => {
  await withAz(() => ok([acct("AcmeStore1")]), async (az) => {
    const { context, writes } = fakeContext(RG);
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], [
      "storage",
      "account",
      "list",
      "--resource-group",
      "rg-store",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["storageAccount", "acmestore1"],
    ]);
  });
});

Deno.test("list is subscription-wide without a group; failure surfaces", async () => {
  await withAz(() => ok([]), async (az) => {
    const { context } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(az.calls[0].includes("--resource-group"), false);
  });
  await withAz(() => fail("ERROR: AuthorizationFailed"), async () => {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "list", {}, context),
      Error,
      "AuthorizationFailed",
    );
  });
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows the account and writes it`, async () => {
    await withAz(
      () => ok(acct("acmestore1")),
      async (az) => {
        const { context, writes } = fakeContext(RG);
        await run(model, method, { name: "acmestore1" }, context);
        assertEquals(az.calls[0].slice(0, 7), [
          "storage",
          "account",
          "show",
          "--name",
          "acmestore1",
          "--resource-group",
          "rg-store",
        ]);
        assertEquals(writes[0].spec, "storageAccount");
        assertEquals(writes[0].data.kind, "StorageV2");
      },
    );
  });

  Deno.test(`${method} requires a resource group and surfaces failures`, async () => {
    await withAz(() => ok({}), async (az) => {
      const { context } = fakeContext();
      await assertRejects(
        () => run(model, method, { name: "s" }, context),
        Error,
        "resourceGroup is required",
      );
      assertEquals(az.calls.length, 0);
    });
    await withAz(() => fail("ERROR: StorageAccountNotFound"), async () => {
      const { context } = fakeContext(RG);
      await assertRejects(
        () => run(model, method, { name: "s" }, context),
        Error,
        "StorageAccountNotFound",
      );
    });
  });
}

Deno.test("create applies SKU/kind defaults and optional security flags, then re-reads", async () => {
  await withAz(
    lifecycle(acct("acmestore2", { id: "id-2" })),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "create", {
        name: "acmestore2",
        location: "eastus2",
        accessTier: "Cool",
        httpsOnly: true,
        minimumTlsVersion: "TLS1_2",
        allowBlobPublicAccess: false,
        tags: { env: "test" },
      }, context);
      assertEquals(az.calls[0][2], "show");
      const c = az.calls[1];
      assertEquals(c.slice(0, 3), ["storage", "account", "create"]);
      assertEquals(flag(c, "--sku"), "Standard_LRS");
      assertEquals(flag(c, "--kind"), "StorageV2");
      assertEquals(flag(c, "--access-tier"), "Cool");
      assertEquals(flag(c, "--https-only"), "true");
      assertEquals(flag(c, "--min-tls-version"), "TLS1_2");
      assertEquals(flag(c, "--allow-blob-public-access"), "false");
      assertEquals(flag(c, "--tags"), "env=test");
      assertEquals(az.calls[2][2], "show");
      assertEquals(writes[0].name, "acmestore2");
      assertEquals(writes[0].data.id, "id-2");
    },
  );
});

Deno.test("create rejects a bad SKU and stops when az create fails", async () => {
  await withAz(() => ok({}), async (az) => {
    const { context } = fakeContext(RG);
    await assertRejects(() =>
      run(model, "create", { name: "s", location: "x", sku: "Gold" }, context)
    );
    assertEquals(az.calls.length, 0);
  });
  await withAz(
    (a) =>
      a[2] === "show"
        ? fail(ACCT_NOT_FOUND)
        : fail("ERROR: StorageAccountAlreadyTaken"),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await assertRejects(
        () => run(model, "create", { name: "s", location: "x" }, context),
        Error,
        "StorageAccountAlreadyTaken",
      );
      assertEquals(az.calls.length, 2, "the read, then the failed create");
      assertEquals(writes.length, 0);
    },
  );
});

Deno.test("listContainers uses --auth-mode login and summarises containers", async () => {
  await withAz(
    () =>
      ok([{
        name: "images",
        properties: { publicAccess: null, lastModified: "2026-01-01" },
      }]),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "listContainers", { name: "acmestore1" }, context);
      assertEquals(az.calls[0].slice(0, 7), [
        "storage",
        "container",
        "list",
        "--account-name",
        "acmestore1",
        "--auth-mode",
        "login",
      ]);
      assertEquals(writes[0].spec, "containerList");
      assertEquals(writes[0].name, "containers-acmestore1");
      assertEquals(writes[0].data.count, 1);
      assertEquals(writes[0].data.containers, [{
        name: "images",
        publicAccess: null,
        lastModified: "2026-01-01",
      }]);
    },
  );
});

Deno.test("listContainers surfaces an authorization failure", async () => {
  await withAz(
    () => fail("ERROR: AuthorizationPermissionMismatch"),
    async () => {
      const { context, writes } = fakeContext(RG);
      await assertRejects(
        () => run(model, "listContainers", { name: "s" }, context),
        Error,
        "AuthorizationPermissionMismatch",
      );
      assertEquals(writes.length, 0);
    },
  );
});

Deno.test("listBlobs passes the prefix and maps blob properties", async () => {
  await withAz(
    () =>
      ok([{
        name: "iso/win.iso",
        properties: {
          blobType: "BlockBlob",
          contentLength: 1024,
          contentSettings: { contentType: "application/octet-stream" },
          lastModified: "2026-01-02",
        },
      }, { name: "bare" }]),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "listBlobs", {
        name: "acmestore1",
        container: "images",
        prefix: "iso/",
      }, context);
      const c = az.calls[0];
      assertEquals(c.slice(0, 3), ["storage", "blob", "list"]);
      assertEquals(flag(c, "--container-name"), "images");
      assertEquals(flag(c, "--auth-mode"), "login");
      assertEquals(flag(c, "--prefix"), "iso/");
      assertEquals(writes[0].name, "blobs-acmestore1-images");
      const blobs = writes[0].data.blobs as Array<Record<string, unknown>>;
      assertEquals(blobs[0].contentType, "application/octet-stream");
      assertEquals(blobs[0].contentLength, 1024);
      assertEquals(blobs[1].contentType, null);
    },
  );
});

Deno.test("listBlobs omits --prefix when not given and surfaces failures", async () => {
  await withAz(() => ok([]), async (az) => {
    const { context } = fakeContext(RG);
    await run(model, "listBlobs", { name: "s", container: "c" }, context);
    assertEquals(az.calls[0].includes("--prefix"), false);
  });
  await withAz(() => fail("ERROR: ContainerNotFound"), async () => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () => run(model, "listBlobs", { name: "s", container: "c" }, context),
      Error,
      "ContainerNotFound",
    );
  });
});

Deno.test("uploadBlob defaults the blob name to the file basename and re-lists", async () => {
  await withAz(
    routes([
      ["blob upload", ok({ etag: "x" })],
      ["blob list", ok([{ name: "disk.vhd" }])],
    ]),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "uploadBlob", {
        name: "acmestore1",
        container: "images",
        file: "/tmp/swamp-test/disk.vhd",
      }, context);
      const up = az.calls[0];
      assertEquals(up.slice(0, 3), ["storage", "blob", "upload"]);
      assertEquals(flag(up, "--name"), "disk.vhd");
      assertEquals(flag(up, "--file"), "/tmp/swamp-test/disk.vhd");
      assertEquals(flag(up, "--auth-mode"), "login");
      assertEquals(up.includes("--overwrite"), false);
      assertEquals(az.calls[1].slice(0, 3), ["storage", "blob", "list"]);
      assertEquals(writes[0].spec, "blobList");
      assertEquals(writes[0].data.count, 1);
    },
  );
});

Deno.test("uploadBlob honours blobName and overwrite; a failed upload does not re-list", async () => {
  await withAz(() => ok([]), async (az) => {
    const { context } = fakeContext(RG);
    await run(model, "uploadBlob", {
      name: "s",
      container: "c",
      file: "/tmp/swamp-test/a.bin",
      blobName: "renamed.bin",
      overwrite: true,
    }, context);
    const upload = az.calls.find((c) => c[2] === "upload")!;
    assertEquals(flag(upload, "--name"), "renamed.bin");
    assertEquals(flag(upload, "--overwrite"), "true");
  });
  await withAz(() => fail("ERROR: BlobAlreadyExists"), async (az) => {
    const { context, writes } = fakeContext(RG);
    await assertRejects(
      () =>
        run(model, "uploadBlob", {
          name: "s",
          container: "c",
          file: "/tmp/swamp-test/a.bin",
        }, context),
      Error,
      "BlobAlreadyExists",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  });
});

Deno.test("grantUpload creates a private container and stores a create+write SAS URL without logging it", async () => {
  const sas = "se=2026-01-01T00%3A00Z&sp=cw&sig=PLACEHOLDER";
  await withAz(
    routes([
      ["container create", ok({ created: true })],
      ["generate-sas", ok(JSON.stringify(sas))],
    ]),
    async (az) => {
      const { context, writes, logs } = fakeContext(RG);
      await run(model, "grantUpload", {
        name: "acmestore1",
        container: "evidence",
      }, context);
      const create = az.calls[0];
      assertEquals(flag(create, "--public-access"), "off");
      assertEquals(flag(create, "--auth-mode"), "login");
      const gen = az.calls[1];
      assertEquals(flag(gen, "--permissions"), "cw");
      assert(gen.includes("--as-user"));
      assert(gen.includes("--https-only"));
      const expiry = flag(gen, "--expiry") as string;
      assert(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(expiry), expiry);
      const minutes = (Date.parse(expiry) - Date.now()) / 60_000;
      assert(minutes > 58 && minutes <= 60, String(minutes));
      assertEquals(writes[0].spec, "uploadGrant");
      assertEquals(writes[0].data.containerCreated, true);
      assertEquals(
        writes[0].data.uploadUrl,
        `https://acmestore1.blob.core.windows.net/evidence?${sas}`,
      );
      assertEquals(JSON.stringify(logs).includes("sig="), false);
    },
  );
});

Deno.test("grantUpload rejects an out-of-range lifetime and a SAS without a signature", async () => {
  await withAz(
    routes([
      ["container create", ok({ created: false })],
      ["generate-sas", ok(JSON.stringify("se=x&sp=cw"))],
    ]),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await assertRejects(() =>
        run(
          model,
          "grantUpload",
          { name: "s", container: "c", minutes: 1 },
          context,
        )
      );
      assertEquals(az.calls.length, 0);
      await assertRejects(
        () => run(model, "grantUpload", { name: "s", container: "c" }, context),
        Error,
        "no signature",
      );
      assertEquals(writes.length, 0);
    },
  );
});

Deno.test("legalHold defaults to show and sends no set/clear", async () => {
  await withAz(
    () => ok({ hasLegalHold: true, tags: [{ tag: "case001" }] }),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "legalHold", {
        name: "acmestore1",
        container: "evidence",
      }, context);
      assertEquals(az.calls.length, 1);
      assertEquals(az.calls[0].slice(0, 4), [
        "storage",
        "container",
        "legal-hold",
        "show",
      ]);
      assertEquals(flag(az.calls[0], "--resource-group"), "rg-store");
      assertEquals(writes[0].spec, "legalHold");
      assertEquals(writes[0].name, "hold-acmestore1-evidence");
      assertEquals(writes[0].data.hasLegalHold, true);
      assertEquals(writes[0].data.tags, ["case001"]);
      assertEquals(writes[0].data.action, "show");
    },
  );
});

Deno.test("legalHold set sends the tags, then reads state back", async () => {
  await withAz(
    () => ok({ hasLegalHold: true, tags: [{ tag: "case1" }] }),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "legalHold", {
        name: "s",
        container: "c",
        action: "set",
        tags: ["case1"],
      }, context);
      assertEquals(az.calls[0].slice(0, 4), [
        "storage",
        "container",
        "legal-hold",
        "set",
      ]);
      assertEquals(flag(az.calls[0], "--tags"), "case1");
      assertEquals(az.calls[1][3], "show");
      assertEquals(writes[0].data.action, "set");
    },
  );
});

Deno.test("legalHold rejects set without tags, invalid tags, and a missing group", async () => {
  await withAz(() => ok({}), async (az) => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () =>
        run(
          model,
          "legalHold",
          { name: "s", container: "c", action: "clear" },
          context,
        ),
      Error,
      "tags are required",
    );
    await assertRejects(() =>
      run(model, "legalHold", {
        name: "s",
        container: "c",
        action: "set",
        tags: ["no"],
      }, context)
    );
    const noRg = fakeContext();
    await assertRejects(
      () =>
        run(model, "legalHold", { name: "s", container: "c" }, noRg.context),
      Error,
      "resourceGroup is required",
    );
    assertEquals(az.calls.length, 0);
  });
  await withAz(() => fail("ERROR: ContainerNotFound"), async () => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () => run(model, "legalHold", { name: "s", container: "c" }, context),
      Error,
      "ContainerNotFound",
    );
  });
});

Deno.test("downloadBlob records size and upper-case SHA256 of the downloaded file", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = `${dir}/out.bin`;
    await withAz((args) => {
      Deno.writeTextFileSync(flag(args, "--file") as string, "abc");
      return ok({});
    }, async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "downloadBlob", {
        name: "acmestore1",
        container: "evidence",
        blob: "log.txt",
        file,
      }, context);
      const c = az.calls[0];
      assertEquals(c.slice(0, 3), ["storage", "blob", "download"]);
      assertEquals(flag(c, "--name"), "log.txt");
      assertEquals(flag(c, "--overwrite"), "true");
      assertEquals(flag(c, "--auth-mode"), "login");
      assertEquals(writes[0].spec, "download");
      assertEquals(writes[0].name, "dl-acmestore1-evidence-log.txt");
      assertEquals(writes[0].data.bytes, 3);
      assertEquals(
        writes[0].data.sha256,
        "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD",
      );
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("downloadBlob hashes a multi-chunk file by streaming it", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = `${dir}/big.bin`;
    // 1 MiB + 1 byte of 'a' spans several stream chunks.
    const size = 1024 * 1024 + 1;
    await withAz((args) => {
      Deno.writeFileSync(
        flag(args, "--file") as string,
        new Uint8Array(size).fill(0x61),
      );
      return ok({});
    }, async () => {
      const { context, writes } = fakeContext(RG);
      await run(model, "downloadBlob", {
        name: "acmestore2",
        container: "evidence",
        blob: "big.bin",
        file,
      }, context);
      assertEquals(writes[0].data.bytes, size);
      const expected = Array.from(
        new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new Uint8Array(size).fill(0x61),
          ),
        ),
      ).map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
      assertEquals(writes[0].data.sha256, expected);
      assertEquals(writes[0].name, "dl-acmestore2-evidence-big.bin");
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("downloadBlob surfaces an az failure and writes nothing", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await withAz(() => fail("ERROR: BlobNotFound"), async () => {
      const { context, writes } = fakeContext(RG);
      await assertRejects(
        () =>
          run(model, "downloadBlob", {
            name: "s",
            container: "c",
            blob: "b",
            file: `${dir}/x`,
          }, context),
        Error,
        "BlobNotFound",
      );
      assertEquals(writes.length, 0);
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("getBlobServiceProperties writes a record that parses with the strict spec schema", async () => {
  await withAz(() => ok(BLOB_PROPS), async (az) => {
    const { context, writes } = fakeContext(RG);
    await run(
      model,
      "getBlobServiceProperties",
      { name: "acmestore1" },
      context,
    );
    assertEquals(az.calls[0].slice(0, 8), [
      "storage",
      "account",
      "blob-service-properties",
      "show",
      "--account-name",
      "acmestore1",
      "--resource-group",
      "rg-store",
    ]);
    assertEquals(writes[0].spec, "blobServiceProperties");
    assertEquals(writes[0].name, "blobsvc-acmestore1");
    const parsed = model.resources.blobServiceProperties.schema.parse(
      writes[0].data,
    );
    assertEquals(parsed.isVersioningEnabled, true);
    assertEquals(parsed.changeFeed, null);
    assertEquals("someUndeclaredField" in writes[0].data, false);
  });
});

Deno.test("getBlobServiceProperties requires a group and surfaces failures", async () => {
  const { context } = fakeContext();
  await assertRejects(
    () => run(model, "getBlobServiceProperties", { name: "s" }, context),
    Error,
    "resourceGroup is required",
  );
  await withAz(() => fail("ERROR: boom"), async () => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () => run(model, "getBlobServiceProperties", { name: "s" }, context),
      Error,
      "boom",
    );
  });
});

Deno.test("setBlobDataProtection defaults to dry run: reads current state, plans the update", async () => {
  await withAz(() => ok(BLOB_PROPS), async (az) => {
    const { context, writes, logs } = fakeContext(RG);
    await runRaw(model, "setBlobDataProtection", {
      name: "acmestore1",
      versioning: true,
      blobSoftDeleteDays: 14,
    }, context);
    assertEquals(sentUpdate(az), false);
    assertEquals(az.calls.length, 1);
    assertEquals(az.calls[0][3], "show");
    assertStringIncludes(logs[0].message, "Dry run");
    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "plannedChange");
    const plan = writes[0].data as Record<string, unknown>;
    assertEquals(plan.destructive, false);
    const argv = (plan.calls as Array<{ args: string[] }>)[0].args;
    assertEquals(argv.slice(0, 4), [
      "storage",
      "account",
      "blob-service-properties",
      "update",
    ]);
    assertEquals(flag(argv, "--delete-retention-days"), "14");
    assertEquals(
      (plan.current as Record<string, unknown>).isVersioningEnabled,
      true,
    );
  });
});

Deno.test("setBlobDataProtection disabling protection needs confirm on a live run", async () => {
  for (
    const change of [
      { versioning: false },
      { blobSoftDeleteDays: 0 },
      { containerSoftDeleteDays: 0 },
    ]
  ) {
    await withAz(() => ok(BLOB_PROPS), async (az) => {
      const { context, writes } = fakeContext(RG);
      await assertRejects(
        () =>
          runRaw(model, "setBlobDataProtection", {
            name: "acmestore1",
            ...change,
            dryRun: false,
          }, context),
        Error,
        "confirm",
      );
      assertEquals(az.calls.length, 0);
      assertEquals(writes.length, 0);
    });
    // the dry run still plans it, flagged destructive
    await withAz(() => ok(BLOB_PROPS), async (az) => {
      const { context, writes } = fakeContext(RG);
      await runRaw(model, "setBlobDataProtection", {
        name: "acmestore1",
        ...change,
      }, context);
      assertEquals(sentUpdate(az), false);
      assertEquals(writes[0].data.destructive, true);
    });
  }
  // enabling protection needs no confirm
  await withAz(() => ok(BLOB_PROPS), async (az) => {
    const { context } = fakeContext(RG);
    await runRaw(model, "setBlobDataProtection", {
      name: "acmestore1",
      versioning: true,
      dryRun: false,
    }, context);
    assertEquals(sentUpdate(az), true);
  });
});

Deno.test("setBlobDataProtection with dryRun false sends exactly the requested settings", async () => {
  await withAz(() => ok(BLOB_PROPS), async (az) => {
    const { context, writes } = fakeContext(RG);
    await run(model, "setBlobDataProtection", {
      name: "acmestore1",
      versioning: false,
      blobSoftDeleteDays: 0,
      containerSoftDeleteDays: 30,
      dryRun: false,
    }, context);
    assertEquals(az.calls.length, 1);
    const c = az.calls[0];
    assertEquals(c.slice(0, 4), [
      "storage",
      "account",
      "blob-service-properties",
      "update",
    ]);
    assertEquals(flag(c, "--enable-versioning"), "false");
    assertEquals(flag(c, "--enable-delete-retention"), "false");
    assertEquals(c.includes("--delete-retention-days"), false);
    assertEquals(flag(c, "--enable-container-delete-retention"), "true");
    assertEquals(flag(c, "--container-delete-retention-days"), "30");
    assertEquals(flag(c, "--subscription"), SUB);
    model.resources.blobServiceProperties.schema.parse(writes[0].data);
  });
  await withAz(() => ok(BLOB_PROPS), async (az) => {
    const { context } = fakeContext(RG);
    await run(model, "setBlobDataProtection", {
      name: "s",
      blobSoftDeleteDays: 7,
      dryRun: false,
    }, context);
    assertEquals(flag(az.calls[0], "--enable-delete-retention"), "true");
    assertEquals(flag(az.calls[0], "--delete-retention-days"), "7");
    assertEquals(az.calls[0].includes("--enable-versioning"), false);
  });
});

Deno.test("setBlobDataProtection rejects an empty change, out-of-range days, and surfaces update failures", async () => {
  await withAz(() => ok({}), async (az) => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () =>
        run(
          model,
          "setBlobDataProtection",
          { name: "s", dryRun: false },
          context,
        ),
      Error,
      "needs at least one",
    );
    await assertRejects(() =>
      run(model, "setBlobDataProtection", {
        name: "s",
        blobSoftDeleteDays: 400,
      }, context)
    );
    assertEquals(az.calls.length, 0);
  });
  await withAz(() => fail("ERROR: FeatureNotSupported"), async () => {
    const { context, writes } = fakeContext(RG);
    await assertRejects(
      () =>
        run(model, "setBlobDataProtection", {
          name: "s",
          versioning: true,
          dryRun: false,
        }, context),
      Error,
      "FeatureNotSupported",
    );
    assertEquals(writes.length, 0);
  });
});

Deno.test("subscription-access check targets setBlobDataProtection only and passes on az account show", async () => {
  const check = model.checks["subscription-access"];
  assertEquals(check.appliesTo, ["setBlobDataProtection"]);
  assertEquals(check.labels, ["live"]);
  await withAz(() => ok({ id: SUB }), async (az) => {
    const { context } = fakeContext(RG);
    const res = await runCheck(model, "subscription-access", context);
    assertEquals(res, { pass: true });
    assertEquals(az.calls[0], [
      "account",
      "show",
      "--output",
      "json",
      "--subscription",
      SUB,
    ]);
  });
});

Deno.test("subscription-access check fails with the az error when the subscription is unreachable", async () => {
  await withAz(() => fail("ERROR: Subscription not found"), async () => {
    const { context } = fakeContext(RG);
    const res = await runCheck(model, "subscription-access", context);
    assertEquals(res.pass, false);
    assertStringIncludes(res.errors?.[0] ?? "", SUB);
    assertStringIncludes(res.errors?.[0] ?? "", "Subscription not found");
  });
});

Deno.test("delete sends --yes and writes nothing; failure surfaces", async () => {
  await withAz(() => ok(), async (az) => {
    const { context, writes } = fakeContext(RG);
    const res = await run(model, "delete", { name: "oldstore" }, context);
    assertEquals(az.calls[0].slice(0, 8), [
      "storage",
      "account",
      "delete",
      "--name",
      "oldstore",
      "--resource-group",
      "rg-store",
      "--yes",
    ]);
    assertEquals(res.dataHandles, []);
    assertEquals(writes.length, 0);
  });
  await withAz(() => fail("ERROR: ScopeLocked"), async () => {
    const { context } = fakeContext(RG);
    await assertRejects(
      () => run(model, "delete", { name: "s" }, context),
      Error,
      "ScopeLocked",
    );
  });
});

// --- dry-run-by-default gate ---

Deno.test("gate: create plans by default", async () => {
  await assertGate({
    model,
    method: "create",
    args: { name: "acmestore1", resourceGroup: "rg", location: "eastus2" },
    az: lifecycle(acct("acmestore1")),
    globalArgs: RG,
  });
});

Deno.test("gate: uploadBlob plans by default and uploads only with dryRun false", async () => {
  await assertGate({
    model,
    method: "uploadBlob",
    args: {
      name: "acmestore1",
      container: "images",
      file: "/tmp/acme/disk.iso",
    },
    az: (a) => a.includes("list") ? ok([]) : ok({}),
    globalArgs: RG,
  });
});

Deno.test("gate: delete needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "delete",
    args: { name: "acmestore1", resourceGroup: "rg" },
    destructive: true,
    globalArgs: RG,
  });
});

Deno.test("gate: legalHold set plans by default with the current hold as context", async () => {
  const plan = await assertGate({
    model,
    method: "legalHold",
    args: {
      name: "acmestore1",
      container: "evidence",
      action: "set",
      tags: [
        "case001",
      ],
    },
    az: () => ok({ hasLegalHold: false, tags: [] }),
    globalArgs: RG,
  });
  assertEquals((plan.current as { hasLegalHold: boolean }).hasLegalHold, false);
});

Deno.test("gate: legalHold show stays a read with no flags", async () => {
  await withAz(
    () => ok({ hasLegalHold: true, tags: [{ tag: "case001" }] }),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await runRaw(model, "legalHold", {
        name: "acmestore1",
        container: "evidence",
      }, context);
      assertEquals(az.calls.length, 1);
      assertEquals(az.calls[0].slice(0, 4), [
        "storage",
        "container",
        "legal-hold",
        "show",
      ]);
      assertEquals(writes[0].spec, "legalHold");
      assertEquals(writes[0].data.hasLegalHold, true);
    },
  );
});

Deno.test("gate: grantUpload by default creates no container and issues no SAS", async () => {
  await withAz(() => ok({ created: true }), async (az) => {
    const { context, writes } = fakeContext(RG);
    await runRaw(model, "grantUpload", {
      name: "acmestore1",
      container: "evidence",
    }, context);
    assertEquals(az.calls.length, 0);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "plannedChange");
    const calls = writes[0].data.calls as Array<{ args: string[] }>;
    assertEquals(calls.map((c) => c.args.slice(0, 3).join(" ")), [
      "storage container create",
      "storage container generate-sas",
    ]);
    assertEquals(JSON.stringify(writes[0].data).includes("sig="), false);
  });
});

// --- confirm on the paths that remove or replace ---

const HOLD = {
  name: "acmestore1",
  container: "evidence",
  tags: ["case001"],
};
const existsRoute = (exists: boolean) =>
  routes([
    ["blob exists", ok({ exists })],
    ["blob upload", ok({})],
    ["blob list", ok([])],
  ]);
const UPLOAD = {
  name: "acmestore1",
  container: "images",
  file: "/tmp/swamp-test/a.bin",
  overwrite: true,
};

Deno.test("legalHold clear: refused live without confirm before any call", async () => {
  await withAz(() => ok({ hasLegalHold: true }), async (az) => {
    const { context, writes } = fakeContext(RG);
    await assertRejects(
      () =>
        runRaw(model, "legalHold", {
          ...HOLD,
          action: "clear",
          dryRun: false,
        }, context),
      Error,
      "confirm",
    );
    assertEquals(az.calls.length, 0);
    assertEquals(writes.length, 0);
  });
});

Deno.test("legalHold clear: gated as destructive; live with confirm sends the clear", async () => {
  const plan = await assertGate({
    model,
    method: "legalHold",
    args: { ...HOLD, action: "clear" },
    destructive: true,
    globalArgs: RG,
    az: () => ok({ hasLegalHold: true, tags: [{ tag: "case001" }] }),
  });
  const argv = (plan.calls as Array<{ args: string[] }>)[0].args;
  assertEquals(argv.slice(0, 4), [
    "storage",
    "container",
    "legal-hold",
    "clear",
  ]);
});

Deno.test("legalHold set still needs no confirm", async () => {
  await withAz(() => ok({ hasLegalHold: true }), async (az) => {
    const { context } = fakeContext(RG);
    await runRaw(model, "legalHold", {
      ...HOLD,
      action: "set",
      dryRun: false,
    }, context);
    assertEquals(az.calls[0].slice(3, 4), ["set"]);
  });
});

Deno.test("uploadBlob overwriting an existing blob: refused without confirm after the exists read", async () => {
  await withAz(existsRoute(true), async (az) => {
    const { context, writes } = fakeContext(RG);
    await assertRejects(
      () => runRaw(model, "uploadBlob", { ...UPLOAD, dryRun: false }, context),
      Error,
      "confirm",
    );
    assertEquals(az.calls.map((c) => c[2]), ["exists"]);
    assertEquals(writes.length, 0);
  });
});

Deno.test("uploadBlob overwriting an existing blob: plan is destructive; live with confirm uploads", async () => {
  const plan = await assertGate({
    model,
    method: "uploadBlob",
    args: UPLOAD,
    destructive: true,
    refusalReads: true,
    globalArgs: RG,
    az: (a) => existsRoute(true)(a, 0),
  });
  assertStringIncludes(String(plan.note), "confirm");
});

Deno.test("uploadBlob with overwrite onto a fresh name needs no confirm", async () => {
  await withAz(existsRoute(false), async (az) => {
    const { context } = fakeContext(RG);
    await runRaw(model, "uploadBlob", { ...UPLOAD, dryRun: false }, context);
    assertEquals(az.calls.map((c) => c[2]), ["exists", "upload", "list"]);
  });
});

Deno.test("listBlobs follows the continuation marker and flags truncation at maxResults", async () => {
  const page = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({
      name: `${prefix}${i}`,
      properties: { blobType: "BlockBlob", contentLength: 1 },
    }));
  const az = fakeAz((args) => {
    const marker = flag(args, "--marker");
    if (!marker) return ok([...page("a", 2), { nextMarker: "m1" }]);
    if (marker === "m1") return ok([...page("b", 2), { nextMarker: "m2" }]);
    return ok(page("c", 1));
  });
  try {
    // Complete listing: three pages, no truncation.
    const full = fakeContext();
    await run(model, "listBlobs", {
      name: "acmestore1",
      container: "c",
    }, full.context);
    assertEquals(az.calls.length, 3);
    assertEquals(flag(az.calls[0], "--num-results"), "5000");
    assert(az.calls[0].includes("--show-next-marker"));
    assertEquals(flag(az.calls[1], "--marker"), "m1");
    const rec = full.writes[0].data;
    assertEquals(rec.count, 5);
    assertEquals(rec.truncated, false);
    assertEquals("nextMarker" in rec, false);

    // Bounded listing: stops after the first page with a marker left.
    const capped = fakeContext();
    await run(model, "listBlobs", {
      name: "acmestore1",
      container: "c",
      maxResults: 2,
    }, capped.context);
    assertEquals(flag(az.calls[3], "--num-results"), "2");
    assertEquals(az.calls.length, 4);
    const cr = capped.writes[0].data;
    assertEquals(cr.count, 2);
    assertEquals(cr.truncated, true);
    assertEquals(cr.nextMarker, "m1");
    assert(
      capped.logs.some((l) =>
        l.level === "info" && l.message.startsWith("WARNING:") &&
        l.message.includes("TRUNCATED")
      ),
    );
  } finally {
    az.restore();
  }
});

Deno.test("listContainers flags truncation and records the next marker", async () => {
  const az = fakeAz(() =>
    ok([
      { name: "c1", properties: { publicAccess: null } },
      { nextMarker: "next-1" },
    ])
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "listContainers", {
      name: "acmestore1",
      maxResults: 1,
    }, context);
    assertEquals(writes[0].data.truncated, true);
    assertEquals(writes[0].data.nextMarker, "next-1");
    assertEquals(writes[0].data.count, 1);
  } finally {
    az.restore();
  }
});

// --- create over an existing account (realistic az storage account show) ---

const ACCT_ARGS = {
  name: "acmestore3",
  location: "East US 2",
  httpsOnly: true,
  minimumTlsVersion: "TLS1_2",
};

Deno.test("create over a matching account sends nothing; undeclared tags never differ", async () => {
  for (const extra of [{ tags: { env: "test" } }, {}]) {
    await withAz(() => ok(liveAcct()), async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "create", { ...ACCT_ARGS, ...extra }, context);
      assertEquals(az.calls.length, 1, "only the read");
      assertEquals(writes[0].spec, "storageAccount");
    });
  }
});

Deno.test("create over an account with a different tag and TLS floor updates only those, with confirm", async () => {
  await withAz(
    () => ok(liveAcct({ minimumTlsVersion: "TLS1_0" })),
    async (az) => {
      const plan = fakeContext(RG);
      await runRaw(model, "create", {
        ...ACCT_ARGS,
        tags: { env: "prod" },
      }, plan.context);
      const rec = plan.writes[0].data as {
        destructive: boolean;
        calls: Array<{ args: string[] }>;
      };
      assertEquals(rec.destructive, true);
      const upd = rec.calls[0].args;
      assertEquals(upd.slice(0, 3), ["storage", "account", "update"]);
      assertEquals(flag(upd, "--min-tls-version"), "TLS1_2");
      assertEquals(flag(upd, "--set"), "tags.env=prod");
      assertEquals(upd.includes("--kind"), false);
      await assertRejects(
        () =>
          runRaw(model, "create", {
            ...ACCT_ARGS,
            tags: { env: "prod" },
            dryRun: false,
          }, fakeContext(RG).context),
        Error,
        "confirm",
      );
      await run(
        model,
        "create",
        { ...ACCT_ARGS, tags: { env: "prod" } },
        fakeContext(RG).context,
      );
      const verbs = az.calls.map((a) => a[2]);
      assertEquals(verbs.includes("create"), false, "never the create PUT");
      assertEquals(verbs.filter((v) => v === "update").length, 1);
    },
  );
});

Deno.test("create over an account of another kind is refused, naming the child config", async () => {
  await withAz(() => ok(liveAcct({ kind: "BlobStorage" })), async (az) => {
    const plan = fakeContext(RG);
    await runRaw(
      model,
      "create",
      { ...ACCT_ARGS, kind: "StorageV2" },
      plan.context,
    );
    const rec = plan.writes[0].data as { calls: unknown[]; note: string };
    assertEquals(rec.calls.length, 0);
    assertStringIncludes(rec.note, "Refused");
    assertStringIncludes(rec.note, "containers");
    await assertRejects(
      () =>
        run(
          model,
          "create",
          { ...ACCT_ARGS, kind: "StorageV2" },
          fakeContext(RG).context,
        ),
      Error,
      "kind",
    );
    assertEquals(az.calls.every((a) => a[2] === "show"), true);
  });
});

Deno.test("create fails closed when the account read fails", async () => {
  await withAz(
    () => fail("ERROR: (AuthorizationFailed) denied"),
    async (az) => {
      await assertRejects(
        () => run(model, "create", ACCT_ARGS, fakeContext(RG).context),
        Error,
        "AuthorizationFailed",
      );
      assertEquals(az.calls.length, 1);
    },
  );
});

Deno.test("create: a bare re-run against a GRS/BlobStorage account converges; the create defaults apply only to a new account", async () => {
  await withAz(
    () =>
      ok(
        liveAcct({
          sku: { name: "Standard_GRS", tier: "Standard" },
          kind: "BlobStorage",
        }),
      ),
    async (az) => {
      const { context, writes } = fakeContext(RG);
      await run(model, "create", ACCT_ARGS, context);
      assertEquals(az.calls.length, 1, "only the read: no downgrade planned");
      assertEquals(writes[0].spec, "storageAccount");
      const dry = fakeContext(RG);
      await runRaw(model, "create", ACCT_ARGS, dry.context);
      const rec = dry.writes[0].data as { calls: unknown[]; note: string };
      assertEquals(rec.calls, []);
      assertStringIncludes(rec.note, "No change");
    },
  );
  // A supplied sku that differs is still a diff (an update, never a create).
  await withAz(
    () => ok(liveAcct({ sku: { name: "Standard_GRS", tier: "Standard" } })),
    async () => {
      const dry = fakeContext(RG);
      await runRaw(
        model,
        "create",
        { ...ACCT_ARGS, sku: "Standard_LRS" },
        dry.context,
      );
      const upd = (dry.writes[0].data as { calls: Array<{ args: string[] }> })
        .calls[0].args;
      assertEquals(upd.slice(0, 3), ["storage", "account", "update"]);
      assertEquals(flag(upd, "--sku"), "Standard_LRS");
    },
  );
  // A new account still gets the defaults.
  let created = false;
  await withAz((a) => {
    if (a[2] === "create") {
      created = true;
      return ok(liveAcct());
    }
    return created
      ? ok(liveAcct())
      : fail("ERROR: (ResourceNotFound) The storage account was not found.");
  }, async (az) => {
    await run(model, "create", ACCT_ARGS, fakeContext(RG).context);
    const c = az.calls.find((a) => a[2] === "create")!;
    assertEquals(flag(c, "--sku"), "Standard_LRS");
    assertEquals(flag(c, "--kind"), "StorageV2");
  });
});
