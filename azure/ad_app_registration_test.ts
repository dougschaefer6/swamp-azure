import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./ad_app_registration.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  methodNames,
  ok,
  routes,
  run,
} from "./_test_fakes_a.ts";

Deno.test("ad_app_registration exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "get",
    "list",
    "listCredentials",
    "listOwners",
    "sync",
  ]);
});

Deno.test("list passes displayName, never --subscription, writes each app", async () => {
  const az = fakeAz(() =>
    ok([{ id: "OBJ-1", displayName: "a" }, { id: "obj-2" }])
  );
  try {
    const { context, writes } = fakeContext({});
    const res = await run(model, "list", { displayName: "pre" }, context);
    assertEquals(az.commands, ["az"]);
    assertEquals(az.calls[0], [
      "ad",
      "app",
      "list",
      "--display-name",
      "pre",
      "--all",
      "--output",
      "json",
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["application", "obj-1"],
      ["application", "obj-2"],
      ["listRun", "list"],
    ]);
    assertEquals(writes[2].data.truncated, false);
    assertEquals(res.dataHandles?.length, 3);
  } finally {
    az.restore();
  }
});

Deno.test("list passes --filter and pages with --all by default; all false skips it", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext({});
    await run(model, "list", { filter: "x eq 1" }, context);
    await run(model, "list", {}, context);
    await run(model, "list", { all: false }, context);
    assertEquals(az.calls[0].slice(0, 6), [
      "ad",
      "app",
      "list",
      "--filter",
      "x eq 1",
      "--all",
    ]);
    assertEquals(az.calls[1].slice(0, 4), ["ad", "app", "list", "--all"]);
    assertEquals(az.calls[2].slice(0, 4), ["ad", "app", "list", "--output"]);
  } finally {
    az.restore();
  }
});

Deno.test("list with all false flags truncated when az returns its 100-app cap", async () => {
  const apps = Array.from({ length: 100 }, (_, i) => ({ id: `app-${i}` }));
  const az = fakeAz(() => ok(apps));
  try {
    const { context, writes, logs } = fakeContext({});
    await run(model, "list", { all: false }, context);
    const runRec = writes.find((w) => w.spec === "listRun");
    assertEquals(runRec?.data.truncated, true);
    assertEquals(runRec?.data.count, 100);
    assertEquals(
      logs.some((l) => l.level === "info" && l.message.startsWith("WARNING:")),
      true,
    );
  } finally {
    az.restore();
  }
});

Deno.test("list with --all over 100 apps writes every app and is not truncated", async () => {
  const apps = Array.from({ length: 150 }, (_, i) => ({ id: `app-${i}` }));
  const az = fakeAz(() => ok(apps));
  try {
    const { context, writes } = fakeContext({});
    await run(model, "list", {}, context);
    assertEquals(writes.filter((w) => w.spec === "application").length, 150);
    assertEquals(
      writes.find((w) => w.spec === "listRun")?.data.truncated,
      false,
    );
  } finally {
    az.restore();
  }
});

Deno.test("list surfaces a non-zero az exit", async () => {
  const az = fakeAz(() => fail("ERROR: Insufficient privileges"));
  try {
    const { context, writes } = fakeContext({});
    await assertRejects(
      () => run(model, "list", {}, context),
      Error,
      "Insufficient privileges",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

for (const method of ["get", "sync"]) {
  Deno.test(`${method} shows the app by id and writes it`, async () => {
    const az = fakeAz(routes([
      ["ad app show --id app-1", ok({ id: "Obj/1", appId: "app-1" })],
    ]));
    try {
      const { context, writes } = fakeContext({});
      await run(model, method, { id: "app-1" }, context);
      assertEquals(writes, [{
        spec: "application",
        name: "obj-1",
        data: { id: "Obj/1", appId: "app-1" },
      }]);
      assertEquals(az.calls[0].includes("--subscription"), false);
    } finally {
      az.restore();
    }
  });

  Deno.test(`${method} rejects a missing id and on az failure`, async () => {
    const az = fakeAz(() => fail("ERROR: Resource 'x' does not exist"));
    try {
      const { context, writes } = fakeContext({});
      await assertRejects(() => run(model, method, {}, context));
      assertEquals(az.calls.length, 0);
      const err = await assertRejects(
        () => run(model, method, { id: "x" }, context),
        Error,
      );
      assertStringIncludes(err.message, "az ad app failed");
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });
}

Deno.test("listCredentials adds --cert and writes credential metadata", async () => {
  const az = fakeAz(() =>
    ok([{ keyId: "K1", endDateTime: "2027-01-01T00:00:00Z" }])
  );
  try {
    const { context, writes } = fakeContext({});
    await run(model, "listCredentials", { id: "app-1", cert: true }, context);
    assertEquals(az.calls[0].slice(0, 7), [
      "ad",
      "app",
      "credential",
      "list",
      "--id",
      "app-1",
      "--cert",
    ]);
    assertEquals(writes[0].spec, "credential");
    assertEquals(writes[0].name, "k1");
    assertEquals(writes[0].data.endDateTime, "2027-01-01T00:00:00Z");
  } finally {
    az.restore();
  }
});

Deno.test("listCredentials fails when az fails", async () => {
  const az = fakeAz(() => fail("ERROR: not found"));
  try {
    const { context } = fakeContext({});
    await assertRejects(
      () => run(model, "listCredentials", { id: "nope" }, context),
      Error,
      "not found",
    );
    assertEquals(az.calls[0].includes("--cert"), false);
  } finally {
    az.restore();
  }
});

Deno.test("listOwners writes each owner", async () => {
  const az = fakeAz(routes([
    [
      "ad app owner list --id app-1",
      ok([{ id: "U1", displayName: "Alice Example" }]),
    ],
  ]));
  try {
    const { context, writes } = fakeContext({});
    await run(model, "listOwners", { id: "app-1" }, context);
    assertEquals(writes, [{
      spec: "owner",
      name: "app-1--u1",
      data: { id: "U1", displayName: "Alice Example" },
    }]);
  } finally {
    az.restore();
  }
});

Deno.test("listOwners fails when az fails", async () => {
  const az = fakeAz(() => fail("ERROR: forbidden"));
  try {
    const { context, writes } = fakeContext({});
    await assertRejects(
      () => run(model, "listOwners", { id: "app-1" }, context),
      Error,
      "forbidden",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});
