/**
 * Shared assertions for the dry-run-by-default gate on state-changing azure
 * methods. One call to {@link assertGate} proves, for one method and one
 * argument set, that:
 *
 * 1. the default (no flags) run sends no mutating `az` argv and no non-GET
 *    HTTP request, and writes a `plannedChange` record (dryRun: true) whose
 *    calls describe what a live run would send;
 * 2. for a destructive method, `dryRun: false` without `confirm: true` is
 *    refused before ANY az or HTTP call;
 * 3. the live run (`dryRun: false`, plus `confirm: true` when destructive)
 *    sends every call the plan recorded (redacted values match anything).
 *
 * Test-only: imported solely from `*_test.ts` files. Uses the set-B fakes, so
 * no process is spawned and no request leaves the machine.
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import {
  type AzReply,
  fakeAz,
  fakeContext,
  fakeFetch,
  type FetchCall,
  json,
  ok,
  run,
  SUB,
} from "./_test_fakes_b.ts";

/** A planned call as written to the plannedChange record. */
interface Planned {
  kind: "az" | "http";
  args?: string[];
  method?: string;
  url?: string;
  body?: unknown;
}

/** Options for {@link assertGate}. */
export interface GateCase {
  model: unknown;
  method: string;
  /** Method arguments WITHOUT dryRun/confirm. */
  args: Record<string, unknown>;
  /** True for deletes: the live run also needs confirm: true. */
  destructive?: boolean;
  /** Fake az reply per argv; defaults to `ok({})`. */
  az?: (args: string[]) => AzReply;
  /** Fake HTTP reply per request; defaults to `json({})`. */
  fetch?: (call: FetchCall) => Response | Promise<Response>;
  /** Global arguments; defaults to `{ subscriptionId: SUB }`. */
  globalArgs?: Record<string, unknown>;
  /**
   * Set when the method must READ current state before it knows the call is
   * destructive (e.g. whether a blob or setting already exists). The refusal
   * then allows those reads but still forbids every planned mutating call.
   */
  refusalReads?: boolean;
  /** Minimum number of planned calls expected (default 1). */
  minCalls?: number;
}

/** True when a live argv matches a planned argv (`<redacted>` = wildcard). */
export function argvMatches(planned: string[], live: string[]): boolean {
  return planned.length === live.length &&
    planned.every((p, i) => p === "<redacted>" || p === live[i]);
}

/** Run the three gate assertions for one method; returns the plan record. */
export async function assertGate(
  c: GateCase,
): Promise<Record<string, unknown>> {
  const azReply = c.az ?? (() => ok({}));
  const fetchReply = c.fetch ?? (() => json({}));
  const globalArgs = c.globalArgs ?? { subscriptionId: SUB };

  // 1. Default run: plan only.
  let plan: Record<string, unknown>;
  {
    const az = fakeAz((a) => azReply(a));
    const http = fakeFetch((call) => fetchReply(call));
    try {
      const { context, writes } = fakeContext(globalArgs);
      await run(c.model, c.method, { ...c.args }, context);
      const planned = writes.filter((w) => w.spec === "plannedChange");
      assertEquals(
        planned.length,
        1,
        `${c.method}: default run must write exactly one plannedChange`,
      );
      plan = planned[0].data;
      assertEquals(plan.dryRun, true);
      assertEquals(plan.destructive, c.destructive ?? false);
      const calls = plan.calls as Planned[];
      assert(
        calls.length >= (c.minCalls ?? 1),
        `${c.method}: plan records ${calls.length} call(s)`,
      );
      for (const p of calls) {
        if (p.kind === "az") {
          assert(
            !az.calls.some((live) => argvMatches(p.args ?? [], live)),
            `${c.method}: dry run spawned the planned mutating call az ${
              (p.args ?? []).join(" ")
            }`,
          );
        }
      }
      const writesOverHttp = http.calls.filter((h) => h.method !== "GET");
      assertEquals(
        writesOverHttp.map((h) => `${h.method} ${h.url}`),
        [],
        `${c.method}: dry run sent a non-GET request`,
      );
    } finally {
      http.restore();
      az.restore();
    }
  }

  // 2. Destructive: live without confirm is refused before any call.
  if (c.destructive) {
    const az = fakeAz((a) => azReply(a));
    const http = fakeFetch((call) => fetchReply(call));
    try {
      const { context, writes } = fakeContext(globalArgs);
      await assertRejects(
        () => run(c.model, c.method, { ...c.args, dryRun: false }, context),
        Error,
        "confirm",
      );
      if (c.refusalReads) {
        for (const p of plan.calls as Planned[]) {
          assert(
            !az.calls.some((live) => argvMatches(p.args ?? [], live)),
            `${c.method}: refused run spawned a planned mutating call`,
          );
        }
      } else {
        assertEquals(az.calls.length, 0, `${c.method}: refused run spawned az`);
      }
      assertEquals(http.calls.length, 0, `${c.method}: refused run sent HTTP`);
      assertEquals(writes.length, 0);
    } finally {
      http.restore();
      az.restore();
    }
  }

  // 3. Live run sends what the plan said it would.
  {
    const az = fakeAz((a) => azReply(a));
    const http = fakeFetch((call) => fetchReply(call));
    try {
      const { context } = fakeContext(globalArgs);
      const liveArgs = c.destructive
        ? { ...c.args, dryRun: false, confirm: true }
        : { ...c.args, dryRun: false };
      await run(c.model, c.method, liveArgs, context);
      for (const p of plan.calls as Planned[]) {
        if (p.kind === "az") {
          assert(
            az.calls.some((live) => argvMatches(p.args ?? [], live)),
            `${c.method}: live run did not send planned az ${
              (p.args ?? []).join(" ")
            }; sent: ${az.calls.map((x) => x.join(" ")).join(" | ")}`,
          );
        } else {
          assert(
            http.calls.some((h) => h.method === p.method && h.url === p.url),
            `${c.method}: live run did not send planned ${p.method} ${p.url}`,
          );
        }
      }
    } finally {
      http.restore();
      az.restore();
    }
  }
  return plan;
}
