import { z } from "npm:zod@4.3.6";
import { apiAz, sameOrigin } from "./_api_backend.ts";
export { ApiBackendUnsupported } from "./_api_backend.ts";
import {
  type AzureAuthArgs,
  dropCachedTokens,
  getToken,
  resolveAuthMode,
  resolveCloud,
} from "./_auth.ts";

/**
 * Backend and credential arguments shared by every model. `backend` picks the
 * transport (the az CLI, the default, or the Azure REST APIs) and `auth`
 * picks where REST calls get their token; see `_auth.ts`. The defaults keep
 * an existing `az login` setup working unchanged.
 */
const BackendArgs = {
  backend: z.enum(["cli", "api"]).default("cli").describe(
    "Transport for model methods: 'cli' runs the az CLI (default); 'api' calls the Azure REST APIs directly, with no CLI needed for routed reads. Methods not yet routed fail clearly on 'api'.",
  ),
  auth: z
    .enum([
      "auto",
      "az-cli",
      "client-secret",
      "workload-identity",
      "managed-identity",
      "token",
    ])
    .default("auto")
    .describe(
      "Where REST calls get their token. 'auto' is the az login session on the cli backend; on the api backend it uses accessToken, then client-secret credentials, then AKS workload identity, then an App Service or Container Apps managed identity, then the az login session. A VM's managed identity needs 'managed-identity' set explicitly.",
    ),
  cloud: z
    .enum(["AzureCloud", "AzureUSGovernment", "AzureChinaCloud"])
    .optional()
    .describe(
      "Azure cloud for REST calls. Defaults to the cloud az is set to (az-cli auth) or AzureCloud.",
    ),
  clientId: z.string().optional().describe(
    "App (client) ID for client-secret auth, or the client ID of a user-assigned managed identity. Falls back to AZURE_CLIENT_ID.",
  ),
  clientSecret: z.string().meta({ sensitive: true }).optional().describe(
    "Client secret for client-secret auth. Use: ${{ vault.get('azure', 'CLIENT_SECRET') }}. Falls back to AZURE_CLIENT_SECRET.",
  ),
  accessToken: z.string().meta({ sensitive: true }).optional().describe(
    "A ready Resource Manager access token for 'token' auth. Falls back to AZURE_ACCESS_TOKEN.",
  ),
};

export const AzureGlobalArgsSchema = z.object({
  subscriptionId: z.string().describe(
    "Azure subscription ID. Use: ${{ vault.get('azure', 'SUBSCRIPTION_ID') }}",
  ),
  resourceGroup: z
    .string()
    .optional()
    .describe("Default resource group for operations that require one"),
  tenantId: z.string().optional().describe(
    "Entra tenant ID for client-secret auth. Falls back to AZURE_TENANT_ID.",
  ),
  ...BackendArgs,
});

/**
 * Global arguments for tenant-scoped Entra ID (`az ad`) models. Entra
 * directory objects are not subscription-scoped, so these models pass
 * `undefined` for the subscription to {@link az} and never emit a
 * `--subscription` flag. Authentication uses the active `az login`
 * session; `tenantId` is informational/documentary only — `az ad`
 * commands target whatever tenant that session is signed in to.
 */
export const EntraGlobalArgsSchema = z.object({
  tenantId: z
    .string()
    .optional()
    .describe(
      "Entra tenant ID; used by client-secret auth (falls back to AZURE_TENANT_ID). The az CLI path uses the active az login session.",
    ),
  ...BackendArgs,
});

/** Parsed global arguments of the subscription-scoped azure models. */
export type AzureGlobalArgs = z.infer<typeof AzureGlobalArgsSchema>;

/** Parsed global arguments of the tenant-scoped Entra ID models. */
export type EntraGlobalArgs = z.infer<typeof EntraGlobalArgsSchema>;

/** One structured log call: a message template and its properties. */
export type AzureLogFn = (
  message: string,
  properties?: Record<string, unknown>,
) => void;

/** The logger fields the azure models use from the swamp method context. */
export interface AzureLogger {
  debug: AzureLogFn;
  info: AzureLogFn;
  warn: AzureLogFn;
  warning: AzureLogFn;
  error: AzureLogFn;
}

/** Handle returned by `writeResource`; the azure models only pass it on. */
export interface AzureDataHandle {
  name: string;
  [key: string]: unknown;
}

/**
 * The subset of the swamp method context the azure models use. Typing the
 * `execute` parameters with it (instead of leaving them implicitly `any`)
 * changes nothing at runtime; swamp passes its full context, which has
 * every field declared here.
 */
export interface AzureMethodContext<G = AzureGlobalArgs> {
  globalArgs: G;
  /** Aborts when the run is cancelled; optional so minimal test contexts work. */
  signal?: AbortSignal;
  logger: AzureLogger;
  writeResource: (
    specName: string,
    instanceName: string,
    data: unknown,
  ) => Promise<AzureDataHandle>;
}

/** The subset of the swamp pre-flight check context the azure models use. */
export interface AzureCheckContext<G = AzureGlobalArgs> {
  globalArgs: G;
}

/** Upper bound on one Graph or ARM HTTP request, so a hung connection fails. */
export const HTTP_TIMEOUT_MS = 120_000;

/**
 * Default upper bound on one `az` subprocess. Long-running control-plane
 * operations (virtual hub or gateway creation) can take well over half an
 * hour, so the bound is generous; its job is to turn a hung CLI into an error
 * rather than a method that never returns. Override per call with
 * {@link AzOptions.timeoutMs}.
 */
export const AZ_TIMEOUT_MS = 90 * 60_000;

/** Per-call options for {@link az}, {@link graphRequest} and {@link armRequest}. */
export interface AzOptions {
  /** Cancels the call (pass `context.signal`). A cancelled az process is killed. */
  signal?: AbortSignal;
  /** Overrides the default timeout for this call, in milliseconds. */
  timeoutMs?: number;
  /**
   * Extra values to scrub from an az error message (inline script lines, for
   * example). Values {@link azCall} would redact are always scrubbed.
   */
  secrets?: string[];
  /**
   * Positions in `args`, as `[start, end)`, whose values az may expand as
   * `@file` references and that are passed through unchecked. Only for values
   * whose own syntax legitimately puts `@` there (script lines such as
   * PowerShell's `$h=@{...}`); every other argument is still checked.
   */
  fileExpansionExempt?: [number, number];
  /**
   * The model's global arguments (pass `azOpts(context)`). Selects the
   * backend for {@link az} and the credential source for REST calls. Without
   * it, calls use the az CLI and the az login session, as before.
   */
  azure?: AzureAuthArgs;
}

/**
 * Normalise a helper's "signal or options" parameter. Helpers that used to
 * take only `context.signal` accept `azOpts(context)` too, so they honour the
 * model's backend and auth settings when the caller passes them.
 */
export function asAzOpts(x?: AbortSignal | AzOptions): AzOptions {
  if (!x) return {};
  return x instanceof AbortSignal ? { signal: x } : x;
}

/**
 * Per-call options carrying the method's cancellation signal and global
 * arguments, so {@link az}, {@link armRequest} and {@link graphRequest}
 * honour the model's `backend` and `auth` settings.
 */
export function azOpts(
  context: { signal?: AbortSignal; globalArgs?: unknown },
): AzOptions {
  return {
    signal: context.signal,
    azure: context.globalArgs as AzureAuthArgs | undefined,
  };
}

function callSignal(
  opts: AzOptions | undefined,
  defaultMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(opts?.timeoutMs ?? defaultMs);
  return opts?.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
}

/**
 * True when the Azure CLI would replace this argument with a file's contents.
 * Before parsing, az splits every argument at its first `=` and, when the part
 * after it (or the whole argument, without a `=`) starts with `@` and has
 * something after the `@`, reads the file it names (`@-` reads stdin). A
 * caller-supplied value of that shape would make az read a local file into
 * the request, so it must never reach az.
 */
export function azFileExpansionHazard(arg: string): boolean {
  const eq = arg.indexOf("=");
  const value = eq === -1 ? arg : arg.slice(eq + 1);
  return value.length > 1 && value.startsWith("@");
}

/**
 * Throw before az runs when any argument is one az would read as an `@file`
 * reference ({@link azFileExpansionHazard}). The message names the flag the
 * value belongs to, never the value itself, since it may be a secret.
 */
export function assertNoAzFileExpansion(
  args: string[],
  exempt?: [number, number],
): void {
  args.forEach((arg, i) => {
    if (exempt && i >= exempt[0] && i < exempt[1]) return;
    if (!azFileExpansionHazard(arg)) return;
    const where = arg.startsWith("--")
      ? `the inline value of ${arg.slice(0, arg.indexOf("="))}`
      : i > 0 && args[i - 1].startsWith("--")
      ? `the value of ${args[i - 1]}`
      : `argument ${i + 1}`;
    throw new Error(
      `Refusing to run az: ${where} starts with '@' (at the start or after its first '='), which az would replace with the contents of a local file. Pass the value without that '@'.`,
    );
  });
}

/**
 * Run `az <args> --output json [--subscription <id>]` and parse its JSON
 * output. The process is killed when `opts.signal` aborts (pass
 * `context.signal`) or when the timeout ({@link AZ_TIMEOUT_MS} by default)
 * expires; either surfaces as an error naming the command. An argument az
 * would read as an `@file` reference is refused before az starts
 * ({@link assertNoAzFileExpansion}).
 */
export async function az(
  args: string[],
  subscriptionId?: string,
  opts?: AzOptions,
): Promise<unknown> {
  if (opts?.azure?.backend === "api") {
    return await apiAz(args, subscriptionId, {
      ...opts.azure,
      subscriptionId: opts.azure.subscriptionId ?? subscriptionId,
    }, {
      httpGet: armGetJson,
      runAz: cliRunner,
      signal: opts.signal,
    });
  }
  const fullArgs = [...args, "--output", "json"];
  if (subscriptionId) {
    fullArgs.push("--subscription", subscriptionId);
  }
  assertNoAzFileExpansion(fullArgs, opts?.fileExpansionExempt);
  const signal = callSignal(opts, AZ_TIMEOUT_MS);
  const label = `az ${args.slice(0, 2).join(" ")}`;
  if (signal.aborted) {
    throw new Error(`${label} not started: ${abortReason(opts)}`);
  }

  // swamp-quality-ignore deno-command: wrapping the Azure CLI is this extension's purpose; argv array, no shell
  const cmd = new Deno.Command("az", {
    args: fullArgs,
    stdout: "piped",
    stderr: "piped",
    signal,
  });

  let result: Deno.CommandOutput;
  try {
    result = await cmd.output();
  } catch (err) {
    if (signal.aborted) throw new Error(`${label} ${abortReason(opts)}`);
    throw err;
  }
  if (signal.aborted) throw new Error(`${label} ${abortReason(opts)}`);
  const stderr = new TextDecoder().decode(result.stderr);

  if (result.code !== 0) {
    throw new Error(
      `${label} failed: ${
        scrubValues(stderr, [
          ...secretArgValues(fullArgs),
          ...(opts?.secrets ?? []),
        ])
      }`,
    );
  }

  const stdout = new TextDecoder().decode(result.stdout).trim();
  if (!stdout) return null;

  return JSON.parse(stdout);
}

function abortReason(opts: AzOptions | undefined): string {
  return opts?.signal?.aborted
    ? "was cancelled"
    : `timed out after ${opts?.timeoutMs ?? AZ_TIMEOUT_MS} ms`;
}

/**
 * Retry policy for idempotent HTTP requests (GET, HEAD, PUT, DELETE) on 429
 * and 5xx. POST and PATCH are never retried. Exported so tests can set
 * `baseDelayMs` to 0.
 */
export const httpRetryPolicy = {
  attempts: 3,
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
};

const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "DELETE"]);

/** Identifies this extension to Azure in request logs. */
const USER_AGENT = "swamp-dougschaefer-azure";

/** Azure's request identifiers, for support and the Activity Log. */
function requestIds(res: Response): string | undefined {
  return res.headers.get("x-ms-correlation-request-id") ??
    res.headers.get("x-ms-request-id") ??
    res.headers.get("request-id") ?? undefined;
}

/**
 * Run an authenticated request and, when the service answers 401 for a token
 * from a cached source, drop the cache and try once more with a fresh token.
 * An az-cli token is already fresh, and a supplied `token` cannot be renewed,
 * so neither is retried.
 */
async function withAuthRetry(
  aud: "arm" | "graph",
  opts: AzOptions | undefined,
  send: (token: string) => Promise<Response>,
): Promise<Response> {
  const auth = authFor(opts);
  let res = await send(await getToken(aud, auth, cliRunner, opts?.signal));
  const mode = resolveAuthMode(auth);
  if (res.status === 401 && mode !== "az-cli" && mode !== "token") {
    await res.body?.cancel();
    dropCachedTokens();
    res = await send(await getToken(aud, auth, cliRunner, opts?.signal));
  }
  return res;
}

/**
 * `fetch` with a per-attempt timeout, cancellation, and retry with backoff
 * (honouring Retry-After) on 429/5xx for idempotent methods only.
 */
async function fetchWithRetry(
  url: string,
  init: RequestInit,
  opts?: AzOptions,
): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const attempts = IDEMPOTENT.has(method) ? httpRetryPolicy.attempts : 1;
  const headers = { "User-Agent": USER_AGENT, ...(init.headers ?? {}) };
  for (let attempt = 1;; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers,
        signal: callSignal(opts, opts?.timeoutMs ?? HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      // A dropped connection or DNS blip on an idempotent request is worth
      // another attempt; a cancelled run is not.
      if (attempt >= attempts || opts?.signal?.aborted) throw err;
      if (httpRetryPolicy.baseDelayMs > 0) {
        await new Promise((r) =>
          setTimeout(r, httpRetryPolicy.baseDelayMs * 2 ** (attempt - 1))
        );
      }
      continue;
    }
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= attempts) return res;
    await res.body?.cancel();
    const after = Number(res.headers.get("retry-after"));
    const delay = Math.min(
      Number.isFinite(after) && after > 0
        ? after * 1000
        : httpRetryPolicy.baseDelayMs * 2 ** (attempt - 1),
      httpRetryPolicy.maxDelayMs,
    );
    if (delay > 0 && httpRetryPolicy.baseDelayMs > 0) {
      await new Promise((r) => setTimeout(r, delay));
    }
    if (opts?.signal?.aborted) return res;
  }
}

/** Parse a response body as JSON, keeping non-JSON text instead of throwing. */
function parseBody(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { nonJsonBody: text.slice(0, 2000) };
  }
}

/** Run the az CLI for credential and cloud lookups (never re-routed). */
const cliRunner = (args: string[]) => az(args, undefined);

/** Credential settings for a call: the model's, or the az login session. */
function authFor(opts?: AzOptions): AzureAuthArgs {
  return opts?.azure ?? { auth: "az-cli" };
}

/** GET a URL with a bearer token, for the api backend. */
async function armGetJson(
  url: string,
  token: string,
  signal?: AbortSignal,
): Promise<{ status: number; data: unknown; requestId?: string }> {
  const res = await fetchWithRetry(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  }, { signal });
  return {
    status: res.status,
    data: parseBody(await res.text()),
    requestId: requestIds(res),
  };
}

/**
 * Throw unless `url` is on the configured cloud's Microsoft Graph origin. For
 * callers that follow `@odata.nextLink` with their own fetch.
 */
export async function assertGraphUrl(
  url: string,
  opts?: AzOptions,
): Promise<void> {
  const base = (await resolveCloud(authFor(opts), cliRunner)).graph;
  if (!sameOrigin(url, base)) {
    throw new Error(
      `Graph: refusing to send the token to a URL outside ${base}`,
    );
  }
}

/** The Microsoft Graph base URL (no version) of the configured cloud. */
export async function graphBaseUrl(opts?: AzOptions): Promise<string> {
  return (await resolveCloud(authFor(opts), cliRunner)).graph;
}

/**
 * Acquire a Microsoft Graph access token from the source the model's `auth`
 * setting selects (the az login session when no options are given). The token
 * lives only in memory and is never logged or persisted.
 */
export async function graphToken(opts?: AzOptions): Promise<string> {
  return await getToken("graph", authFor(opts), cliRunner, opts?.signal);
}

/**
 * Make an authenticated Microsoft Graph v1.0 request. The bearer token and any
 * request body stay in memory and on the HTTPS wire — never in process
 * arguments, logs, or model data. Returns the HTTP status and parsed body so
 * the caller can branch on it.
 */
export async function graphRequest(
  method: string,
  path: string,
  body?: unknown,
  opts?: AzOptions,
): Promise<{ status: number; data: unknown }> {
  const cloud = await resolveCloud(authFor(opts), cliRunner);
  const res = await withAuthRetry(
    "graph",
    opts,
    (token) =>
      fetchWithRetry(`${cloud.graph}/v1.0${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }, opts),
  );
  const text = await res.text();
  // A non-JSON body (a gateway HTML error page, say) keeps its status and
  // arrives as { nonJsonBody } rather than throwing a JSON SyntaxError.
  return { status: res.status, data: parseBody(text) };
}

/**
 * Acquire an Azure Resource Manager access token from the source the model's
 * `auth` setting selects (the az login session when no options are given).
 */
export async function armToken(opts?: AzOptions): Promise<string> {
  return await getToken("arm", authFor(opts), cliRunner, opts?.signal);
}

/**
 * Make an authenticated Azure Resource Manager request against a full ARM
 * URL. Used for control-plane APIs the `az` CLI covers poorly or not at all —
 * Cost Management queries, Resource Graph, and Consumption reservation
 * recommendations — where the CLI either lacks the verb or requires an
 * optional CLI extension. A public-cloud URL is retargeted to the configured
 * cloud's Resource Manager host. Throws on non-2xx so callers get the ARM
 * error text rather than silently parsing an error envelope.
 */
export async function armRequest(
  method: string,
  url: string,
  body?: unknown,
  opts?: AzOptions,
): Promise<unknown> {
  const cloud = await resolveCloud(authFor(opts), cliRunner);
  const target = url.replace(
    /^https:\/\/management\.azure\.com(?=[/:?]|$)/i,
    cloud.arm,
  );
  // The token only goes to the Resource Manager origin. Callers feed this
  // function nextLinks from earlier responses, so check every URL.
  if (!sameOrigin(target, cloud.arm)) {
    throw new Error(
      `ARM ${method}: refusing to send the token to a URL outside ${cloud.arm}`,
    );
  }
  const res = await withAuthRetry(
    "arm",
    opts,
    (token) =>
      fetchWithRetry(target, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }, opts),
  );
  const text = await res.text();
  if (!res.ok) {
    const id = requestIds(res);
    throw new Error(
      `ARM ${method} ${res.status}: ${text.slice(0, 600)}${
        id ? ` [request ${id}]` : ""
      }`,
    );
  }
  return parseBody(text);
}

/**
 * Classify an error thrown by {@link az} as a "not found" condition, so
 * delete-style methods can treat an already-absent target as success
 * (idempotent delete) rather than failing the workflow. A missing resource
 * group or subscription is NOT "not found": that is a wrong scope (a typo, or
 * the wrong subscription), and reporting it as "already deleted" would hide it.
 */
export function isAzNotFound(err: unknown): boolean {
  const msg = String(err).toLowerCase();
  if (
    msg.includes("resourcegroupnotfound") ||
    msg.includes("subscriptionnotfound") ||
    /resource group '[^']*' could not be found/.test(msg) ||
    /subscription '[^']*' could not be found/.test(msg)
  ) {
    return false;
  }
  return (
    msg.includes("not found") ||
    msg.includes("does not exist") ||
    msg.includes("resourcenotfound") ||
    msg.includes("request_resourcenotfound") ||
    msg.includes("assignmentnotfound") ||
    msg.includes("could not be found")
  );
}

/**
 * Classify an error thrown by {@link az} as an "already exists" condition, so
 * create-style methods can converge on the existing resource instead of
 * failing (idempotent create). A bare 409 Conflict is NOT enough: Azure also
 * answers 409 for AnotherOperationInProgress and similar transient states,
 * which must surface as errors.
 */
export function isAzAlreadyExists(err: unknown): boolean {
  const msg = String(err).toLowerCase();
  if (
    msg.includes("anotheroperationinprogress") ||
    msg.includes("operationnotallowed") ||
    msg.includes("in progress")
  ) {
    return false;
  }
  return (
    msg.includes("already exist") ||
    msg.includes("alreadyexists") ||
    msg.includes("roleassignmentexists") ||
    msg.includes("already present") ||
    msg.includes("references already exist")
  );
}

/**
 * Log a partial-failure signal so it is visible by default. swamp does not
 * surface warn-level lines in normal output, so partial failures are logged
 * at info with a `WARNING:` prefix. Callers must ALSO record the signal in
 * the data they write (a `skipped`, `errors` or `truncated` field).
 */
export function logWarning(
  logger: Pick<AzureLogger, "info">,
  message: string,
  properties?: Record<string, unknown>,
): void {
  logger.info(`WARNING: ${message}`, properties);
}

/** A URL with its query string and fragment removed (drops SAS `sig=` etc.). */
export function stripQuery(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

/** Replace the value of any SAS signature (`sig=...`) in a string. */
export function scrubSas(text: string): string {
  return text.replace(/([?&]sig=)[^&#\s"']*/gi, "$1<redacted>");
}

export function sanitizeInstanceName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\.\./g, "--")
    .replace(/[/\\]/g, "-")
    .replace(/\0/g, "");
}

export function requireResourceGroup(
  methodArg: string | undefined,
  globalArg: string | undefined,
): string {
  const rg = methodArg || globalArg;
  if (!rg) {
    throw new Error(
      "resourceGroup is required — pass it as an argument or set it in globalArguments",
    );
  }
  return rg;
}

/**
 * Poll a condition function until it returns true or the timeout expires.
 * Used for readiness polling after create/update operations where the CLI
 * returns before the resource reaches a stable state.
 *
 * @param check - async function that returns true when the resource is ready
 * @param options - intervalMs (default 5000), timeoutMs (default 300000), label for logging
 * @returns true if ready, false if timed out
 */
export async function pollUntilReady(
  check: () => Promise<boolean>,
  options?: {
    intervalMs?: number;
    timeoutMs?: number;
    label?: string;
    /** Stops polling (throws) when aborted; pass `context.signal`. */
    signal?: AbortSignal;
  },
): Promise<boolean> {
  const interval = options?.intervalMs ?? 5000;
  const timeout = options?.timeoutMs ?? 300000;
  const deadline = Date.now() + timeout;

  while (Date.now() < deadline) {
    throwIfAborted(options?.signal, options?.label);
    if (await check()) return true;
    await abortableSleep(interval, options?.signal);
  }
  return false;
}

function throwIfAborted(signal: AbortSignal | undefined, label?: string) {
  if (signal?.aborted) {
    throw new Error(`${label ?? "Wait"} was cancelled`);
  }
}

/**
 * Sleep for `ms`, waking early and throwing when `signal` aborts. Use for
 * every wait inside a method so a cancelled run stops promptly.
 */
export function abortableSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("Wait was cancelled"));
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("Wait was cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------
// Read-before-write: the one structural answer to blind create-or-update.
// ---------------------------------------------------------------------------

/** One field that differs between the live resource and the desired state. */
export interface FieldDiff {
  path: string;
  current: unknown;
  desired: unknown;
}

/** Outcome of {@link readBeforeWrite}. */
export type ReadBeforeWrite<T> =
  | { state: "absent" }
  | { state: "same"; current: T }
  | { state: "differs"; current: T; diff: FieldDiff[] };

function normalizeLeaf(v: unknown, caseInsensitive: boolean): unknown {
  if (typeof v === "string") {
    const t = v.trim();
    return caseInsensitive ? t.toLowerCase() : t;
  }
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return v;
}

/**
 * Compare `desired` against `current` field by field. Only the keys present
 * in `desired` (recursively) are compared, so server-populated fields never
 * count as drift; `undefined` in `desired` means "not declared" and is
 * skipped. Strings are trimmed and, by default, compared case-insensitively
 * (Azure normalizes casing on many properties); numbers and booleans compare
 * by their string form. Arrays compare element-wise after sorting their
 * normalized JSON, unless `orderedArrays` is set.
 */
export function diffDesired(
  current: unknown,
  desired: unknown,
  opts: { caseInsensitive?: boolean; orderedArrays?: boolean } = {},
  path = "",
): FieldDiff[] {
  const ci = opts.caseInsensitive ?? true;
  if (desired === undefined) return [];
  if (Array.isArray(desired)) {
    const cur = Array.isArray(current) ? current : [];
    const norm = (a: unknown[]) => {
      const out = a.map((x) => JSON.stringify(normalizeDeep(x, ci)));
      return opts.orderedArrays ? out : out.sort();
    };
    const a = norm(cur);
    const b = norm(desired);
    return a.length === b.length && a.every((x, i) => x === b[i])
      ? []
      : [{ path: path || "(root)", current, desired }];
  }
  if (desired !== null && typeof desired === "object") {
    const cur = current && typeof current === "object"
      ? current as Record<string, unknown>
      : {};
    const out: FieldDiff[] = [];
    for (const [k, v] of Object.entries(desired as Record<string, unknown>)) {
      out.push(...diffDesired(cur[k], v, opts, path ? `${path}.${k}` : k));
    }
    return out;
  }
  return normalizeLeaf(current, ci) === normalizeLeaf(desired, ci)
    ? []
    : [{ path: path || "(root)", current, desired }];
}

function normalizeDeep(v: unknown, ci: boolean): unknown {
  if (Array.isArray(v)) return v.map((x) => normalizeDeep(x, ci));
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([, x]) => x !== undefined && x !== null)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, normalizeDeep(x, ci)]),
    );
  }
  return normalizeLeaf(v, ci);
}

/**
 * Read a resource before a create-or-update write and classify the result.
 *
 * - The read fails with "not found" ({@link isAzNotFound}): `absent`, so the
 *   caller creates.
 * - The read fails any other way (403, throttling, a missing resource group,
 *   a shape change): the error is rethrown. Fail closed: a write is never
 *   sent on the assumption that nothing is there.
 * - The read succeeds and every declared field matches: `same`, so the caller
 *   writes nothing and returns the existing resource.
 * - The read succeeds and something differs: `differs`, with the diff. The
 *   caller plans `current` (redacted by {@link writePlannedChange}) and the
 *   diff, and must call {@link requireConfirmToReplace} before a live write.
 *
 * `read` may also return null/undefined to mean absent (for `show` commands
 * that print nothing rather than failing).
 */
export async function readBeforeWrite<T>(
  read: () => Promise<T | null | undefined>,
  desired: Record<string, unknown>,
  opts: {
    caseInsensitive?: boolean;
    orderedArrays?: boolean;
    /** Extract the comparable view of the live resource (default: as-is). */
    view?: (current: T) => unknown;
  } = {},
): Promise<ReadBeforeWrite<T>> {
  let current: T | null | undefined;
  try {
    current = await read();
  } catch (err) {
    if (isAzNotFound(err)) return { state: "absent" };
    throw err;
  }
  if (current === null || current === undefined) return { state: "absent" };
  const diff = diffDesired(
    opts.view ? opts.view(current) : current,
    desired,
    opts,
  );
  return diff.length === 0
    ? { state: "same", current }
    : { state: "differs", current, diff };
}

/** A one-line description of a diff, for plan notes and errors. */
export function describeDiff(diff: FieldDiff[]): string {
  return diff
    .map((d) =>
      `${d.path}: ${JSON.stringify(redactSecrets(d.current))} -> ${
        JSON.stringify(redactSecrets(d.desired))
      }`
    )
    .join("; ");
}

/**
 * Refuse a live write that would change an existing resource unless
 * `confirm: true` was passed. Dry runs and writes to an absent resource pass.
 */
export function requireConfirmToReplace(
  args: { dryRun: boolean; confirm?: boolean },
  rbw: ReadBeforeWrite<unknown>,
  what: string,
): void {
  if (rbw.state === "differs" && !args.dryRun && !args.confirm) {
    throw new Error(
      `${what} already exists and differs (${
        describeDiff(rbw.diff)
      }); a live run that changes it needs confirm: true. Nothing was sent.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Dry-run-by-default gate shared by every method that changes Azure state.
// ---------------------------------------------------------------------------

/**
 * The `dryRun` argument every state-changing method takes. Defaults TRUE: a
 * call with no flags reads at most the current state, sends no mutating
 * az/ARM/Graph/REST call, and records a `plannedChange` of exactly what it
 * would send.
 */
export const DryRunArg = z
  .boolean()
  .default(true)
  .describe(
    "Default true: plan only. Reads current state at most, sends no mutating call, and writes a plannedChange record of exactly what would be sent. Pass false to apply.",
  );

/**
 * The `confirm` argument every destructive delete takes. A live delete needs
 * `dryRun: false` AND `confirm: true`; anything else is refused before any
 * call is made.
 */
export const ConfirmArg = z
  .boolean()
  .default(false)
  .describe(
    "Destructive: a live run needs dryRun false AND confirm true. Default false refuses the live delete before any call.",
  );

/** One call a dry run would have sent: an `az` argv or an HTTP request. */
export const PlannedCallSchema = z
  .object({
    kind: z.enum(["az", "http"]),
    args: z
      .array(z.string())
      .optional()
      .describe("Full az argument vector, exactly as it would be spawned"),
    method: z.string().optional().describe("HTTP method"),
    url: z.string().optional().describe("HTTP URL"),
    body: z.unknown().optional().describe("HTTP request body"),
  });

/** One planned call (see {@link PlannedCallSchema}). */
export type PlannedCall = z.infer<typeof PlannedCallSchema>;

/** The record a dry run writes in place of the change it would make. */
export const PlannedChangeSchema = z
  .object({
    method: z.string().describe("Model method that planned this change"),
    target: z.string().describe("The resource the change is aimed at"),
    destructive: z.boolean(),
    dryRun: z.literal(true),
    calls: z.array(PlannedCallSchema),
    current: z
      .unknown()
      .optional()
      .describe("Current state read during the dry run, when one was read"),
    note: z.string().optional(),
    plannedAt: z.string(),
  });

/** A dry run's plannedChange record. */
export type PlannedChange = z.infer<typeof PlannedChangeSchema>;

/** Resource spec every gated model declares as `plannedChange`. */
export const plannedChangeResource = {
  description:
    "Dry-run record: the exact mutating calls a method would have sent. Nothing was sent.",
  schema: PlannedChangeSchema,
  lifetime: "infinite" as const,
  garbageCollection: 10,
};

/** az flags whose single following value is a secret. */
const SECRET_FLAG =
  /pass(word)?|secret|token|sas|key-value|connection-?string|(^--|-)(key|keys|shared-?key|account-?key|access-?key|private-?key)$|^--(value|pat)$/i;
/**
 * az flags that take a list of values, every one of which may carry secrets
 * (an inline script, script parameters): everything up to the next token
 * shaped exactly like an az flag (`--lower-case-words`) is redacted. A script
 * line such as `-- note` or `--SECRET` does not end the list. Callers that
 * plan an inline script should still redact it themselves (vm runCommand
 * does), since a script line can look like a flag.
 */
const SECRET_LIST_FLAG = /^--(scripts|parameters|protected-settings)$/i;
const AZ_FLAG_SHAPE = /^--[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** Object keys whose value is a secret, in request bodies and stored records. */
const SECRET_KEY =
  /pass(word)?|secret|token|credential|api_?key|shared_?key|shared_?access_?key|access_?key|private_?key|account_?key|connection_?string|^(primary|secondary)?_?key$|^sig$/i;
const REDACTED = "<redacted>";

/**
 * The `az` argument vector {@link az} would spawn for these args, with the
 * value after any secret-bearing flag (`--admin-password`, `--secret`,
 * `--shared-key`, `--account-key`, ...) replaced by `<redacted>`, every value
 * after a list flag such as `--scripts` redacted, and SAS signatures scrubbed,
 * so a plan never stores a credential. An argument az would read as an
 * `@file` reference is refused here too ({@link assertNoAzFileExpansion}), so
 * a dry run fails the same way the live call would.
 */
export function azCall(
  args: string[],
  subscriptionId?: string,
  fileExpansionExempt?: [number, number],
): PlannedCall {
  const full = [...args, "--output", "json"];
  if (subscriptionId) full.push("--subscription", subscriptionId);
  // A plan shows the refusal the live call would hit.
  assertNoAzFileExpansion(full, fileExpansionExempt);
  let inList = false;
  const redacted = full.map((a, i) => {
    const eq = /^(--[A-Za-z0-9-]+)=(.*)$/s.exec(a);
    if (eq && !inList) {
      // `--flag=value` form: redact the value when the flag is secret-bearing.
      inList = false;
      return SECRET_FLAG.test(eq[1]) || SECRET_LIST_FLAG.test(eq[1])
        ? `${eq[1]}=${REDACTED}`
        : scrubSas(a);
    }
    if (inList && !AZ_FLAG_SHAPE.test(a)) return REDACTED;
    if (a.startsWith("--")) {
      inList = SECRET_LIST_FLAG.test(a);
      return a;
    }
    return i > 0 && full[i - 1].startsWith("--") &&
        SECRET_FLAG.test(full[i - 1])
      ? REDACTED
      : scrubSas(a);
  });
  return { kind: "az", args: redacted };
}

/** The argument values {@link azCall} redacts, for scrubbing error text. */
function secretArgValues(full: string[]): string[] {
  const planned = azCall(full).args ?? [];
  const out: string[] = [];
  full.forEach((a, i) => {
    if (planned[i] === REDACTED && a !== REDACTED) out.push(a);
    else if (planned[i] !== a && planned[i]?.endsWith(`=${REDACTED}`)) {
      out.push(a.slice(a.indexOf("=") + 1));
    }
  });
  return out;
}

/** Replace each secret value (4+ characters) found in text with `<redacted>`. */
export function scrubValues(text: string, secrets: string[]): string {
  let out = scrubSas(text);
  for (const v of secrets) {
    const t = v.trim();
    if (t.length >= 4) out = out.split(t).join(REDACTED);
  }
  return out;
}

/**
 * Deep copy of a value with every secret-named key's value replaced by
 * `<redacted>` and SAS signatures scrubbed from strings. Used for planned
 * request bodies and for raw records persisted from Azure (a VPN connection's
 * `sharedKey`, for example).
 */
export function redactSecrets(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(redactSecrets);
  if (body && typeof body === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) ? REDACTED : redactSecrets(v);
    }
    return out;
  }
  if (typeof body === "string") return scrubSas(body);
  return body;
}

/**
 * An HTTP request a dry run would send: secret-named body keys redacted and
 * SAS signatures scrubbed from the URL and from string values.
 */
export function httpCall(
  method: string,
  url: string,
  body?: unknown,
): PlannedCall {
  const safeUrl = scrubSas(url);
  return body === undefined
    ? { kind: "http", method, url: safeUrl }
    : { kind: "http", method, url: safeUrl, body: redactSecrets(body) };
}

/**
 * Refuse a live destructive call unless both `dryRun: false` and
 * `confirm: true` were passed. A dry run passes regardless of `confirm`.
 * Call this first, before any read or write.
 */
export function requireConfirm(
  args: { dryRun: boolean; confirm: boolean },
  what: string,
): void {
  if (!args.dryRun && !args.confirm) {
    throw new Error(
      `${what} is destructive: a live run needs dryRun: false AND confirm: true. Refused before any call.`,
    );
  }
}

/**
 * Write the `plannedChange` record for a dry run and log it. Returns the
 * method result to hand straight back from `execute`.
 */
export async function writePlannedChange(
  context: Pick<AzureMethodContext<unknown>, "logger" | "writeResource">,
  plan: {
    method: string;
    target: string;
    calls: PlannedCall[];
    destructive?: boolean;
    current?: unknown;
    note?: string;
  },
): Promise<{ dataHandles: AzureDataHandle[] }> {
  const record: PlannedChange = {
    method: plan.method,
    target: plan.target,
    destructive: plan.destructive ?? false,
    dryRun: true,
    calls: plan.calls,
    ...(plan.current === undefined
      ? {}
      : { current: redactSecrets(plan.current) }),
    ...(plan.note === undefined ? {} : { note: plan.note }),
    plannedAt: new Date().toISOString(),
  };
  context.logger.info(
    "Dry run: {method} would send {count} call(s) to {target}; nothing sent. Pass dryRun false to apply.",
    { method: plan.method, count: plan.calls.length, target: plan.target },
  );
  const handle = await context.writeResource(
    "plannedChange",
    sanitizeInstanceName(`${plan.method}-${plan.target}`),
    record,
  );
  return { dataHandles: [handle] };
}
