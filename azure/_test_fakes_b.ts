/**
 * Test fakes for the azure model unit tests (set B). Replaces `Deno.Command`
 * and `globalThis.fetch` for the duration of one test so no real `az` process
 * is spawned and no network request leaves the machine, and provides a
 * minimal method context that records written resources and log lines.
 *
 * Test-only: imported solely from `*_test.ts` files. All fixture values are
 * placeholders (example.com, 192.0.2.0/24, zeroed GUIDs).
 */

import { httpRetryPolicy } from "./_helpers.ts";
import { resetAuthCache } from "./_auth.ts";

// Tests never sleep between HTTP retries.
httpRetryPolicy.baseDelayMs = 0;

/** A placeholder subscription id used by every set-B test. */
export const SUB = "00000000-0000-0000-0000-000000000000";

/** One reply from the fake `az` binary. Non-string `stdout` is JSON-encoded. */
export interface AzReply {
  code?: number;
  stdout?: unknown;
  stderr?: string;
}

/** Decides the fake `az` reply for one argument vector. */
export type AzHandler = (args: string[], index: number) => AzReply;

/** Recorded `az` invocations plus a restore function. */
export interface AzFake {
  /** Full argument vectors passed to the spawned binary, in call order. */
  calls: string[][];
  /** Every binary name spawned (should only ever be "az"). */
  commands: string[];
  restore: () => void;
}

/** Successful `az` reply carrying a JSON body (or raw text). */
export function ok(stdout?: unknown): AzReply {
  return { code: 0, stdout };
}

/** Failed `az` reply with the given stderr text. */
export function fail(stderr = "ERROR: boom", code = 1): AzReply {
  return { code, stderr };
}

/**
 * Route `az` invocations by substring of the space-joined argv, or by RegExp.
 * The first match wins; an unmatched invocation fails loudly so a test never
 * passes on a command it did not expect.
 */
export function routes(
  table: Array<[string | RegExp, AzReply | ((args: string[]) => AzReply)]>,
): AzHandler {
  return (args) => {
    const joined = args.join(" ");
    for (const [match, reply] of table) {
      const hit = typeof match === "string"
        ? joined.includes(match)
        : match.test(joined);
      if (hit) return typeof reply === "function" ? reply(args) : reply;
    }
    return fail(`fake az: no route for: ${joined}`);
  };
}

/** Replace `Deno.Command` with a fake `az`. Always call `restore()`. */
export function fakeAz(handler: AzHandler): AzFake {
  // Tokens and the detected cloud are cached per process; start clean.
  resetAuthCache();
  const calls: string[][] = [];
  const commands: string[] = [];
  const original = Object.getOwnPropertyDescriptor(Deno, "Command");
  const enc = new TextEncoder();

  class FakeCommand {
    #args: string[];
    constructor(cmd: string, opts?: { args?: string[] }) {
      commands.push(cmd);
      this.#args = [...(opts?.args ?? [])];
    }
    output(): Promise<{
      code: number;
      success: boolean;
      stdout: Uint8Array;
      stderr: Uint8Array;
    }> {
      const index = calls.length;
      calls.push(this.#args);
      const r = handler(this.#args, index);
      const code = r.code ?? 0;
      const out = r.stdout === undefined
        ? ""
        : typeof r.stdout === "string"
        ? r.stdout
        : JSON.stringify(r.stdout);
      return Promise.resolve({
        code,
        success: code === 0,
        stdout: enc.encode(out),
        stderr: enc.encode(r.stderr ?? ""),
      });
    }
  }

  Object.defineProperty(Deno, "Command", {
    value: FakeCommand,
    configurable: true,
    writable: true,
  });
  return {
    calls,
    commands,
    restore: () => {
      if (original) Object.defineProperty(Deno, "Command", original);
    },
  };
}

/** One captured fetch request. */
export interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

/** Recorded fetch calls plus a restore function. */
export interface FetchFake {
  calls: FetchCall[];
  restore: () => void;
}

/** Replace `globalThis.fetch`. Always call `restore()`. */
export function fakeFetch(
  handler: (call: FetchCall, index: number) => Response | Promise<Response>,
): FetchFake {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const body = typeof init?.body === "string" ? init.body : undefined;
    const call = { url, method: init?.method ?? "GET", headers, body };
    const index = calls.length;
    calls.push(call);
    return await handler(call, index);
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

/** JSON Response helper. */
export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A resource written through the fake context. */
export interface Written {
  spec: string;
  name: string;
  data: Record<string, unknown>;
}

/** A log line captured by the fake context. */
export interface LogLine {
  level: string;
  message: string;
  props: unknown;
}

/** Minimal method context recording writes and logs. */
export function fakeContext(globalArgs: Record<string, unknown> = {
  subscriptionId: SUB,
}): {
  context: Record<string, unknown>;
  writes: Written[];
  logs: LogLine[];
} {
  const writes: Written[] = [];
  const logs: LogLine[] = [];
  const log = (level: string) => (message: string, props?: unknown) => {
    logs.push({ level, message, props });
  };
  const context = {
    globalArgs,
    logger: {
      trace: log("trace"),
      debug: log("debug"),
      info: log("info"),
      warn: log("warning"),
      warning: log("warning"),
      error: log("error"),
      fatal: log("fatal"),
    },
    methodName: "test",
    definition: { id: "test-id", name: "test", version: "1", tags: {} },
    signal: new AbortController().signal,
    repoDir: "/tmp/swamp-test",
    writeResource: (
      spec: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      writes.push({ spec, name, data });
      return Promise.resolve({ name, specName: spec });
    },
    readResource: () => Promise.resolve(null),
  };
  return { context, writes, logs };
}

/**
 * Wrap `context.writeResource` so every write is validated against the
 * model's declared resource spec schema, as swamp does at runtime. A write to
 * an undeclared spec, or data the spec schema rejects, fails the test instead
 * of passing silently. The parsed (schema-shaped) data is what gets recorded.
 */
export function validatingContext(
  model: unknown,
  context: Record<string, unknown>,
): Record<string, unknown> {
  const resources = (model as {
    resources?: Record<
      string,
      { schema?: { safeParse: (v: unknown) => SafeParse } }
    >;
  }).resources ?? {};
  const inner = context.writeResource as (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
  if (typeof inner !== "function") return context;
  return {
    ...context,
    writeResource: (
      spec: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      const declared = resources[spec];
      if (!declared?.schema) {
        throw new Error(`write to undeclared resource spec "${spec}"`);
      }
      const r = declared.schema.safeParse(data);
      if (!r.success) {
        throw new Error(
          `write to spec "${spec}" (${name}) fails its schema: ${
            JSON.stringify(r.error?.issues ?? r.error)
          }`,
        );
      }
      return inner(spec, name, r.data as Record<string, unknown>);
    },
  };
}

interface SafeParse {
  success: boolean;
  data?: unknown;
  error?: { issues?: unknown };
}

interface RunnableModel {
  methods: Record<
    string,
    {
      arguments: { parse: (v: unknown) => unknown };
      execute: unknown;
    }
  >;
  checks?: Record<
    string,
    { appliesTo?: string[]; labels?: string[]; execute: unknown }
  >;
}

/** Result shape of a method run. */
export type RunResult =
  & { dataHandles?: Array<{ name: string }> }
  & Record<string, unknown>;

/**
 * Run a model method the way swamp does: parse the arguments through the
 * method's zod schema (so defaults such as `dryRun: true` apply), then call
 * `execute` with the given context. Validation errors surface as rejections.
 */
export async function run(
  model: unknown,
  method: string,
  args: Record<string, unknown>,
  context: Record<string, unknown>,
): Promise<RunResult> {
  const m = (model as RunnableModel).methods[method];
  if (!m) throw new Error(`no such method: ${method}`);
  const parsed = m.arguments.parse(args);
  const exec = m.execute as (a: unknown, c: unknown) => Promise<unknown>;
  return (await exec(parsed, validatingContext(model, context))) as RunResult;
}

/** Run a pre-flight check of a model by name. */
export async function runCheck(
  model: unknown,
  check: string,
  context: Record<string, unknown>,
): Promise<{ pass: boolean; errors?: string[] }> {
  const c = (model as RunnableModel).checks?.[check];
  if (!c) throw new Error(`no such check: ${check}`);
  const exec = c.execute as (ctx: unknown) => Promise<unknown>;
  return (await exec(context)) as { pass: boolean; errors?: string[] };
}

/** A model's method names, sorted (for coverage assertions). */
export function methodNames(model: unknown): string[] {
  return Object.keys((model as RunnableModel).methods).sort();
}

/** Value following a flag in an argument vector, or undefined. */
export function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
