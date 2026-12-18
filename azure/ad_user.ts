import { z } from "npm:zod@4.3.6";
import {
  assertGraphUrl,
  az,
  azOpts,
  type AzureCheckContext,
  type AzureMethodContext,
  DryRunArg,
  type EntraGlobalArgs,
  EntraGlobalArgsSchema,
  graphBaseUrl,
  graphRequest,
  graphToken,
  HTTP_TIMEOUT_MS,
  httpCall,
  isAzAlreadyExists,
  logWarning,
  plannedChangeResource,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";

/**
 * Generate a single-use temporary password that satisfies the Entra default
 * complexity policy (>= 3 of 4 character categories). The value exists only in
 * this process's memory for the duration of one create call — it is never
 * returned, logged, persisted to model data, or written to a vault. The
 * account is created with force-change-on-next-sign-in, so the human replaces
 * it immediately and this value is discarded.
 */
function generateTempPassword(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const body = btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, "");
  // Suffix guarantees upper, lower, digit, and symbol categories.
  return `${body}Aa1!`;
}

// Raw Entra user record (az ad user / Graph): declared fields are the ones
// read by this extension and its workflows; the rest of the payload is kept
// verbatim.
const UserSchema = z
  .object({
    id: z.string(),
    displayName: z.string().optional(),
    userPrincipalName: z.string().optional(),
    givenName: z.string().nullish(),
    surname: z.string().nullish(),
    jobTitle: z.string().nullish(),
    department: z.string().nullish(),
    mail: z.string().nullish(),
    mobilePhone: z.string().nullish(),
    officeLocation: z.string().nullish(),
    businessPhones: z.array(z.string()).optional(),
    preferredLanguage: z.string().nullish(),
    accountEnabled: z.boolean().optional(),
    managerId: z.string().nullish(),
    managerDisplayName: z.string().nullish(),
  })
  .passthrough();

// Raw Entra group-membership record: declared fields are the ones read by
// this extension and its workflows; the rest of the payload is kept verbatim.
const MembershipSchema = z
  .object({
    id: z.string(),
    displayName: z.string().nullish(),
  })
  .passthrough();

const RoleAuditSchema = z
  .object({
    id: z.string(),
    userPrincipalName: z.string().nullish(),
    displayName: z.string().nullish(),
    accountEnabled: z.boolean().nullish(),
    directRoles: z.array(z.string()),
    // Roles reached through a group that itself holds a role assignment. A
    // roleAssignments query filtered by principalId never returns these.
    inheritedRoles: z.array(
      z.object({
        role: z.string(),
        viaGroupId: z.string(),
        viaGroupName: z.string().nullish(),
      }),
    ),
    effectiveRoles: z.array(z.string()),
    // False when any group-membership page could not be read; inheritedRoles
    // and effectiveRoles are then a lower bound, never a clean negative.
    complete: z.boolean(),
    errors: z.array(z.string()),
  });

/**
 * Human-readable detail for a failed Graph response: the Graph error code and
 * message, the start of a non-JSON body, or just the HTTP status.
 */
function graphErrorDetail(status: number, data: unknown): string {
  const d = data as
    | { error?: { code?: string; message?: string }; nonJsonBody?: string }
    | null;
  const parts = `${d?.error?.code ?? ""} ${d?.error?.message ?? ""}`.trim();
  if (parts) return `HTTP ${status} ${parts}`;
  if (d?.nonJsonBody) return `HTTP ${status} ${d.nonJsonBody.slice(0, 300)}`;
  return `HTTP ${status}`;
}

const ListArgs = z.object({
  filter: z
    .string()
    .optional()
    .describe(
      'OData filter, e.g. "startswith(displayName,\'A\')" or "accountEnabled eq true"',
    ),
});

const GetArgs = z.object({
  id: z.string().describe("User principal name or object id"),
});

const SyncArgs = z.object({
  id: z.string().describe("User principal name or object id"),
});

const ListWithManagersArgs = z.object({
  filter: z
    .string()
    .optional()
    .describe(
      'Server-side OData filter, e.g. "accountEnabled eq true" or "department eq \'Engineering\'"',
    ),
  enabledOnly: z
    .boolean()
    .optional()
    .describe(
      "Keep only enabled accounts, applied after the sweep (default false)",
    ),
  requireJobTitle: z
    .boolean()
    .optional()
    .describe(
      "Keep only accounts that carry a jobTitle, which drops most shared mailboxes and service accounts (default false)",
    ),
});

const GetMemberGroupsArgs = z.object({
  id: z.string().describe("User principal name or object id"),
  securityEnabledOnly: z
    .boolean()
    .optional()
    .describe("Return only security-enabled groups (default false)"),
});

const ProvisionArgs = z.object({
  displayName: z.string().describe("User display name"),
  userPrincipalName: z
    .string()
    .describe("UPN / sign-in name (user@verified-domain)"),
  mailNickname: z
    .string()
    .optional()
    .describe("Mail alias; defaults to the UPN local part"),
  jobTitle: z.string().optional().describe("Job title"),
  department: z.string().optional().describe("Department"),
  usageLocation: z
    .string()
    .optional()
    .describe("Two-letter ISO country code (required before licensing)"),
  accountEnabled: z
    .boolean()
    .optional()
    .describe("Whether the account is enabled (default true)"),
  dryRun: DryRunArg,
});

const ListSignInsArgs = z.object({
  userPrincipalName: z.string().describe("User principal name"),
  since: z.string().describe("ISO-8601 start (inclusive)"),
  until: z.string().optional().describe(
    "ISO-8601 end (exclusive); default now",
  ),
  maxItems: z.number().int().min(1).max(100000).default(50000).describe(
    "Stop after this many events (truncated=true when hit)",
  ),
  chunkDays: z.number().int().min(1).max(30).default(3).describe(
    "Query window size in days; Graph times out on long ranges",
  ),
});

const AuditDirectoryRolesArgs = z.object({
  ids: z
    .array(z.string())
    .min(1)
    .describe("User principal names or object ids to audit"),
});

/**
 * `@dougschaefer/azure-ad-user` model — Entra ID (Azure AD) user
 * directory reads, wrapping the `az ad user` CLI. This model is
 * tenant-scoped, not subscription-scoped: authentication uses the
 * active `az login` session and no `--subscription` flag is emitted.
 * list enumerates users (optionally narrowed by an OData `$filter`),
 * get and sync return or refresh one user by UPN or object id, and
 * getMemberGroups resolves the groups a user belongs to for access
 * audits. listWithManagers is the fan-out read: one paged Graph sweep
 * that returns every user with their manager already resolved, so a
 * reporting hierarchy costs a single execution instead of one manager
 * lookup per person. provision creates a new directory user from non-secret
 * profile fields via Microsoft Graph (POST /v1.0/users): it generates
 * a single-use temporary password in-process, sends it in the request
 * body (never in a process argument), creates the account with
 * force-change-on-next-sign-in, and then discards that password — it
 * is never an input, never returned, never logged, never written to
 * model data, and never vaulted. The method persists nothing; the
 * only record of the
 * operation is the non-secret action in swamp's audit trail and the
 * method's structured log (UPN + object id, no credential). This is
 * the deliberate inverse of credential-bearing service-principal or
 * app provisioning, where the minted secret is long-lived and must
 * be captured into a vault.
 */
export const model = {
  type: "@dougschaefer/azure-ad-user",
  version: "2026.12.17.1",
  globalArguments: EntraGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "provision defaults to dryRun: true (plan only, recorded as plannedChange; no password is generated on a dry run). This model has no delete. globalArguments unchanged, so stored attributes carry over as-is. Membership records are now named <user id>--<group id>, so two users' memberships never overwrite each other. listSignIns now rejects an unparseable or inverted since/until window before any call instead of writing zero sign-ins.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.15.1",
      description:
        "No change to this model's arguments, methods or resource data. Every az call now refuses an argument az would read as an @file reference (a value starting with '@', or with '@' right after its first '='); such a value used to make az read a local file into the request.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.17.1",
      description:
        "Adds the backend (cli or api), auth, cloud, clientId, clientSecret and accessToken global arguments (and tenantId where the model is subscription-scoped). " +
        "All are optional or defaulted, so an existing definition keeps running on the az CLI and the az login session unchanged. No change to methods' arguments or to resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    signIns: {
      description:
        "A user's Entra sign-in events over a window, interactive and non-interactive, with source IP, location, app, device and outcome, plus per-IP rollup",
      schema: z.object({
        userPrincipalName: z.string(),
        since: z.string(),
        until: z.string(),
        count: z.number(),
        truncated: z.boolean(),
        byIp: z.array(z.object({
          ip: z.string(),
          location: z.string(),
          count: z.number(),
          first: z.string(),
          last: z.string(),
          apps: z.array(z.string()),
          devices: z.array(z.string()),
          failures: z.number(),
        })),
        signIns: z.array(z.record(z.string(), z.unknown())),
        capturedAt: z.string(),
      }),
      lifetime: "90d",
      garbageCollection: 20,
    },
    user: {
      description: "Entra ID user",
      schema: UserSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    membership: {
      description: "Group a user is a member of",
      schema: MembershipSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    roleAudit: {
      description:
        "Effective directory roles for one principal, direct and group-derived",
      schema: RoleAuditSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List users in the directory. Optionally narrow with an OData $filter.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const cmdArgs = ["ad", "user", "list"];
        if (args.filter) cmdArgs.push("--filter", args.filter);

        const users = (await az(cmdArgs, undefined, azOpts(context))) as Array<
          Record<string, unknown>
        >;

        context.logger.info("Found {count} users", { count: users.length });

        const handles = [];
        for (const u of users) {
          const handle = await context.writeResource(
            "user",
            sanitizeInstanceName((u as Record<string, unknown>).id as string),
            u,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single user by UPN or object id.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        context.logger.info("get: reading {target}", { target: args.id });
        const user = (await az(
          ["ad", "user", "show", "--id", args.id],
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const handle = await context.writeResource(
          "user",
          sanitizeInstanceName(user.id as string),
          user,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description: "Refresh the stored state of a user without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const user = (await az(
          ["ad", "user", "show", "--id", args.id],
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const handle = await context.writeResource(
          "user",
          sanitizeInstanceName(user.id as string),
          user,
        );
        context.logger.info("Synced user {id}", { id: args.id });
        return { dataHandles: [handle] };
      },
    },

    listWithManagers: {
      description:
        "Sweep the whole directory and resolve every user's manager in one paged Graph call (GET /users?$expand=manager), writing one user resource per person with managerId and managerDisplayName flattened onto the record. This is the fan-out alternative to calling getManager once per user: it acquires the model lock a single time and emits the entire reporting hierarchy in one execution, which is what a reporting-structure or org-chart view needs.",
      arguments: ListWithManagersArgs,
      execute: async (
        args: z.infer<typeof ListWithManagersArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const select = [
          "id",
          "displayName",
          "userPrincipalName",
          "givenName",
          "surname",
          "jobTitle",
          "department",
          "mail",
          "officeLocation",
          "accountEnabled",
        ].join(",");

        // Plain $expand=manager needs no advanced-query header; a nested
        // $select inside the expand would require ConsistencyLevel: eventual,
        // which graphRequest does not send. The manager object is trimmed to
        // id and displayName below instead.
        let path: string | null = `/users?$select=${select}&$expand=manager` +
          `&$top=999${
            args.filter ? `&$filter=${encodeURIComponent(args.filter)}` : ""
          }`;

        const raw: Array<Record<string, unknown>> = [];
        let pages = 0;
        while (path) {
          const { status, data } = await graphRequest(
            "GET",
            path,
            undefined,
            azOpts(context),
          );
          if (status !== 200) {
            throw new Error(
              `Graph user sweep failed: ${graphErrorDetail(status, data)}`,
            );
          }
          const body = data as {
            value?: Array<Record<string, unknown>>;
            "@odata.nextLink"?: string;
          };
          raw.push(...(body.value ?? []));
          pages++;
          const next = body["@odata.nextLink"];
          // nextLink is absolute; graphRequest re-applies the v1.0 prefix.
          path = next ? next.replace(/^https:\/\/[^/]+\/v1\.0/, "") : null;
        }

        const users = raw
          .filter((u) => !args.enabledOnly || u.accountEnabled === true)
          .filter((u) =>
            !args.requireJobTitle ||
            typeof u.jobTitle === "string" && u.jobTitle.trim() !== ""
          )
          .map((u) => {
            const manager = u.manager as
              | { id?: string; displayName?: string }
              | null
              | undefined;
            const { manager: _dropped, ...rest } = u;
            return {
              ...rest,
              managerId: manager?.id ?? null,
              managerDisplayName: manager?.displayName ?? null,
            };
          });

        const rooted = users.filter((u) => u.managerId === null).length;
        context.logger.info(
          "Swept {count} users across {pages} pages; {managed} have a manager, {rooted} have none",
          {
            count: users.length,
            pages,
            managed: users.length - rooted,
            rooted,
          },
        );

        const handles = [];
        for (const u of users) {
          const handle = await context.writeResource(
            "user",
            sanitizeInstanceName((u as Record<string, unknown>).id as string),
            u,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getMemberGroups: {
      description: "List the groups a user is a member of (for access review).",
      arguments: GetMemberGroupsArgs,
      execute: async (
        args: z.infer<typeof GetMemberGroupsArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const cmdArgs = ["ad", "user", "get-member-groups", "--id", args.id];
        if (args.securityEnabledOnly) cmdArgs.push("--security-enabled-only");

        const groups = (await az(cmdArgs, undefined, azOpts(context))) as Array<
          Record<string, unknown>
        >;

        context.logger.info("User {id} is a member of {count} groups", {
          id: args.id,
          count: groups.length,
        });

        const handles = [];
        for (const grp of groups) {
          const handle = await context.writeResource(
            "membership",
            sanitizeInstanceName(`${args.id}--${grp.id as string}`),
            grp,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    provision: {
      description:
        "Create a directory user from non-secret profile fields via Microsoft Graph (POST /v1.0/users). A single-use temp password is generated in-process and placed in the request body (never in process arguments), the account is created with force-change-on-next-sign-in, and the password is then discarded — never an input, returned, logged, persisted, or vaulted. The method persists nothing. dryRun defaults true: a dry run generates no password, sends nothing, and records the POST with the password profile redacted.",
      arguments: ProvisionArgs,
      execute: async (
        args: z.infer<typeof ProvisionArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        // Fall back to the UPN local part when mailNickname is omitted or
        // passed empty (e.g. an unset optional workflow input).
        const mailNickname = args.mailNickname?.trim() ||
          args.userPrincipalName.split("@")[0];
        // In a dry run no password is generated at all; the plan records a
        // placeholder (and httpCall redacts the whole passwordProfile).
        const tempPassword = args.dryRun
          ? "<redacted>"
          : generateTempPassword();

        const body: Record<string, unknown> = {
          accountEnabled: args.accountEnabled ?? true,
          displayName: args.displayName,
          userPrincipalName: args.userPrincipalName,
          mailNickname,
          passwordProfile: {
            forceChangePasswordNextSignIn: true,
            password: tempPassword,
          },
        };
        if (args.jobTitle) body.jobTitle = args.jobTitle;
        if (args.department) body.department = args.department;
        if (args.usageLocation) body.usageLocation = args.usageLocation;

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "provision",
            target: args.userPrincipalName,
            calls: [
              httpCall("POST", "https://graph.microsoft.com/v1.0/users", body),
            ],
          });
        }

        const { status, data } = await graphRequest(
          "POST",
          "/users",
          body,
          azOpts(context),
        );

        if (status === 201) {
          const user = data as Record<string, unknown>;
          // Non-secret confirmation only. The temp password never appears in
          // this log, the Graph response, or any persistence.
          context.logger.info(
            "Provisioned user {upn} (objectId {id}) via Graph; temp password set with force-change-on-next-sign-in and discarded",
            { upn: args.userPrincipalName, id: user.id },
          );
        } else {
          const detail = graphErrorDetail(status, data);
          // Graph error bodies never echo the request password.
          if (isAzAlreadyExists(detail)) {
            context.logger.info("User {upn} already exists — no change", {
              upn: args.userPrincipalName,
            });
          } else {
            throw new Error(
              `Graph create user failed for ${args.userPrincipalName}: ${detail}`,
            );
          }
        }

        // Persist nothing: no user information is kept inside the model.
        return { dataHandles: [] };
      },
    },

    listSignIns: {
      description:
        "List a user's Entra sign-ins (interactive and non-interactive, Graph beta auditLogs/signIns) for a date window, with IP, location, app, device, MFA and CA outcome, and a per-IP rollup for spotting use from unfamiliar places. Needs AuditLog.Read.All and an Entra ID P1/P2 tenant; the signed-in az account needs the Reports Reader, Security Reader, or Global Reader role.",
      arguments: ListSignInsArgs,
      execute: async (
        args: {
          userPrincipalName: string;
          since: string;
          until?: string;
          maxItems: number;
          chunkDays: number;
        },
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const until = args.until ?? new Date().toISOString();
        // Reject an unparseable or inverted window before any call: a NaN
        // bound would skip the loop and write "0 sign-ins", a false negative.
        const startMs = new Date(args.since).getTime();
        const endMs = new Date(until).getTime();
        if (Number.isNaN(startMs)) {
          throw new Error(
            `since "${args.since}" is not a valid ISO-8601 date-time; nothing was queried`,
          );
        }
        if (Number.isNaN(endMs)) {
          throw new Error(
            `until "${until}" is not a valid ISO-8601 date-time; nothing was queried`,
          );
        }
        if (endMs <= startMs) {
          throw new Error(
            `until (${until}) must be after since (${args.since}); nothing was queried`,
          );
        }
        // Filter on the object id: the sign-in log stores UPNs lowercased and
        // its eq filter is case-sensitive, so a mixed-case UPN silently
        // matches nothing.
        context.logger.info("Listing sign-ins for {upn} from {since}", {
          upn: args.userPrincipalName,
          since: args.since,
        });
        const who = await graphRequest(
          "GET",
          `/users/${encodeURIComponent(args.userPrincipalName)}?$select=id`,
          undefined,
          azOpts(context),
        );
        const userId = (who.data as { id?: string } | null)?.id;
        if (who.status !== 200 || !userId) {
          throw new Error(
            `Could not resolve ${args.userPrincipalName}: ${
              graphErrorDetail(who.status, who.data)
            }`,
          );
        }
        const token = await graphToken(azOpts(context));
        const out: Record<string, unknown>[] = [];
        let truncated = false;
        // One query over months times out (HTTP 504), so walk the range in
        // windows of chunkDays, retrying a window that times out.
        const step = args.chunkDays * 86_400_000;
        windows: for (let w = startMs; w < endMs; w += step) {
          const wEnd = Math.min(w + step, endMs);
          const filter =
            `userId eq '${userId}' and createdDateTime ge ${
              new Date(w).toISOString()
            } and createdDateTime lt ${new Date(wEnd).toISOString()} and ` +
            `(signInEventTypes/any(t: t eq 'interactiveUser' or t eq 'nonInteractiveUser'))`;
          let url: string | null = `${await graphBaseUrl(
            azOpts(context),
          )}/beta/auditLogs/signIns?$top=500&$filter=${
            encodeURIComponent(filter)
          }`;
          let attempts = 0;
          while (url) {
            // nextLinks come from the response: keep the token on Graph.
            await assertGraphUrl(url, azOpts(context));
            const res = await fetch(url, {
              headers: { Authorization: `Bearer ${token}` },
              signal: context.signal
                ? AbortSignal.any([
                  AbortSignal.timeout(HTTP_TIMEOUT_MS),
                  context.signal,
                ])
                : AbortSignal.timeout(HTTP_TIMEOUT_MS),
            });
            const text = await res.text();
            if (
              [429, 500, 502, 503, 504].includes(res.status) && attempts < 4
            ) {
              attempts++;
              await new Promise((r) => setTimeout(r, 5000 * attempts));
              continue;
            }
            if (!res.ok) {
              throw new Error(
                `Graph signIns (${
                  new Date(w).toISOString().slice(0, 10)
                }) -> HTTP ${res.status}: ${text.slice(0, 300)}`,
              );
            }
            attempts = 0;
            const body = JSON.parse(text) as {
              value?: Record<string, unknown>[];
              "@odata.nextLink"?: string;
            };
            for (const s of body.value ?? []) {
              const loc = (s.location ?? {}) as Record<string, string>;
              const dev = (s.deviceDetail ?? {}) as Record<string, unknown>;
              const st = (s.status ?? {}) as Record<string, unknown>;
              out.push({
                time: s.createdDateTime,
                ip: s.ipAddress,
                location: [loc.city, loc.state, loc.countryOrRegion].filter(
                  Boolean,
                ).join(", "),
                app: s.appDisplayName,
                resource: s.resourceDisplayName,
                clientApp: s.clientAppUsed,
                interactive: s.isInteractive,
                eventTypes: s.signInEventTypes,
                device: dev.displayName ?? "",
                deviceId: dev.deviceId ?? "",
                os: dev.operatingSystem ?? "",
                browser: dev.browser ?? "",
                compliant: dev.isCompliant ?? null,
                trustType: dev.trustType ?? "",
                errorCode: st.errorCode ?? 0,
                failureReason: st.failureReason ?? "",
                mfa: s.authenticationRequirement,
                caStatus: s.conditionalAccessStatus,
                riskLevel: s.riskLevelDuringSignIn,
                userAgent: s.userAgent ?? "",
              });
              if (out.length >= args.maxItems) {
                truncated = true;
                break windows;
              }
            }
            url = body["@odata.nextLink"] ?? null;
          }
          context.logger.info("{upn}: through {d}, {n} sign-ins", {
            upn: args.userPrincipalName,
            d: new Date(wEnd).toISOString().slice(0, 10),
            n: out.length,
          });
        }
        const ips = new Map<string, {
          ip: string;
          location: string;
          count: number;
          first: string;
          last: string;
          apps: Set<string>;
          devices: Set<string>;
          failures: number;
        }>();
        for (const s of out) {
          const ip = String(s.ip ?? "");
          const t = String(s.time ?? "");
          const e = ips.get(ip) ?? {
            ip,
            location: String(s.location ?? ""),
            count: 0,
            first: t,
            last: t,
            apps: new Set<string>(),
            devices: new Set<string>(),
            failures: 0,
          };
          e.count++;
          if (t < e.first) e.first = t;
          if (t > e.last) e.last = t;
          e.apps.add(String(s.app ?? ""));
          e.devices.add(String(s.device || s.os || "unknown device"));
          if (Number(s.errorCode) !== 0) e.failures++;
          ips.set(ip, e);
        }
        const byIp = [...ips.values()].sort((a, b) => b.count - a.count).map(
          (e) => ({
            ...e,
            apps: [...e.apps].sort(),
            devices: [...e.devices].sort(),
          }),
        );
        const handle = await context.writeResource(
          "signIns",
          sanitizeInstanceName(`signins-${args.userPrincipalName}`),
          {
            userPrincipalName: args.userPrincipalName,
            since: args.since,
            until,
            count: out.length,
            truncated,
            byIp,
            signIns: out,
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info(
          "{upn}: {n} sign-ins from {ips} IPs{t}",
          {
            upn: args.userPrincipalName,
            n: out.length,
            ips: byIp.length,
            t: truncated ? " (truncated)" : "",
          },
        );
        return { dataHandles: [handle] };
      },
    },

    auditDirectoryRoles: {
      description:
        "Resolve the effective directory roles held by one or more principals — direct assignments plus roles inherited through group membership — in a single pass. A roleAssignments query filtered by principalId returns only direct grants, so a privilege audit that stops there silently misses every role a user holds via a role-assignable group. Fans out over all supplied principals against one cached tenant-wide assignment sweep.",
      arguments: AuditDirectoryRolesArgs,
      execute: async (
        args: z.infer<typeof AuditDirectoryRolesArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        // One tenant-wide sweep, reused for every principal. Filtering per
        // principal would cost a round trip each and still miss group-derived
        // roles, which is the whole point of this method.
        context.logger.info(
          "Auditing directory roles for {count} principal(s)",
          {
            count: args.ids.length,
          },
        );
        const opts = azOpts(context);
        const assignments: Array<{ principalId: string; role: string }> = [];
        let path: string | null =
          "/roleManagement/directory/roleAssignments?$expand=roleDefinition&$top=999";
        while (path) {
          const { status, data } = await graphRequest(
            "GET",
            path,
            undefined,
            opts,
          );
          if (status !== 200) {
            throw new Error(
              `Directory role sweep failed: ${graphErrorDetail(status, data)}`,
            );
          }
          const body = data as {
            value?: Array<
              {
                principalId?: string;
                roleDefinition?: { displayName?: string };
              }
            >;
            "@odata.nextLink"?: string;
          };
          for (const a of body.value ?? []) {
            if (a.principalId && a.roleDefinition?.displayName) {
              assignments.push({
                principalId: a.principalId,
                role: a.roleDefinition.displayName,
              });
            }
          }
          const next = body["@odata.nextLink"];
          path = next ? next.replace(/^https:\/\/[^/]+\/v1\.0/, "") : null;
        }

        const byPrincipal = new Map<string, string[]>();
        for (const a of assignments) {
          const list = byPrincipal.get(a.principalId) ?? [];
          list.push(a.role);
          byPrincipal.set(a.principalId, list);
        }

        context.logger.info(
          "Swept {count} directory role assignments across {principals} principals",
          { count: assignments.length, principals: byPrincipal.size },
        );

        const handles = [];
        for (const ident of args.ids) {
          const userRes = await graphRequest(
            "GET",
            `/users/${encodeURIComponent(ident)}` +
              `?$select=id,userPrincipalName,displayName,accountEnabled`,
            undefined,
            opts,
          );
          if (userRes.status !== 200) {
            throw new Error(
              `Could not resolve principal '${ident}': ${
                graphErrorDetail(userRes.status, userRes.data)
              }`,
            );
          }
          const user = userRes.data as {
            id: string;
            userPrincipalName?: string;
            displayName?: string;
            accountEnabled?: boolean;
          };

          const directRoles = (byPrincipal.get(user.id) ?? []).sort();

          // Group-derived roles: any group in the transitive closure that
          // itself holds a role assignment passes that role to the member.
          const inheritedRoles: Array<
            { role: string; viaGroupId: string; viaGroupName?: string | null }
          > = [];
          // A membership page that cannot be read (403, throttling past the
          // retries) is recorded and flagged, never silently dropped: the
          // roles found so far are then a lower bound, not the answer.
          const errors: string[] = [];
          let gpath: string | null =
            `/users/${user.id}/transitiveMemberOf?$top=999`;
          while (gpath) {
            const { status, data } = await graphRequest(
              "GET",
              gpath,
              undefined,
              opts,
            );
            if (status !== 200) {
              errors.push(
                `transitiveMemberOf lookup failed: ${
                  graphErrorDetail(status, data)
                }`,
              );
              logWarning(
                context.logger,
                "{upn}: group membership could not be read ({detail}); inherited roles are incomplete",
                {
                  upn: user.userPrincipalName ?? user.id,
                  detail: graphErrorDetail(status, data),
                },
              );
              break;
            }
            const body = data as {
              value?: Array<
                {
                  id?: string;
                  displayName?: string;
                  "@odata.type"?: string;
                }
              >;
              "@odata.nextLink"?: string;
            };
            for (const obj of body.value ?? []) {
              if (obj["@odata.type"] !== "#microsoft.graph.group") continue;
              if (!obj.id) continue;
              for (const role of byPrincipal.get(obj.id) ?? []) {
                inheritedRoles.push({
                  role,
                  viaGroupId: obj.id,
                  viaGroupName: obj.displayName,
                });
              }
            }
            const next = body["@odata.nextLink"];
            gpath = next ? next.replace(/^https:\/\/[^/]+\/v1\.0/, "") : null;
          }

          const effectiveRoles = [
            ...new Set([...directRoles, ...inheritedRoles.map((r) => r.role)]),
          ].sort();

          context.logger.info(
            "{upn}: {direct} direct, {inherited} inherited, {effective} effective roles",
            {
              upn: user.userPrincipalName ?? user.id,
              direct: directRoles.length,
              inherited: inheritedRoles.length,
              effective: effectiveRoles.length,
            },
          );

          const handle = await context.writeResource(
            "roleAudit",
            sanitizeInstanceName(user.id),
            {
              id: user.id,
              userPrincipalName: user.userPrincipalName,
              displayName: user.displayName,
              accountEnabled: user.accountEnabled,
              directRoles,
              inheritedRoles,
              effectiveRoles,
              complete: errors.length === 0,
              errors,
            },
          );
          handles.push(handle);
        }

        return { dataHandles: handles };
      },
    },
  },

  checks: {
    "directory-access": {
      description:
        "Verify the active az login session can reach the Entra directory before provisioning a user.",
      labels: ["live"],
      appliesTo: ["provision"],
      execute: async (context: AzureCheckContext<EntraGlobalArgs>) => {
        try {
          await az(["ad", "signed-in-user", "show"], undefined, {
            ...azOpts(context),
            timeoutMs: 60_000,
          });
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [
              `No Entra directory access from the active az session: ${
                String(err)
              }`,
            ],
          };
        }
      },
    },
  },
};
