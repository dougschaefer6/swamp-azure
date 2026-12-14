/**
 * Unit tests for the shared read-before-write create (`convergeCreate`) and
 * its helpers: absent creates, same sends nothing, differs applies only a
 * targeted update behind confirm or refuses, and a failed read writes nothing.
 *
 * Test-only. No az process or network.
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.13";
import {
  convergeCreate,
  declaredTags,
  firstNonUpdatable,
  tagSetArgs,
} from "./_converge_create.ts";
import { azCall } from "./_helpers.ts";

interface Rec {
  spec: string;
  name: string;
  data: unknown;
}

function ctx() {
  const writes: Rec[] = [];
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);
  return {
    writes,
    logs,
    context: {
      logger: { info: log, debug: log, warn: log, warning: log, error: log },
      writeResource: (spec: string, name: string, data: unknown) => {
        writes.push({ spec, name, data });
        return Promise.resolve({ name });
      },
      signal: new AbortController().signal,
    },
  };
}

const LIVE = {
  id:
    "/subscriptions/0/resourceGroups/rg/providers/Microsoft.Network/routeTables/rt1",
  name: "rt1",
  type: "Microsoft.Network/routeTables",
  location: "westeurope",
  etag: 'W/"1"',
  provisioningState: "Succeeded",
  routes: [{ name: "r1", addressPrefix: "0.0.0.0/0" }],
  tags: { env: "test", owner: "other" },
};

function run(
  args: { dryRun: boolean; confirm?: boolean },
  opts: {
    read: () => Promise<unknown>;
    desired: Record<string, unknown>;
    withUpdate?: boolean;
  },
) {
  const c = ctx();
  const sent: string[][] = [];
  const createArgv = ["network", "route-table", "create", "--name", "rt1"];
  const p = convergeCreate<Record<string, unknown>>(c.context, args, {
    method: "create",
    target: "rg/rt1",
    what: "Route table rg/rt1",
    read: opts.read as () => Promise<Record<string, unknown>>,
    desired: opts.desired,
    calls: [azCall(createArgv)],
    write: () => {
      sent.push(createArgv);
      return Promise.resolve(LIVE);
    },
    applyDiff: opts.withUpdate === false ? undefined : (diff) => {
      const bad = firstNonUpdatable(diff, ["tags."]);
      if (bad) return { refuse: `${bad} cannot change in place` };
      const argv = [
        "network",
        "route-table",
        "update",
        "--name",
        "rt1",
        ...tagSetArgs(diff),
      ];
      return {
        calls: [azCall(argv)],
        write: () => {
          sent.push(argv);
          return Promise.resolve(LIVE);
        },
      };
    },
    childConfig: "its routes",
    persist: (r) => c.context.writeResource("routeTable", "rg--rt1", r),
  });
  return { p, c, sent };
}

Deno.test("convergeCreate creates when the read is not found", async () => {
  const { p, sent } = run({ dryRun: false }, {
    read: () => Promise.reject(new Error("ERROR: (ResourceNotFound) x")),
    desired: { location: "westeurope" },
  });
  assertEquals((await p).outcome, "created");
  assertEquals(sent[0][2], "create");
});

Deno.test("convergeCreate sends nothing when declared fields match realistic output", async () => {
  const { p, sent, c } = run({ dryRun: false }, {
    read: () => Promise.resolve(LIVE),
    desired: { location: "WestEurope", tags: declaredTags({ env: "test" }) },
  });
  assertEquals((await p).outcome, "unchanged");
  assertEquals(sent, []);
  assertEquals(c.writes[0].spec, "routeTable");
});

Deno.test("convergeCreate applies a tag-only diff as an update, never the create, and needs confirm", async () => {
  const desired = { tags: declaredTags({ env: "prod" }) };
  const refused = run({ dryRun: false }, {
    read: () => Promise.resolve(LIVE),
    desired,
  });
  await assertRejects(() => refused.p, Error, "needs confirm: true");
  assertEquals(refused.sent, []);

  const plan = run({ dryRun: true }, {
    read: () => Promise.resolve(LIVE),
    desired,
  });
  assertEquals((await plan.p).outcome, "wouldUpdate");
  const pc = plan.c.writes[0].data as {
    calls: Array<{ args: string[] }>;
    destructive: boolean;
    current: unknown;
  };
  assertEquals(pc.destructive, true);
  assertEquals(pc.calls[0].args.slice(0, 3), [
    "network",
    "route-table",
    "update",
  ]);
  assert(pc.calls[0].args.includes("tags.env=prod"));
  assert(pc.current, "the plan records the current state");

  const live = run({ dryRun: false, confirm: true }, {
    read: () => Promise.resolve(LIVE),
    desired,
  });
  assertEquals((await live.p).outcome, "updated");
  assertEquals(live.sent.length, 1);
  assertEquals(live.sent[0][2], "update");
});

Deno.test("convergeCreate refuses a diff with no in-place update path", async () => {
  const desired = { location: "eastus" };
  const plan = run({ dryRun: true }, {
    read: () => Promise.resolve(LIVE),
    desired,
  });
  assertEquals((await plan.p).outcome, "refused");
  const pc = plan.c.writes[0].data as { calls: unknown[]; note: string };
  assertEquals(pc.calls, []);
  assertStringIncludes(pc.note, "Refused:");
  assertStringIncludes(pc.note, "its routes");

  const live = run({ dryRun: false, confirm: true }, {
    read: () => Promise.resolve(LIVE),
    desired,
  });
  await assertRejects(() => live.p, Error, "Nothing was sent");
  assertEquals(live.sent, []);

  const noUpdate = run({ dryRun: false, confirm: true }, {
    read: () => Promise.resolve(LIVE),
    desired: { tags: { env: "prod" } },
    withUpdate: false,
  });
  await assertRejects(() => noUpdate.p, Error, "no targeted update path");
  assertEquals(noUpdate.sent, []);
});

Deno.test("convergeCreate fails closed when the read fails for another reason", async () => {
  const { p, sent, c } = run({ dryRun: false, confirm: true }, {
    read: () => Promise.reject(new Error("ERROR: (AuthorizationFailed) no")),
    desired: { location: "westeurope" },
  });
  await assertRejects(() => p, Error, "AuthorizationFailed");
  assertEquals(sent, []);
  assertEquals(c.writes, []);
});

Deno.test("declaredTags and tagSetArgs only cover declared keys", () => {
  assertEquals(declaredTags(undefined), undefined);
  assertEquals(declaredTags({}), undefined);
  assertEquals(declaredTags(["a=1", "b=x=y"]), { a: "1", b: "x=y" });
  assertEquals(
    tagSetArgs([
      { path: "tags.env", current: "test", desired: "prod" },
      { path: "location", current: "a", desired: "b" },
    ]),
    ["--set", "tags.env=prod", "--force-string"],
  );
  assertEquals(
    firstNonUpdatable([{ path: "tags.x", current: 1, desired: 2 }], ["tags."]),
    undefined,
  );
  assertEquals(
    firstNonUpdatable([{ path: "sku", current: 1, desired: 2 }], ["tags."]),
    "sku",
  );
});

Deno.test("tagSetArgs refuses a dotted tag key and emits nothing without tag diffs", () => {
  assertThrows(
    () => tagSetArgs([{ path: "tags.a.b", current: "1", desired: "2" }]),
    Error,
    "contains a dot",
  );
  assertEquals(
    tagSetArgs([{ path: "sku", current: "a", desired: "b" }]),
    [],
  );
});
