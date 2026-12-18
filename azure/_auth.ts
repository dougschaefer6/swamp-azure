/**
 * Credentials and cloud endpoints for the REST paths of the azure models.
 *
 * Every REST call (the `api` backend, plus the Cost Management, Resource
 * Graph and Microsoft Graph calls both backends make) gets its bearer token
 * here. The `auth` global argument picks the source:
 *
 * - `az-cli`: the active `az login` session (`az account get-access-token`),
 *   which is what the extension has always used.
 * - `client-secret`: a service principal's client-credentials grant, from the
 *   `tenantId`/`clientId`/`clientSecret` global arguments or the standard
 *   `AZURE_TENANT_ID`/`AZURE_CLIENT_ID`/`AZURE_CLIENT_SECRET` variables.
 * - `workload-identity`: Entra workload identity federation as AKS injects
 *   it (`AZURE_FEDERATED_TOKEN_FILE`, `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`):
 *   the projected service-account token is exchanged for an access token.
 * - `managed-identity`: the host's managed identity (App Service and Container
 *   Apps `IDENTITY_ENDPOINT`, otherwise the VM metadata endpoint), optionally
 *   a user-assigned one selected by `clientId`.
 * - `token`: a ready ARM token from `accessToken` or `AZURE_ACCESS_TOKEN`
 *   (Resource Manager only; it cannot be exchanged for other audiences).
 * - `auto` (default): on the `cli` backend, always `az-cli`, so the REST calls
 *   a CLI-backed method makes run as the same identity as its az commands,
 *   whatever `AZURE_*` variables the host carries. On the `api` backend,
 *   `token` if one is given, `client-secret` if all three values are present,
 *   `workload-identity` if a federated token file is set,
 *   `managed-identity` if the host advertises an App Service or Container Apps
 *   identity endpoint, and `az-cli` otherwise.
 *
 * `az-cli` tokens are read from the CLI on every call, as before, so an
 * `az account set` or a fresh login takes effect at once. Tokens from the
 * other sources are cached in memory, keyed on a fingerprint of the
 * credential itself, until five minutes before expiry. No token is ever
 * logged, put on a command line, or written to model data.
 */

/** The auth-related subset of the global arguments every model accepts. */
export interface AzureAuthArgs {
  /** Which transport runs model methods: the az CLI or the REST APIs. */
  backend?: "cli" | "api";
  /** Where REST calls get their bearer token. */
  auth?:
    | "auto"
    | "az-cli"
    | "client-secret"
    | "workload-identity"
    | "managed-identity"
    | "token";
  /** The model's subscription; scopes an az-cli token to its tenant. */
  subscriptionId?: string;
  /** Sovereign cloud for REST calls; read from `az cloud show` when unset. */
  cloud?: "AzureCloud" | "AzureUSGovernment" | "AzureChinaCloud";
  /** Entra tenant for client-secret auth. */
  tenantId?: string;
  /** App (client) ID for client-secret auth or a user-assigned identity. */
  clientId?: string;
  /** Client secret for client-secret auth. Wire it from a vault. */
  clientSecret?: string;
  /** A ready ARM access token for `token` auth. Wire it from a vault. */
  accessToken?: string;
}

/** Endpoints of one Azure cloud. */
export interface CloudEndpoints {
  /** Cloud name as `az cloud` spells it. */
  name: string;
  /** Resource Manager base URL, no trailing slash. */
  arm: string;
  /** Entra authority host, no trailing slash. */
  login: string;
  /** Microsoft Graph base URL, no trailing slash. */
  graph: string;
}

/** Built-in endpoints of the three Azure clouds. */
export const CLOUDS: Record<string, CloudEndpoints> = {
  AzureCloud: {
    name: "AzureCloud",
    arm: "https://management.azure.com",
    login: "https://login.microsoftonline.com",
    graph: "https://graph.microsoft.com",
  },
  AzureUSGovernment: {
    name: "AzureUSGovernment",
    arm: "https://management.usgovcloudapi.net",
    login: "https://login.microsoftonline.us",
    graph: "https://graph.microsoft.us",
  },
  AzureChinaCloud: {
    name: "AzureChinaCloud",
    arm: "https://management.chinacloudapi.cn",
    login: "https://login.chinacloudapi.cn",
    graph: "https://microsoftgraph.chinacloudapi.cn",
  },
};

/** Which token audience a request needs. */
export type Audience = "arm" | "graph" | "devops";

/** Azure DevOps' fixed Entra resource ID. */
const DEVOPS_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";

/** Runs `az` with JSON output; injected so this module has no CLI import. */
export type AzRunner = (args: string[]) => Promise<unknown>;

const tokenCache = new Map<string, { token: string; expiresAt: number }>();
let azCloudCache: CloudEndpoints | undefined;

/**
 * Drop every cached token. Called when a request is answered 401, so the next
 * acquisition asks the credential source again instead of reusing a token the
 * service has just rejected (expired early, or revoked).
 */
export function dropCachedTokens(): void {
  tokenCache.clear();
}

/** Clear cached tokens and the detected cloud. Test-only. */
export function resetAuthCache(): void {
  tokenCache.clear();
  azCloudCache = undefined;
}

/**
 * Seconds a token response is good for. The App Service / Container Apps
 * identity endpoint returns only `expires_on` (epoch seconds, or a date string
 * on older stacks); IMDS and Entra return `expires_in`. Unknown: one minute,
 * so a short-lived token is never served from cache past its expiry.
 */
function lifetimeSeconds(body: Record<string, unknown>): number {
  const on = body.expires_on;
  if (on !== undefined && on !== null && on !== "") {
    const epoch = /^\d+$/.test(String(on))
      ? Number(on) * 1000
      : Date.parse(String(on));
    if (Number.isFinite(epoch)) {
      return Math.max(0, Math.floor((epoch - Date.now()) / 1000));
    }
  }
  const inSec = Number(body.expires_in);
  return Number.isFinite(inSec) && inSec > 0 ? inSec : 60;
}

/** SHA-256 of a credential, for cache keys only (never logged or stored). */
async function fingerprint(material: string): Promise<string> {
  if (!material) return "";
  const d = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(material),
  );
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function env(name: string): string | undefined {
  try {
    const v = Deno.env.get(name);
    return v && v.trim() ? v.trim() : undefined;
  } catch {
    // No --allow-env: behave as if the variable is unset.
    return undefined;
  }
}

/** Resolve the auth mode `auto` stands for, given args and environment. */
export function resolveAuthMode(
  a: AzureAuthArgs,
):
  | "az-cli"
  | "client-secret"
  | "workload-identity"
  | "managed-identity"
  | "token" {
  const mode = a.auth ?? "auto";
  if (mode !== "auto") return mode;
  // A CLI-backed model keeps one identity: the az login session.
  if (a.backend !== "api") return "az-cli";
  if (a.accessToken || env("AZURE_ACCESS_TOKEN")) return "token";
  if (
    (a.tenantId ?? env("AZURE_TENANT_ID")) &&
    (a.clientId ?? env("AZURE_CLIENT_ID")) &&
    (a.clientSecret ?? env("AZURE_CLIENT_SECRET"))
  ) return "client-secret";
  // What the AKS workload identity webhook injects into a labelled pod.
  if (
    env("AZURE_FEDERATED_TOKEN_FILE") &&
    (a.tenantId ?? env("AZURE_TENANT_ID")) &&
    (a.clientId ?? env("AZURE_CLIENT_ID"))
  ) return "workload-identity";
  // Both variables: App Service / Container Apps. Azure Arc sets only the
  // endpoint and uses a challenge-file flow this module does not implement.
  if (env("IDENTITY_ENDPOINT") && env("IDENTITY_HEADER")) {
    return "managed-identity";
  }
  return "az-cli";
}

/**
 * The cloud REST calls target: the `cloud` argument, else (for az-cli auth)
 * the cloud the CLI is set to, else Azure public.
 */
export async function resolveCloud(
  a: AzureAuthArgs,
  runAz: AzRunner,
): Promise<CloudEndpoints> {
  if (a.cloud) return CLOUDS[a.cloud];
  if (resolveAuthMode(a) !== "az-cli") {
    // AZURE_AUTHORITY_HOST is the Azure SDKs' sovereign-cloud switch (and is
    // injected by AKS workload identity); honour it when `cloud` is unset.
    const authority = env("AZURE_AUTHORITY_HOST")?.replace(/\/+$/, "")
      .toLowerCase();
    const byAuthority = authority
      ? Object.values(CLOUDS).find((c) => c.login === authority)
      : undefined;
    return byAuthority ?? CLOUDS.AzureCloud;
  }
  if (azCloudCache) return azCloudCache;
  try {
    const c = (await runAz(["cloud", "show"])) as {
      name?: string;
      endpoints?: Record<string, string>;
    } | null;
    const known = c?.name ? CLOUDS[c.name] : undefined;
    const ep = c?.endpoints ?? {};
    const trim = (s: string | undefined) => s?.replace(/\/+$/, "");
    azCloudCache = {
      name: c?.name ?? "AzureCloud",
      arm: trim(ep.resourceManager) ?? known?.arm ?? CLOUDS.AzureCloud.arm,
      login: trim(ep.activeDirectory) ?? known?.login ??
        CLOUDS.AzureCloud.login,
      graph: trim(ep.microsoftGraphResourceId) ?? known?.graph ??
        CLOUDS.AzureCloud.graph,
    };
  } catch {
    azCloudCache = CLOUDS.AzureCloud;
  }
  return azCloudCache;
}

function resourceFor(aud: Audience, cloud: CloudEndpoints): string {
  if (aud === "graph") return cloud.graph;
  if (aud === "devops") return DEVOPS_RESOURCE;
  return cloud.arm;
}

/** Per-attempt bound on a token request, so an unreachable endpoint fails. */
const TOKEN_TIMEOUT_MS = 30_000;

/**
 * Fetch for token endpoints: a per-attempt timeout, and up to three attempts
 * on a network error or one of `retryOn` (with a short backoff).
 */
async function tokenFetch(
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  retryOn: number[],
): Promise<Response> {
  for (let attempt = 1;; attempt++) {
    const timeout = AbortSignal.timeout(TOKEN_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        ...init,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (attempt >= 3 || !retryOn.includes(res.status)) return res;
      await res.body?.cancel();
    } catch (err) {
      if (attempt >= 3 || signal?.aborted) {
        throw new Error(
          `token endpoint unreachable: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    await new Promise((r) =>
      setTimeout(r, tokenRetryPolicy.baseDelayMs * attempt)
    );
  }
}

/** Backoff between token-request attempts; tests set the delay to zero. */
export const tokenRetryPolicy = { baseDelayMs: 1000 };

async function postForm(
  url: string,
  form: Record<string, string>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const res = await tokenFetch(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    },
    signal,
    [429, 500, 502, 503, 504],
  );
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text);
  } catch { /* non-JSON error page */ }
  if (!res.ok) {
    // Entra error codes (AADSTS...) and its trace IDs are safe to surface;
    // the request body holding the secret is never echoed.
    const code = String(body.error ?? res.status);
    const desc = String(body.error_description ?? "").split("\n")[0];
    const ids = [
      body.trace_id ? `trace ${body.trace_id}` : "",
      body.correlation_id ? `correlation ${body.correlation_id}` : "",
    ].filter(Boolean).join(", ");
    throw new Error(
      `token request failed (${code}): ${desc.slice(0, 300)}${
        ids ? ` [${ids}]` : ""
      }`,
    );
  }
  return body;
}

/**
 * Get a bearer token for `aud`, from the source the args select. Throws with
 * an actionable message (and never the secret) when no token can be had.
 */
export async function getToken(
  aud: Audience,
  a: AzureAuthArgs,
  runAz: AzRunner,
  signal?: AbortSignal,
): Promise<string> {
  const mode = resolveAuthMode(a);
  const cloud = await resolveCloud(a, runAz);
  const resource = resourceFor(aud, cloud);
  const clientId = a.clientId ?? env("AZURE_CLIENT_ID");
  const tenant = a.tenantId ?? env("AZURE_TENANT_ID");
  const secretMaterial = mode === "token"
    ? a.accessToken ?? env("AZURE_ACCESS_TOKEN") ?? ""
    : mode === "client-secret"
    ? a.clientSecret ?? env("AZURE_CLIENT_SECRET") ?? ""
    : "";
  // The credential's fingerprint is part of the key, so two models with
  // different tokens or secrets never share a cached token.
  const key = [
    mode,
    resource,
    tenant ?? "",
    clientId ?? "",
    await fingerprint(secretMaterial),
  ].join("|");
  const cacheable = mode !== "az-cli";
  const hit = cacheable ? tokenCache.get(key) : undefined;
  if (hit && hit.expiresAt - Date.now() > 5 * 60_000) return hit.token;

  let token: string | undefined;
  let expiresIn = 3600;
  if (mode === "token") {
    if (aud !== "arm") {
      throw new Error(
        `auth "token" only carries a Resource Manager token, and this call needs a ${aud} token; use client-secret, managed-identity or az-cli auth`,
      );
    }
    token = a.accessToken ?? env("AZURE_ACCESS_TOKEN");
    expiresIn = 600; // unknown lifetime: re-read the source often
  } else if (mode === "client-secret") {
    const secret = a.clientSecret ?? env("AZURE_CLIENT_SECRET");
    if (!tenant || !clientId || !secret) {
      throw new Error(
        "client-secret auth needs tenantId, clientId and clientSecret (global arguments or AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET)",
      );
    }
    const body = await postForm(
      `${cloud.login}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
      {
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: secret,
        scope: `${resource}/.default`,
      },
      signal,
    );
    token = body.access_token as string | undefined;
    expiresIn = lifetimeSeconds(body);
  } else if (mode === "workload-identity") {
    const file = env("AZURE_FEDERATED_TOKEN_FILE");
    if (!tenant || !clientId || !file) {
      throw new Error(
        "workload-identity auth needs tenantId and clientId (global arguments or AZURE_TENANT_ID / AZURE_CLIENT_ID) and AZURE_FEDERATED_TOKEN_FILE",
      );
    }
    // The projected token rotates, so read it on every acquisition.
    let assertion: string;
    try {
      assertion = (await Deno.readTextFile(file)).trim();
    } catch (err) {
      throw new Error(
        `workload-identity auth: cannot read AZURE_FEDERATED_TOKEN_FILE: ${
          err instanceof Error ? err.name : "error"
        }`,
      );
    }
    const body = await postForm(
      `${cloud.login}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
      {
        grant_type: "client_credentials",
        client_id: clientId,
        client_assertion_type:
          "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: assertion,
        scope: `${resource}/.default`,
      },
      signal,
    );
    token = body.access_token as string | undefined;
    expiresIn = lifetimeSeconds(body);
  } else if (mode === "managed-identity") {
    const idEndpoint = env("IDENTITY_ENDPOINT");
    const idHeader = env("IDENTITY_HEADER");
    let url: string;
    let headers: Record<string, string>;
    if (idEndpoint && !idHeader) {
      throw new Error(
        "managed-identity auth: this host sets IDENTITY_ENDPOINT without IDENTITY_HEADER (Azure Arc), which is not supported; use client-secret or az-cli auth",
      );
    }
    if (idEndpoint && idHeader) {
      url = `${idEndpoint}?api-version=2019-08-01&resource=${
        encodeURIComponent(resource)
      }`;
      headers = { "X-IDENTITY-HEADER": idHeader };
    } else {
      url =
        `http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=${
          encodeURIComponent(resource)
        }`;
      headers = { Metadata: "true" };
    }
    if (clientId) url += `&client_id=${encodeURIComponent(clientId)}`;
    // IMDS guidance: retry 404, 410 (updating), 429 and 5xx.
    const res = await tokenFetch(
      url,
      { headers },
      signal,
      [404, 410, 429, 500, 502, 503, 504],
    );
    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `managed identity token request failed (HTTP ${res.status}): ${
          text.slice(0, 300)
        }`,
      );
    }
    const body = JSON.parse(text) as Record<string, unknown>;
    token = body.access_token as string | undefined;
    expiresIn = lifetimeSeconds(body);
  } else {
    const args = ["account", "get-access-token", "--resource", resource];
    // Scope the token to the model's subscription, so a subscription in a
    // tenant other than the CLI's current one still authenticates.
    if (aud === "arm" && a.subscriptionId) {
      args.push("--subscription", a.subscriptionId);
    }
    const out = (await runAz(args)) as { accessToken?: string } | null;
    token = out?.accessToken;
  }
  if (!token) {
    throw new Error(
      `Could not acquire a ${aud} access token using ${mode} auth`,
    );
  }
  if (cacheable) {
    tokenCache.set(key, { token, expiresAt: Date.now() + expiresIn * 1000 });
  }
  return token;
}
