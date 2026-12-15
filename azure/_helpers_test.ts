/**
 * Unit tests for the shared azure helpers: az() cancellation and timeout,
 * HTTP retry policy, non-JSON body handling, error classifiers, and the
 * redaction applied to planned calls and persisted records.
 *
 * Test-only. No real az process or network request: Deno.Command and fetch
 * are replaced by the set-B fakes.
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import {
  abortableSleep,
  armRequest,
  assertNoAzFileExpansion,
  az,
  azCall,
  azFileExpansionHazard,
  diffDesired,
  graphRequest,
  httpCall,
  isAzAlreadyExists,
  isAzNotFound,
  logWarning,
  PlannedChangeSchema,
  pollUntilReady,
  readBeforeWrite,
  redactSecrets,
  requireConfirmToReplace,
  scrubSas,
  stripQuery,
  writePlannedChange,
} from "./_helpers.ts";
import { fakeAz, fakeFetch, json, ok, routes } from "./_test_fakes_b.ts";

const TOKEN = routes([["get-access-token", ok({ accessToken: "t0k" })]]);

Deno.test("az passes the cancellation signal to the subprocess and refuses an aborted call", async () => {
  const seen: unknown[] = [];
  const orig = Object.getOwnPropertyDescriptor(Deno, "Command")!;
  class Cmd {
    constructor(_c: string, o: { signal?: AbortSignal }) {
      seen.push(o.signal);
    }
    output() {
      return Promise.resolve({
        code: 0,
        success: true,
        stdout: new TextEncoder().encode('{"a":1}'),
        stderr: new Uint8Array(),
      });
    }
  }
  Object.defineProperty(Deno, "Command", { value: Cmd, configurable: true });
  try {
    const ctl = new AbortController();
    assertEquals(await az(["group", "list"], "sub", { signal: ctl.signal }), {
      a: 1,
    });
    assert(seen[0] instanceof AbortSignal, "a signal reaches Deno.Command");
    ctl.abort();
    await assertRejects(
      () => az(["group", "list"], "sub", { signal: ctl.signal }),
      Error,
      "not started: was cancelled",
    );
    assertEquals(seen.length, 1, "an aborted call spawns nothing");
  } finally {
    Object.defineProperty(Deno, "Command", orig);
  }
});

Deno.test("az reports a timeout rather than a bare failure", async () => {
  const orig = Object.getOwnPropertyDescriptor(Deno, "Command")!;
  class Cmd {
    #signal: AbortSignal;
    constructor(_c: string, o: { signal: AbortSignal }) {
      this.#signal = o.signal;
    }
    output() {
      return new Promise((_, reject) =>
        this.#signal.addEventListener(
          "abort",
          () => reject(new Error("killed")),
        )
      );
    }
  }
  Object.defineProperty(Deno, "Command", { value: Cmd, configurable: true });
  try {
    await assertRejects(
      () => az(["vm", "list"], undefined, { timeoutMs: 5 }),
      Error,
      "az vm list timed out after 5 ms",
    );
  } finally {
    Object.defineProperty(Deno, "Command", orig);
  }
});

Deno.test("az appends output json and the subscription, and surfaces stderr", async () => {
  const f = fakeAz(routes([
    ["vm show", { code: 1, stderr: "ERROR: (ResourceNotFound) gone" }],
    ["vm list", ok([])],
  ]));
  try {
    assertEquals(await az(["vm", "list"], "s1"), []);
    assertEquals(f.calls[0], [
      "vm",
      "list",
      "--output",
      "json",
      "--subscription",
      "s1",
    ]);
    await assertRejects(
      () => az(["vm", "show"], "s1"),
      Error,
      "az vm show failed: ERROR: (ResourceNotFound) gone",
    );
  } finally {
    f.restore();
  }
});

Deno.test("armRequest retries a GET on 429/5xx but never retries a POST", async () => {
  const a = fakeAz(TOKEN);
  let n = 0;
  const f = fakeFetch((call) => {
    n++;
    if (call.method === "GET" && n < 3) {
      return new Response("busy", {
        status: 429,
        headers: { "retry-after": "0" },
      });
    }
    if (call.method === "POST") return new Response("bad", { status: 503 });
    return json({ ok: true });
  });
  try {
    assertEquals(await armRequest("GET", "https://management.azure.com/x"), {
      ok: true,
    });
    assertEquals(f.calls.length, 3, "GET retried twice then succeeded");
    await assertRejects(
      () => armRequest("POST", "https://management.azure.com/y", {}),
      Error,
      "ARM POST 503",
    );
    assertEquals(f.calls.length, 4, "POST sent once only");
  } finally {
    f.restore();
    a.restore();
  }
});

Deno.test("graphRequest keeps the status of a non-JSON body instead of throwing", async () => {
  const a = fakeAz(TOKEN);
  const f = fakeFetch(() =>
    new Response("<html>Bad Gateway</html>", { status: 502 })
  );
  try {
    const r = await graphRequest("PATCH", "/groups/1", { a: 1 });
    assertEquals(r.status, 502);
    assertEquals(r.data, { nonJsonBody: "<html>Bad Gateway</html>" });
    assertEquals(f.calls.length, 1, "PATCH is not retried");
    assertEquals(f.calls[0].headers.authorization, "Bearer t0k");
  } finally {
    f.restore();
    a.restore();
  }
});

Deno.test("isAzNotFound ignores a missing resource group or subscription", () => {
  assert(
    isAzNotFound("ERROR: (ResourceNotFound) The Resource 'x' was not found"),
  );
  assert(
    !isAzNotFound(
      "ERROR: (ResourceGroupNotFound) Resource group 'rg1' could not be found.",
    ),
  );
  assert(
    !isAzNotFound(
      "ERROR: (SubscriptionNotFound) The subscription '0000' could not be found.",
    ),
  );
});

Deno.test("isAzAlreadyExists does not treat an in-progress 409 as already exists", () => {
  assert(isAzAlreadyExists("ERROR: (Conflict) Resource already exists"));
  assert(isAzAlreadyExists("ERROR: (VaultAlreadyExists) x"));
  assert(!isAzAlreadyExists("ERROR: (AnotherOperationInProgress) Conflict"));
  assert(!isAzAlreadyExists("ERROR: (Conflict) The request conflicts"));
});

Deno.test("azCall redacts secret flags, every script line, and SAS signatures", () => {
  const c = azCall([
    "vm",
    "run-command",
    "invoke",
    "--admin-password",
    "P@ss",
    "--shared-key",
    "abc",
    "--account-key",
    "def",
    "--key-name",
    "keep-me",
    "--source-uri",
    "https://acct.blob.core.windows.net/c/b?sv=1&sig=SECRET",
    "--scripts",
    "echo one",
    "echo $TOKEN",
    "--name",
    "vm1",
  ], "s1");
  const args = c.args!;
  const joined = args.join(" ");
  for (const s of ["P@ss", "abc", "def", "echo one", "echo $TOKEN", "SECRET"]) {
    assert(!joined.includes(s), `${s} must be redacted`);
  }
  assertStringIncludes(joined, "--key-name keep-me");
  assertStringIncludes(joined, "--name vm1");
  assertStringIncludes(joined, "sig=<redacted>");
});

Deno.test("httpCall and redactSecrets scrub secret keys and SAS signatures", () => {
  const c = httpCall(
    "PUT",
    "https://acct.blob.core.windows.net/c/b?sig=SECRET&sv=1",
    {
      properties: { sharedKey: "k1", primaryKey: "k2", connectionString: "cs" },
      url: "https://x/y?sig=S2",
      keyName: "keep",
    },
  );
  assertEquals(
    c.url,
    "https://acct.blob.core.windows.net/c/b?sig=<redacted>&sv=1",
  );
  assertEquals(c.body, {
    properties: {
      sharedKey: "<redacted>",
      primaryKey: "<redacted>",
      connectionString: "<redacted>",
    },
    url: "https://x/y?sig=<redacted>",
    keyName: "keep",
  });
  assertEquals(
    redactSecrets({ connections: [{ name: "c1", sharedKey: "abc" }] }),
    { connections: [{ name: "c1", sharedKey: "<redacted>" }] },
  );
});

Deno.test("stripQuery and scrubSas", () => {
  assertEquals(stripQuery("https://h/p?sig=x#f"), "https://h/p");
  assertEquals(stripQuery("https://h/p"), "https://h/p");
  assertEquals(scrubSas("a?sig=abc&b=1"), "a?sig=<redacted>&b=1");
});

Deno.test("logWarning logs at info with a WARNING prefix", () => {
  const lines: Array<[string, unknown]> = [];
  logWarning({ info: (m, p) => lines.push([m, p]) }, "{n} skipped", { n: 2 });
  assertEquals(lines, [["WARNING: {n} skipped", { n: 2 }]]);
});

Deno.test("PlannedChangeSchema is strict about its own fields", () => {
  const parsed = PlannedChangeSchema.parse({
    method: "m",
    target: "t",
    destructive: false,
    dryRun: true,
    calls: [{ kind: "az", args: ["x"], extra: 1 }],
    plannedAt: "2026-01-01T00:00:00Z",
    stray: true,
  });
  assertEquals("stray" in parsed, false);
  assertEquals("extra" in parsed.calls[0], false);
});

Deno.test("azCall keeps redacting a --scripts list through script lines that look like flags", () => {
  const args = azCall([
    "vm",
    "run-command",
    "invoke",
    "--scripts",
    "SELECT 1;",
    "-- note",
    "SECRET_LINE",
    "--SECRET",
    "--name",
    "vm1",
  ]).args!;
  const joined = args.join(" ");
  for (const s of ["SELECT 1;", "-- note", "SECRET_LINE", "--SECRET"]) {
    assert(!joined.includes(s), `${s} must be redacted`);
  }
  assertStringIncludes(joined, "--name vm1");
});

Deno.test("az scrubs redacted argument values and extra secrets from its error", async () => {
  const f = fakeAz(() => ({
    code: 1,
    stderr: "ERROR: unrecognized arguments: SECRET_LINE hunter22 PLAIN_SECRET",
  }));
  try {
    const err = await assertRejects(() =>
      az(
        [
          "vm",
          "run-command",
          "invoke",
          "--scripts",
          "SECRET_LINE",
          "--admin-password",
          "hunter22",
        ],
        "s1",
        {
          secrets: ["PLAIN_SECRET"],
        },
      )
    );
    const msg = String(err);
    for (const s of ["SECRET_LINE", "hunter22", "PLAIN_SECRET"]) {
      assert(!msg.includes(s), `${s} must not appear in the error`);
    }
    assertStringIncludes(msg, "<redacted>");
  } finally {
    f.restore();
  }
});

Deno.test("writePlannedChange redacts secrets in the current state it records", async () => {
  const written: unknown[] = [];
  await writePlannedChange({
    logger: {
      info: () => {},
      debug: () => {},
      warn: () => {},
      warning: () => {},
      error: () => {},
    },
    writeResource: (_s, name, data) => {
      written.push(data);
      return Promise.resolve({ name });
    },
  }, {
    method: "m",
    target: "rg/t",
    calls: [],
    current: { properties: { sharedKey: "abc", name: "keep" } },
  });
  assertEquals(
    (written[0] as { current: unknown }).current,
    { properties: { sharedKey: "<redacted>", name: "keep" } },
  );
});

Deno.test("readBeforeWrite: absent on not-found, same, differs, and fails closed on other read errors", async () => {
  assertEquals(
    await readBeforeWrite(
      () => Promise.reject(new Error("ERROR: (ResourceNotFound) gone")),
      { a: 1 },
    ),
    { state: "absent" },
  );
  assertEquals(
    (await readBeforeWrite(() => Promise.resolve(null), { a: 1 })).state,
    "absent",
  );
  const same = await readBeforeWrite(
    () => Promise.resolve({ access: "Allow", priority: 100, extra: "x" }),
    { access: "allow", priority: 100, description: undefined },
  );
  assertEquals(same.state, "same");
  const differs = await readBeforeWrite(
    () => Promise.resolve({ access: "Deny", priority: 100 }),
    { access: "Allow", priority: 100 },
  );
  assertEquals(differs.state, "differs");
  if (differs.state === "differs") {
    assertEquals(differs.diff, [{
      path: "access",
      current: "Deny",
      desired: "Allow",
    }]);
  }
  await assertRejects(
    () =>
      readBeforeWrite(
        () => Promise.reject(new Error("ERROR: (AuthorizationFailed) no")),
        { a: 1 },
      ),
    Error,
    "AuthorizationFailed",
  );
  await assertRejects(
    () =>
      readBeforeWrite(
        () =>
          Promise.reject(
            new Error(
              "ERROR: (ResourceGroupNotFound) Resource group 'rg' could not be found.",
            ),
          ),
        { a: 1 },
      ),
    Error,
    "ResourceGroupNotFound",
  );
});

Deno.test("diffDesired compares arrays order-insensitively and nested keys only when declared", () => {
  assertEquals(diffDesired({ p: ["b", "a"] }, { p: ["A", "B"] }), []);
  assertEquals(
    diffDesired({ p: ["a"] }, { p: ["a"] }, { orderedArrays: true }),
    [],
  );
  assertEquals(diffDesired({ n: { x: 1, y: 2 } }, { n: { x: 1 } }), []);
  assertEquals(diffDesired({ n: { x: 1 } }, { n: { x: 2 } }).length, 1);
  assertEquals(
    diffDesired({ s: "Abc" }, { s: "abc" }, { caseInsensitive: false }).length,
    1,
  );
});

Deno.test("requireConfirmToReplace refuses only a live change to an existing resource", () => {
  const differs = {
    state: "differs" as const,
    current: { a: 1 },
    diff: [{ path: "a", current: 1, desired: 2 }],
  };
  requireConfirmToReplace({ dryRun: true }, differs, "x");
  requireConfirmToReplace({ dryRun: false, confirm: true }, differs, "x");
  requireConfirmToReplace({ dryRun: false }, { state: "absent" }, "x");
  requireConfirmToReplace(
    { dryRun: false },
    { state: "same", current: {} },
    "x",
  );
  let msg = "";
  try {
    requireConfirmToReplace({ dryRun: false }, differs, "rule r1");
  } catch (e) {
    msg = String(e);
  }
  assertStringIncludes(msg, "rule r1 already exists and differs (a: 1 -> 2)");
});

Deno.test("azCall redacts --flag=value forms, --value and --pat", () => {
  const joined = azCall([
    "x",
    "--admin-password=hunter22x",
    "--value",
    "v-secret",
    "--pat",
    "p-secret",
    "--name=keep",
  ]).args!.join(" ");
  for (const s of ["hunter22x", "v-secret", "p-secret"]) {
    assert(!joined.includes(s), s);
  }
  assertStringIncludes(joined, "--admin-password=<redacted>");
  assertStringIncludes(joined, "--name=keep");
});

Deno.test("redactSecrets covers access, private and shared-access keys in camel and snake case", () => {
  assertEquals(
    redactSecrets({
      accessKey: "a",
      access_key: "b",
      privateKey: "c",
      private_key: "d",
      sharedAccessKey: "e",
      shared_access_key: "f",
      keyName: "keep",
    }),
    {
      accessKey: "<redacted>",
      access_key: "<redacted>",
      privateKey: "<redacted>",
      private_key: "<redacted>",
      sharedAccessKey: "<redacted>",
      shared_access_key: "<redacted>",
      keyName: "keep",
    },
  );
});

Deno.test("pollUntilReady and abortableSleep stop when the signal aborts", async () => {
  const ctl = new AbortController();
  let n = 0;
  const p = pollUntilReady(() => {
    n++;
    if (n === 1) ctl.abort();
    return Promise.resolve(false);
  }, {
    intervalMs: 10_000,
    timeoutMs: 60_000,
    signal: ctl.signal,
    label: "VM start",
  });
  await assertRejects(() => p, Error, "cancelled");
  assertEquals(n, 1);
  await assertRejects(() => abortableSleep(10, ctl.signal), Error, "cancelled");
});

Deno.test("azFileExpansionHazard mirrors az's @file expansion rule", () => {
  // az reads a file when the argument (or the part after its first '=')
  // starts with '@' and has something after it; '@-' reads stdin.
  for (const a of ["@file.txt", "@-", "x=@file", "--value=@/tmp/k"]) {
    assert(azFileExpansionHazard(a), a);
  }
  for (
    const a of [
      "alice@example.com",
      "@",
      "x=@",
      "a=b=@c",
      '{"x":"y"}',
      "plain",
      "",
    ]
  ) {
    assert(!azFileExpansionHazard(a), a);
  }
});

Deno.test("az refuses an @file-shaped argument before spawning, naming the flag not the value", async () => {
  const az1 = fakeAz(() => ok({}));
  try {
    const err = await assertRejects(
      () => az(["keyvault", "secret", "set", "--value", "@/home/u/.ssh/id"]),
      Error,
      "the value of --value starts with '@'",
    );
    assert(!(err as Error).message.includes(".ssh"));
    await assertRejects(
      () => az(["group", "create", "--tags", "k=@secret.txt"]),
      Error,
      "the value of --tags",
    );
    await assertRejects(
      () => az(["group", "show", "--name=@f"]),
      Error,
      "the inline value of --name",
    );
    assertEquals(az1.calls.length, 0);
    // An email-shaped value is untouched.
    await az([
      "repos",
      "pr",
      "reviewer",
      "add",
      "--reviewers",
      "a@example.com",
    ]);
    assertEquals(az1.calls.length, 1);
  } finally {
    az1.restore();
  }
});

Deno.test("assertNoAzFileExpansion accepts a clean argv", () => {
  assertNoAzFileExpansion(["rest", "--body", '{"title":"a=b"}']);
});

Deno.test("azCall refuses an @file-shaped argument so a dry run fails like the live call", () => {
  let err: unknown;
  try {
    azCall(["group", "create", "--name", "@names.txt"], "sub");
  } catch (e) {
    err = e;
  }
  assert(err instanceof Error);
  assertStringIncludes(err.message, "the value of --name starts with '@'");
  // The exemption range skips only the positions it names.
  const call = azCall(
    ["vm", "run-command", "invoke", "--scripts", "@echo off"],
    undefined,
    [4, 5],
  );
  assert(Array.isArray(call.args));
  // An email-shaped value plans normally.
  azCall(["repos", "pr", "reviewer", "add", "--reviewers", "a@example.com"]);
});
