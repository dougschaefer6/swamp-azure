/**
 * Tests for the `api` backend (`_api_backend.ts`) and the credential layer
 * (`_auth.ts`). No real network request or az process is made: HTTP goes to
 * an injected fake and the az runner is a stub.
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import {
  addResourceGroups,
  apiAz,
  ApiBackendUnsupported,
  hasRoute,
  parseArgs,
  resetVersionFallback,
  toCliShape,
} from "./_api_backend.ts";
import {
  getToken,
  resetAuthCache,
  resolveAuthMode,
  resolveCloud,
  tokenRetryPolicy,
} from "./_auth.ts";
import { armRequest, isAzNotFound } from "./_helpers.ts";

tokenRetryPolicy.baseDelayMs = 0;

const SUB = "00000000-0000-0000-0000-000000000001";
/** Built at runtime so no secret-shaped literal sits in the source. */
const SENTINEL = ["do", "not", "print", "me"].join("-");
const ARM = "https://management.azure.com";

interface Call {
  url: string;
  token: string;
}

function harness(
  reply: (url: string) => { status: number; data: unknown },
  azReplies: Record<string, unknown> = {},
) {
  const calls: Call[] = [];
  const azCalls: string[][] = [];
  resetAuthCache();
  return {
    calls,
    azCalls,
    deps: {
      httpGet: (url: string, token: string) => {
        calls.push({ url, token });
        return Promise.resolve(reply(url));
      },
      runAz: (args: string[]) => {
        azCalls.push(args);
        const key = args.slice(0, 2).join(" ");
        if (key === "account get-access-token") {
          return Promise.resolve({ accessToken: "cli-token" });
        }
        if (key === "cloud show") {
          return Promise.resolve(
            azReplies["cloud show"] ?? {
              name: "AzureCloud",
              endpoints: { resourceManager: `${ARM}/` },
            },
          );
        }
        return Promise.resolve(null);
      },
    },
  };
}

Deno.test("parseArgs splits command words from flags and expands aliases", () => {
  assertEquals(
    parseArgs(["network", "vnet", "show", "-g", "rg1", "-n", "v1", "-d"]),
    {
      cmd: "network vnet show",
      flags: {
        "--resource-group": "rg1",
        "--name": "v1",
        "--show-details": true,
      },
    },
  );
});

Deno.test("toCliShape flat lifts only the top-level properties", () => {
  const out = toCliShape({
    id: "x",
    properties: { a: 1, nested: { properties: { b: 2 } } },
  }, "flat") as Record<string, unknown>;
  assertEquals(out, { id: "x", a: 1, nested: { properties: { b: 2 } } });
});

Deno.test("toCliShape deep lifts properties at every level and renames a colliding type", () => {
  const out = toCliShape({
    id: "x",
    type: "Microsoft.Compute/virtualMachines/extensions",
    properties: { type: "CustomScript", sub: [{ properties: { c: 3 } }] },
    tags: { properties: "kept" },
  }, "deep") as Record<string, unknown>;
  assertEquals(out.typePropertiesType, "CustomScript");
  assertEquals(out.type, "Microsoft.Compute/virtualMachines/extensions");
  assertEquals(out.sub, [{ c: 3 }]);
  assertEquals(out.tags, { properties: "kept" });
});

Deno.test("toCliShape raw keeps properties nested", () => {
  const r = { id: "x", properties: { provisioningState: "Succeeded" } };
  assertEquals(toCliShape(r, "raw"), r);
});

Deno.test("addResourceGroups tags every object with a resource-group id", () => {
  const out = addResourceGroups({
    id: `/subscriptions/${SUB}/resourceGroups/RG-A/providers/X/y/z`,
    child: { id: `/subscriptions/${SUB}/resourceGroups/rg-b/providers/X/y/w` },
    sub: { id: `/subscriptions/${SUB}` },
  }) as Record<string, Record<string, unknown>>;
  assertEquals(out.resourceGroup as unknown, "RG-A");
  assertEquals(out.child.resourceGroup, "rg-b");
  assertEquals("resourceGroup" in out.sub, false);
});

Deno.test("apiAz pages a list, reshapes it, and uses the CLI's api-version", async () => {
  const h = harness((url) =>
    url.includes("page2")
      ? {
        status: 200,
        data: {
          value: [{
            id:
              `/subscriptions/${SUB}/resourceGroups/r/providers/Microsoft.Network/virtualNetworks/b`,
            name: "b",
            properties: { addressSpace: { addressPrefixes: ["10.1.0.0/16"] } },
          }],
        },
      }
      : {
        status: 200,
        data: {
          value: [{
            id:
              `/subscriptions/${SUB}/resourceGroups/r/providers/Microsoft.Network/virtualNetworks/a`,
            name: "a",
            properties: {
              subnets: [{
                id:
                  `/subscriptions/${SUB}/resourceGroups/r/providers/Microsoft.Network/virtualNetworks/a/subnets/s`,
                properties: { addressPrefix: "10.0.0.0/24" },
              }],
            },
          }],
          nextLink: `${ARM}/page2`,
        },
      }
  );
  const out = await apiAz(
    ["network", "vnet", "list"],
    SUB,
    { backend: "api", auth: "az-cli" },
    h.deps,
  ) as Array<Record<string, unknown>>;
  assertEquals(
    h.calls[0].url,
    `${ARM}/subscriptions/${SUB}/providers/Microsoft.Network/virtualNetworks?api-version=2025-07-01`,
  );
  assertEquals(h.calls[0].token, "cli-token");
  assertEquals(out.length, 2);
  assertEquals(out[0].resourceGroup, "r");
  assertEquals(
    (out[0].subnets as Array<Record<string, unknown>>)[0],
    {
      id:
        `/subscriptions/${SUB}/resourceGroups/r/providers/Microsoft.Network/virtualNetworks/a/subnets/s`,
      addressPrefix: "10.0.0.0/24",
      resourceGroup: "r",
    },
  );
});

Deno.test("apiAz scopes a list to --resource-group and requires show's name", async () => {
  const h = harness(() => ({ status: 200, data: { value: [] } }));
  await apiAz(["network", "nsg", "list", "--resource-group", "my rg"], SUB, {
    backend: "api",
    auth: "az-cli",
  }, h.deps);
  assertEquals(
    h.calls[0].url,
    `${ARM}/subscriptions/${SUB}/resourceGroups/my%20rg/providers/Microsoft.Network/networkSecurityGroups?api-version=2022-01-01`,
  );
  await assertRejects(
    () =>
      apiAz(["network", "nsg", "show", "--resource-group", "r"], SUB, {
        backend: "api",
        auth: "az-cli",
      }, h.deps),
    Error,
    "--name is required",
  );
});

Deno.test("apiAz refuses unrouted commands and unknown flags instead of running the CLI", async () => {
  const h = harness(() => ({ status: 200, data: {} }));
  const a = { backend: "api" as const, auth: "az-cli" as const };
  await assertRejects(
    () => apiAz(["network", "vnet", "create", "--name", "x"], SUB, a, h.deps),
    ApiBackendUnsupported,
    'set the backend global argument to "cli"',
  );
  await assertRejects(
    () =>
      apiAz(["network", "vnet", "list", "--query", "[].name"], SUB, a, h.deps),
    ApiBackendUnsupported,
    "--query is not supported",
  );
  assertEquals(h.calls.length, 0);
  assertEquals(h.azCalls.every((c) => c[0] !== "network"), true);
});

Deno.test("apiAz keeps ARM's 404 code so a missing resource group is not 'already gone'", async () => {
  const missing = harness(() => ({
    status: 404,
    data: {
      error: {
        code: "ResourceNotFound",
        message: "The Resource 'x' was not found.",
      },
    },
  }));
  const a = { backend: "api" as const, auth: "az-cli" as const };
  const e1 = await apiAz(
    ["network", "vnet", "show", "-g", "r", "-n", "x"],
    SUB,
    a,
    missing.deps,
  )
    .catch((e) => e);
  assert(isAzNotFound(e1));
  const wrongRg = harness(() => ({
    status: 404,
    data: {
      error: {
        code: "ResourceGroupNotFound",
        message: "Resource group 'r' could not be found.",
      },
    },
  }));
  const e2 = await apiAz(
    ["network", "vnet", "show", "-g", "r", "-n", "x"],
    SUB,
    a,
    wrongRg.deps,
  )
    .catch((e) => e);
  assertEquals(isAzNotFound(e2), false);
});

Deno.test("apiAz applies the CLI's SDK renames and exact-scope policy filter", async () => {
  const h = harness((url) =>
    url.includes("storageAccounts")
      ? {
        status: 200,
        data: {
          id:
            "/subscriptions/s/resourceGroups/r/providers/Microsoft.Storage/storageAccounts/a",
          properties: {
            supportsHttpsTrafficOnly: true,
            networkAcls: { defaultAction: "Deny" },
          },
        },
      }
      : {
        status: 200,
        data: {
          value: [
            { name: "here", properties: { scope: `/subscriptions/${SUB}` } },
            {
              name: "inherited",
              properties: {
                scope: "/providers/Microsoft.Management/managementGroups/mg",
              },
            },
          ],
        },
      }
  );
  const a = { backend: "api" as const, auth: "az-cli" as const };
  const sa = await apiAz(
    ["storage", "account", "show", "-g", "r", "-n", "a"],
    SUB,
    a,
    h.deps,
  ) as Record<string, unknown>;
  assertEquals(sa.enableHttpsTrafficOnly, true);
  assertEquals(sa.networkRuleSet, { defaultAction: "Deny" });
  assertEquals("supportsHttpsTrafficOnly" in sa, false);
  const pa = await apiAz(
    ["policy", "assignment", "list"],
    SUB,
    a,
    h.deps,
  ) as Array<{ name: string }>;
  assertEquals(pa.map((x) => x.name), ["here"]);
  assert(h.calls[1].url.includes("%24filter=atScope%28%29"));
});

Deno.test("az rest on the api backend only sends the token to Resource Manager", async () => {
  const h = harness(() => ({ status: 200, data: { value: [1] } }));
  const a = { backend: "api" as const, auth: "az-cli" as const };
  assertEquals(
    await apiAz(
      [
        "rest",
        "--method",
        "get",
        "--url",
        `${ARM}/subscriptions/${SUB}/x?api-version=1`,
      ],
      SUB,
      a,
      h.deps,
    ),
    { value: [1] },
  );
  await assertRejects(
    () =>
      apiAz(
        ["rest", "--method", "get", "--url", "https://evil.example/x"],
        SUB,
        a,
        h.deps,
      ),
    ApiBackendUnsupported,
    "non-Resource Manager URL",
  );
  await assertRejects(
    () =>
      apiAz(["rest", "--method", "put", "--url", `${ARM}/x`], SUB, a, h.deps),
    ApiBackendUnsupported,
    "--method put",
  );
  assertEquals(h.calls.length, 1);
});

Deno.test("apiAz targets the cloud az is set to", async () => {
  const h = harness(
    () => ({ status: 200, data: { value: [] } }),
    {
      "cloud show": {
        name: "AzureUSGovernment",
        endpoints: { resourceManager: "https://management.usgovcloudapi.net/" },
      },
    },
  );
  await apiAz(
    ["group", "list"],
    SUB,
    { backend: "api", auth: "az-cli" },
    h.deps,
  );
  assert(
    h.calls[0].url.startsWith(
      "https://management.usgovcloudapi.net/subscriptions/",
    ),
  );
});

Deno.test("every read command the extension issues in its core types has a route", () => {
  for (
    const c of [
      ["group", "list"],
      ["network", "vnet", "subnet", "show"],
      ["network", "vhub", "connection", "list"],
      ["network", "firewall", "policy", "rule-collection-group", "show"],
      ["vm", "show"],
      ["storage", "account", "blob-service-properties", "show"],
      ["postgres", "flexible-server", "firewall-rule", "list"],
      ["monitor", "diagnostic-settings", "list"],
      ["rest"],
    ]
  ) assert(hasRoute(c), c.join(" "));
  assertEquals(hasRoute(["ad", "user", "list"]), false);
});

const AUTH_ENV = [
  "AZURE_ACCESS_TOKEN",
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_ID",
  "AZURE_CLIENT_SECRET",
  "IDENTITY_ENDPOINT",
  "IDENTITY_HEADER",
  "AZURE_FEDERATED_TOKEN_FILE",
  "AZURE_AUTHORITY_HOST",
];

function withEnv(vars: Record<string, string>, fn: () => void | Promise<void>) {
  const saved = AUTH_ENV.map((k) => [k, Deno.env.get(k)] as const);
  for (const k of AUTH_ENV) Deno.env.delete(k);
  for (const [k, v] of Object.entries(vars)) Deno.env.set(k, v);
  const restore = () => {
    for (const [k, v] of saved) {
      v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
    }
  };
  try {
    const r = fn();
    if (r instanceof Promise) return r.finally(restore);
    restore();
  } catch (e) {
    restore();
    throw e;
  }
}

Deno.test("auth auto on the cli backend always uses the az session, whatever the env holds", () =>
  withEnv({
    AZURE_TENANT_ID: "t",
    AZURE_CLIENT_ID: "c",
    AZURE_CLIENT_SECRET: "s",
    AZURE_ACCESS_TOKEN: "x",
    IDENTITY_ENDPOINT: "http://localhost:1/msi",
    IDENTITY_HEADER: "h",
  }, () => {
    assertEquals(resolveAuthMode({}), "az-cli");
    assertEquals(resolveAuthMode({ backend: "cli" }), "az-cli");
    // An explicit choice still applies on the cli backend.
    assertEquals(
      resolveAuthMode({ backend: "cli", auth: "client-secret" }),
      "client-secret",
    );
  }));

Deno.test("auth auto on the api backend picks token, then client secret, then managed identity, then az", () =>
  withEnv({}, () => {
    const api = { backend: "api" as const };
    assertEquals(resolveAuthMode(api), "az-cli");
    // Azure Arc sets only IDENTITY_ENDPOINT: not picked.
    Deno.env.set("IDENTITY_ENDPOINT", "http://localhost:1/msi");
    assertEquals(resolveAuthMode(api), "az-cli");
    Deno.env.set("IDENTITY_HEADER", "h");
    assertEquals(resolveAuthMode(api), "managed-identity");
    assertEquals(
      resolveAuthMode({
        ...api,
        tenantId: "t",
        clientId: "c",
        clientSecret: "s",
      }),
      "client-secret",
    );
    assertEquals(
      resolveAuthMode({
        ...api,
        accessToken: "x",
        tenantId: "t",
        clientId: "c",
        clientSecret: "s",
      }),
      "token",
    );
  }));

Deno.test("explicit managed-identity refuses the Azure Arc endpoint instead of hanging on IMDS", () =>
  withEnv({ IDENTITY_ENDPOINT: "http://localhost:1/arc" }, async () => {
    resetAuthCache();
    await assertRejects(
      () =>
        getToken(
          "arm",
          { auth: "managed-identity" },
          () => Promise.resolve(null),
        ),
      Error,
      "Azure Arc",
    );
  }));

Deno.test("cached tokens are keyed on the credential, so models never share one", async () => {
  resetAuthCache();
  const runAz = () => Promise.resolve(null);
  assertEquals(
    await getToken("arm", { auth: "token", accessToken: "T1" }, runAz),
    "T1",
  );
  assertEquals(
    await getToken("arm", { auth: "token", accessToken: "T2" }, runAz),
    "T2",
  );
});

Deno.test("az-cli tokens are read fresh each call, so az account set takes effect", async () => {
  resetAuthCache();
  let n = 0;
  const runAz = (args: string[]) =>
    Promise.resolve(
      args[0] === "cloud"
        ? { name: "AzureCloud", endpoints: {} }
        : { accessToken: `cli-${++n}` },
    );
  assertEquals(await getToken("arm", { auth: "az-cli" }, runAz), "cli-1");
  assertEquals(await getToken("arm", { auth: "az-cli" }, runAz), "cli-2");
});

Deno.test("the token never follows a URL off the Resource Manager origin", async () => {
  const a = { backend: "api" as const, auth: "az-cli" as const };
  for (
    const bad of [
      "https://management.azure.com.evil.example/x",
      "https://management.azure.com@evil.example/x",
      "https://evil.example/x",
      "http://management.azure.com/x",
    ]
  ) {
    const h = harness(() => ({ status: 200, data: {} }));
    await assertRejects(
      () => apiAz(["rest", "--method", "get", "--url", bad], SUB, a, h.deps),
      ApiBackendUnsupported,
    );
    assertEquals(h.calls.length, 0, bad);
    // A list whose nextLink points elsewhere stops before sending the token.
    const pager = harness((url) =>
      url.startsWith(ARM)
        ? { status: 200, data: { value: [{ name: "a" }], nextLink: bad } }
        : { status: 200, data: { value: [] } }
    );
    await assertRejects(
      () => apiAz(["group", "list"], SUB, a, pager.deps),
      Error,
      "refusing to send the token",
    );
    assertEquals(pager.calls.length, 1, bad);
  }
});

Deno.test("--scope and --resource must be ARM ids, so they cannot move the host", async () => {
  const a = { backend: "api" as const, auth: "az-cli" as const };
  for (
    const bad of [
      "@evil.example/x",
      ".evil.example/x",
      "evil",
      "/subscriptions/x@evil",
      "/subscriptions/a?b=1",
    ]
  ) {
    const h = harness(() => ({ status: 200, data: { value: [] } }));
    await assertRejects(
      () =>
        apiAz(["policy", "assignment", "list", "--scope", bad], SUB, a, h.deps),
      Error,
      "--scope must be a full Azure resource ID",
    );
    await assertRejects(
      () =>
        apiAz(
          ["monitor", "diagnostic-settings", "list", "--resource", bad],
          SUB,
          a,
          h.deps,
        ),
      Error,
      "--resource must be a full Azure resource ID",
    );
    assertEquals(h.calls.length, 0);
  }
});

Deno.test("a nextLink that loops stops at the page cap", async () => {
  const h = harness(() => ({
    status: 200,
    data: { value: [1], nextLink: `${ARM}/same` },
  }));
  await assertRejects(
    () =>
      apiAz(["group", "list"], SUB, { backend: "api", auth: "az-cli" }, h.deps),
    Error,
    "pages",
  );
});

Deno.test("a 404 with no error body still reads as not found", async () => {
  const h = harness(() => ({ status: 404, data: null }));
  const err = await apiAz(
    ["network", "vnet", "show", "-g", "r", "-n", "x"],
    SUB,
    {
      backend: "api",
      auth: "az-cli",
    },
    h.deps,
  ).catch((e) => e);
  assert(isAzNotFound(err));
});

Deno.test("--show-details is accepted only by the VM routes", async () => {
  const h = harness(() => ({ status: 200, data: { value: [] } }));
  await assertRejects(
    () =>
      apiAz(["network", "nic", "list", "--show-details"], SUB, {
        backend: "api",
        auth: "az-cli",
      }, h.deps),
    ApiBackendUnsupported,
  );
});

Deno.test("every model call that reaches Azure carries the model's settings", async () => {
  // A call without the model's settings ignores backend and auth: on api it
  // would quietly need the CLI, and its REST token could be another identity.
  // Scan whole (multi-line) argument lists, not single lines.
  const allowed = /azOpts\(|asAzOpts\(|\bopts\b|\bo\b/;
  const offenders: string[] = [];
  for await (const e of Deno.readDir(new URL(".", import.meta.url))) {
    if (
      !e.name.endsWith(".ts") || e.name.includes("_test") ||
      ["_helpers.ts", "_auth.ts", "_api_backend.ts"].includes(e.name)
    ) continue;
    const src = await Deno.readTextFile(new URL(e.name, import.meta.url));
    for (
      const m of src.matchAll(
        /\b(az|armRequest|graphRequest|graphToken|armToken)\(/g,
      )
    ) {
      let depth = 1;
      let j = m.index! + m[0].length;
      while (depth && j < src.length) {
        const c = src[j++];
        if ("([{".includes(c)) depth++;
        else if (")]}".includes(c)) depth--;
      }
      const callArgs = src.slice(m.index! + m[0].length, j - 1);
      if (!allowed.test(callArgs)) {
        const line = src.slice(0, m.index!).split("\n").length;
        offenders.push(
          `${e.name}:${line}: ${m[1]}(${
            callArgs.replace(/\s+/g, " ").slice(0, 60)
          }`,
        );
      }
    }
  }
  assertEquals(offenders, []);
});

Deno.test("role definitions carry roleType, and --custom-role-only filters on it", async () => {
  const h = harness(() => ({
    status: 200,
    data: {
      value: [
        {
          id:
            "/subscriptions/s/providers/Microsoft.Authorization/roleDefinitions/1",
          name: "1",
          type: "Microsoft.Authorization/roleDefinitions",
          properties: { roleName: "Mine", type: "CustomRole" },
        },
        {
          id:
            "/subscriptions/s/providers/Microsoft.Authorization/roleDefinitions/2",
          name: "2",
          type: "Microsoft.Authorization/roleDefinitions",
          properties: { roleName: "Reader", type: "BuiltInRole" },
        },
      ],
    },
  }));
  const out = await apiAz(
    ["role", "definition", "list", "--custom-role-only", "true"],
    SUB,
    {
      backend: "api",
      auth: "az-cli",
    },
    h.deps,
  ) as Array<Record<string, unknown>>;
  assertEquals(out.map((r) => [r.roleName, r.roleType]), [[
    "Mine",
    "CustomRole",
  ]]);
  assertEquals(out[0].type, "Microsoft.Authorization/roleDefinitions");
});

Deno.test("policy definition show finds a built-in at tenant level, then falls back to the subscription", async () => {
  const builtIn = harness((url) =>
    url.includes(`${ARM}/providers/`)
      ? {
        status: 200,
        data: { name: "b", properties: { policyType: "BuiltIn" } },
      }
      : { status: 404, data: null }
  );
  const a = { backend: "api" as const, auth: "az-cli" as const };
  const b = await apiAz(
    ["policy", "definition", "show", "--name", "b"],
    SUB,
    a,
    builtIn.deps,
  ) as Record<string, unknown>;
  assertEquals(b.policyType, "BuiltIn");
  assertEquals(builtIn.calls.length, 1);
  const custom = harness((url) =>
    url.includes(`/subscriptions/${SUB}/`)
      ? {
        status: 200,
        data: { name: "c", properties: { policyType: "Custom" } },
      }
      : {
        status: 404,
        data: {
          error: { code: "PolicyDefinitionNotFound", message: "not found" },
        },
      }
  );
  const c = await apiAz(
    ["policy", "definition", "show", "--name", "c"],
    SUB,
    a,
    custom.deps,
  ) as Record<string, unknown>;
  assertEquals(c.policyType, "Custom");
  assertEquals(custom.calls.length, 2);
});

Deno.test("a rejected api-version falls back to the newest stable one and is not read as 'not found'", async () => {
  resetVersionFallback();
  const rejected = {
    status: 404,
    data: {
      error: {
        code: "InvalidResourceType",
        message:
          "The resource type 'virtualNetworks' could not be found in the namespace 'Microsoft.Network' for api version '2025-07-01'. The supported api-versions are '2023-01-01,2024-05-01,2024-09-01-preview'.",
      },
    },
  };
  const h = harness((url) =>
    url.includes("api-version=2024-05-01")
      ? { status: 200, data: { value: [{ name: "v" }] } }
      : rejected
  );
  const a = { backend: "api" as const, auth: "az-cli" as const };
  const out = await apiAz(
    ["network", "vnet", "list"],
    SUB,
    a,
    h.deps,
  ) as unknown[];
  assertEquals(out.length, 1);
  assert(h.calls[1].url.includes("api-version=2024-05-01"));
  // The adopted version is remembered: the next read goes straight to it.
  await apiAz(["network", "vnet", "list"], SUB, a, h.deps);
  assertEquals(h.calls.length, 3);
  // Nothing accepted: a clear error, and never "already deleted".
  resetVersionFallback();
  const none = harness(() => rejected);
  const err = await apiAz(
    ["network", "vnet", "show", "-g", "r", "-n", "x"],
    SUB,
    a,
    none.deps,
  ).catch((e) => e);
  assert(String(err).includes("no api-version"));
  assertEquals(isAzNotFound(err), false);
  resetVersionFallback();
});

Deno.test("a 401 on a cached credential refreshes the token once; az-cli and token auth do not loop", async () => {
  resetAuthCache();
  const original = globalThis.fetch;
  let grants = 0;
  globalThis.fetch = (() => {
    grants++;
    return Promise.resolve(
      new Response(
        JSON.stringify({ access_token: `sp-${grants}`, expires_in: 3600 }),
        { status: 200 },
      ),
    );
  }) as typeof fetch;
  try {
    const seen: string[] = [];
    const deps = {
      httpGet: (_u: string, token: string) => {
        seen.push(token);
        return Promise.resolve(
          token === "sp-1"
            ? { status: 401, data: null }
            : { status: 200, data: { value: [] } },
        );
      },
      runAz: () => Promise.resolve(null),
    };
    await apiAz(["group", "list"], SUB, {
      backend: "api",
      auth: "client-secret",
      tenantId: "t",
      clientId: "c",
      clientSecret: SENTINEL,
    }, deps);
    assertEquals(seen, ["sp-1", "sp-2"]);
    const tok: string[] = [];
    await assertRejects(() =>
      apiAz(["group", "list"], SUB, {
        backend: "api",
        auth: "token",
        accessToken: "fixed",
      }, {
        httpGet: (_u: string, token: string) => {
          tok.push(token);
          return Promise.resolve({ status: 401, data: null });
        },
        runAz: () => Promise.resolve(null),
      })
    );
    assertEquals(tok, ["fixed"]);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("managed identity honours expires_on, so a nearly expired token is not served from cache", () =>
  withEnv(
    { IDENTITY_ENDPOINT: "http://localhost:1/msi", IDENTITY_HEADER: "h" },
    async () => {
      resetAuthCache();
      const original = globalThis.fetch;
      let n = 0;
      globalThis.fetch =
        ((input: string | URL | Request, init?: RequestInit) => {
          n++;
          assertEquals(
            new Headers(init?.headers).get("x-identity-header"),
            "h",
          );
          assert(String(input).includes("api-version=2019-08-01"));
          return Promise.resolve(
            new Response(
              JSON.stringify({
                access_token: `mi-${n}`,
                expires_on: String(Math.floor(Date.now() / 1000) + 120),
              }),
              { status: 200 },
            ),
          );
        }) as typeof fetch;
      try {
        const a = {
          backend: "api" as const,
          auth: "managed-identity" as const,
        };
        assertEquals(
          await getToken("arm", a, () => Promise.resolve(null)),
          "mi-1",
        );
        assertEquals(
          await getToken("arm", a, () => Promise.resolve(null)),
          "mi-2",
        );
      } finally {
        globalThis.fetch = original;
      }
    },
  ));

Deno.test("workload identity exchanges the projected token file and re-reads it each time", async () => {
  const file = await Deno.makeTempFile();
  await Deno.writeTextFile(file, "projected-jwt-1\n");
  await withEnv({
    AZURE_FEDERATED_TOKEN_FILE: file,
    AZURE_TENANT_ID: "tenant-9",
    AZURE_CLIENT_ID: "app-9",
    AZURE_AUTHORITY_HOST: "https://login.microsoftonline.us/",
  }, async () => {
    resetAuthCache();
    const original = globalThis.fetch;
    const posts: Array<{ url: string; form: URLSearchParams }> = [];
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      posts.push({
        url: String(input),
        form: new URLSearchParams(String(init?.body)),
      });
      return Promise.resolve(
        new Response(JSON.stringify({ access_token: "wi", expires_in: 3600 }), {
          status: 200,
        }),
      );
    }) as typeof fetch;
    try {
      const a = { backend: "api" as const };
      assertEquals(resolveAuthMode(a), "workload-identity");
      // AZURE_AUTHORITY_HOST selects the sovereign cloud.
      assertEquals(
        (await resolveCloud(a, () => Promise.resolve(null))).name,
        "AzureUSGovernment",
      );
      assertEquals(
        await getToken(
          "arm",
          a,
          () => Promise.reject(new Error("az must not run")),
        ),
        "wi",
      );
      assertEquals(
        posts[0].url,
        "https://login.microsoftonline.us/tenant-9/oauth2/v2.0/token",
      );
      assertEquals(posts[0].form.get("client_assertion"), "projected-jwt-1");
      assertEquals(
        posts[0].form.get("client_assertion_type"),
        "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      );
      assertEquals(
        posts[0].form.get("scope"),
        "https://management.usgovcloudapi.net/.default",
      );
    } finally {
      globalThis.fetch = original;
      await Deno.remove(file);
    }
  });
});

Deno.test("a token endpoint that keeps failing is retried, then reported without the secret", async () => {
  resetAuthCache();
  const original = globalThis.fetch;
  let n = 0;
  globalThis.fetch = (() => {
    n++;
    return Promise.resolve(new Response("busy", { status: 503 }));
  }) as typeof fetch;
  try {
    const err = await getToken("arm", {
      auth: "client-secret",
      tenantId: "t",
      clientId: "c",
      clientSecret: SENTINEL,
    }, () => Promise.resolve(null)).catch((e) => e);
    assertEquals(n, 3);
    assert(!String(err).includes(SENTINEL));
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("resource names of '.' or '..' are refused before they can collapse the ARM path", async () => {
  const h = harness(() => ({ status: 200, data: {} }));
  const a = { backend: "api" as const, auth: "az-cli" as const };
  for (
    const args of [
      ["network", "vnet", "show", "-g", "r", "-n", ".."],
      ["network", "vnet", "list", "-g", ".."],
      ["network", "vnet", "show", "-g", "r", "-n", "%2e%2e"],
      ["policy", "assignment", "list", "--scope", "/subscriptions/x/../../y"],
    ]
  ) await assertRejects(() => apiAz(args, SUB, a, h.deps), Error);
  await assertRejects(
    () => apiAz(["group", "list"], "x/../../evil", a, h.deps),
    Error,
    "subscriptionId",
  );
  assertEquals(h.calls.length, 0);
});

Deno.test("user-authored JSON (extension settings, tags) is never reshaped", () => {
  const settings = {
    properties: { a: 1 },
    id: "/subscriptions/s/resourceGroups/zz/providers/X/y/z",
  };
  const out = addResourceGroups(toCliShape({
    id:
      "/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/v",
    properties: {
      resources: [{ properties: { settings, protectedSettings: settings } }],
    },
  }, "deep")) as { resources: Array<Record<string, unknown>> };
  assertEquals(out.resources[0].settings, settings);
  assertEquals(out.resources[0].protectedSettings, settings);
});

Deno.test("armRequest never sends the token off the Resource Manager origin", async () => {
  resetAuthCache();
  const original = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = (() => {
    sent++;
    return Promise.resolve(new Response("{}", { status: 200 }));
  }) as typeof fetch;
  try {
    for (
      const bad of [
        "https://management.azure.com.evil.example/x",
        "https://management.azure.com@evil.example/x",
        "https://evil.example/next",
      ]
    ) {
      await assertRejects(
        () =>
          armRequest("GET", bad, undefined, {
            azure: { auth: "token", accessToken: "arm" },
          }),
        Error,
        "refusing to send the token",
      );
    }
    assertEquals(sent, 0);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("client-secret auth posts the client-credentials grant and caches the token", async () => {
  resetAuthCache();
  const original = globalThis.fetch;
  const posts: Array<{ url: string; body: string }> = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    posts.push({ url: String(input), body: String(init?.body) });
    return Promise.resolve(
      new Response(
        JSON.stringify({ access_token: "sp-token", expires_in: 3600 }),
        { status: 200 },
      ),
    );
  }) as typeof fetch;
  try {
    const a = {
      auth: "client-secret" as const,
      tenantId: "tenant-1",
      clientId: "app-1",
      clientSecret: SENTINEL,
    };
    const runAz = () => Promise.reject(new Error("az must not run"));
    assertEquals(await getToken("arm", a, runAz), "sp-token");
    assertEquals(await getToken("arm", a, runAz), "sp-token");
    assertEquals(posts.length, 1);
    assertEquals(
      posts[0].url,
      "https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token",
    );
    const form = new URLSearchParams(posts[0].body);
    assertEquals(form.get("grant_type"), "client_credentials");
    assertEquals(form.get("scope"), "https://management.azure.com/.default");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("a failed client-secret grant never echoes the secret", async () => {
  resetAuthCache();
  const original = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          error: "invalid_client",
          error_description:
            "AADSTS7000215: Invalid client secret provided.\nTrace ID: x",
        }),
        { status: 401 },
      ),
    )) as typeof fetch;
  try {
    const err = await getToken("arm", {
      auth: "client-secret",
      tenantId: "t",
      clientId: "c",
      clientSecret: SENTINEL,
    }, () => Promise.resolve(null)).catch((e) => e as Error);
    assert(String(err).includes("invalid_client"));
    assert(!String(err).includes(SENTINEL));
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("token auth refuses audiences other than Resource Manager", async () => {
  resetAuthCache();
  await assertRejects(
    () =>
      getToken(
        "graph",
        { auth: "token", accessToken: "arm-only" },
        () => Promise.resolve(null),
      ),
    Error,
    "only carries a Resource Manager token",
  );
});
