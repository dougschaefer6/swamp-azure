/**
 * addFilterCollection seeds a new collection with one rule (the CLI cannot
 * create an empty one) and then removes it. These tests pin the safety
 * properties: the seed rule is inert, and a failed removal rolls back the
 * whole collection instead of leaving a live rule in the policy.
 */
import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./firewall.ts";
import {
  fail,
  fakeAz,
  fakeContext,
  flag,
  ok,
  routes,
  run,
} from "./_test_fakes_b.ts";

/** Run a gated method live (dryRun false, confirm true): the pre-gate path. */
function runLive(
  m: unknown,
  method: string,
  args: Record<string, unknown>,
  context: Record<string, unknown>,
) {
  return run(m, method, { ...args, dryRun: false, confirm: true }, context);
}

const ARGS = {
  rcgName: "rcg1",
  policyName: "pol1",
  resourceGroup: "rg-acme",
  collectionName: "allow-web",
  collectionPriority: 400,
  actionType: "Allow",
};

Deno.test("addFilterCollection seeds an inert rule that matches only documentation addresses", async () => {
  const az = fakeAz(routes([
    ["add-filter-collection", ok({})],
    ["collection rule remove", ok({})],
    ["rule-collection-group show", ok({ name: "rcg1" })],
  ]));
  try {
    const { context, writes } = fakeContext();
    await runLive(model, "addFilterCollection", ARGS, context);
    const seed = az.calls[0];
    assertEquals(flag(seed, "--action"), "Allow");
    assertEquals(flag(seed, "--source-addresses"), "192.0.2.1");
    assertEquals(flag(seed, "--dest-addr"), "198.51.100.1");
    assertEquals(seed.includes("*"), false);
    assertEquals(flag(seed, "--ip-protocols"), "UDP");
    assertEquals(flag(seed, "--rule-name"), "placeholder");
    assertEquals(az.calls[1].slice(5, 8), ["rule", "remove", "--rcg-name"]);
    assertEquals(flag(az.calls[1], "--name"), "placeholder");
    assertEquals(writes[0].name, "rg-acme--policy--pol1--rcg--rcg1");
  } finally {
    az.restore();
  }
});

Deno.test("addFilterCollection rolls the collection back when the seed removal fails", async () => {
  const az = fakeAz(routes([
    ["add-filter-collection", ok({})],
    ["collection rule remove", fail("ERROR: remove failed")],
    ["collection remove", ok()],
  ]));
  try {
    const { context, writes } = fakeContext();
    const err = await assertRejects(
      () => runLive(model, "addFilterCollection", ARGS, context),
      Error,
      "remove failed",
    );
    assertStringIncludes(err.message, "rolled back");
    assertEquals(az.calls.length, 3);
    const rollback = az.calls[2];
    assertEquals(rollback.slice(4, 6), ["collection", "remove"]);
    assertEquals(flag(rollback, "--name"), "allow-web");
    assertEquals(flag(rollback, "--rcg-name"), "rcg1");
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("addFilterCollection reports when the rollback also fails", async () => {
  const az = fakeAz(routes([
    ["add-filter-collection", ok({})],
    ["collection rule remove", fail("ERROR: remove failed")],
    ["collection remove", fail("ERROR: rollback denied")],
  ]));
  try {
    const { context, writes } = fakeContext();
    const err = await assertRejects(
      () => runLive(model, "addFilterCollection", ARGS, context),
      Error,
      "rollback also failed",
    );
    assertStringIncludes(err.message, "rollback denied");
    assertStringIncludes(err.message, "inert seed rule");
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("addFilterCollection sends nothing when the seed create fails", async () => {
  const az = fakeAz(routes([
    ["add-filter-collection", fail("ERROR: policy locked")],
  ]));
  try {
    const { context } = fakeContext();
    await assertRejects(
      () => runLive(model, "addFilterCollection", ARGS, context),
      Error,
      "policy locked",
    );
    assertEquals(az.calls.length, 1);
  } finally {
    az.restore();
  }
});
