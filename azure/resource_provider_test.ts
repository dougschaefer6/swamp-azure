import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model } from "./resource_provider.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  methodNames,
  ok,
  routes,
  run,
  SUB,
} from "./_test_fakes_b.ts";
import { assertGate } from "./_test_gates.ts";

const SUFFIX = ["--output", "json", "--subscription", SUB];

/** Make setTimeout fire immediately so the register poll loop does not sleep. */
function instantTimers(): () => void {
  const original = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void) => {
    queueMicrotask(fn);
    return 0;
  }) as unknown as typeof setTimeout;
  return () => (globalThis.setTimeout = original);
}

Deno.test("resource_provider exposes the expected methods", () => {
  assertEquals(methodNames(model), ["get", "list", "register"]);
});

Deno.test("list writes every provider, or only registered ones when asked", async () => {
  const az = fakeAz(() =>
    ok([
      { namespace: "Microsoft.Compute", registrationState: "Registered" },
      {
        namespace: "Microsoft.RecoveryServices",
        registrationState: "NotRegistered",
      },
    ])
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "list", {}, context);
    assertEquals(az.calls[0], ["provider", "list", ...SUFFIX]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [
      ["provider", "microsoft.compute"],
      ["provider", "microsoft.recoveryservices"],
    ]);
    const second = fakeContext();
    await run(model, "list", { registeredOnly: true }, second.context);
    assertEquals(second.writes.map((w) => w.name), ["microsoft.compute"]);
  } finally {
    az.restore();
  }
});

Deno.test("list surfaces an az failure", async () => {
  const az = fakeAz(() => fail("ERROR: AuthorizationFailed"));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => run(model, "list", {}, context),
      Error,
      "AuthorizationFailed",
    );
  } finally {
    az.restore();
  }
});

Deno.test("get shows one namespace and writes it", async () => {
  const az = fakeAz(() =>
    ok({ namespace: "Microsoft.Network", registrationState: "Registered" })
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "get", { namespace: "Microsoft.Network" }, context);
    assertEquals(az.calls[0], [
      "provider",
      "show",
      "--namespace",
      "Microsoft.Network",
      ...SUFFIX,
    ]);
    assertEquals([writes[0].spec, writes[0].name], [
      "provider",
      "microsoft.network",
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("get requires a namespace and surfaces az failures", async () => {
  const az = fakeAz(() => fail("ERROR: InvalidResourceNamespace"));
  try {
    const { context } = fakeContext();
    await assertRejects(() => run(model, "get", {}, context));
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () => run(model, "get", { namespace: "Bogus.Ns" }, context),
      Error,
      "InvalidResourceNamespace",
    );
  } finally {
    az.restore();
  }
});

Deno.test("register is a no-op for an already-registered namespace", async () => {
  const az = fakeAz(() =>
    ok({ namespace: "Microsoft.Compute", registrationState: "Registered" })
  );
  try {
    const { context, writes } = fakeContext();
    await run(model, "register", {
      namespace: "Microsoft.Compute",
      dryRun: false,
    }, context);
    assertEquals(az.calls.length, 1);
    assertEquals(az.calls[0].slice(0, 2), ["provider", "show"]);
    assertEquals(writes[0].data.registrationState, "Registered");
  } finally {
    az.restore();
  }
});

Deno.test("register registers without --wait and polls until Registered", async () => {
  let shows = 0;
  const az = fakeAz(routes([
    ["provider register", ok({})],
    ["provider show", () => {
      shows++;
      const state = shows === 1
        ? "NotRegistered"
        : shows === 2
        ? "Registering"
        : "Registered";
      return ok({
        namespace: "Microsoft.RecoveryServices",
        registrationState: state,
      });
    }],
  ]));
  const restoreTimers = instantTimers();
  try {
    const { context, writes } = fakeContext();
    await run(
      model,
      "register",
      { namespace: "Microsoft.RecoveryServices", dryRun: false },
      context,
    );
    assertEquals(az.calls[1], [
      "provider",
      "register",
      "--namespace",
      "Microsoft.RecoveryServices",
      ...SUFFIX,
    ]);
    assertEquals(az.calls[1].includes("--wait"), false);
    assertEquals(shows, 3);
    assertEquals([writes[0].spec, writes[0].name], [
      "provider",
      "microsoft.recoveryservices",
    ]);
    assertEquals(writes[0].data.registrationState, "Registered");
  } finally {
    restoreTimers();
    az.restore();
  }
});

Deno.test("register throws when the namespace never reaches Registered", async () => {
  const az = fakeAz(routes([
    ["provider register", ok({})],
    [
      "provider show",
      ok({ namespace: "Microsoft.Foo", registrationState: "Registering" }),
    ],
  ]));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(model, "register", {
          namespace: "Microsoft.Foo",
          timeoutSeconds: 0,
          dryRun: false,
        }, context),
      Error,
      "did not reach Registered within 0s (state: Registering)",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("register surfaces a failing register call", async () => {
  const az = fakeAz(routes([
    ["provider register", fail("ERROR: AuthorizationFailed")],
    [
      "provider show",
      ok({ namespace: "Microsoft.Foo", registrationState: "NotRegistered" }),
    ],
  ]));
  try {
    const { context, writes } = fakeContext();
    await assertRejects(
      () =>
        run(
          model,
          "register",
          { namespace: "Microsoft.Foo", dryRun: false },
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

Deno.test("gate: register reads state, plans the registration, sends it only with dryRun false", async () => {
  const restoreTimers = instantTimers();
  let registered = false;
  try {
    const plan = await assertGate({
      model,
      method: "register",
      args: { namespace: "Microsoft.Compute" },
      az: (a) => {
        if (a.includes("register")) {
          registered = true;
          return ok({});
        }
        return ok({
          namespace: "Microsoft.Compute",
          registrationState: registered ? "Registered" : "NotRegistered",
        });
      },
    });
    assertEquals(
      (plan.current as Record<string, unknown>).registrationState,
      "NotRegistered",
    );
    assertEquals(registered, true);
  } finally {
    restoreTimers();
  }
});

Deno.test("register stops waiting promptly when the run is cancelled", async () => {
  const az = fakeAz(routes([
    ["provider register", ok({})],
    [
      "provider show",
      ok({ namespace: "Microsoft.Foo", registrationState: "Registering" }),
    ],
  ]));
  const ctl = new AbortController();
  try {
    const { context, writes } = fakeContext();
    const started = Date.now();
    const p = run(model, "register", {
      namespace: "Microsoft.Foo",
      timeoutSeconds: 600,
      dryRun: false,
    }, { ...context, signal: ctl.signal });
    setTimeout(() => ctl.abort(), 20);
    await assertRejects(() => p, Error, "cancelled");
    assertEquals(Date.now() - started < 5000, true, "did not sleep 10s");
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});
