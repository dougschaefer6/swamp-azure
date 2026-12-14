import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.13";
import {
  DeletionSchema,
  idempotentDelete,
  resourceGroupOf,
  rgScopedName,
} from "./_rg_scoped.ts";
import { fakeContext } from "./_test_fakes_b.ts";

Deno.test("rgScopedName joins resource group, parents and name, sanitized", () => {
  assertEquals(rgScopedName("RG-Net", "RT-Hub"), "rg-net--rt-hub");
  assertEquals(rgScopedName("rg", "lb", "pool/a"), "rg--lb--pool-a");
});

Deno.test("resourceGroupOf prefers the field, then the id segment, then the fallback", () => {
  assertEquals(resourceGroupOf({ resourceGroup: "rg-a" }), "rg-a");
  assertEquals(
    resourceGroupOf({
      id: "/subscriptions/0/resourceGroups/rg-b/providers/X/y/z",
    }),
    "rg-b",
  );
  assertEquals(resourceGroupOf({ name: "n" }, "rg-c"), "rg-c");
  assertThrows(() => resourceGroupOf({ name: "n" }), Error, "resource group");
});

Deno.test("idempotentDelete records deleted, alreadyAbsent, and rethrows other errors", async () => {
  const { context, writes, logs } = fakeContext();
  const ctx = context as unknown as Parameters<typeof idempotentDelete>[0];
  await idempotentDelete(ctx, {
    resourceType: "thing",
    target: "a",
    resourceGroup: "rg",
    instanceName: "rg--a",
    run: () => Promise.resolve(null),
  });
  await idempotentDelete(ctx, {
    resourceType: "thing",
    target: "b",
    resourceGroup: "rg",
    instanceName: "rg--b",
    run: () => Promise.reject(new Error("ResourceNotFound: gone")),
  });
  await assertRejects(
    () =>
      idempotentDelete(ctx, {
        resourceType: "thing",
        target: "c",
        resourceGroup: "rg",
        instanceName: "rg--c",
        run: () => Promise.reject(new Error("AuthorizationFailed")),
      }),
    Error,
    "AuthorizationFailed",
  );
  assertEquals(writes.map((w) => [w.spec, w.name, w.data.outcome]), [
    ["deletion", "rg--a", "deleted"],
    ["deletion", "rg--b", "alreadyAbsent"],
  ]);
  for (const w of writes) DeletionSchema.parse(w.data);
  assertEquals(logs.filter((l) => l.level === "info").length, 2);
});
