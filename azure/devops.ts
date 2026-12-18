import { z } from "npm:zod@4.3.6";
import {
  asAzOpts,
  az,
  azCall,
  type AzOptions,
  azOpts,
  type AzureMethodContext,
  ConfirmArg,
  DryRunArg,
  HTTP_TIMEOUT_MS,
  httpRetryPolicy,
  logWarning,
  type PlannedCall,
  plannedChangeResource,
  requireConfirm,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";

/**
 * Why an organization URL is not acceptable, or undefined when it is. Only
 * https URLs on dev.azure.com (with an organization path segment) or
 * <org>.visualstudio.com are accepted: every call sends the signed-in user's
 * Azure DevOps token to this host, so it must never point anywhere else.
 */
export function organizationUrlProblem(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "is not a URL";
  }
  if (url.protocol !== "https:") return "must use https";
  if (url.username || url.password) return "must not carry credentials";
  if (url.search || url.hash) return "must not carry a query or fragment";
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);
  if (host === "dev.azure.com") {
    return segments.length === 1
      ? undefined
      : "must be https://dev.azure.com/<organization>";
  }
  if (/^[a-z0-9][a-z0-9-]*\.visualstudio\.com$/.test(host)) {
    return segments.length === 0
      ? undefined
      : "must be https://<organization>.visualstudio.com";
  }
  return "must be on dev.azure.com or <organization>.visualstudio.com";
}

/** Throw unless `organization` passes {@link organizationUrlProblem}. */
function assertOrganizationUrl(organization: unknown): void {
  const problem = typeof organization === "string"
    ? organizationUrlProblem(organization)
    : "is missing";
  if (problem) {
    throw new Error(
      `organization ${problem} (got ${
        JSON.stringify(organization)
      }); refused before any call`,
    );
  }
}

const DevOpsGlobalArgsSchema = z.object({
  organization: z
    .string()
    .refine(
      // A `${{ ... }}` expression is resolved by swamp before a method runs;
      // the resolved value is checked again at the start of every method.
      (v) => /^\s*\$\{\{[\s\S]*\}\}\s*$/.test(v) || !organizationUrlProblem(v),
      {
        message:
          "organization must be https://dev.azure.com/<organization> or https://<organization>.visualstudio.com",
      },
    )
    .describe(
      "Azure DevOps organization URL (https://dev.azure.com/<org> or https://<org>.visualstudio.com). Use: ${{ vault.get('azure-devops', 'ORG_URL') }}",
    ),
  project: z
    .string()
    .optional()
    .describe("Default project name for operations that require one"),
});

/**
 * Build the common `--org` and `--project` arguments for `az devops`
 * invocations, prepending them to a method-specific base argv.
 */
function devopsArgs(
  baseArgs: string[],
  g: { organization: string; project?: string },
  projectOverride?: string,
): string[] {
  const args = [...baseArgs, "--org", g.organization];
  const proj = projectOverride || g.project;
  if (proj) args.push("--project", proj);
  return args;
}

/**
 * Escape a value for a single-quoted WIQL or OData string literal: both
 * languages escape an embedded quote by doubling it, so a project or user name
 * containing `'` cannot end the literal early and break (or alter) the query.
 */
function quoteLiteral(value: string | undefined): string {
  return String(value ?? "").replace(/'/g, "''");
}

/**
 * Build `--org` only, for the organization-scoped commands that reject
 * `--project` outright (`az devops project list` errors with "unrecognized
 * arguments" rather than ignoring it). Using {@link devopsArgs} for these
 * breaks any instance that sets a default project.
 */
function orgArgs(
  baseArgs: string[],
  g: { organization: string },
): string[] {
  return [...baseArgs, "--org", g.organization];
}

// Raw Azure DevOps record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const ProjectSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    state: z.string(),
    visibility: z.string(),
    description: z.string().optional(),
  })
  .passthrough();

/** One paged list run (built by this extension; strict). */
const ListRunSchema = z.object({
  method: z.string(),
  scope: z.string().describe("Organization, or organization/project"),
  count: z.number(),
  pages: z.number(),
  truncated: z.boolean(),
  listedAt: z.string(),
});

// Raw Azure DevOps record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const RepoSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    project: z.record(z.string(), z.unknown()).optional(),
    defaultBranch: z.string().optional(),
    remoteUrl: z.string().optional(),
    size: z.number().optional(),
  })
  .passthrough();

// Raw Azure DevOps record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const PipelineSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    folder: z.string().optional(),
    revision: z.number().optional(),
  })
  .passthrough();

// Raw Azure DevOps record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const BuildSchema = z
  .object({
    id: z.number(),
    buildNumber: z.string().optional(),
    status: z.string().optional(),
    result: z.string().optional(),
    sourceBranch: z.string().optional(),
    startTime: z.string().optional(),
    finishTime: z.string().optional(),
    requestedBy: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

// Raw Azure DevOps record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const WorkItemSchema = z
  .object({
    id: z.number(),
    // Work item fields keyed by reference name (System.Title, System.State,
    // ...), kept verbatim.
    fields: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const RollupSchema = z
  .object({
    project: z.string(),
    dryRun: z.boolean(),
    scanned: z.number(),
    changed: z.number(),
    failed: z.number().describe(
      "Parent updates that failed on a live run (each change carries its error)",
    ),
    complete: z.boolean().describe(
      "False when any live parent update failed",
    ),
    changes: z.array(
      z.object({
        id: z.number(),
        type: z.string(),
        title: z.string(),
        from: z.string(),
        to: z.string(),
        applied: z.boolean(),
        error: z.string().optional(),
      }),
    ),
  });

const ProjectMembersSchema = z
  .object({
    project: z.string(),
    group: z.string(),
    capturedAt: z.string(),
    count: z.number(),
    members: z.array(
      z.object({
        displayName: z.string(),
        email: z.string(),
        descriptor: z.string(),
        via: z.string().describe(
          "The group the person was found in — the named group itself or a group nested inside it",
        ),
      }),
    ),
  });

const GroupMembershipSchema = z
  .object({
    project: z.string(),
    group: z.string(),
    user: z.string(),
    outcome: z.enum(["added", "already-member"]),
    appliedAt: z.string(),
  });

const WorkItemPlanSchema = z
  .object({
    project: z.string(),
    dryRun: z.boolean(),
    scanned: z.number(),
    editableCreators: z.array(z.string()),
    failed: z.number().describe("Plan entries whose outcome is failed"),
    complete: z.boolean().describe("False when any plan entry failed"),
    results: z.array(
      z.object({
        op: z.enum(["create", "move", "update"]),
        key: z.string().optional(),
        id: z.number().optional(),
        type: z.string().optional(),
        title: z.string().optional(),
        parent: z.number().optional(),
        outcome: z.enum([
          "created",
          "moved",
          "updated",
          "exists",
          "unchanged",
          "planned",
          "refused",
          "failed",
        ]),
        reason: z.string().optional(),
        refusedLinks: z.array(z.string()).optional(),
        stateFrom: z.string().optional(),
        stateTo: z.string().optional(),
        assignedFrom: z.string().optional().describe(
          "Assignee before the update (display name), absent when unassigned",
        ),
        assignedTo: z.string().optional().describe(
          "Assignee the update sets; empty string means unassigned",
        ),
        commentsAdded: z.number().optional(),
        commentsAlreadyPresent: z.number().optional(),
      }),
    ),
  });

const WorkItemSnapshotSchema = z
  .object({
    project: z.string(),
    capturedAt: z.string(),
    count: z.number(),
    items: z.array(
      z.object({
        id: z.number(),
        type: z.string(),
        title: z.string(),
        state: z.string(),
        parent: z.number().optional(),
        createdBy: z.string().optional(),
        createdByEmail: z.string().optional(),
        assignedTo: z.string().optional(),
        assignedToEmail: z.string().optional(),
        tags: z.string().optional(),
      }),
    ),
  });

// Raw Azure DevOps record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const ServiceConnectionSchema = z
  .object({
    id: z.string(),
    // Absent on some endpoint types; the instance name falls back to the id.
    name: z.string().optional(),
    type: z.string().optional(),
    url: z.string().nullish(),
    isReady: z.boolean().optional(),
    owner: z.string().nullish(),
    createdBy: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

// Raw Azure DevOps record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const VariableGroupSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    type: z.string().optional(),
    description: z.string().nullish(),
    isShared: z.boolean().optional(),
    variables: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

// Raw Azure DevOps record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
/** A reviewer createPullRequests added, planned or could not resolve. */
const ReviewerOutcomeSchema = z.object({
  reviewer: z.string(),
  required: z.boolean(),
});

const PullRequestSchema = z
  .object({
    pullRequestId: z.number(),
    title: z.string().optional(),
    status: z.string().optional(),
    isDraft: z.boolean().optional(),
    sourceRefName: z.string().optional(),
    targetRefName: z.string().optional(),
    creationDate: z.string().optional(),
    createdBy: z.record(z.string(), z.unknown()).optional(),
    repository: z.record(z.string(), z.unknown()).optional(),
    reviewersAdded: z.array(ReviewerOutcomeSchema).optional(),
    reviewersPlanned: z.array(ReviewerOutcomeSchema).optional(),
    reviewersUnresolved: z.array(ReviewerOutcomeSchema).optional(),
    reviewersNotPromoted: z.array(z.string()).optional(),
  })
  .passthrough();

// Raw Azure DevOps record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const AgentPoolSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    poolType: z.string().optional(),
    isHosted: z.boolean().optional(),
    size: z.number().optional(),
  })
  .passthrough();

// Raw Azure DevOps record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const SecurityGroupSchema = z
  .object({
    displayName: z.string().optional(),
    principalName: z.string().optional(),
    descriptor: z.string().optional(),
    origin: z.string().optional(),
    subjectKind: z.string().optional(),
  })
  .passthrough();

const GroupRuleSchema = z
  .object({
    id: z.string().optional(),
    displayName: z.string().optional(),
    principalName: z.string().optional(),
    origin: z.string().optional(),
    status: z.string().optional(),
    accessLevel: z.string().nullable().optional(),
    projectCount: z.number(),
    projects: z.array(
      z.object({
        id: z.string().optional(),
        name: z.string().optional(),
        groupType: z.string().optional(),
      }),
    ),
    capturedAt: z.string(),
  });

const GroupRuleCoverageSchema = z
  .object({
    organization: z.string(),
    projectCount: z.number(),
    ruleCount: z.number(),
    expectedGroupType: z.string(),
    rules: z.array(
      z.object({
        groupId: z.string().optional(),
        displayName: z.string().optional(),
        covered: z.number(),
        missingCount: z.number(),
        missing: z.array(z.string()),
      }),
    ),
    // Projects absent from EVERY rule — the ones with no default access at all.
    missingFromAllRules: z.array(z.string()),
    projectsTruncated: z.boolean().describe(
      "True when the project listing hit its page cap: coverage is partial",
    ),
    capturedAt: z.string(),
  });

/** Outcome of one batched entitlement PATCH (at most 50 operations). */
const EntitlementBatchSchema = z.object({
  size: z.number(),
  isSuccess: z.boolean().optional(),
  status: z.string().optional(),
  error: z.string().optional(),
});

const UserEntitlementUpdateSchema = z
  .object({
    organization: z.string(),
    user: z.string(),
    userId: z.string().optional(),
    dryRun: z.boolean(),
    groupType: z.string(),
    mirroredFrom: z.string().nullable().optional(),
    added: z.array(z.string()).describe(
      "Dry run: the projects that would be added. Live: the projects whose batch succeeded.",
    ),
    failedProjects: z.array(z.string()).optional().describe(
      "Live: projects whose batch failed",
    ),
    alreadyPresent: z.array(z.string()),
    isSuccess: z.boolean().optional().describe(
      "Live: true only when every batch succeeded",
    ),
    status: z.string().optional(),
    batches: z.array(EntitlementBatchSchema).optional(),
    errors: z.array(z.unknown()).optional(),
    capturedAt: z.string(),
  });

/** One person's outcome in an addUserEntitlements run. */
const UserInviteResultSchema = z.object({
  user: z.string(),
  outcome: z.enum(["alreadyExists", "wouldAdd", "added", "failed"]),
  userId: z.string().nullable().optional(),
  errors: z.array(z.unknown()).optional(),
});

const UserInviteSchema = z.object({
  organization: z.string(),
  dryRun: z.boolean(),
  accessLevel: z.string(),
  groupType: z.string(),
  projects: z.array(z.string()),
  users: z.array(UserInviteResultSchema),
  complete: z.boolean().describe("False when any live invite failed"),
  failed: z.number(),
  capturedAt: z.string(),
});

/** One group rule's outcome in an addProjectsToGroupRules run. */
const GroupRuleResultSchema = z.object({
  groupId: z.string().optional(),
  displayName: z.string().optional(),
  added: z.array(z.string()).describe(
    "Dry run: the projects that would be added. Live: the projects whose batch succeeded.",
  ),
  failedProjects: z.array(z.string()).optional(),
  alreadyPresent: z.array(z.string()),
  isSuccess: z.boolean().optional().describe(
    "Live: true only when every batch for this rule succeeded",
  ),
  status: z.string().optional(),
  batches: z.array(EntitlementBatchSchema).optional(),
  errors: z.array(z.unknown()).optional(),
});

const GroupRuleUpdateSchema = z.object({
  organization: z.string(),
  dryRun: z.boolean(),
  groupType: z.string(),
  complete: z.boolean().describe("False when any live rule update failed"),
  failedRules: z.number(),
  results: z.array(GroupRuleResultSchema),
  capturedAt: z.string(),
});

/** Azure DevOps' AAD resource id — the audience every ADO REST call needs. */
const ADO_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";

/**
 * Entitlement PATCH bodies are capped server-side: more than 50 JSON Patch
 * operations in one request fails with "There can not be more than 50
 * operations processed." Mirroring a group rule onto a user routinely exceeds
 * that, so every patch is split into batches of this size.
 */
const MAX_PATCH_OPS = 50;

/**
 * Upper bound on comment pages (200 comments each) read to de-duplicate
 * comments before posting. Past it the update fails rather than risk posting
 * a comment twice.
 */
const MAX_COMMENT_PAGES = 25;

/**
 * Upper bound on `az devops project list` pages (100 projects each). Past it
 * the listing is recorded as truncated.
 */
const MAX_PROJECT_PAGES = 50;

/** Pull requests requested per `az repos pr list` page. */
const PR_PAGE_SIZE = 100;

/** Every project in the organization, plus whether the pager was capped. */
interface ProjectListing {
  projects: Array<Record<string, unknown>>;
  pages: number;
  truncated: boolean;
}

/**
 * List every project in the organization. `az devops project list` returns
 * at most 100 projects per call (`--top` default) and hands back a
 * `continuationToken` for the rest, so this follows the token until it is
 * empty, or until {@link MAX_PROJECT_PAGES} pages, when the result is marked
 * truncated.
 */
async function listAllProjects(
  g: { organization: string },
  signal?: AbortSignal | AzOptions,
): Promise<ProjectListing> {
  const projects: Array<Record<string, unknown>> = [];
  let token: string | undefined;
  let pages = 0;
  do {
    const args = ["devops", "project", "list", "--top", "100"];
    if (token) args.push("--continuation-token", token);
    const page = (await az(orgArgs(args, g), undefined, asAzOpts(signal))) as
      | Record<string, unknown>
      | Array<Record<string, unknown>>
      | null;
    pages++;
    if (Array.isArray(page)) {
      projects.push(...page);
      token = undefined;
    } else {
      projects.push(
        ...((page?.value ?? []) as Array<Record<string, unknown>>),
      );
      const next = page?.continuationToken;
      token = typeof next === "string" && next !== "" ? next : undefined;
    }
  } while (token && pages < MAX_PROJECT_PAGES);
  return { projects, pages, truncated: token !== undefined };
}

/**
 * Refuse a write that names projects the (possibly truncated) listing did not
 * return, or that targets every project when the listing was truncated.
 */
function requireKnownProjects(
  listing: ProjectListing,
  idByName: Map<string, string>,
  wanted: string[] | undefined,
): void {
  if (!wanted?.length) {
    if (listing.truncated) {
      throw new Error(
        `The project listing was truncated after ${listing.pages} pages; refusing to act on "every project". Name the projects explicitly.`,
      );
    }
    return;
  }
  const unknown = wanted.filter((p) => !idByName.has(p));
  if (unknown.length) {
    throw new Error(
      `Unknown project(s): ${unknown.join(", ")}${
        listing.truncated
          ? ` (the project listing was truncated after ${listing.pages} pages)`
          : ""
      }`,
    );
  }
}

/**
 * True when an az devops error says the Git repository itself does not exist
 * (TF401019). A missing project (TF200016) is a wrong scope, not "already
 * deleted", and is deliberately not matched.
 */
/** True for "this project does not exist" (TF200016 / VS800075). */
function isProjectNotFound(err: unknown): boolean {
  return /TF200016|VS800075|project[^\n]*does not exist/i.test(String(err));
}

/**
 * Read a project by name, or null when the service says it does not exist.
 * Any other failure (auth, throttling, network) is rethrown.
 */
async function readProject(
  g: { organization: string },
  name: string,
  signal?: AbortSignal | AzOptions,
): Promise<Record<string, unknown> | null> {
  try {
    return (await az(
      orgArgs(["devops", "project", "show", "--project", name], g),
      undefined,
      asAzOpts(signal),
    )) as Record<string, unknown> | null;
  } catch (err) {
    if (isProjectNotFound(err)) return null;
    throw err;
  }
}

function isRepoNotFound(err: unknown): boolean {
  const msg = String(err);
  return /TF401019/.test(msg) && !/TF200016/.test(msg);
}

/**
 * True when an existing pull request's completion options differ from the
 * declared ones (merge strategy or delete-source-branch).
 */
function completionOptionsDiffer(
  have: unknown,
  want: { deleteSourceBranch: boolean; mergeStrategy: string },
): boolean {
  const h = (have ?? {}) as Record<string, unknown>;
  return (h.deleteSourceBranch ?? false) !== want.deleteSourceBranch ||
    String(h.mergeStrategy ?? "").toLowerCase() !==
      want.mergeStrategy.toLowerCase();
}

/** One reviewer a pull request should carry, as declared. */
interface DeclaredReviewer {
  reviewer: string;
  required: boolean;
  /** Already on the pull request as optional; this add promotes it. */
  promotion?: boolean;
}

/** A reviewer as az reported it after an add: its name and required flag. */
interface ReviewerOutcome {
  reviewer: string;
  required: boolean;
}

/**
 * Merge the declared required and optional reviewer lists into one list,
 * dropping case-insensitive duplicates. A reviewer named in both lists is
 * kept once, as required; `promoted` lists those names so the caller can say
 * so.
 */
export function declaredReviewers(
  required: string[] | undefined,
  optional: string[] | undefined,
): { reviewers: DeclaredReviewer[]; promoted: string[] } {
  const byKey = new Map<string, DeclaredReviewer>();
  const promoted: string[] = [];
  for (const r of required ?? []) {
    const key = r.trim().toLowerCase();
    if (!byKey.has(key)) byKey.set(key, { reviewer: r.trim(), required: true });
  }
  for (const r of optional ?? []) {
    const key = r.trim().toLowerCase();
    if (byKey.has(key)) {
      if (byKey.get(key)!.required && !promoted.includes(r.trim())) {
        promoted.push(r.trim());
      }
      continue;
    }
    byKey.set(key, { reviewer: r.trim(), required: false });
  }
  return { reviewers: [...byKey.values()], promoted };
}

/**
 * The names a pull-request reviewer identity answers to, lower-cased: its
 * identity id, its unique name (UPN or mail for a person) and, only when the
 * display name is qualified with this pull request's project
 * (`[Project]\Team`), that qualified name and the bare team name. A display
 * name alone never matches: two people, or a team in another project, can
 * share one.
 */
export function reviewerKeys(
  reviewer: Record<string, unknown>,
  project: string,
): string[] {
  const keys: string[] = [];
  for (const v of [reviewer.id, reviewer.uniqueName]) {
    if (typeof v === "string" && v.trim() !== "") {
      keys.push(v.trim().toLowerCase());
    }
  }
  const dn = reviewer.displayName;
  if (typeof dn === "string") {
    const m = /^\[([^\]]+)\]\\(.+)$/.exec(dn.trim());
    if (m && m[1].toLowerCase() === project.trim().toLowerCase()) {
      keys.push(dn.trim().toLowerCase(), m[2].toLowerCase());
    }
  }
  return keys;
}

/**
 * The declared reviewers a pull request still needs: those not on it yet, and
 * those on it as optional that are declared required (flagged `promotion`). A
 * reviewer already on the pull request as required and declared optional is
 * left alone; reviewers are never removed or demoted.
 */
export function reviewersToAdd(
  existing: unknown,
  declared: DeclaredReviewer[],
  project: string,
): DeclaredReviewer[] {
  const have = Array.isArray(existing)
    ? (existing as Array<Record<string, unknown>>)
    : [];
  const out: DeclaredReviewer[] = [];
  for (const d of declared) {
    const key = d.reviewer.toLowerCase();
    const match = have.find((h) => reviewerKeys(h, project).includes(key));
    if (!match) out.push(d);
    else if (d.required && match.isRequired !== true) {
      out.push({ ...d, promotion: true });
    }
  }
  return out;
}

/** One `az repos pr reviewer add` call: the batch it adds and its argv. */
interface ReviewerBatch {
  required: boolean;
  reviewers: DeclaredReviewer[];
  args: string[];
}

/**
 * The `az repos pr reviewer add` calls that add `toAdd` to pull request `id`:
 * one call for the required reviewers and one for the optional ones, each
 * passing its reviewers as separate values after `--reviewers`.
 */
export function reviewerBatches(
  id: string | number,
  toAdd: DeclaredReviewer[],
  g: { organization: string },
): ReviewerBatch[] {
  const out: ReviewerBatch[] = [];
  for (const required of [true, false]) {
    const batch = toAdd.filter((r) => r.required === required);
    if (batch.length === 0) continue;
    out.push({
      required,
      reviewers: batch,
      args: orgArgs([
        "repos",
        "pr",
        "reviewer",
        "add",
        "--id",
        String(id),
        "--reviewers",
        ...batch.map((r) => r.reviewer),
        "--required",
        String(required),
      ], g),
    });
  }
  return out;
}

/**
 * Read the identities `az repos pr reviewer add` returned for one batch. Each
 * declared name is first paired with the reply entry whose keys
 * ({@link reviewerKeys}) include it; then, when the reply has exactly one entry
 * per name, a name still unpaired takes the entry at its own position if no
 * key match claimed that entry. A name with no entry, or whose
 * entry has no identity id, is unresolved. `required` is what the reply says
 * (`isRequired`), not what was asked; a promotion the reply does not confirm
 * is listed in `notPromoted`.
 */
export function readReviewerReply(
  reply: unknown,
  batch: DeclaredReviewer[],
  project: string,
): {
  added: ReviewerOutcome[];
  unresolved: ReviewerOutcome[];
  notPromoted: string[];
} {
  const entries = Array.isArray(reply)
    ? (reply as Array<Record<string, unknown>>)
    : [];
  const added: ReviewerOutcome[] = [];
  const unresolved: ReviewerOutcome[] = [];
  const notPromoted: string[] = [];
  // Key matches claim their entries first; only then are the remaining names
  // paired by position, and only with entries no key match claimed.
  const claimed = new Set<number>();
  const paired: Array<Record<string, unknown> | undefined> = batch.map((d) => {
    const key = d.reviewer.toLowerCase();
    const at = entries.findIndex((e, j) =>
      !claimed.has(j) && reviewerKeys(e, project).includes(key)
    );
    if (at === -1) return undefined;
    claimed.add(at);
    return entries[at];
  });
  if (entries.length === batch.length) {
    batch.forEach((_d, i) => {
      if (paired[i] === undefined && !claimed.has(i)) {
        claimed.add(i);
        paired[i] = entries[i];
      }
    });
  }
  batch.forEach((d, i) => {
    const entry = paired[i];
    const id = entry?.id;
    if (!entry || typeof id !== "string" || id.trim() === "") {
      unresolved.push({ reviewer: d.reviewer, required: d.required });
      return;
    }
    const required = entry.isRequired === true;
    added.push({ reviewer: d.reviewer, required });
    if (d.promotion && !required) notPromoted.push(d.reviewer);
  });
  return { added, unresolved, notPromoted };
}

/**
 * True when a user entitlement belongs to exactly this identity: its
 * principalName or mailAddress equals it, case-insensitively.
 */
function entitlementMatches(
  entitlement: Record<string, unknown>,
  identity: string,
): boolean {
  const u = (entitlement.user ?? {}) as Record<string, unknown>;
  const want = identity.trim().toLowerCase();
  return [u.principalName, u.mailAddress, u.uniqueName].some((v) =>
    typeof v === "string" && v.trim().toLowerCase() === want
  );
}

/** Split an array into consecutive chunks of at most `size`. */
function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/**
 * Extract the bare organization name from the `organization` global argument,
 * which is a URL such as `https://dev.azure.com/Contoso`. The entitlement APIs
 * live on a different host (`vsaex.dev.azure.com`) and address the org by name,
 * so the URL cannot be reused verbatim.
 */
function orgName(organization: string): string {
  const trimmed = organization.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

/**
 * The one instance name for an addUserEntitlements result: the people AND
 * the projects (sorted, so argument order does not matter), plus the mode.
 * Two invites into the same projects for different people never overwrite
 * each other.
 */
function userInviteInstanceName(
  users: string[],
  projects: string[],
  dryRun: boolean,
): string {
  const people = [...users].map((u) => u.trim().toLowerCase()).sort();
  const projs = [...projects].sort();
  const mode = dryRun ? "dryrun" : "applied";
  const full = `${people.join("-")}-${projs.join("-")}`;
  // Bounded: a long invite list keeps a readable prefix plus a hash of the
  // full key, so distinct invites still get distinct names.
  const key = full.length > MAX_KEY_CHARS
    ? `${full.slice(0, MAX_KEY_CHARS)}-${fnv1a(full)}`
    : full;
  return sanitizeInstanceName(`user-invite-${key}-${mode}`);
}

/** Longest free-text part of a generated instance name before hashing. */
const MAX_KEY_CHARS = 80;

/** 32-bit FNV-1a hash as 8 hex characters (stable, synchronous). */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** The project a project-scoped call targets (argument, then global). */
function projectOf(
  g: { project?: string },
  override?: string,
): string {
  return override || g.project || "_noproject";
}

/** The one instance name of a repository: `<project>--<repo name>`. */
function repoInstanceName(project: string, name: string): string {
  return sanitizeInstanceName(`${project}--${name}`);
}

/** The one instance name of a pipeline: `<project>--<pipeline name>`. */
function pipelineInstanceName(project: string, name: string): string {
  return sanitizeInstanceName(`${project}--${name}`);
}

/**
 * The one instance name of a service connection:
 * `<project>--<connection name>`.
 */
function serviceConnectionInstanceName(project: string, name: string): string {
  return sanitizeInstanceName(`${project}--${name}`);
}

/**
 * Call an Azure DevOps REST endpoint through `az rest`, which reuses the
 * active `az login` session — no PAT is stored or passed. Used for the
 * Member Entitlement Management APIs (group rules), which the `az devops`
 * CLI does not wrap. The body carries project ids and group types only,
 * never a credential.
 */
function adoRestArgs(
  method: string,
  uri: string,
  body?: unknown,
  contentType = "application/json",
): string[] {
  const args = [
    "rest",
    "--method",
    method,
    "--resource",
    ADO_RESOURCE,
    "--uri",
    uri,
  ];
  if (body !== undefined) {
    args.push("--body", JSON.stringify(body));
    args.push("--headers", `Content-Type=${contentType}`);
  }
  return args;
}

/** Pages {@link listVariableGroupPages} follows before marking the list truncated. */
const MAX_VARIABLE_GROUP_PAGES = 50;
/** Variable groups requested per page. */
const VARIABLE_GROUP_PAGE_SIZE = 100;

/**
 * Replace the value of every variable marked `isSecret` with `<redacted>`.
 * Azure DevOps already returns secret values as null; this guarantees no
 * secret value is stored even if a response ever carries one.
 */
export function redactVariableGroup(
  vg: Record<string, unknown>,
): Record<string, unknown> {
  const vars = vg.variables;
  if (!vars || typeof vars !== "object") return vg;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(vars as Record<string, unknown>)) {
    if (v && typeof v === "object" && (v as { isSecret?: unknown }).isSecret) {
      out[k] = { ...(v as Record<string, unknown>), value: "<redacted>" };
    } else {
      out[k] = v;
    }
  }
  return { ...vg, variables: out };
}

/**
 * GET an Azure DevOps REST URL and return the body plus the
 * `x-ms-continuationtoken` response header, which `az rest` does not expose.
 * The bearer token comes from the active `az login` session for the Azure
 * DevOps resource (the same identity `az rest --resource` uses), lives only in
 * memory, and is never logged. Retried on 429 and 5xx (GET is idempotent).
 */
async function adoGetWithToken(
  url: string,
  opt?: AbortSignal | AzOptions,
): Promise<{ body: unknown; continuationToken?: string }> {
  const signal = asAzOpts(opt).signal;
  // Azure DevOps runs on the az CLI only; on the api backend this call
  // fails with the clear "set backend to cli" error.
  const tok = (await az(
    ["account", "get-access-token", "--resource", ADO_RESOURCE],
    undefined,
    asAzOpts(opt),
  )) as { accessToken?: string } | null;
  if (!tok?.accessToken) {
    throw new Error(
      "Could not acquire an Azure DevOps access token from the active az session",
    );
  }
  for (let attempt = 1;; attempt++) {
    const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${tok.accessToken}`,
        Accept: "application/json",
      },
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < httpRetryPolicy.attempts && !signal?.aborted) {
      await res.body?.cancel();
      const delay = adoRetryDelay(attempt, res.headers.get("retry-after"));
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      continue;
    }
    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `Azure DevOps GET ${url.split("?")[0]} failed: HTTP ${res.status} ${
          text.slice(0, 400)
        }`,
      );
    }
    const next = res.headers.get("x-ms-continuationtoken") ?? undefined;
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error(
          `Azure DevOps GET ${
            url.split("?")[0]
          } returned HTTP ${res.status} with a non-JSON body: ${
            text.slice(0, 200)
          }`,
        );
      }
    }
    return { body, continuationToken: next ? next : undefined };
  }
}

/**
 * List a project's variable groups through the REST API
 * (`_apis/distributedtask/variablegroups`), following the
 * `x-ms-continuationtoken` header up to {@link MAX_VARIABLE_GROUP_PAGES}
 * pages, or until `max` groups. `truncated` is true when more remained.
 */
async function listVariableGroupPages(
  organization: string,
  project: string,
  opts: { groupName?: string; max?: number; signal?: AbortSignal },
): Promise<
  { groups: Array<Record<string, unknown>>; pages: number; truncated: boolean }
> {
  const base = `${organization.replace(/\/+$/, "")}/${
    encodeURIComponent(project)
  }/_apis/distributedtask/variablegroups`;
  const groups: Array<Record<string, unknown>> = [];
  let token: string | undefined;
  let pages = 0;
  do {
    const q = new URLSearchParams();
    if (opts.groupName) q.set("groupName", opts.groupName);
    q.set("$top", String(VARIABLE_GROUP_PAGE_SIZE));
    q.set("queryOrder", "IdAscending");
    if (token) q.set("continuationToken", token);
    q.set("api-version", "7.1");
    const page = await adoGetWithToken(
      `${base}?${q.toString()}`,
      opts as AzOptions,
    );
    pages++;
    const value = ((page.body as { value?: unknown } | null)?.value ??
      []) as Array<Record<string, unknown>>;
    groups.push(...value);
    token = page.continuationToken;
  } while (
    token && pages < MAX_VARIABLE_GROUP_PAGES &&
    (opts.max === undefined || groups.length < opts.max)
  );
  let truncated = token !== undefined;
  if (opts.max !== undefined && groups.length > opts.max) {
    groups.length = opts.max;
    truncated = true;
  }
  return { groups, pages, truncated };
}

/**
 * Backoff before retry `attempt` (1-based): the server's Retry-After seconds
 * when given, else exponential from the shared policy; capped either way.
 */
function adoRetryDelay(attempt: number, retryAfter?: string | null): number {
  const after = Number(retryAfter);
  const base = Number.isFinite(after) && after > 0
    ? after * 1000
    : httpRetryPolicy.baseDelayMs * 2 ** (attempt - 1);
  if (httpRetryPolicy.baseDelayMs <= 0) return 0;
  return Math.min(base, httpRetryPolicy.maxDelayMs);
}

/** Retry-After seconds quoted in an `az rest` error message, if any. */
function retryAfterFromError(err: unknown): string | undefined {
  return /retry-after['"]?\s*[:=]\s*['"]?(\d+)/i.exec(String(err))?.[1];
}

/** Options for {@link adoRest}. */
interface AdoRestOptions {
  /** Request content type (default application/json). */
  contentType?: string;
  /** Cancels the call (pass `context.signal`). */
  signal?: AbortSignal;
}

/**
 * True when an `az rest` failure is a throttle (429) or a server-side 5xx,
 * the only failures worth retrying.
 */
function isRetryableAdoError(err: unknown): boolean {
  const msg = String(err);
  return /\b(429|50[0-4])\b|too many requests|service unavailable|bad gateway|gateway timeout/i
    .test(msg);
}

/**
 * Run {@link adoRestArgs} through {@link az}. Idempotent reads (GET) are
 * retried on 429 and 5xx with exponential backoff, using the shared
 * {@link httpRetryPolicy}; POST and PATCH are never retried, so a write that
 * reached the server is not sent twice.
 */
async function adoRest(
  method: string,
  uri: string,
  body?: unknown,
  opts: AdoRestOptions = {},
): Promise<unknown> {
  const args = adoRestArgs(
    method,
    uri,
    body,
    opts.contentType ?? "application/json",
  );
  const attempts = method.toUpperCase() === "GET"
    ? httpRetryPolicy.attempts
    : 1;
  for (let attempt = 1;; attempt++) {
    try {
      return await az(args, undefined, {
        signal: opts.signal,
        azure: (opts as AzOptions).azure,
      });
    } catch (err) {
      if (
        attempt >= attempts || !isRetryableAdoError(err) ||
        opts.signal?.aborted
      ) {
        throw err;
      }
      const delay = adoRetryDelay(attempt, retryAfterFromError(err));
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    }
  }
}

const ListProjectsArgs = z.object({});

const GetProjectArgs = z.object({
  project: z.string().describe("Project name"),
});

const CreateProjectArgs = z.object({
  name: z.string().describe("Project name"),
  description: z.string().optional().describe("Project description"),
  process: z
    .string()
    .optional()
    .describe("Process template name (default Basic)"),
  visibility: z
    .enum(["private", "public"])
    .optional()
    .describe("Project visibility (default private)"),
  dryRun: DryRunArg,
});

const ListReposArgs = z.object({
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
});

const GetRepoArgs = z.object({
  repository: z.string().describe("Repository name or ID"),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
});

const CreateRepoArgs = z.object({
  name: z.string().describe("Repository name"),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
  dryRun: DryRunArg,
});

const DeleteRepoArgs = z.object({
  id: z.string().describe("Repository ID"),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListPipelinesArgs = z.object({
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
});

const GetPipelineArgs = z.object({
  id: z.number().describe("Pipeline ID"),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
});

const RunPipelineArgs = z.object({
  id: z.number().describe("Pipeline ID"),
  branch: z.string().optional().describe("Source branch to build"),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
  dryRun: DryRunArg,
});

const ListBuildsArgs = z.object({
  top: z.number().int().positive().max(5000).optional().describe(
    "Number of most recent builds to return (default 20, at most 5000). truncated is recorded when more builds exist.",
  ),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
});

const GetBuildArgs = z.object({
  id: z.number().describe("Build ID"),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
});

const ListWorkItemsArgs = z.object({
  wiql: z.string().optional().describe("WIQL query string"),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
});

const GetWorkItemArgs = z.object({
  id: z.number().describe("Work item ID"),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
});

const CreateWorkItemArgs = z.object({
  title: z.string().describe("Work item title"),
  type: z.string().describe(
    "Work item type (e.g. Bug, Task, User Story)",
  ),
  assignedTo: z.string().optional().describe("Assigned user"),
  areaPath: z.string().optional().describe("Area path"),
  description: z.string().optional().describe("Work item description"),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
  dryRun: DryRunArg,
});

const UpdateWorkItemArgs = z.object({
  id: z.number().describe("Work item ID"),
  fields: z
    .record(z.string(), z.string())
    .describe("Field/value pairs to update (e.g. System.State=Closed)"),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
  dryRun: DryRunArg,
});

const RollupParentStatesArgs = z.object({
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
  dryRun: z
    .boolean()
    .default(true)
    .describe(
      "Default true: compute the changes, record them on the rollup and as a plannedChange, and write nothing. Pass false to patch parent states; any failed patch fails the method after the rollup record is written.",
    ),
  todoState: z.string().optional().describe(
    "State meaning 'not started' (default 'To Do'; Agile uses 'New')",
  ),
  doingState: z.string().optional().describe(
    "State meaning 'in progress' (default 'Doing'; Agile uses 'Active')",
  ),
  doneState: z.string().optional().describe(
    "State meaning 'complete' (default 'Done'; Agile uses 'Closed')",
  ),
  allowRegression: z
    .boolean()
    .optional()
    .describe(
      "Allow a parent to move backwards (e.g. Done → Doing when a child reopens). Default false: rollup only advances state, so a hand-set parent is never walked back by its children.",
    ),
});

const ListServiceConnectionsArgs = z.object({
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
});

const GetServiceConnectionArgs = z.object({
  id: z.string().describe("Service endpoint id"),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
});

const ListVariableGroupsArgs = z.object({
  groupName: z
    .string()
    .optional()
    .describe("Filter by name (wildcards allowed, e.g. prod*)"),
  top: z.number().int().positive().optional().describe(
    "Maximum number of groups to return. Without it every group is listed (100 per page, up to 50 pages); truncated is recorded when more remained.",
  ),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
});

const GetVariableGroupArgs = z.object({
  id: z.number().describe("Variable group id"),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
});

const ListPullRequestsArgs = z.object({
  repository: z.string().optional().describe("Repository name or id"),
  status: z
    .enum(["active", "completed", "abandoned", "all"])
    .optional()
    .describe("Filter by pull request status"),
  sourceBranch: z.string().optional().describe("Source branch filter"),
  targetBranch: z.string().optional().describe("Target branch filter"),
  creator: z
    .string()
    .optional()
    .describe("Limit to PRs created by this user"),
  max: z.number().int().positive().max(5000).optional().describe(
    "Most pull requests to return (default 1000, at most 5000; paged 100 at a time). truncated is recorded when more remain.",
  ),
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
});

const GetPullRequestArgs = z.object({
  id: z.number().describe("Pull request id"),
});

/**
 * A pull-request reviewer: an email, UPN, identity id or team name. Never a
 * CLI flag, never a value az would read as an `@file` reference, and never
 * `me` (az's alias for the signed-in account, which would make the result
 * depend on who runs the method).
 */
const ReviewerName = z
  .string()
  .trim()
  .min(1, "reviewer must be a non-empty string")
  .refine((s) => !s.startsWith("-"), "reviewer must not start with '-'")
  .refine(
    (s) => !s.startsWith("@") && !s.includes("=@"),
    "reviewer must not start with '@' or contain '=@' (az would read it as a file reference)",
  )
  .refine(
    (s) => s.toLowerCase() !== "me",
    "reviewer 'me' is not accepted: name the reviewer by email, UPN or identity id so the result does not depend on who runs the method",
  );

const CreatePullRequestsArgs = z.object({
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
  repository: z.string().describe("Repository name or id"),
  pullRequests: z
    .array(
      z.object({
        sourceBranch: z.string().describe(
          "Source branch, with or without refs/heads/",
        ),
        targetBranch: z.string().optional().describe(
          "Target branch (default main)",
        ),
        title: z.string(),
        description: z.string().optional().describe(
          "Markdown description (Azure DevOps caps it at 4000 characters)",
        ),
        isDraft: z.boolean().optional(),
        requiredReviewers: z.array(ReviewerName).optional().describe(
          "Required reviewers: emails, UPNs, identity ids or team names (not me, no leading @). Added on creation; on a re-run any not yet on the pull request are added, and an optional reviewer already on it is asked to become required (reviewersNotPromoted records it when az does not confirm). A name also listed in optionalReviewers is added once, as required.",
        ),
        optionalReviewers: z.array(ReviewerName).optional().describe(
          "Optional reviewers: emails, UPNs, identity ids or team names (not me, no leading @). Added on creation, and on a re-run any not yet on the pull request are added. A reviewer already on the pull request as required stays required; reviewers are never removed.",
        ),
      }),
    )
    .min(1),
  deleteSourceBranch: z.boolean().optional().describe(
    "Delete the source branch when the pull request completes (default true)",
  ),
  mergeStrategy: z
    .enum(["noFastForward", "squash", "rebase", "rebaseMerge"])
    .optional()
    .describe("Merge strategy applied on completion (default squash)"),
  dryRun: DryRunArg,
});

const ListAgentPoolsArgs = z.object({
  poolName: z.string().optional().describe(
    "Filter by matching pool name",
  ),
  poolType: z
    .enum(["automation", "deployment"])
    .optional()
    .describe("Filter by pool type"),
});

const ListSecurityGroupsArgs = z.object({
  project: z
    .string()
    .optional()
    .describe("Project to scope to; omit with scope=organization"),
  scope: z
    .enum(["project", "organization"])
    .optional()
    .describe("Group scope to list (default project)"),
});

const ListGroupRulesArgs = z.object({});

const AuditGroupRuleCoverageArgs = z.object({
  groupNames: z
    .array(z.string())
    .optional()
    .describe(
      "Restrict the audit to these group rule display names (default all rules)",
    ),
  expectedGroupType: z
    .string()
    .optional()
    .describe(
      "Project group callers expect each rule to grant, recorded on the output for reference (default projectContributor)",
    ),
});

const AddProjectsToGroupRulesArgs = z.object({
  groupNames: z
    .array(z.string())
    .optional()
    .describe(
      "Group rule display names to update (default every rule in the organization)",
    ),
  projects: z
    .array(z.string())
    .optional()
    .describe(
      "Project names to add (default every project the rule is missing)",
    ),
  groupType: z
    .string()
    .optional()
    .describe(
      "Project group to grant: projectReader, projectContributor, projectAdministrator, or projectStakeholder (default projectContributor)",
    ),
  dryRun: z
    .boolean()
    .default(true)
    .describe(
      "Default true: read the rules and record the PATCH calls as a plannedChange; nothing is sent (not even the API's testApplyGroupRule mode). Pass false to apply.",
    ),
});

const AddProjectsToUserEntitlementArgs = z.object({
  user: z
    .string()
    .describe("User principal name or entitlement id to grant access to"),
  mirrorGroupRule: z
    .string()
    .optional()
    .describe(
      "Copy the project set from this group rule's display name, e.g. Contoso Engineering",
    ),
  projects: z
    .array(z.string())
    .optional()
    .describe(
      "Explicit project names to grant; ignored when mirrorGroupRule is set",
    ),
  groupType: z
    .string()
    .optional()
    .describe(
      "Project group to grant: projectReader, projectContributor, projectAdministrator, or projectStakeholder (default projectContributor)",
    ),
  dryRun: z
    .boolean()
    .default(true)
    .describe(
      "Default true: read current state and record the PATCH calls as a plannedChange without sending them. Pass false to apply.",
    ),
});

const AddUserEntitlementsArgs = z.object({
  users: z
    .array(z.string())
    .min(1)
    .describe("Email addresses (user principal names) to add"),
  projects: z
    .array(z.string())
    .min(1)
    .describe("Project names to grant membership in"),
  groupType: z
    .string()
    .optional()
    .describe(
      "Project group to grant: projectReader, projectContributor, projectAdministrator, or projectStakeholder (default projectContributor)",
    ),
  accessLevel: z
    .string()
    .optional()
    .describe(
      "Access level license: express (Basic, the default), stakeholder, or advanced (Basic + Test Plans)",
    ),
  dryRun: z
    .boolean()
    .default(true)
    .describe(
      "Default true: check who already exists and record the invite POSTs as a plannedChange without sending them. Pass false to apply.",
    ),
});

const SnapshotWorkItemsArgs = z.object({
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
  name: z.string().optional().describe(
    "Dataset name to write (default: the project name)",
  ),
  where: z.string().optional().describe(
    "Extra WIQL condition ANDed onto the project filter, e.g. [System.State] <> 'Done'",
  ),
});

const ListProjectMembersArgs = z.object({
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
  group: z.string().optional().describe(
    "Project group to expand, matched on the name after the backslash (default Contributors)",
  ),
  name: z.string().optional().describe(
    "Dataset name to write (default: <project>-<group>)",
  ),
});

const AddProjectGroupMemberArgs = z.object({
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
  group: z.string().optional().describe(
    "Project group, matched on the name after the backslash (default Contributors)",
  ),
  user: z.string().describe(
    "Email (user principal name) of the person to add; they must already exist in the organization",
  ),
  dryRun: DryRunArg,
});

const ApplyWorkItemPlanArgs = z.object({
  project: z.string().optional().describe(
    "Project name (overrides global)",
  ),
  dryRun: z.boolean().default(true).describe(
    "Default TRUE: report what would happen and record the calls as a plannedChange without writing anything",
  ),
  allowPartialFailure: z.boolean().default(false).describe(
    "Live runs only. Default false: when any plan entry fails, the workItemPlan record is still written and then the method fails. Pass true to succeed anyway and let the caller act on the per-entry outcomes (failed is counted on the record).",
  ),
  editableCreators: z.array(z.string()).optional().describe(
    "Display names or emails of the people whose existing work items this plan may touch. Omit to allow edits to any item.",
  ),
  items: z
    .array(
      z.object({
        key: z.string().describe(
          "Plan-local handle other entries use to reference this item",
        ),
        type: z.string().describe("Work item type (Epic, Issue, Task)"),
        title: z.string(),
        parent: z.union([z.number(), z.string()]).optional().describe(
          "Existing work item id, or the key of an item earlier in this plan",
        ),
        tags: z.string().optional().describe(
          "Semicolon-separated tags, e.g. 'azure; cloud'",
        ),
        assignedTo: z.string().optional().describe(
          "Assignee email or display name for the new item",
        ),
        state: z.string().optional().describe(
          "State to move the new item to after creation (e.g. Doing, Done). Azure DevOps creates items in their initial state only, so this is a second write.",
        ),
        description: z.string().optional(),
        related: z.array(z.union([z.number(), z.string()])).optional()
          .describe(
            "Work item ids or earlier plan keys to link as Related",
          ),
      }),
    )
    .optional(),
  moves: z
    .array(
      z.object({
        id: z.number().describe("Existing work item to re-parent"),
        parent: z.union([z.number(), z.string()]).describe(
          "New parent: existing id or a plan key",
        ),
      }),
    )
    .optional(),
  updates: z
    .array(
      z.object({
        id: z.number().describe("Existing work item to update"),
        state: z.string().optional().describe(
          "Target state. Never moves an item backwards out of Done.",
        ),
        comments: z.array(z.string()).optional().describe(
          "Discussion comments to add. A comment whose text is already on the item is skipped, so re-running a plan never posts it twice.",
        ),
        assignedTo: z.string().optional().describe(
          "Assignee email or display name to set; an empty string clears the assignment. Skipped when the item already has that assignee, so re-running a plan is a no-op.",
        ),
      }),
    )
    .optional(),
});

/**
 * `@dougschaefer/azure-devops` model — Azure DevOps Services
 * automation, wrapping the `az devops` and `az pipelines` /
 * `az repos` / `az boards` CLIs against an organization and project.
 * Project methods (listProjects, getProject) enumerate projects in
 * the organization and createProject adds one. Repo methods (listRepos, getRepo, createRepo,
 * deleteRepo) manage Git repositories inside a project. Pipeline
 * methods (listPipelines, getPipeline, runPipeline, listBuilds,
 * getBuild) cover YAML and classic build/release definitions and the
 * builds they produce. Work-item methods (listWorkItems, getWorkItem,
 * createWorkItem, updateWorkItem) drive Boards items via WIQL and
 * direct field updates; applyWorkItemPlan creates and re-parents
 * items in one sweep behind an authorship guard; rollupParentStates sweeps a project and
 * rolls child state up into parents (Azure Boards rules cannot write
 * to a parent work item, so this closes that gap). Service-connection methods
 * (listServiceConnections, getServiceConnection) read the
 * service-endpoint inventory; variable-group methods
 * (listVariableGroups, getVariableGroup) read pipeline variable
 * groups; pull-request methods (listPullRequests, getPullRequest)
 * read PRs across a project or one repository and createPullRequests opens them with completion options and reviewers set; listAgentPools reads
 * the organization-level agent pools. Access methods cover the way
 * Azure DevOps actually grants default project membership: group
 * rules. listSecurityGroups reads the group inventory at project or
 * organization scope; listGroupRules reads each rule with the
 * projects it entitles; auditGroupRuleCoverage is the fan-out
 * reconciliation read, comparing every project against every rule in
 * one execution to find projects no rule covers; and
 * addProjectsToGroupRules closes those gaps; addUserEntitlements brings
 * people (including B2B guests) into the organization with project access. Group rules enumerate
 * their projects explicitly and have no wildcard, so a project
 * created after a rule was written is silently outside it until
 * something adds it — which is the drift these two methods exist to
 * detect and repair. Used by CI/CD workflows that bootstrap repos,
 * trigger publish pipelines, and create tracking tickets — mutations
 * touch production project state and, for the access methods,
 * production permissions.
 */
export const model = {
  type: "@dougschaefer/azure-devops",
  version: "2026.12.17.1",
  globalArguments: DevOpsGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. globalArguments unchanged, so stored attributes carry over as-is. " +
        "addProjectsToGroupRules no longer sends the testApplyGroupRule PATCH on a dry run; it records the PATCH calls as a plannedChange instead. " +
        "applyWorkItemPlan, rollupParentStates, addProjectsToUserEntitlement and addUserEntitlements also write a plannedChange on a dry run. " +
        "Per-item results are aggregated: addProjectsToGroupRules and addProjectsToUserEntitlement judge success over every batch (not the last one), record batches and failedProjects, and fail the method after writing their record when any batch failed; rollupParentStates and applyWorkItemPlan record failed and complete and fail the method after writing when any live item failed (applyWorkItemPlan takes allowPartialFailure: true to keep the old succeed-with-failed-entries behaviour). " +
        "addUserEntitlements results are now named by the users and the projects (user-invite-<users>-<projects>-<mode>) instead of by the projects alone, so invites of different people into the same projects no longer overwrite each other; read older results under their previous names. " +
        "Project listings follow the continuation token (100 projects per page, up to 50 pages): listProjects writes a listRun record with truncated, auditGroupRuleCoverage records projectsTruncated, and the write methods no longer report a project past the first 100 as unknown (they refuse to act on every project when the listing is truncated). listSecurityGroups follows its continuation token too and writes a listRun record. " +
        "createProject and createRepo read first and return an existing project or repository unchanged instead of failing; listPullRequests pages 100 at a time (--top/--skip, default cap 1000, new max argument) and listBuilds asks for one extra build to detect more, and both write a listRun record with truncated; DevOps retries honour Retry-After; a non-JSON REST body raises a clear error; the organization global argument must be an https URL on dev.azure.com/<org> or <org>.visualstudio.com, checked again at the start of every method. " +
        "listVariableGroups now uses the REST API (_apis/distributedtask/variablegroups), follows the x-ms-continuationtoken header (100 per page, up to 50 pages), treats top as an overall maximum, writes a listRun record with truncated, and stores secret variable values as <redacted> (getVariableGroup too). " +
        "repo, pipeline and serviceConnection records are now named <project>--<name> (getRepo and getPipeline use the name from the response, so get and list agree); records under the old names are no longer refreshed. Long user-invite names are bounded with a hash suffix, and plan targets include the project. " +
        "deleteRepo treats a repository that is already gone (TF401019) as success. createPullRequests updates the completion options of an existing pull request when they differ, and applyWorkItemPlan applies the declared parent, state and assignee to plan items that already exist, so a re-run converges. addUserEntitlements counts a user as already present only when the entitlement's principal name or mail address is exactly the requested identity.",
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
        "Adds requiredReviewers/optionalReviewers to createPullRequests: reviewers are added with az repos pr reviewer add, the reply is read back into reviewersAdded, reviewersUnresolved and reviewersNotPromoted, and an existing pull request gains any declared reviewer it lacks on a re-run (never removed or demoted). Every az call now refuses an argument az would read as an @file reference. No change to globalArguments or stored resource data.",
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
    project: {
      description: "Azure DevOps project",
      schema: ProjectSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    repo: {
      description: "Azure DevOps Git repository",
      schema: RepoSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    pipeline: {
      description: "Azure DevOps pipeline",
      schema: PipelineSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    listRun: {
      description:
        "One paged list run (listProjects, listSecurityGroups): how many items were listed, in how many pages, and whether the pager hit its cap",
      schema: ListRunSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    build: {
      description: "Azure DevOps pipeline build/run",
      schema: BuildSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    workItem: {
      description: "Azure DevOps work item",
      schema: WorkItemSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    rollup: {
      description:
        "Result of a parent-state rollup sweep: the computed state changes and whether they were applied",
      schema: RollupSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    workItemSnapshot: {
      description:
        "Every work item in a project (or a WIQL subset) with type, title, state, parent, creator and assignee, captured as ONE dataset so a reader gets the whole board in a single read",
      schema: WorkItemSnapshotSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    projectMembers: {
      description:
        "Everyone who holds a role in a project through one security group, nested groups expanded",
      schema: ProjectMembersSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    groupMembership: {
      description: "One person's membership in one project security group",
      schema: GroupMembershipSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    workItemPlan: {
      description:
        "Result of applying a work-item plan: what was created, moved, found already present, or refused by the authorship guard",
      schema: WorkItemPlanSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    serviceConnection: {
      description: "Azure DevOps service connection (service endpoint)",
      schema: ServiceConnectionSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    variableGroup: {
      description: "Azure DevOps pipeline variable group",
      schema: VariableGroupSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    pullRequest: {
      description: "Azure DevOps pull request",
      schema: PullRequestSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    securityGroup: {
      description:
        "Azure DevOps security group (project or organization scope)",
      schema: SecurityGroupSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    groupRule: {
      description:
        "Azure DevOps group rule (group entitlement) and the projects it grants membership in",
      schema: GroupRuleSchema,
      lifetime: "30d",
      garbageCollection: 10,
    },
    groupRuleCoverage: {
      description:
        "Which projects each group rule covers, and which projects no rule covers at all",
      schema: GroupRuleCoverageSchema,
      lifetime: "30d",
      garbageCollection: 10,
    },
    groupRuleUpdate: {
      description:
        "Result of adding projects to group rules: what was added, what was already present",
      schema: GroupRuleUpdateSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    userEntitlementUpdate: {
      description:
        "Result of granting one user project membership directly, outside any group rule",
      schema: UserEntitlementUpdateSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    userInvite: {
      description:
        "Result of adding users to the organization with an access level and project membership: who was added, who already existed, who failed",
      schema: UserInviteSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    agentPool: {
      description: "Azure DevOps organization agent pool",
      schema: AgentPoolSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    listProjects: {
      description: "List all projects in the organization.",
      arguments: ListProjectsArgs,
      execute: async (
        _args: z.infer<typeof ListProjectsArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        context.logger.info("Running {method}", { method: "listProjects" });
        const listing = await listAllProjects(g, azOpts(context));
        const projects = listing.projects;

        context.logger.info("Found {count} projects in {pages} page(s)", {
          count: projects.length,
          pages: listing.pages,
        });
        if (listing.truncated) {
          logWarning(
            context.logger,
            "project listing truncated after {pages} pages; more projects exist",
            { pages: listing.pages },
          );
        }

        const handles = [];
        for (const proj of projects) {
          const handle = await context.writeResource(
            "project",
            sanitizeInstanceName(proj.name as string),
            proj,
          );
          handles.push(handle);
        }
        handles.push(
          await context.writeResource(
            "listRun",
            sanitizeInstanceName(`listProjects-${orgName(g.organization)}`),
            {
              method: "listProjects",
              scope: orgName(g.organization),
              count: projects.length,
              pages: listing.pages,
              truncated: listing.truncated,
              listedAt: new Date().toISOString(),
            },
          ),
        );
        return { dataHandles: handles };
      },
    },

    getProject: {
      description: "Get a single project by name.",
      arguments: GetProjectArgs,
      execute: async (
        args: z.infer<typeof GetProjectArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const proj = await az(
          // orgArgs, not devopsArgs: devopsArgs would append the instance's
          // default project as a second --project, and az would show that one.
          orgArgs(["devops", "project", "show", "--project", args.project], g),
          undefined,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "project",
          sanitizeInstanceName(args.project),
          proj,
        );
        return { dataHandles: [handle] };
      },
    },

    createProject: {
      description:
        "Create a new project in the organization: private, Git and the Basic process unless told otherwise. Group rules enumerate their projects with no wildcard, so the new project sits outside every rule (the creator is its only member) until addProjectsToGroupRules or the coverage-sync workflow adds it. dryRun defaults true.",
      arguments: CreateProjectArgs,
      execute: async (
        args: z.infer<typeof CreateProjectArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const base = [
          "devops",
          "project",
          "create",
          "--name",
          args.name,
          "--process",
          args.process ?? "Basic",
          "--source-control",
          "git",
          "--visibility",
          args.visibility ?? "private",
        ];
        if (args.description) base.push("--description", args.description);
        // Read first: an existing project is returned unchanged (create does
        // not converge on its own; it fails on a taken name). Only a
        // "project does not exist" answer leads to a create; any other read
        // failure stops the run.
        const existing = await readProject(g, args.name, azOpts(context));
        if (existing) {
          context.logger.info(
            "Project {name} already exists; nothing to create",
            { name: args.name },
          );
          if (args.dryRun) {
            return await writePlannedChange(context, {
              method: "createProject",
              target: args.name,
              calls: [],
              current: existing,
              note: "Project already exists; a live run sends nothing.",
            });
          }
          return {
            dataHandles: [
              await context.writeResource(
                "project",
                sanitizeInstanceName(args.name),
                existing,
              ),
            ],
          };
        }
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "createProject",
            target: args.name,
            calls: [azCall(orgArgs(base, g))],
          });
        }
        const proj = await az(
          orgArgs(base, g),
          undefined,
          azOpts(context),
        );

        context.logger.info("Created project {name}", { name: args.name });

        const handle = await context.writeResource(
          "project",
          sanitizeInstanceName(args.name),
          proj,
        );
        return { dataHandles: [handle] };
      },
    },

    listRepos: {
      description: "List Git repositories in a project.",
      arguments: ListReposArgs,
      execute: async (
        args: z.infer<typeof ListReposArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const repos = (await az(
          devopsArgs(["repos", "list"], g, args.project),
          undefined,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} repos", { count: repos.length });

        const handles = [];
        for (const repo of repos) {
          const handle = await context.writeResource(
            "repo",
            repoInstanceName(
              projectOf(context.globalArgs, args.project),
              repo.name as string,
            ),
            repo,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getRepo: {
      description: "Get a single repository by name or ID.",
      arguments: GetRepoArgs,
      execute: async (
        args: z.infer<typeof GetRepoArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const repo = await az(
          devopsArgs(
            ["repos", "show", "--repository", args.repository],
            g,
            args.project,
          ),
          undefined,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "repo",
          repoInstanceName(
            projectOf(g, args.project),
            ((repo as Record<string, unknown> | null)?.name as string) ??
              args.repository,
          ),
          repo,
        );
        return { dataHandles: [handle] };
      },
    },

    createRepo: {
      description: "Create a new Git repository. dryRun defaults true.",
      arguments: CreateRepoArgs,
      execute: async (
        args: z.infer<typeof CreateRepoArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = devopsArgs(
          ["repos", "create", "--name", args.name],
          g,
          args.project,
        );
        // Read first: an existing repository is returned unchanged. Only
        // TF401019 (repository does not exist) leads to a create; a missing
        // project or any other read failure stops the run.
        let existing: Record<string, unknown> | null = null;
        try {
          existing = (await az(
            devopsArgs(
              ["repos", "show", "--repository", args.name],
              g,
              args.project,
            ),
            undefined,
            azOpts(context),
          )) as Record<string, unknown> | null;
        } catch (err) {
          if (!isRepoNotFound(err)) throw err;
        }
        if (existing) {
          context.logger.info(
            "Repository {name} already exists; nothing to create",
            { name: args.name },
          );
          if (args.dryRun) {
            return await writePlannedChange(context, {
              method: "createRepo",
              target: `${projectOf(g, args.project)}/${args.name}`,
              calls: [],
              current: existing,
              note: "Repository already exists; a live run sends nothing.",
            });
          }
          return {
            dataHandles: [
              await context.writeResource(
                "repo",
                repoInstanceName(projectOf(g, args.project), args.name),
                existing,
              ),
            ],
          };
        }
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "createRepo",
            target: `${projectOf(g, args.project)}/${args.name}`,
            calls: [azCall(cmdArgs)],
          });
        }
        const repo = await az(
          cmdArgs,
          undefined,
          azOpts(context),
        );

        context.logger.info("Created repository {name}", { name: args.name });

        const handle = await context.writeResource(
          "repo",
          repoInstanceName(projectOf(g, args.project), args.name),
          repo,
        );
        return { dataHandles: [handle] };
      },
    },

    deleteRepo: {
      description:
        "Delete a Git repository by ID. dryRun defaults true; a live delete also needs confirm: true.",
      arguments: DeleteRepoArgs,
      execute: async (
        args: z.infer<typeof DeleteRepoArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        requireConfirm(args, "devops.deleteRepo");
        const g = context.globalArgs;
        const cmdArgs = devopsArgs(
          ["repos", "delete", "--id", args.id, "--yes"],
          g,
          args.project,
        );
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteRepo",
            target: `${projectOf(g, args.project)}/${args.id}`,
            destructive: true,
            calls: [azCall(cmdArgs)],
          });
        }
        try {
          await az(
            cmdArgs,
            undefined,
            azOpts(context),
          );
        } catch (err) {
          // TF401019 is the repository-level "does not exist": the target is
          // already gone, so the delete has converged. A missing project
          // (TF200016) or any other error still fails.
          if (!isRepoNotFound(err)) throw err;
          context.logger.info(
            "Repository {id} is already absent; nothing to delete",
            { id: args.id },
          );
          return { dataHandles: [] };
        }

        context.logger.info("Deleted repository {id}", { id: args.id });

        return { dataHandles: [] };
      },
    },

    listPipelines: {
      description: "List pipelines in a project.",
      arguments: ListPipelinesArgs,
      execute: async (
        args: z.infer<typeof ListPipelinesArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const pipelines = (await az(
          devopsArgs(["pipelines", "list"], g, args.project),
          undefined,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} pipelines", {
          count: pipelines.length,
        });

        const handles = [];
        for (const p of pipelines) {
          const handle = await context.writeResource(
            "pipeline",
            pipelineInstanceName(
              projectOf(context.globalArgs, args.project),
              p.name as string,
            ),
            p,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getPipeline: {
      description: "Get a single pipeline by ID.",
      arguments: GetPipelineArgs,
      execute: async (
        args: z.infer<typeof GetPipelineArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const pipeline = await az(
          devopsArgs(
            ["pipelines", "show", "--id", String(args.id)],
            g,
            args.project,
          ),
          undefined,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "pipeline",
          pipelineInstanceName(
            projectOf(g, args.project),
            ((pipeline as Record<string, unknown> | null)?.name as string) ??
              String(args.id),
          ),
          pipeline,
        );
        return { dataHandles: [handle] };
      },
    },

    runPipeline: {
      description: "Trigger a pipeline run. dryRun defaults true.",
      arguments: RunPipelineArgs,
      execute: async (
        args: z.infer<typeof RunPipelineArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["pipelines", "run", "--id", String(args.id)];
        if (args.branch) cmdArgs.push("--branch", args.branch);
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "runPipeline",
            target: `${projectOf(g, args.project)}/${args.id}`,
            calls: [azCall(devopsArgs(cmdArgs, g, args.project))],
          });
        }

        const build = await az(
          devopsArgs(cmdArgs, g, args.project),
          undefined,
          azOpts(context),
        );

        context.logger.info("Triggered pipeline {id}", { id: args.id });

        const handle = await context.writeResource(
          "build",
          sanitizeInstanceName(
            String((build as Record<string, unknown>).id ?? args.id),
          ),
          build,
        );
        return { dataHandles: [handle] };
      },
    },

    listBuilds: {
      description: "List recent pipeline builds.",
      arguments: ListBuildsArgs,
      execute: async (
        args: z.infer<typeof ListBuildsArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const top = args.top ?? 20;
        // Ask for one more than wanted: getting it back proves more builds
        // exist, so the list is honestly marked truncated.
        const got = (await az(
          devopsArgs(
            ["pipelines", "build", "list", "--top", String(top + 1)],
            g,
            args.project,
          ),
          undefined,
          azOpts(context),
        )) as Array<Record<string, unknown>> | null ?? [];
        const truncated = got.length > top;
        const builds = got.slice(0, top);

        context.logger.info("Found {count} builds", { count: builds.length });
        if (truncated) {
          logWarning(
            context.logger,
            "listBuilds returned the {top} most recent builds; more exist (truncated)",
            { top },
          );
        }

        const handles = [];
        for (const b of builds) {
          const handle = await context.writeResource(
            "build",
            sanitizeInstanceName(String(b.id)),
            b,
          );
          handles.push(handle);
        }
        const scope = `${orgName(g.organization)}/${
          projectOf(g, args.project)
        }`;
        handles.push(
          await context.writeResource(
            "listRun",
            sanitizeInstanceName(`listBuilds-${scope}`),
            {
              method: "listBuilds",
              scope,
              count: builds.length,
              pages: 1,
              truncated,
              listedAt: new Date().toISOString(),
            },
          ),
        );
        return { dataHandles: handles };
      },
    },

    getBuild: {
      description: "Get a single build by ID.",
      arguments: GetBuildArgs,
      execute: async (
        args: z.infer<typeof GetBuildArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const build = await az(
          devopsArgs(
            ["pipelines", "build", "show", "--id", String(args.id)],
            g,
            args.project,
          ),
          undefined,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "build",
          sanitizeInstanceName(String(args.id)),
          build,
        );
        return { dataHandles: [handle] };
      },
    },

    listWorkItems: {
      description:
        "Query work items using WIQL. Defaults to recent items in the project.",
      arguments: ListWorkItemsArgs,
      execute: async (
        args: z.infer<typeof ListWorkItemsArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const proj = args.project || g.project;
        const wiql = args.wiql ||
          `SELECT [System.Id],[System.Title],[System.State],[System.WorkItemType] FROM WorkItems WHERE [System.TeamProject] = '${
            quoteLiteral(proj)
          }' ORDER BY [System.ChangedDate] DESC`;

        const result = (await az(
          devopsArgs(["boards", "query", "--wiql", wiql], g, args.project),
          undefined,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Query returned {count} work items", {
          count: result.length,
        });

        const handles = [];
        for (const wi of result) {
          const handle = await context.writeResource(
            "workItem",
            sanitizeInstanceName(String(wi.id)),
            wi,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getWorkItem: {
      description: "Get a single work item by ID.",
      arguments: GetWorkItemArgs,
      execute: async (
        args: z.infer<typeof GetWorkItemArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const wi = await az(
          orgArgs(["boards", "work-item", "show", "--id", String(args.id)], g),
          undefined,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "workItem",
          sanitizeInstanceName(String(args.id)),
          wi,
        );
        return { dataHandles: [handle] };
      },
    },

    createWorkItem: {
      description: "Create a new work item. dryRun defaults true.",
      arguments: CreateWorkItemArgs,
      execute: async (
        args: z.infer<typeof CreateWorkItemArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = [
          "boards",
          "work-item",
          "create",
          "--title",
          args.title,
          "--type",
          args.type,
        ];

        if (args.assignedTo) {
          cmdArgs.push("--assigned-to", args.assignedTo);
        }
        if (args.areaPath) {
          cmdArgs.push("--area", args.areaPath);
        }
        if (args.description) {
          cmdArgs.push("--description", args.description);
        }

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "createWorkItem",
            target: `${projectOf(g, args.project)}/${args.title}`,
            calls: [azCall(devopsArgs(cmdArgs, g, args.project))],
          });
        }

        const wi = await az(
          devopsArgs(cmdArgs, g, args.project),
          undefined,
          azOpts(context),
        );

        context.logger.info("Created {type} work item: {title}", {
          type: args.type,
          title: args.title,
        });

        const handle = await context.writeResource(
          "workItem",
          sanitizeInstanceName(String((wi as Record<string, unknown>).id)),
          wi,
        );
        return { dataHandles: [handle] };
      },
    },

    updateWorkItem: {
      description:
        "Update a work item by ID with field/value pairs. dryRun defaults true.",
      arguments: UpdateWorkItemArgs,
      execute: async (
        args: z.infer<typeof UpdateWorkItemArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = [
          "boards",
          "work-item",
          "update",
          "--id",
          String(args.id),
        ];

        for (const [key, value] of Object.entries(args.fields)) {
          cmdArgs.push("--fields", `${key}=${value}`);
        }

        // `az boards work-item update` addresses the item globally by --id and
        // rejects --project outright, so pass only --org (same as the rollup).
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "updateWorkItem",
            target: String(args.id),
            calls: [azCall(orgArgs(cmdArgs, g))],
          });
        }
        const wi = await az(
          orgArgs(cmdArgs, g),
          undefined,
          azOpts(context),
        );

        context.logger.info("Updated work item {id}", { id: args.id });

        const handle = await context.writeResource(
          "workItem",
          sanitizeInstanceName(String(args.id)),
          wi,
        );
        return { dataHandles: [handle] };
      },
    },

    rollupParentStates: {
      description:
        "Roll parent work-item state up from children in one sweep: a parent is Done when every child is Done, and in-progress as soon as any child has started. Azure Boards rules only act on the work item that triggered them and cannot write to a parent, so this fills that gap. Scans the whole project, computes desired states bottom-up (tasks feed issues, issues feed epics), and patches only the parents whose state actually differs. dryRun defaults true (preview only); pass false to write.",
      arguments: RollupParentStatesArgs,
      execute: async (
        args: z.infer<typeof RollupParentStatesArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const proj = args.project || g.project;
        if (!proj) {
          throw new Error(
            "rollupParentStates requires a project (set globalArgs.project or pass project)",
          );
        }

        const TODO = args.todoState ?? "To Do";
        const DOING = args.doingState ?? "Doing";
        const DONE = args.doneState ?? "Done";
        const dryRun = args.dryRun;
        const allowRegression = args.allowRegression ?? false;

        // Rank orders the three states so we can compare "how far along" two
        // states are. Anything unrecognized ranks alongside not-started.
        const rank = (s: string): number =>
          s === DONE ? 2 : s === DOING ? 1 : 0;

        const wiql =
          `SELECT [System.Id],[System.WorkItemType],[System.Title],[System.State],[System.Parent] ` +
          `FROM WorkItems WHERE [System.TeamProject] = '${quoteLiteral(proj)}'`;

        const rows = (await az(
          devopsArgs(["boards", "query", "--wiql", wiql], g, args.project),
          undefined,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        type Node = {
          id: number;
          type: string;
          title: string;
          state: string;
          parent?: number;
        };
        const nodes = new Map<number, Node>();
        for (const r of rows) {
          const f = (r.fields ?? {}) as Record<string, unknown>;
          const id = Number(r.id);
          nodes.set(id, {
            id,
            type: String(f["System.WorkItemType"] ?? ""),
            title: String(f["System.Title"] ?? ""),
            state: String(f["System.State"] ?? ""),
            parent: f["System.Parent"] === undefined ||
                f["System.Parent"] === null
              ? undefined
              : Number(f["System.Parent"]),
          });
        }

        const children = new Map<number, number[]>();
        for (const n of nodes.values()) {
          if (n.parent !== undefined && nodes.has(n.parent)) {
            const list = children.get(n.parent) ?? [];
            list.push(n.id);
            children.set(n.parent, list);
          }
        }

        // Effective state of a node: leaves report their own state; parents
        // report what their children imply. Memoized, with a visiting set so a
        // cycle in the hierarchy can't spin forever.
        const memo = new Map<number, string>();
        const visiting = new Set<number>();
        const effective = (id: number): string => {
          const cached = memo.get(id);
          if (cached !== undefined) return cached;
          const node = nodes.get(id)!;
          if (visiting.has(id)) return node.state;
          visiting.add(id);

          const kids = children.get(id) ?? [];
          let result: string;
          if (kids.length === 0) {
            result = node.state;
          } else {
            const kidStates = kids.map(effective);
            if (kidStates.every((s) => s === DONE)) {
              result = DONE;
            } else if (kidStates.some((s) => rank(s) >= 1)) {
              result = DOING;
            } else {
              result = TODO;
            }
            if (!allowRegression && rank(result) < rank(node.state)) {
              result = node.state;
            }
          }

          visiting.delete(id);
          memo.set(id, result);
          return result;
        };

        const changes: Array<{
          id: number;
          type: string;
          title: string;
          from: string;
          to: string;
          applied: boolean;
          error?: string;
        }> = [];

        const planned: PlannedCall[] = [];
        for (const node of nodes.values()) {
          if ((children.get(node.id) ?? []).length === 0) continue;
          const desired = effective(node.id);
          if (desired === node.state) continue;

          const change = {
            id: node.id,
            type: node.type,
            title: node.title,
            from: node.state,
            to: desired,
            applied: false,
          } as {
            id: number;
            type: string;
            title: string;
            from: string;
            to: string;
            applied: boolean;
            error?: string;
          };

          const updateArgs = [
            "boards",
            "work-item",
            "update",
            "--id",
            String(node.id),
            "--fields",
            `System.State=${desired}`,
            "--org",
            g.organization,
          ];
          if (dryRun) {
            planned.push(azCall(updateArgs));
            context.logger.info(
              "[dry-run] {type} {id} {from} -> {to}: {title}",
              {
                type: node.type,
                id: node.id,
                from: node.state,
                to: desired,
                title: node.title,
              },
            );
          } else {
            try {
              // `az boards work-item update` identifies the item globally by
              // --id and rejects --project (unlike the query/create paths), so
              // pass only --org here rather than going through devopsArgs.
              await az(updateArgs, undefined, azOpts(context));
              change.applied = true;
              context.logger.info("{type} {id} {from} -> {to}: {title}", {
                type: node.type,
                id: node.id,
                from: node.state,
                to: desired,
                title: node.title,
              });
            } catch (err) {
              // One work item refusing a state transition (a process rule, a
              // required field) must not abandon the rest of the sweep.
              change.error = err instanceof Error ? err.message : String(err);
              logWarning(context.logger, "Failed to update {id}: {error}", {
                id: node.id,
                error: change.error,
              });
            }
          }
          changes.push(change);
        }

        const applied = changes.filter((c) => c.applied).length;
        const failed = changes.filter((c) => c.error !== undefined).length;
        context.logger.info(
          "Rollup scanned {scanned} work items, {changed} parents need a state change, {applied} applied{suffix}",
          {
            scanned: nodes.size,
            changed: changes.length,
            applied,
            suffix: dryRun ? " (dry run)" : "",
          },
        );

        const handle = await context.writeResource(
          "rollup",
          sanitizeInstanceName(proj),
          {
            project: proj,
            dryRun,
            scanned: nodes.size,
            changed: changes.length,
            failed,
            complete: failed === 0,
            changes,
          },
        );
        if (dryRun && planned.length > 0) {
          const plan = await writePlannedChange(context, {
            method: "rollupParentStates",
            target: proj,
            calls: planned,
          });
          return { dataHandles: [handle, ...plan.dataHandles] };
        }
        if (failed > 0) {
          logWarning(
            context.logger,
            "Rollup of {project}: {failed} of {changed} parent update(s) failed; the rollup record lists each error",
            { project: proj, failed, changed: changes.length },
          );
          throw new Error(
            `rollupParentStates: ${failed} of ${changes.length} parent update(s) failed in ${proj}: ${
              changes.filter((c) => c.error !== undefined).map((c) =>
                `${c.id}: ${c.error}`
              ).join("; ")
            }`,
          );
        }
        return { dataHandles: [handle] };
      },
    },

    listServiceConnections: {
      description: "List service connections (service endpoints) in a project.",
      arguments: ListServiceConnectionsArgs,
      execute: async (
        args: z.infer<typeof ListServiceConnectionsArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const conns = (await az(
          devopsArgs(["devops", "service-endpoint", "list"], g, args.project),
          undefined,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} service connections", {
          count: conns.length,
        });

        const handles = [];
        for (const c of conns) {
          const handle = await context.writeResource(
            "serviceConnection",
            serviceConnectionInstanceName(
              projectOf(context.globalArgs, args.project),
              c.name as string,
            ),
            c,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getServiceConnection: {
      description: "Get a single service connection by id.",
      arguments: GetServiceConnectionArgs,
      execute: async (
        args: z.infer<typeof GetServiceConnectionArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const conn = (await az(
          devopsArgs(
            ["devops", "service-endpoint", "show", "--id", args.id],
            g,
            args.project,
          ),
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const handle = await context.writeResource(
          "serviceConnection",
          serviceConnectionInstanceName(
            projectOf(g, args.project),
            (conn.name as string) ?? args.id,
          ),
          conn,
        );
        return { dataHandles: [handle] };
      },
    },

    listVariableGroups: {
      description:
        "List pipeline variable groups in a project through the REST API, following the x-ms-continuationtoken header (100 per page, up to 50 pages) and writing a listRun record with truncated. Values of variables marked isSecret are stored as <redacted>.",
      arguments: ListVariableGroupsArgs,
      execute: async (
        args: z.infer<typeof ListVariableGroupsArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const project = args.project ?? g.project;
        if (!project) {
          throw new Error(
            "project is required: pass it as an argument or set it in globalArguments",
          );
        }
        context.logger.info("Running listVariableGroups for {project}", {
          project,
        });
        const { groups, pages, truncated } = await listVariableGroupPages(
          g.organization,
          project,
          {
            groupName: args.groupName,
            max: args.top,
            ...azOpts(context),
          },
        );
        context.logger.info("Found {count} variable groups", {
          count: groups.length,
        });
        if (truncated && args.top === undefined) {
          logWarning(
            context.logger,
            "Variable group listing for {project} stopped after {pages} pages; more groups remain (truncated)",
            { project, pages },
          );
        }

        const handles = [];
        for (const vg of groups) {
          const handle = await context.writeResource(
            "variableGroup",
            sanitizeInstanceName(String(vg.id)),
            redactVariableGroup(vg),
          );
          handles.push(handle);
        }
        const scope = `${orgName(g.organization)}/${project}`;
        handles.push(
          await context.writeResource(
            "listRun",
            sanitizeInstanceName(`listVariableGroups-${scope}`),
            {
              method: "listVariableGroups",
              scope,
              count: groups.length,
              pages,
              truncated,
              listedAt: new Date().toISOString(),
            },
          ),
        );
        return { dataHandles: handles };
      },
    },

    getVariableGroup: {
      description: "Get a single variable group by id.",
      arguments: GetVariableGroupArgs,
      execute: async (
        args: z.infer<typeof GetVariableGroupArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const vg = (await az(
          devopsArgs(
            [
              "pipelines",
              "variable-group",
              "show",
              "--group-id",
              String(
                args.id,
              ),
            ],
            g,
            args.project,
          ),
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const handle = await context.writeResource(
          "variableGroup",
          sanitizeInstanceName(String(args.id)),
          redactVariableGroup(vg),
        );
        return { dataHandles: [handle] };
      },
    },

    listPullRequests: {
      description:
        "List pull requests across a project or a single repository.",
      arguments: ListPullRequestsArgs,
      execute: async (
        args: z.infer<typeof ListPullRequestsArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const baseArgs = ["repos", "pr", "list"];
        if (args.repository) baseArgs.push("--repository", args.repository);
        if (args.status) baseArgs.push("--status", args.status);
        if (args.sourceBranch) {
          baseArgs.push("--source-branch", args.sourceBranch);
        }
        if (args.targetBranch) {
          baseArgs.push("--target-branch", args.targetBranch);
        }
        if (args.creator) baseArgs.push("--creator", args.creator);

        // `az repos pr list` returns one page (100 by default); page with
        // --top/--skip until a short page or the cap.
        const max = args.max ?? 1000;
        const prs: Array<Record<string, unknown>> = [];
        let pages = 0;
        let more = true;
        while (more && prs.length < max) {
          const page = (await az(
            devopsArgs(
              [
                ...baseArgs,
                "--top",
                String(PR_PAGE_SIZE),
                "--skip",
                String(pages * PR_PAGE_SIZE),
              ],
              g,
              args.project,
            ),
            undefined,
            azOpts(context),
          )) as Array<Record<string, unknown>> | null ?? [];
          pages++;
          prs.push(...page);
          more = page.length === PR_PAGE_SIZE;
        }
        const truncated = prs.length > max || (more && prs.length >= max);
        if (prs.length > max) prs.length = max;

        context.logger.info("Found {count} pull requests", {
          count: prs.length,
        });
        if (truncated) {
          logWarning(
            context.logger,
            "listPullRequests stopped at {max} pull requests; more remain (truncated)",
            { max },
          );
        }

        const handles = [];
        for (const pr of prs) {
          const handle = await context.writeResource(
            "pullRequest",
            sanitizeInstanceName(String(pr.pullRequestId)),
            pr,
          );
          handles.push(handle);
        }
        const scope = `${orgName(g.organization)}/${
          projectOf(g, args.project)
        }${args.repository ? `/${args.repository}` : ""}`;
        handles.push(
          await context.writeResource(
            "listRun",
            sanitizeInstanceName(`listPullRequests-${scope}`),
            {
              method: "listPullRequests",
              scope,
              count: prs.length,
              pages,
              truncated,
              listedAt: new Date().toISOString(),
            },
          ),
        );
        return { dataHandles: handles };
      },
    },

    getPullRequest: {
      description: "Get a single pull request by id.",
      arguments: GetPullRequestArgs,
      execute: async (
        args: z.infer<typeof GetPullRequestArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const pr = (await az(
          [
            "repos",
            "pr",
            "show",
            "--id",
            String(args.id),
            "--org",
            g
              .organization,
          ],
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const handle = await context.writeResource(
          "pullRequest",
          sanitizeInstanceName(String(args.id)),
          pr,
        );
        return { dataHandles: [handle] };
      },
    },

    createPullRequests: {
      description:
        "Open one or more pull requests in one execution. Each entry names a source and target branch, a title and a description; completion options (merge strategy, delete the source branch on completion) are set at creation so the reviewer's Complete button already carries them. " +
        "dryRun defaults true: existing pull requests are still looked up, and the create and update calls for the missing ones are recorded as a plannedChange instead of sent. Idempotent: when an active pull request already exists for the same source and target it is returned instead of a duplicate being opened, and its completion options are updated if they differ from the declared ones." +
        " Optional per-PR requiredReviewers and optionalReviewers (emails, UPNs, identity ids or team names; not me) are added with `az repos pr reviewer add`, one call for each list: on a new pull request all of them, on an existing one only those not on it yet, plus any optional reviewer now declared required. " +
        "Existing reviewers are matched by identity id or unique name, and a team by its display name only when it is qualified with this project ([Project]\\Team). Reviewers are never removed, and a required reviewer is never demoted. " +
        "The az reply is read back: the pullRequest record's reviewersAdded lists each reviewer az resolved, with the required flag az reported; reviewersNotPromoted lists promotions az did not confirm; reviewersUnresolved lists names az returned no identity for. " +
        "An unresolved reviewer or a failed reviewer call fails the method after every record is written, naming the pull request, the batch and what already landed. A dry run plans the reviewer calls; an existing pull request's record then carries reviewersPlanned, and a new one writes no record. " +
        "The pull request itself is opened through the REST API rather than `az repos pr create`, whose repeated --description flags keep only the last value.",
      arguments: CreatePullRequestsArgs,
      execute: async (
        args: z.infer<typeof CreatePullRequestsArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const proj = args.project || g.project;
        if (!proj) {
          throw new Error(
            "createPullRequests requires a project (set globalArgs.project or pass project)",
          );
        }
        const orgUrl = g.organization.replace(/\/+$/, "");
        const base = `${orgUrl}/${
          encodeURIComponent(proj)
        }/_apis/git/repositories/${
          encodeURIComponent(args.repository)
        }/pullrequests`;
        const ref = (b: string) =>
          b.startsWith("refs/") ? b : `refs/heads/${b}`;
        const completionOptions = {
          deleteSourceBranch: args.deleteSourceBranch ?? true,
          mergeStrategy: args.mergeStrategy ?? "squash",
        };

        const handles = [];
        const planned: ReturnType<typeof azCall>[] = [];
        const failures: string[] = [];
        for (const want of args.pullRequests) {
          const source = ref(want.sourceBranch);
          const target = ref(want.targetBranch ?? "main");
          const { reviewers: declared, promoted } = declaredReviewers(
            want.requiredReviewers,
            want.optionalReviewers,
          );
          if (promoted.length > 0) {
            context.logger.info(
              "Reviewers listed as both required and optional are added as required: {promoted}",
              { promoted: promoted.join(", ") },
            );
          }
          let toAdd: DeclaredReviewer[] = [];
          const existing = (await adoRest(
            "GET",
            `${base}?searchCriteria.status=active&searchCriteria.sourceRefName=${
              encodeURIComponent(source)
            }&searchCriteria.targetRefName=${
              encodeURIComponent(target)
            }&api-version=7.1`,
            undefined,
            azOpts(context),
          )) as { value?: Array<Record<string, unknown>> };
          let pr = existing?.value?.[0];
          if (pr) {
            context.logger.info(
              "Pull request {id} already open for {source} -> {target}",
              { id: pr.pullRequestId, source, target },
            );
            // Judge reviewers against the listed PR, before any PATCH reply
            // replaces the record.
            toAdd = reviewersToAdd(pr.reviewers, declared, proj);
            // Reconcile: a re-run after a failed completion-options PATCH
            // (or with changed options) still converges the existing PR.
            if (
              completionOptionsDiffer(pr.completionOptions, completionOptions)
            ) {
              const patchUri = `${base}/${pr.pullRequestId}?api-version=7.1`;
              if (args.dryRun) {
                planned.push(
                  azCall(adoRestArgs("PATCH", patchUri, { completionOptions })),
                );
              } else {
                pr = (await adoRest(
                  "PATCH",
                  patchUri,
                  { completionOptions },
                  azOpts(context),
                )) as Record<string, unknown>;
                context.logger.info(
                  "Updated completion options on pull request {id}",
                  { id: pr.pullRequestId },
                );
              }
            }
          } else if (args.dryRun) {
            planned.push(
              azCall(adoRestArgs("POST", `${base}?api-version=7.1`, {
                sourceRefName: source,
                targetRefName: target,
                title: want.title,
                description: want.description ?? "",
                isDraft: want.isDraft ?? false,
              })),
              azCall(
                adoRestArgs(
                  "PATCH",
                  `${base}/{pullRequestId}?api-version=7.1`,
                  { completionOptions },
                ),
              ),
              ...reviewerBatches("{pullRequestId}", declared, g).map((b) =>
                azCall(b.args)
              ),
            );
            continue;
          } else {
            const created = (await adoRest(
              "POST",
              `${base}?api-version=7.1`,
              {
                sourceRefName: source,
                targetRefName: target,
                title: want.title,
                description: want.description ?? "",
                isDraft: want.isDraft ?? false,
              },
              azOpts(context),
            )) as Record<string, unknown>;
            // Completion options on the create body are not reliably kept, so
            // set them with an explicit update once the pull request exists.
            pr = (await adoRest(
              "PATCH",
              `${base}/${created.pullRequestId}?api-version=7.1`,
              { completionOptions },
              azOpts(context),
            )) as Record<string, unknown>;
            context.logger.info("Opened pull request {id}: {title}", {
              id: pr.pullRequestId,
              title: want.title,
            });
            toAdd = declared;
          }
          const batches = reviewerBatches(
            pr.pullRequestId as number,
            toAdd,
            g,
          );
          const added: ReviewerOutcome[] = [];
          const unresolved: ReviewerOutcome[] = [];
          const notPromoted: string[] = [];
          let reviewerError: string | undefined;
          if (args.dryRun) {
            planned.push(...batches.map((b) => azCall(b.args)));
          } else {
            for (const batch of batches) {
              const kind = batch.required ? "required" : "optional";
              const names = batch.reviewers.map((r) => r.reviewer).join(", ");
              let reply: unknown;
              try {
                reply = await az(batch.args, undefined, azOpts(context));
              } catch (err) {
                reviewerError =
                  `pull request ${pr.pullRequestId}: adding the ${kind} reviewers (${names}) failed; already added: ${
                    added.map((r) => r.reviewer).join(", ") || "none"
                  }. ${err instanceof Error ? err.message : String(err)}`;
                break;
              }
              const read = readReviewerReply(reply, batch.reviewers, proj);
              added.push(...read.added);
              unresolved.push(...read.unresolved);
              notPromoted.push(...read.notPromoted);
            }
            if (added.length > 0) {
              context.logger.info(
                "Added reviewers to pull request {id}: {reviewers}",
                {
                  id: pr.pullRequestId,
                  reviewers: added.map((r) =>
                    `${r.reviewer} (${r.required ? "required" : "optional"})`
                  ).join(", "),
                },
              );
            }
            if (notPromoted.length > 0) {
              context.logger.info(
                "Not promoted to required on pull request {id} (az reported them optional): {reviewers}",
                { id: pr.pullRequestId, reviewers: notPromoted.join(", ") },
              );
            }
            if (!reviewerError && unresolved.length > 0) {
              reviewerError =
                `pull request ${pr.pullRequestId}: az did not resolve these reviewers to an identity: ${
                  unresolved.map((r) => r.reviewer).join(", ")
                }. Check each is an email, UPN, identity id or team name in this organization.`;
            }
          }
          pr = {
            ...pr,
            reviewersAdded: added,
            ...(unresolved.length > 0
              ? { reviewersUnresolved: unresolved }
              : {}),
            ...(notPromoted.length > 0
              ? { reviewersNotPromoted: notPromoted }
              : {}),
            ...(args.dryRun && toAdd.length > 0
              ? {
                reviewersPlanned: toAdd.map((r) => ({
                  reviewer: r.reviewer,
                  required: r.required,
                })),
              }
              : {}),
          };
          if (reviewerError) failures.push(reviewerError);
          handles.push(
            await context.writeResource(
              "pullRequest",
              sanitizeInstanceName(String(pr.pullRequestId)),
              pr,
            ),
          );
        }
        if (args.dryRun && planned.length > 0) {
          const plan = await writePlannedChange(context, {
            method: "createPullRequests",
            target: `${proj}/${args.repository}`,
            calls: planned,
            note:
              "{pullRequestId} in each PATCH and reviewer add is the id the preceding POST returns.",
          });
          handles.push(...plan.dataHandles);
        }
        if (failures.length > 0) {
          throw new Error(
            `createPullRequests wrote every pull request record, but reviewers did not converge on ${failures.length} of them: ${
              failures.join(" | ")
            }`,
          );
        }
        return { dataHandles: handles };
      },
    },

    listAgentPools: {
      description:
        "List the organization's agent pools (org-level, not project-scoped).",
      arguments: ListAgentPoolsArgs,
      execute: async (
        args: z.infer<typeof ListAgentPoolsArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["pipelines", "pool", "list", "--org", g.organization];
        if (args.poolName) cmdArgs.push("--pool-name", args.poolName);
        if (args.poolType) cmdArgs.push("--pool-type", args.poolType);

        const pools = (await az(
          cmdArgs,
          undefined,
          azOpts(context),
        )) as Array<
          Record<string, unknown>
        >;

        context.logger.info("Found {count} agent pools", {
          count: pools.length,
        });

        const handles = [];
        for (const p of pools) {
          const handle = await context.writeResource(
            "agentPool",
            sanitizeInstanceName(String(p.id)),
            p,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    listSecurityGroups: {
      description:
        "List Azure DevOps security groups. Scoped to one project by default, or to the whole organization with scope=organization. Reading group membership is how you verify effective access, which can differ from what the group rules declare when someone adds a group to a project by hand.",
      arguments: ListSecurityGroupsArgs,
      execute: async (
        args: z.infer<typeof ListSecurityGroupsArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const baseArgs = ["devops", "security", "group", "list"];
        const cmdArgs = args.scope === "organization"
          ? [...baseArgs, "--org", g.organization, "--scope", "organization"]
          : devopsArgs(baseArgs, g, args.project);

        context.logger.info("Running {method}", {
          method: "listSecurityGroups",
        });
        // The CLI returns { continuationToken, graphGroups }; follow the
        // token so organizations with many groups are listed in full.
        const groups: Array<Record<string, unknown>> = [];
        let token: string | undefined;
        let pages = 0;
        do {
          const pageArgs = token
            ? [...cmdArgs, "--continuation-token", token]
            : cmdArgs;
          const result = (await az(
            pageArgs,
            undefined,
            azOpts(context),
          )) as Record<string, unknown> | Array<Record<string, unknown>>;
          pages++;
          if (Array.isArray(result)) {
            groups.push(...result);
            token = undefined;
          } else {
            groups.push(
              ...((result?.graphGroups ?? result?.value ?? []) as Array<
                Record<string, unknown>
              >),
            );
            const next = result?.continuationToken;
            token = typeof next === "string" && next !== "" ? next : undefined;
          }
        } while (token && pages < MAX_PROJECT_PAGES);
        const truncated = token !== undefined;
        if (truncated) {
          logWarning(
            context.logger,
            "security group listing truncated after {pages} pages",
            { pages },
          );
        }

        context.logger.info("Found {count} security groups in scope {scope}", {
          count: groups.length,
          scope: args.scope ?? "project",
        });

        const handles = [];
        for (const grp of groups) {
          const key = (grp.principalName ?? grp.descriptor ??
            grp.displayName) as string;
          const handle = await context.writeResource(
            "securityGroup",
            sanitizeInstanceName(key),
            grp,
          );
          handles.push(handle);
        }
        const scope = args.scope === "organization"
          ? orgName(g.organization)
          : `${orgName(g.organization)}/${args.project ?? g.project ?? ""}`;
        handles.push(
          await context.writeResource(
            "listRun",
            sanitizeInstanceName(`listSecurityGroups-${scope}`),
            {
              method: "listSecurityGroups",
              scope,
              count: groups.length,
              pages,
              truncated,
              listedAt: new Date().toISOString(),
            },
          ),
        );
        return { dataHandles: handles };
      },
    },

    listGroupRules: {
      description:
        "List the organization's group rules (group entitlements) and the projects each one grants membership in. A group rule is how Azure DevOps assigns an access level and project membership to everyone in a Microsoft Entra or Azure DevOps group. Requires Project Collection Administrator.",
      arguments: ListGroupRulesArgs,
      execute: async (
        _args: z.infer<typeof ListGroupRulesArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const org = orgName(g.organization);
        const body = (await adoRest(
          "get",
          `https://vsaex.dev.azure.com/${org}/_apis/groupentitlements?api-version=7.1-preview.1`,
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;

        const rules = (body?.members ?? body?.value ?? []) as Array<
          Record<string, unknown>
        >;
        const capturedAt = new Date().toISOString();

        const handles = [];
        for (const r of rules) {
          const grp = (r.group ?? {}) as Record<string, unknown>;
          const pes = (r.projectEntitlements ?? []) as Array<
            Record<string, unknown>
          >;
          const projects = pes.map((pe) => {
            const ref = (pe.projectRef ?? {}) as Record<string, unknown>;
            const pg = (pe.group ?? {}) as Record<string, unknown>;
            return {
              id: ref.id as string | undefined,
              name: ref.name as string | undefined,
              groupType: pg.groupType as string | undefined,
            };
          });

          const handle = await context.writeResource(
            "groupRule",
            sanitizeInstanceName(
              (grp.displayName as string) ?? (r.id as string),
            ),
            {
              id: r.id,
              displayName: grp.displayName,
              principalName: grp.principalName,
              origin: grp.origin,
              status: r.status,
              accessLevel: ((r.licenseRule ?? {}) as Record<string, unknown>)
                .licenseDisplayName ?? null,
              projectCount: projects.length,
              projects,
              capturedAt,
            },
          );
          handles.push(handle);
        }

        context.logger.info("Found {count} group rules", {
          count: rules.length,
        });
        return { dataHandles: handles };
      },
    },

    auditGroupRuleCoverage: {
      description:
        "Compare every project in the organization against every group rule in one sweep and report which projects each rule is missing. Group rules list their projects explicitly and have no wildcard, so any project created after a rule was written falls outside it silently — this is the read that surfaces that drift. Read-only; pair it with addProjectsToGroupRules to close what it finds.",
      arguments: AuditGroupRuleCoverageArgs,
      execute: async (
        args: z.infer<typeof AuditGroupRuleCoverageArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const org = orgName(g.organization);
        const expectedGroupType = args.expectedGroupType ??
          "projectContributor";

        const projListing = await listAllProjects(g, azOpts(context));
        const projects = projListing.projects;
        if (projListing.truncated) {
          logWarning(
            context.logger,
            "project listing truncated after {pages} pages; coverage is partial",
            { pages: projListing.pages },
          );
        }
        const allNames = projects.map((p) => p.name as string);

        const body = (await adoRest(
          "get",
          `https://vsaex.dev.azure.com/${org}/_apis/groupentitlements?api-version=7.1-preview.1`,
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        let rules = (body?.members ?? body?.value ?? []) as Array<
          Record<string, unknown>
        >;
        if (args.groupNames?.length) {
          const want = new Set(args.groupNames);
          rules = rules.filter((r) =>
            want.has(
              ((r.group ?? {}) as Record<string, unknown>)
                .displayName as string,
            )
          );
        }

        const missingCounts = new Map<string, number>();
        const ruleRows = rules.map((r) => {
          const grp = (r.group ?? {}) as Record<string, unknown>;
          const pes = (r.projectEntitlements ?? []) as Array<
            Record<string, unknown>
          >;
          const covered = new Set(
            pes.map((pe) =>
              ((pe.projectRef ?? {}) as Record<string, unknown>).name as string
            ),
          );
          const missing = allNames.filter((n) => !covered.has(n)).sort();
          for (const m of missing) {
            missingCounts.set(m, (missingCounts.get(m) ?? 0) + 1);
          }
          return {
            groupId: r.id as string | undefined,
            displayName: grp.displayName as string | undefined,
            covered: covered.size,
            missingCount: missing.length,
            missing,
          };
        });

        // A project absent from every rule has no default access at all —
        // that is the population a user would report as "locked out".
        const missingFromAllRules = rules.length > 0
          ? allNames
            .filter((n) => (missingCounts.get(n) ?? 0) === rules.length)
            .sort()
          : [];

        context.logger.info(
          "Audited {projects} projects against {rules} rules; {orphans} project(s) covered by no rule",
          {
            projects: allNames.length,
            rules: rules.length,
            orphans: missingFromAllRules.length,
          },
        );

        const handle = await context.writeResource(
          "groupRuleCoverage",
          sanitizeInstanceName(`coverage-${org}`),
          {
            organization: org,
            projectCount: allNames.length,
            ruleCount: rules.length,
            expectedGroupType,
            rules: ruleRows,
            missingFromAllRules,
            projectsTruncated: projListing.truncated,
            capturedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    addProjectsToGroupRules: {
      description:
        "Add projects to one or more group rules in a single fan-out execution, granting every member of those groups membership in those projects. Strictly additive: a project already entitled is left untouched, so existing per-project group types (including custom ones) are never rewritten. " +
        "dryRun defaults to true: the rules are read and the PATCH calls are recorded as a plannedChange, with no write sent. Live, success is judged over every batch; a failed batch is recorded and fails the method after the groupRuleUpdate record is written. " +
        "Requires Project Collection Administrator; mutates production permissions.",
      arguments: AddProjectsToGroupRulesArgs,
      execute: async (
        args: z.infer<typeof AddProjectsToGroupRulesArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const org = orgName(g.organization);
        const groupType = args.groupType ?? "projectContributor";
        const dryRun = args.dryRun ?? true;

        const projListing = await listAllProjects(g, azOpts(context));
        const projects = projListing.projects;
        const idByName = new Map(
          projects.map((p) => [p.name as string, p.id as string]),
        );
        requireKnownProjects(projListing, idByName, args.projects);

        const body = (await adoRest(
          "get",
          `https://vsaex.dev.azure.com/${org}/_apis/groupentitlements?api-version=7.1-preview.1`,
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        let rules = (body?.members ?? body?.value ?? []) as Array<
          Record<string, unknown>
        >;
        if (args.groupNames?.length) {
          const want = new Set(args.groupNames);
          rules = rules.filter((r) =>
            want.has(
              ((r.group ?? {}) as Record<string, unknown>)
                .displayName as string,
            )
          );
          if (rules.length !== args.groupNames.length) {
            const found = new Set(
              rules.map((r) =>
                ((r.group ?? {}) as Record<string, unknown>)
                  .displayName as string
              ),
            );
            throw new Error(
              `Group rule(s) not found: ${
                args.groupNames.filter((n) => !found.has(n)).join(", ")
              }`,
            );
          }
        }

        const planned: PlannedCall[] = [];
        const results: Array<z.infer<typeof GroupRuleResultSchema>> = [];

        for (const r of rules) {
          const grp = (r.group ?? {}) as Record<string, unknown>;
          const displayName = grp.displayName as string | undefined;
          const pes = (r.projectEntitlements ?? []) as Array<
            Record<string, unknown>
          >;
          const covered = new Set(
            pes.map((pe) =>
              ((pe.projectRef ?? {}) as Record<string, unknown>).name as string
            ),
          );

          const candidates = args.projects?.length
            ? args.projects
            : [...idByName.keys()];
          const toAdd = candidates.filter((n) => !covered.has(n)).sort();
          const alreadyPresent = candidates.filter((n) => covered.has(n))
            .sort();

          if (toAdd.length === 0) {
            context.logger.info(
              "Rule {rule}: nothing to add, all {count} requested project(s) already entitled",
              { rule: displayName, count: alreadyPresent.length },
            );
            results.push({
              groupId: r.id as string | undefined,
              displayName,
              added: [],
              alreadyPresent,
              isSuccess: true,
              status: "noop",
            });
            continue;
          }

          // Batched: the entitlement API rejects more than 50 ops per request.
          // Every batch's outcome is kept: success is the conjunction of all
          // batches, never just the last one.
          const errors: unknown[] = [];
          const succeeded: string[] = [];
          const failedNames: string[] = [];
          const batches: Array<{
            size: number;
            isSuccess?: boolean;
            status?: string;
            error?: string;
          }> = [];
          for (const batch of chunk(toAdd, MAX_PATCH_OPS)) {
            const patch = batch.map((name) => ({
              from: "",
              op: "add",
              path: "/projectEntitlements",
              value: {
                projectRef: { id: idByName.get(name) },
                group: { groupType },
              },
            }));
            const uri =
              `https://vsaex.dev.azure.com/${org}/_apis/groupentitlements/${r.id}` +
              `?ruleOption=applyGroupRule&api-version=7.1-preview.1`;

            if (dryRun) {
              // No live call on a dry run, not even the API's
              // testApplyGroupRule mode (it is still a PATCH).
              planned.push(
                azCall(
                  adoRestArgs(
                    "PATCH",
                    uri,
                    patch,
                    "application/json-patch+json",
                  ),
                ),
              );
              batches.push({ size: batch.length, status: "planned" });
              continue;
            }

            try {
              const resp = (await adoRest(
                "patch",
                uri,
                patch,
                {
                  contentType: "application/json-patch+json",
                  ...azOpts(context),
                },
              )) as Record<string, unknown>;
              const batchErrors = ((resp?.results ?? []) as Array<
                Record<string, unknown>
              >).flatMap((x) => (x.errors ?? []) as Array<unknown>);
              errors.push(...batchErrors);
              const ok = resp?.haveResultsSucceeded as boolean | undefined;
              const batchOk = ok !== false && batchErrors.length === 0;
              (batchOk ? succeeded : failedNames).push(...batch);
              batches.push({
                size: batch.length,
                isSuccess: batchOk,
                status: resp?.status as string | undefined,
              });
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              errors.push(msg);
              failedNames.push(...batch);
              batches.push({
                size: batch.length,
                isSuccess: false,
                error: msg,
              });
            }
          }

          const ruleFailed = batches.some((x) => x.isSuccess === false);
          if (ruleFailed) {
            logWarning(
              context.logger,
              "Rule {rule}: {failed} of {total} batch(es) failed; {errs} error(s) recorded",
              {
                rule: displayName,
                failed: batches.filter((x) => x.isSuccess === false).length,
                total: batches.length,
                errs: errors.length,
              },
            );
          } else {
            context.logger.info(
              "Rule {rule}: {action} {count} project(s) as {groupType}",
              {
                rule: displayName,
                action: dryRun ? "would add" : "added",
                count: toAdd.length,
                groupType,
              },
            );
          }

          results.push({
            groupId: r.id as string | undefined,
            displayName,
            // On a dry run `added` is what would be added (dryRun: true marks
            // the record); live, it is only the projects whose batch succeeded.
            added: dryRun ? toAdd : succeeded,
            ...(ruleFailed ? { failedProjects: failedNames } : {}),
            alreadyPresent,
            isSuccess: dryRun ? undefined : !ruleFailed,
            status: dryRun ? "dryRun" : ruleFailed ? "failed" : "applied",
            batches,
            errors,
          });
        }

        const failedRules = results.filter((x) => x.isSuccess === false);
        const handle = await context.writeResource(
          "groupRuleUpdate",
          sanitizeInstanceName(
            `rule-update-${org}-${dryRun ? "dryrun" : "applied"}`,
          ),
          {
            organization: org,
            dryRun,
            groupType,
            complete: failedRules.length === 0,
            failedRules: failedRules.length,
            results,
            capturedAt: new Date().toISOString(),
          },
        );
        if (dryRun && planned.length > 0) {
          const plan = await writePlannedChange(context, {
            method: "addProjectsToGroupRules",
            target: org,
            calls: planned,
            note:
              "One PATCH per rule per batch of at most 50 projects, sent with ruleOption=applyGroupRule.",
          });
          return { dataHandles: [handle, ...plan.dataHandles] };
        }
        if (failedRules.length > 0) {
          throw new Error(
            `addProjectsToGroupRules: ${failedRules.length} rule update(s) failed: ${
              failedRules.map((x) =>
                `${x.displayName ?? x.groupId}: ${JSON.stringify(x.errors)}`
              ).join("; ")
            }`,
          );
        }
        return { dataHandles: [handle] };
      },
    },

    addProjectsToUserEntitlement: {
      description:
        "Grant one user project membership directly, without routing through a group rule. Use mirrorGroupRule to copy the exact project set a group rule already grants, which is how you give someone a group's access when they cannot be placed in the backing directory group yet. Strictly additive: projects the user already holds are left untouched. Unlike the group-rule methods there is no server-side test mode on this endpoint, so dryRun (default true) reports the plan without calling the API at all. Requires Project Collection Administrator; mutates production permissions.",
      arguments: AddProjectsToUserEntitlementArgs,
      execute: async (
        args: z.infer<typeof AddProjectsToUserEntitlementArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const org = orgName(g.organization);
        const groupType = args.groupType ?? "projectContributor";
        const dryRun = args.dryRun ?? true;
        const base = `https://vsaex.dev.azure.com/${org}/_apis`;

        const found = (await adoRest(
          "get",
          `${base}/userentitlements?$filter=${
            encodeURIComponent(`name eq '${quoteLiteral(args.user)}'`)
          }&api-version=7.1-preview.3`,
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const matches = (found?.members ?? found?.value ?? []) as Array<
          Record<string, unknown>
        >;
        if (matches.length !== 1) {
          throw new Error(
            `Expected exactly one entitlement for "${args.user}", found ${matches.length}. The user must already exist in the organization.`,
          );
        }
        const userId = matches[0].id as string;

        // The $filter LIST endpoint omits projectEntitlements entirely — it
        // always reports an empty array, which would make every project look
        // unheld and re-send the whole set on each run. Only the per-user
        // detail endpoint returns them, so current state must be read there.
        const detail = (await adoRest(
          "get",
          `${base}/userentitlements/${userId}?api-version=7.1-preview.3`,
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const held = new Set(
          ((detail?.projectEntitlements ?? []) as Array<
            Record<string, unknown>
          >).map((pe) =>
            ((pe.projectRef ?? {}) as Record<string, unknown>).name as string
          ),
        );

        const projListing = await listAllProjects(g, azOpts(context));
        const idByName = new Map(
          projListing.projects.map((p) => [p.name as string, p.id as string]),
        );

        let wanted: string[];
        if (args.mirrorGroupRule) {
          const body = (await adoRest(
            "get",
            `${base}/groupentitlements?api-version=7.1-preview.1`,
            undefined,
            azOpts(context),
          )) as Record<string, unknown>;
          const rules = (body?.members ?? body?.value ?? []) as Array<
            Record<string, unknown>
          >;
          const rule = rules.find((r) =>
            ((r.group ?? {}) as Record<string, unknown>).displayName ===
              args.mirrorGroupRule
          );
          if (!rule) {
            throw new Error(`Group rule not found: ${args.mirrorGroupRule}`);
          }
          wanted = ((rule.projectEntitlements ?? []) as Array<
            Record<string, unknown>
          >).map((pe) =>
            ((pe.projectRef ?? {}) as Record<string, unknown>).name as string
          );
        } else if (args.projects?.length) {
          wanted = args.projects;
        } else {
          throw new Error("Supply either mirrorGroupRule or projects.");
        }

        if (wanted.length) requireKnownProjects(projListing, idByName, wanted);

        const toAdd = wanted.filter((n) => !held.has(n)).sort();
        const alreadyPresent = wanted.filter((n) => held.has(n)).sort();

        let status: string | undefined;
        let isSuccess: boolean | undefined = true;
        const errors: unknown[] = [];
        const batchResults: Array<{
          size: number;
          isSuccess?: boolean;
          status?: string;
          error?: string;
        }> = [];
        const planned: PlannedCall[] = [];
        const succeededProjects: string[] = [];
        const failedProjects: string[] = [];
        const userUri =
          `${base}/userentitlements/${userId}?api-version=7.1-preview.3`;

        if (toAdd.length === 0) {
          status = "noop";
        } else if (dryRun) {
          status = "dryRun";
          isSuccess = undefined;
          for (const batch of chunk(toAdd, MAX_PATCH_OPS)) {
            planned.push(azCall(adoRestArgs(
              "PATCH",
              userUri,
              batch.map((name) => ({
                from: "",
                op: "add",
                path: "/projectEntitlements",
                value: {
                  projectRef: { id: idByName.get(name) },
                  group: { groupType },
                },
              })),
              "application/json-patch+json",
            )));
          }
        } else {
          const batches = chunk(toAdd, MAX_PATCH_OPS);
          for (const [i, batch] of batches.entries()) {
            const patch = batch.map((name) => ({
              from: "",
              op: "add",
              path: "/projectEntitlements",
              value: {
                projectRef: { id: idByName.get(name) },
                group: { groupType },
              },
            }));
            try {
              const resp = (await adoRest(
                "patch",
                userUri,
                patch,
                {
                  contentType: "application/json-patch+json",
                  ...azOpts(context),
                },
              )) as Record<string, unknown>;
              const ok = resp?.isSuccess as boolean | undefined ??
                resp?.haveResultsSucceeded as boolean | undefined;
              const batchErrors = ((resp?.results ?? []) as Array<
                Record<string, unknown>
              >).flatMap((x) => (x.errors ?? []) as Array<unknown>);
              errors.push(...batchErrors);
              const batchOk = ok !== false && batchErrors.length === 0;
              (batchOk ? succeededProjects : failedProjects).push(...batch);
              batchResults.push({
                size: batch.length,
                isSuccess: batchOk,
                status: resp?.status as string | undefined,
              });
              context.logger.info(
                "Batch {n}/{total}: {count} operation(s), success={ok}",
                {
                  n: i + 1,
                  total: batches.length,
                  count: batch.length,
                  ok: batchOk,
                },
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              errors.push(msg);
              failedProjects.push(...batch);
              batchResults.push({
                size: batch.length,
                isSuccess: false,
                error: msg,
              });
            }
          }
          isSuccess = batchResults.every((x) => x.isSuccess !== false);
          status = isSuccess ? "applied" : "failed";
          if (!isSuccess) {
            logWarning(
              context.logger,
              "User {user}: {failed} of {total} batch(es) failed; {errs} error(s) recorded",
              {
                user: args.user,
                failed: batchResults.filter((x) =>
                  x.isSuccess === false
                ).length,
                total: batchResults.length,
                errs: errors.length,
              },
            );
          }
        }

        context.logger.info(
          "User {user}: {action} {count} project(s) as {groupType}; {held} already held",
          {
            user: args.user,
            action: dryRun ? "would grant" : "granted",
            count: toAdd.length,
            groupType,
            held: alreadyPresent.length,
          },
        );

        const handle = await context.writeResource(
          "userEntitlementUpdate",
          sanitizeInstanceName(
            `user-grant-${args.user}-${dryRun ? "dryrun" : "applied"}`,
          ),
          {
            organization: org,
            user: args.user,
            userId,
            dryRun,
            groupType,
            mirroredFrom: args.mirrorGroupRule ?? null,
            // On a dry run `added` is what would be added (dryRun: true marks
            // the record); live, it is only the projects whose batch succeeded.
            added: dryRun ? toAdd : succeededProjects,
            ...(isSuccess === false ? { failedProjects } : {}),
            alreadyPresent,
            isSuccess,
            status,
            batches: batchResults,
            errors,
            capturedAt: new Date().toISOString(),
          },
        );
        if (planned.length > 0) {
          const plan = await writePlannedChange(context, {
            method: "addProjectsToUserEntitlement",
            target: args.user,
            calls: planned,
          });
          return { dataHandles: [handle, ...plan.dataHandles] };
        }
        if (isSuccess === false) {
          throw new Error(
            `addProjectsToUserEntitlement: granting ${args.user} failed: ${
              JSON.stringify(errors)
            }`,
          );
        }
        return { dataHandles: [handle] };
      },
    },
    addUserEntitlements: {
      description:
        "Add one or more people to the organization in a single fan-out execution, each with an access level (Basic by default) and membership in the named projects. " +
        "This is the step addProjectGroupMember and addProjectsToUserEntitlement cannot do: both require the person to exist in the organization already. " +
        "In an organization backed by Microsoft Entra, an address outside the tenant becomes a B2B guest in that tenant and Azure DevOps sends the invitation email, so this method is outward-facing. " +
        "Idempotent: a person who already holds an entitlement is reported as alreadyExists and left untouched; use addProjectsToUserEntitlement to change what they hold. dryRun defaults true and makes no API write. " +
        "Requires Project Collection Administrator, and guest invitations also need the organization's External guest access policy turned on.",
      arguments: AddUserEntitlementsArgs,
      execute: async (
        args: z.infer<typeof AddUserEntitlementsArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const org = orgName(g.organization);
        const groupType = args.groupType ?? "projectContributor";
        const accessLevel = args.accessLevel ?? "express";
        const dryRun = args.dryRun ?? true;
        const base = `https://vsaex.dev.azure.com/${org}/_apis`;

        const projListing = await listAllProjects(g, azOpts(context));
        const idByName = new Map(
          projListing.projects.map((p) => [p.name as string, p.id as string]),
        );
        requireKnownProjects(projListing, idByName, args.projects);

        const results: Array<z.infer<typeof UserInviteResultSchema>> = [];
        const planned: PlannedCall[] = [];
        for (const user of args.users) {
          // The $filter LIST endpoint is reliable for existence even though it
          // omits projectEntitlements; existence is all this check needs.
          const found = (await adoRest(
            "get",
            `${base}/userentitlements?$filter=${
              encodeURIComponent(`name eq '${quoteLiteral(user)}'`)
            }&api-version=7.1-preview.3`,
            undefined,
            azOpts(context),
          )) as Record<string, unknown>;
          const matches = (found?.members ?? found?.value ?? []) as Array<
            Record<string, unknown>
          >;
          // `name eq` is a fuzzy match on display name and principal; only an
          // entitlement whose principalName or mailAddress IS the requested
          // identity counts as already present.
          const exact = matches.find((m) => entitlementMatches(m, user));
          if (exact) {
            results.push({
              user,
              outcome: "alreadyExists",
              userId: exact.id as string,
            });
            continue;
          }
          const inviteUri =
            `${base}/userentitlements?api-version=7.1-preview.3`;
          const inviteBody = {
            accessLevel: { accountLicenseType: accessLevel },
            user: { principalName: user, subjectKind: "user" },
            projectEntitlements: args.projects.map((name) => ({
              group: { groupType },
              projectRef: { id: idByName.get(name) },
            })),
          };
          if (dryRun) {
            planned.push(azCall(adoRestArgs("POST", inviteUri, inviteBody)));
            results.push({ user, outcome: "wouldAdd", userId: null });
            continue;
          }
          let resp: Record<string, unknown>;
          try {
            // POST is never retried: an invite that reached the server must
            // not be sent twice.
            resp = (await adoRest(
              "post",
              inviteUri,
              inviteBody,
              azOpts(context),
            )) as Record<string, unknown>;
          } catch (err) {
            results.push({
              user,
              outcome: "failed",
              userId: null,
              errors: [err instanceof Error ? err.message : String(err)],
            });
            continue;
          }
          const op = (resp?.operationResult ?? {}) as Record<string, unknown>;
          const ok = (resp?.isSuccess ?? op.isSuccess) as boolean | undefined;
          results.push({
            user,
            outcome: ok === false ? "failed" : "added",
            userId: (op.userId as string | undefined) ??
              (((resp?.userEntitlement ?? {}) as Record<string, unknown>)
                .id as string | undefined) ??
              null,
            errors: (op.errors ?? []) as unknown[],
          });
        }

        for (const r of results) {
          const log = r.outcome === "failed"
            ? (m: string, p: Record<string, unknown>) =>
              logWarning(context.logger, m, p)
            : (m: string, p: Record<string, unknown>) =>
              context.logger.info(m, p);
          log("User {user}: {outcome}", { user: r.user, outcome: r.outcome });
        }
        const failed = results.filter((r) => r.outcome === "failed");

        const handle = await context.writeResource(
          "userInvite",
          userInviteInstanceName(args.users, args.projects, dryRun),
          {
            organization: org,
            dryRun,
            accessLevel,
            groupType,
            projects: args.projects,
            users: results,
            complete: failed.length === 0,
            failed: failed.length,
            capturedAt: new Date().toISOString(),
          },
        );
        if (planned.length > 0) {
          const plan = await writePlannedChange(context, {
            method: "addUserEntitlements",
            target: userInviteInstanceName(args.users, args.projects, true),
            calls: planned,
          });
          return { dataHandles: [handle, ...plan.dataHandles] };
        }
        if (failed.length) {
          throw new Error(
            `Failed to add ${failed.length} user(s): ${
              failed.map((f) => `${f.user} ${JSON.stringify(f.errors)}`).join(
                "; ",
              )
            }`,
          );
        }
        return { dataHandles: [handle] };
      },
    },
    snapshotWorkItems: {
      description:
        "Capture every work item in a project — or the subset a WIQL condition selects — as ONE dataset with type, title, state, parent, creator and assignee. listWorkItems writes one dataset per item, which a script or later reader cannot collect reliably; this is the single-read view for anything that needs the whole board at once.",
      arguments: SnapshotWorkItemsArgs,
      execute: async (
        args: z.infer<typeof SnapshotWorkItemsArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const proj = args.project || g.project;
        if (!proj) {
          throw new Error(
            "snapshotWorkItems requires a project (set globalArgs.project or pass project)",
          );
        }
        const wiql =
          `SELECT [System.Id],[System.WorkItemType],[System.Title],[System.State],[System.Parent],[System.CreatedBy],[System.AssignedTo],[System.Tags] ` +
          `FROM WorkItems WHERE [System.TeamProject] = '${
            quoteLiteral(proj)
          }'` +
          (args.where ? ` AND (${args.where})` : "");
        // `az boards query` prints nothing for zero matches, which parses to
        // null; an empty board is a valid snapshot, not a failure.
        const rows = ((await az(
          devopsArgs(["boards", "query", "--wiql", wiql], g, args.project),
          undefined,
          azOpts(context),
        )) ?? []) as Array<Record<string, unknown>>;
        const who = (v: unknown) => {
          const o = (v ?? {}) as Record<string, unknown>;
          return {
            name: typeof o.displayName === "string" ? o.displayName : undefined,
            email: typeof o.uniqueName === "string" ? o.uniqueName : undefined,
          };
        };
        const items = rows.map((r) => {
          const f = (r.fields ?? {}) as Record<string, unknown>;
          const cb = who(f["System.CreatedBy"]);
          const at = who(f["System.AssignedTo"]);
          return {
            id: Number(r.id),
            type: String(f["System.WorkItemType"] ?? ""),
            title: String(f["System.Title"] ?? ""),
            state: String(f["System.State"] ?? ""),
            parent: f["System.Parent"] == null
              ? undefined
              : Number(f["System.Parent"]),
            createdBy: cb.name,
            createdByEmail: cb.email,
            assignedTo: at.name,
            assignedToEmail: at.email,
            tags: typeof f["System.Tags"] === "string"
              ? String(f["System.Tags"])
              : undefined,
          };
        }).sort((a, b) => a.id - b.id);
        context.logger.info("Captured {count} work items from {project}", {
          count: items.length,
          project: proj,
        });
        const handle = await context.writeResource(
          "workItemSnapshot",
          sanitizeInstanceName(args.name ?? proj),
          {
            project: proj,
            capturedAt: new Date().toISOString(),
            count: items.length,
            items,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    listProjectMembers: {
      description:
        "Resolve a project security group — Contributors by default — to the people in it, as ONE dataset. Azure DevOps grants project roles through groups that nest other groups (a project's team, a Microsoft Entra group), so a plain membership read stops one level down; this walks every nested group and returns the users, each tagged with the group it was found in. This is the roster to check a name against before assigning work: an assignee must hold a role in the project, and the organization directory is far wider than that.",
      arguments: ListProjectMembersArgs,
      execute: async (
        args: z.infer<typeof ListProjectMembersArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const proj = args.project || g.project;
        if (!proj) {
          throw new Error(
            "listProjectMembers requires a project (set globalArgs.project or pass project)",
          );
        }
        const groupName = (args.group ?? "Contributors").trim();
        context.logger.info("Expanding {group} in {project}", {
          group: groupName,
          project: proj,
        });
        const listed = (await az(
          devopsArgs(["devops", "security", "group", "list"], g, args.project),
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const groups = (listed?.graphGroups ?? listed?.value ??
          []) as Array<Record<string, unknown>>;
        const root = groups.find((grp) =>
          String(grp.principalName ?? "").split("\\").pop()?.toLowerCase() ===
            groupName.toLowerCase()
        );
        if (!root) {
          throw new Error(
            `no group named '${groupName}' in project ${proj}; groups are ${
              groups.map((grp) => String(grp.principalName ?? "")).join(", ")
            }`,
          );
        }

        const members = new Map<
          string,
          {
            displayName: string;
            email: string;
            descriptor: string;
            via: string;
          }
        >();
        const seenGroups = new Set<string>();
        const queue: Array<{ descriptor: string; label: string }> = [{
          descriptor: String(root.descriptor),
          label: String(root.principalName ?? groupName),
        }];
        while (queue.length) {
          const cur = queue.shift()!;
          if (seenGroups.has(cur.descriptor)) continue;
          seenGroups.add(cur.descriptor);
          const raw = (await az(
            orgArgs(
              [
                "devops",
                "security",
                "group",
                "membership",
                "list",
                "--id",
                cur.descriptor,
              ],
              g,
            ),
            undefined,
            azOpts(context),
          )) as
            | Record<string, Record<string, unknown>>
            | Array<Record<string, unknown>>;
          const subjects = Array.isArray(raw) ? raw : Object.values(raw ?? {});
          for (const sub of subjects) {
            const kind = String(sub.subjectKind ?? "");
            const descriptor = String(sub.descriptor ?? "");
            if (kind === "group") {
              queue.push({
                descriptor,
                label: String(
                  sub.principalName ?? sub.displayName ?? descriptor,
                ),
              });
              continue;
            }
            if (kind !== "user" || members.has(descriptor)) continue;
            const email = String(sub.mailAddress ?? sub.principalName ?? "");
            if (!email) continue;
            members.set(descriptor, {
              displayName: String(sub.displayName ?? email),
              email,
              descriptor,
              via: cur.label,
            });
          }
        }
        const list = [...members.values()].sort((a, b) =>
          a.displayName.localeCompare(b.displayName)
        );
        context.logger.info(
          "{group} in {project}: {count} people across {groups} group(s)",
          {
            group: groupName,
            project: proj,
            count: list.length,
            groups: seenGroups.size,
          },
        );
        const handle = await context.writeResource(
          "projectMembers",
          sanitizeInstanceName(args.name ?? `${proj}-${groupName}`),
          {
            project: proj,
            group: String(root.principalName ?? groupName),
            capturedAt: new Date().toISOString(),
            count: list.length,
            members: list,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    addProjectGroupMember: {
      description:
        "Add a user to a project security group — Contributors by default — by email. This is how someone gains a role in one project without touching the organization-wide group rules: use it when a person already in the organization needs to be assignable work in this project. Idempotent: a user already in the group is reported, not re-added. Direct membership only; it does not look through nested groups, so a person who holds the role through the project team or a Microsoft Entra group is added a second time directly, which Azure DevOps permits and which listProjectMembers still reports once. " +
        "dryRun defaults true: the group and its members are still read, and the add is recorded as a plannedChange instead of sent.",
      arguments: AddProjectGroupMemberArgs,
      execute: async (
        args: z.infer<typeof AddProjectGroupMemberArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const proj = args.project || g.project;
        if (!proj) {
          throw new Error(
            "addProjectGroupMember requires a project (set globalArgs.project or pass project)",
          );
        }
        const groupName = (args.group ?? "Contributors").trim();
        const user = args.user.trim();
        context.logger.info("Adding {user} to {group} in {project}", {
          user,
          group: groupName,
          project: proj,
        });
        const listed = (await az(
          devopsArgs(["devops", "security", "group", "list"], g, args.project),
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const groups = (listed?.graphGroups ?? listed?.value ??
          []) as Array<Record<string, unknown>>;
        const root = groups.find((grp) =>
          String(grp.principalName ?? "").split("\\").pop()?.toLowerCase() ===
            groupName.toLowerCase()
        );
        if (!root) {
          throw new Error(
            `no group named '${groupName}' in project ${proj}; groups are ${
              groups.map((grp) => String(grp.principalName ?? "")).join(", ")
            }`,
          );
        }
        const descriptor = String(root.descriptor);
        const label = String(root.principalName ?? groupName);

        const raw = (await az(
          orgArgs(
            [
              "devops",
              "security",
              "group",
              "membership",
              "list",
              "--id",
              descriptor,
            ],
            g,
          ),
          undefined,
          azOpts(context),
        )) as
          | Record<string, Record<string, unknown>>
          | Array<Record<string, unknown>>;
        const subjects = Array.isArray(raw) ? raw : Object.values(raw ?? {});
        const already = subjects.some((sub) =>
          sub.subjectKind === "user" &&
          [sub.mailAddress, sub.principalName].some((v) =>
            typeof v === "string" && v.toLowerCase() === user.toLowerCase()
          )
        );

        let outcome: "added" | "already-member" = "already-member";
        if (already) {
          context.logger.info("{user} is already a direct member of {group}", {
            user,
            group: label,
          });
        } else {
          const addArgs = orgArgs(
            [
              "devops",
              "security",
              "group",
              "membership",
              "add",
              "--group-id",
              descriptor,
              "--member-id",
              user,
            ],
            g,
          );
          if (args.dryRun) {
            return await writePlannedChange(context, {
              method: "addProjectGroupMember",
              target: `${proj}-${groupName}-${user}`,
              calls: [azCall(addArgs)],
            });
          }
          await az(
            addArgs,
            undefined,
            azOpts(context),
          );
          outcome = "added";
          context.logger.info("Added {user} to {group}", {
            user,
            group: label,
          });
        }
        const handle = await context.writeResource(
          "groupMembership",
          sanitizeInstanceName(`${proj}-${groupName}-${user}`),
          {
            project: proj,
            group: label,
            user,
            outcome,
            appliedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    applyWorkItemPlan: {
      description:
        "Apply a board plan in one sweep: create work items with a parent, tags and Related links, re-parent existing items, and update existing items with a state change, a new assignee and discussion comments. Items are matched by type and title first, so a re-run never duplicates anything. Children may reference a parent created earlier in the same plan by its key. editableCreators is an authorship guard enforced in code — an existing item created by anyone else is never moved, never linked to and never given a new child; the attempt is refused and reported instead. dryRun defaults to TRUE.",
      arguments: ApplyWorkItemPlanArgs,
      execute: async (
        args: z.infer<typeof ApplyWorkItemPlanArgs>,
        context: AzureMethodContext<z.infer<typeof DevOpsGlobalArgsSchema>>,
      ) => {
        const g = context.globalArgs;
        const proj = args.project || g.project;
        if (!proj) {
          throw new Error(
            "applyWorkItemPlan requires a project (set globalArgs.project or pass project)",
          );
        }
        const dryRun = args.dryRun ?? true;
        const orgUrl = g.organization.replace(/\/+$/, "");
        const editable = (args.editableCreators ?? []).map((c: string) =>
          c.trim().toLowerCase()
        );
        const guarded = editable.length > 0;

        const wiql =
          `SELECT [System.Id],[System.WorkItemType],[System.Title],[System.State],[System.Parent],[System.CreatedBy],[System.AssignedTo] ` +
          `FROM WorkItems WHERE [System.TeamProject] = '${quoteLiteral(proj)}'`;
        const rows = (await az(
          devopsArgs(["boards", "query", "--wiql", wiql], g, args.project),
          undefined,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        type Existing = {
          id: number;
          type: string;
          title: string;
          state: string;
          parent?: number;
          creator: string[];
          assignee?: string;
          assigneeEmail?: string;
        };
        const existing = new Map<number, Existing>();
        const byTitle = new Map<string, number>();
        const titleKey = (type: string, title: string) =>
          `${type.trim().toLowerCase()}|${title.trim().toLowerCase()}`;
        for (const r of rows) {
          const f = (r.fields ?? {}) as Record<string, unknown>;
          const cb = (f["System.CreatedBy"] ?? {}) as Record<string, unknown>;
          const at = (f["System.AssignedTo"] ?? {}) as Record<string, unknown>;
          const e: Existing = {
            id: Number(r.id),
            type: String(f["System.WorkItemType"] ?? ""),
            title: String(f["System.Title"] ?? ""),
            state: String(f["System.State"] ?? ""),
            parent: f["System.Parent"] == null
              ? undefined
              : Number(f["System.Parent"]),
            creator: [cb.displayName, cb.uniqueName]
              .filter((v) => typeof v === "string")
              .map((v) => String(v).toLowerCase()),
            assignee: typeof at.displayName === "string"
              ? at.displayName
              : undefined,
            assigneeEmail: typeof at.uniqueName === "string"
              ? at.uniqueName
              : undefined,
          };
          existing.set(e.id, e);
          if (!byTitle.has(titleKey(e.type, e.title))) {
            byTitle.set(titleKey(e.type, e.title), e.id);
          }
        }

        // An existing item is touchable only when the guard is off or its
        // creator is on the list. Items created by this run are always ours.
        const createdHere = new Set<number>();
        const mayTouch = (id: number): string | undefined => {
          if (!guarded || id < 0 || createdHere.has(id)) return undefined;
          const e = existing.get(id);
          if (!e) return `work item ${id} not found in ${proj}`;
          if (e.creator.some((c) => editable.includes(c))) return undefined;
          return `work item ${id} was created by someone outside editableCreators`;
        };

        const keyToId = new Map<string, number>();
        let placeholder = 0;
        const resolve = (ref: number | string): number | undefined =>
          typeof ref === "number" ? ref : keyToId.get(ref);

        const results: Array<
          z.infer<typeof WorkItemPlanSchema>["results"][number]
        > = [];
        const planned: PlannedCall[] = [];
        // Moves and updates to run after the creates: the declared ones, plus
        // reconciling ones synthesized for plan items that already exist, so
        // a re-run after a partial failure still applies their declared
        // parent, state and assignee.
        const moves = [...(args.moves ?? [])];
        const updates = [...(args.updates ?? [])];

        for (const item of args.items ?? []) {
          const found = byTitle.get(titleKey(item.type, item.title));
          if (found !== undefined) {
            keyToId.set(item.key, found);
            const have = existing.get(found);
            if (
              item.parent !== undefined &&
              resolve(item.parent) !== have?.parent &&
              !moves.some((m) => m.id === found)
            ) {
              moves.push({ id: found, parent: item.parent });
            }
            if (
              (item.state !== undefined || item.assignedTo !== undefined) &&
              !updates.some((u) => u.id === found)
            ) {
              updates.push({
                id: found,
                ...(item.state !== undefined ? { state: item.state } : {}),
                ...(item.assignedTo !== undefined
                  ? { assignedTo: item.assignedTo }
                  : {}),
              });
            }
            results.push({
              op: "create",
              key: item.key,
              id: found,
              type: item.type,
              title: item.title,
              parent: existing.get(found)?.parent,
              outcome: "exists",
            });
            continue;
          }

          let parentId: number | undefined;
          if (item.parent !== undefined) {
            parentId = resolve(item.parent);
            if (parentId === undefined) {
              results.push({
                op: "create",
                key: item.key,
                type: item.type,
                title: item.title,
                outcome: "failed",
                reason:
                  `parent '${item.parent}' is not an id or an earlier plan key`,
              });
              continue;
            }
            const blocked = mayTouch(parentId);
            if (blocked) {
              results.push({
                op: "create",
                key: item.key,
                type: item.type,
                title: item.title,
                parent: parentId,
                outcome: "refused",
                reason: `parent: ${blocked}`,
              });
              continue;
            }
          }

          const links: number[] = [];
          const refusedLinks: string[] = [];
          for (const ref of item.related ?? []) {
            const target = resolve(ref);
            const blocked = target === undefined
              ? `'${ref}' is not an id or an earlier plan key`
              : mayTouch(target);
            if (blocked) refusedLinks.push(`${ref}: ${blocked}`);
            else links.push(target!);
          }

          const patch: Array<Record<string, unknown>> = [
            { op: "add", path: "/fields/System.Title", value: item.title },
          ];
          if (item.tags) {
            patch.push({
              op: "add",
              path: "/fields/System.Tags",
              value: item.tags,
            });
          }
          if (item.assignedTo) {
            patch.push({
              op: "add",
              path: "/fields/System.AssignedTo",
              value: item.assignedTo,
            });
          }
          if (item.description) {
            patch.push({
              op: "add",
              path: "/fields/System.Description",
              value: item.description,
            });
          }
          if (parentId !== undefined) {
            patch.push({
              op: "add",
              path: "/relations/-",
              value: {
                rel: "System.LinkTypes.Hierarchy-Reverse",
                url: `${orgUrl}/_apis/wit/workItems/${parentId}`,
              },
            });
          }
          for (const t of links) {
            patch.push({
              op: "add",
              path: "/relations/-",
              value: {
                rel: "System.LinkTypes.Related",
                url: `${orgUrl}/_apis/wit/workItems/${t}`,
              },
            });
          }

          if (dryRun) {
            const id = --placeholder;
            planned.push(azCall(adoRestArgs(
              "POST",
              `${orgUrl}/${encodeURIComponent(proj)}/_apis/wit/workitems/$${
                encodeURIComponent(item.type)
              }?api-version=7.1`,
              patch,
              "application/json-patch+json",
            )));
            if (item.state) {
              planned.push(azCall(adoRestArgs(
                "PATCH",
                `${orgUrl}/_apis/wit/workitems/{${item.key}}?api-version=7.1`,
                [{
                  op: "add",
                  path: "/fields/System.State",
                  value: item.state,
                }],
                "application/json-patch+json",
              )));
            }
            keyToId.set(item.key, id);
            createdHere.add(id);
            context.logger.info(
              "[dry-run] create {type} under {parent}: {title}",
              {
                type: item.type,
                parent: parentId ?? "(top level)",
                title: item.title,
              },
            );
            results.push({
              op: "create",
              key: item.key,
              type: item.type,
              title: item.title,
              parent: parentId,
              outcome: "planned",
              ...(refusedLinks.length ? { refusedLinks } : {}),
            });
            continue;
          }

          try {
            const wi = (await adoRest(
              "POST",
              `${orgUrl}/${encodeURIComponent(proj)}/_apis/wit/workitems/$${
                encodeURIComponent(item.type)
              }?api-version=7.1`,
              patch,
              {
                contentType: "application/json-patch+json",
                ...azOpts(context),
              },
            )) as Record<string, unknown>;
            const id = Number(wi.id);
            keyToId.set(item.key, id);
            createdHere.add(id);
            if (
              item.state && item.state !== String(
                  ((wi.fields ?? {}) as Record<string, unknown>)[
                    "System.State"
                  ] ??
                    "",
                )
            ) {
              await adoRest(
                "PATCH",
                `${orgUrl}/_apis/wit/workitems/${id}?api-version=7.1`,
                [{
                  op: "add",
                  path: "/fields/System.State",
                  value: item.state,
                }],
                {
                  contentType: "application/json-patch+json",
                  ...azOpts(context),
                },
              );
            }
            byTitle.set(titleKey(item.type, item.title), id);
            context.logger.info("Created {type} {id}: {title}", {
              type: item.type,
              id,
              title: item.title,
            });
            results.push({
              op: "create",
              key: item.key,
              id,
              type: item.type,
              title: item.title,
              parent: parentId,
              outcome: "created",
              ...(refusedLinks.length ? { refusedLinks } : {}),
            });
          } catch (err) {
            results.push({
              op: "create",
              key: item.key,
              type: item.type,
              title: item.title,
              parent: parentId,
              outcome: "failed",
              reason: err instanceof Error ? err.message : String(err),
            });
          }
        }

        for (const mv of moves) {
          const e = existing.get(mv.id);
          const target = resolve(mv.parent);
          const base = {
            op: "move" as const,
            id: mv.id,
            title: e?.title,
            type: e?.type,
          };
          if (!e) {
            results.push({
              ...base,
              outcome: "failed",
              reason: `work item ${mv.id} not found in ${proj}`,
            });
            continue;
          }
          if (target === undefined) {
            results.push({
              ...base,
              outcome: "failed",
              reason:
                `parent '${mv.parent}' is not an id or an earlier plan key`,
            });
            continue;
          }
          const blocked = mayTouch(mv.id) ?? mayTouch(target) ??
            (e.parent !== undefined ? mayTouch(e.parent) : undefined);
          if (blocked) {
            results.push({
              ...base,
              parent: target,
              outcome: "refused",
              reason: blocked,
            });
            continue;
          }
          if (e.parent === target) {
            results.push({ ...base, parent: target, outcome: "unchanged" });
            continue;
          }
          if (dryRun || target < 0) {
            planned.push(azCall(adoRestArgs(
              "PATCH",
              `${orgUrl}/_apis/wit/workitems/${mv.id}?api-version=7.1`,
              [
                { op: "test", path: "/rev", value: "{current rev}" },
                {
                  op: "remove",
                  path: "/relations/{index of the current parent link}",
                },
                {
                  op: "add",
                  path: "/relations/-",
                  value: {
                    rel: "System.LinkTypes.Hierarchy-Reverse",
                    url: `${orgUrl}/_apis/wit/workItems/${target}`,
                  },
                },
              ],
              "application/json-patch+json",
            )));
            context.logger.info(
              "[dry-run] move {id} from {from} to {to}: {title}",
              {
                id: mv.id,
                from: e.parent ?? "(top level)",
                to: target,
                title: e.title,
              },
            );
            results.push({ ...base, parent: target, outcome: "planned" });
            continue;
          }
          try {
            const cur = (await adoRest(
              "GET",
              `${orgUrl}/_apis/wit/workitems/${mv.id}?$expand=relations&api-version=7.1`,
              undefined,
              azOpts(context),
            )) as Record<string, unknown>;
            const rels = (cur.relations ?? []) as Array<
              Record<string, unknown>
            >;
            const patch: Array<Record<string, unknown>> = [
              { op: "test", path: "/rev", value: cur.rev },
            ];
            const idx = rels.findIndex((r) =>
              r.rel === "System.LinkTypes.Hierarchy-Reverse"
            );
            if (idx >= 0) {
              patch.push({ op: "remove", path: `/relations/${idx}` });
            }
            patch.push({
              op: "add",
              path: "/relations/-",
              value: {
                rel: "System.LinkTypes.Hierarchy-Reverse",
                url: `${orgUrl}/_apis/wit/workItems/${target}`,
              },
            });
            await adoRest(
              "PATCH",
              `${orgUrl}/_apis/wit/workitems/${mv.id}?api-version=7.1`,
              patch,
              {
                contentType: "application/json-patch+json",
                ...azOpts(context),
              },
            );
            context.logger.info("Moved {id} from {from} to {to}: {title}", {
              id: mv.id,
              from: e.parent ?? "(top level)",
              to: target,
              title: e.title,
            });
            results.push({ ...base, parent: target, outcome: "moved" });
          } catch (err) {
            results.push({
              ...base,
              parent: target,
              outcome: "failed",
              reason: err instanceof Error ? err.message : String(err),
            });
          }
        }

        // Plain text of a comment as Azure DevOps stores it (HTML), so an
        // already-posted comment is recognised on a re-run.
        const plain = (t: string) =>
          t.replace(/<[^>]*>/g, " ")
            .replace(/&nbsp;/g, " ")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/&amp;/g, "&")
            .replace(/\s+/g, " ")
            .trim();
        const escapeHtml = (t: string) =>
          t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

        for (const up of updates) {
          const e = existing.get(up.id);
          const base = {
            op: "update" as const,
            id: up.id,
            title: e?.title,
            type: e?.type,
          };
          if (!e) {
            results.push({
              ...base,
              outcome: "failed",
              reason: `work item ${up.id} not found in ${proj}`,
            });
            continue;
          }
          const blocked = mayTouch(up.id);
          if (blocked) {
            results.push({ ...base, outcome: "refused", reason: blocked });
            continue;
          }

          const wantState = up.state && up.state !== e.state &&
              !(e.state === "Done" && up.state !== "Done")
            ? up.state
            : undefined;
          // An assignee is compared against both the display name and the
          // email on the item, case-insensitively; "" means unassign.
          const askedAssignee = up.assignedTo === undefined
            ? undefined
            : up.assignedTo.trim();
          const hasAssignee = e.assignee !== undefined ||
            e.assigneeEmail !== undefined;
          const sameAssignee = askedAssignee === undefined ||
            (askedAssignee === "" ? !hasAssignee : [e.assignee, e.assigneeEmail]
              .some((v) => v?.toLowerCase() === askedAssignee.toLowerCase()));
          const wantAssignee = sameAssignee ? undefined : askedAssignee;
          const assigneeFrom = e.assignee ?? e.assigneeEmail;
          const wanted = (up.comments ?? []).map((c: string) => c.trim())
            .filter((c: string) => c.length > 0);

          let toPost: string[] = wanted;
          let present = 0;
          if (wanted.length) {
            try {
              // Page through every comment (continuationToken), so a long
              // discussion cannot hide an already-posted comment and cause
              // a duplicate post.
              const have = new Set<string>();
              let token: string | undefined;
              let pages = 0;
              do {
                const got = (await adoRest(
                  "GET",
                  `${orgUrl}/${
                    encodeURIComponent(proj)
                  }/_apis/wit/workItems/${up.id}/comments?$top=200${
                    token
                      ? `&continuationToken=${encodeURIComponent(token)}`
                      : ""
                  }&api-version=7.1-preview.4`,
                  undefined,
                  azOpts(context),
                )) as {
                  comments?: Array<{ text?: string }>;
                  continuationToken?: string | null;
                };
                for (const c of got?.comments ?? []) {
                  have.add(plain(String(c.text ?? "")));
                }
                token = got?.continuationToken ?? undefined;
                pages++;
              } while (token && pages < MAX_COMMENT_PAGES);
              if (token) {
                throw new Error(
                  `more than ${
                    MAX_COMMENT_PAGES * 200
                  } comments; cannot verify which are already posted`,
                );
              }
              toPost = wanted.filter((c: string) => !have.has(plain(c)));
              present = wanted.length - toPost.length;
            } catch (err) {
              results.push({
                ...base,
                outcome: "failed",
                reason: `reading existing comments: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              });
              continue;
            }
          }

          if (!wantState && wantAssignee === undefined && toPost.length === 0) {
            results.push({
              ...base,
              outcome: "unchanged",
              stateFrom: e.state,
              assignedFrom: assigneeFrom,
              commentsAlreadyPresent: present,
            });
            continue;
          }

          const assigneeFields = wantAssignee === undefined ? {} : {
            assignedFrom: assigneeFrom,
            assignedTo: wantAssignee,
          };
          if (dryRun) {
            for (const c of toPost) {
              planned.push(azCall(adoRestArgs(
                "POST",
                `${orgUrl}/${
                  encodeURIComponent(proj)
                }/_apis/wit/workItems/${up.id}/comments?api-version=7.1-preview.4`,
                { text: escapeHtml(c) },
              )));
            }
            const plannedFields: Array<Record<string, unknown>> = [];
            if (wantState) {
              plannedFields.push({
                op: "add",
                path: "/fields/System.State",
                value: wantState,
              });
            }
            if (wantAssignee !== undefined) {
              plannedFields.push({
                op: "add",
                path: "/fields/System.AssignedTo",
                value: wantAssignee,
              });
            }
            if (plannedFields.length) {
              planned.push(azCall(adoRestArgs(
                "PATCH",
                `${orgUrl}/_apis/wit/workitems/${up.id}?api-version=7.1`,
                plannedFields,
                "application/json-patch+json",
              )));
            }
            context.logger.info(
              "[dry-run] update {id}: state {from} -> {to}, assignee {afrom} -> {ato}, {n} comment(s): {title}",
              {
                id: up.id,
                from: e.state,
                to: wantState ?? e.state,
                afrom: assigneeFrom ?? "(unassigned)",
                ato: wantAssignee === undefined
                  ? assigneeFrom ?? "(unassigned)"
                  : wantAssignee || "(unassigned)",
                n: toPost.length,
                title: e.title,
              },
            );
            results.push({
              ...base,
              outcome: "planned",
              stateFrom: e.state,
              stateTo: wantState ?? e.state,
              ...assigneeFields,
              commentsAdded: toPost.length,
              commentsAlreadyPresent: present,
            });
            continue;
          }

          try {
            for (const c of toPost) {
              await adoRest(
                "POST",
                `${orgUrl}/${
                  encodeURIComponent(proj)
                }/_apis/wit/workItems/${up.id}/comments?api-version=7.1-preview.4`,
                { text: escapeHtml(c) },
                azOpts(context),
              );
            }
            const fieldPatch: Array<Record<string, unknown>> = [];
            if (wantState) {
              fieldPatch.push({
                op: "add",
                path: "/fields/System.State",
                value: wantState,
              });
            }
            if (wantAssignee !== undefined) {
              fieldPatch.push({
                op: "add",
                path: "/fields/System.AssignedTo",
                value: wantAssignee,
              });
            }
            if (fieldPatch.length) {
              await adoRest(
                "PATCH",
                `${orgUrl}/_apis/wit/workitems/${up.id}?api-version=7.1`,
                fieldPatch,
                {
                  contentType: "application/json-patch+json",
                  ...azOpts(context),
                },
              );
            }
            context.logger.info(
              "Updated {id}: state {from} -> {to}, assignee {afrom} -> {ato}, {n} comment(s): {title}",
              {
                id: up.id,
                from: e.state,
                to: wantState ?? e.state,
                afrom: assigneeFrom ?? "(unassigned)",
                ato: wantAssignee === undefined
                  ? assigneeFrom ?? "(unassigned)"
                  : wantAssignee || "(unassigned)",
                n: toPost.length,
                title: e.title,
              },
            );
            results.push({
              ...base,
              outcome: "updated",
              stateFrom: e.state,
              stateTo: wantState ?? e.state,
              ...assigneeFields,
              commentsAdded: toPost.length,
              commentsAlreadyPresent: present,
            });
          } catch (err) {
            results.push({
              ...base,
              outcome: "failed",
              stateFrom: e.state,
              reason: err instanceof Error ? err.message : String(err),
            });
          }
        }

        const tally = (o: string) =>
          results.filter((r) => r.outcome === o).length;
        context.logger.info(
          "Plan against {project}: {created} created, {moved} moved, {updated} updated, {exists} already present, {planned} planned, {refused} refused, {failed} failed{suffix}",
          {
            project: proj,
            created: tally("created"),
            moved: tally("moved"),
            updated: tally("updated"),
            exists: tally("exists"),
            planned: tally("planned"),
            refused: tally("refused"),
            failed: tally("failed"),
            suffix: dryRun ? " (dry run)" : "",
          },
        );

        const failed = tally("failed");
        const handle = await context.writeResource(
          "workItemPlan",
          sanitizeInstanceName(proj),
          {
            project: proj,
            dryRun,
            scanned: existing.size,
            editableCreators: args.editableCreators ?? [],
            failed,
            complete: failed === 0,
            results,
          },
        );
        if (dryRun && planned.length > 0) {
          // The workItemPlan record stays the first data handle: callers read
          // it as the plan's result.
          const plan = await writePlannedChange(context, {
            method: "applyWorkItemPlan",
            target: proj,
            calls: planned,
            note:
              "{key} in a URL is the id the create for that plan key returns; negative parent ids in a body are plan placeholders for items this plan creates.",
          });
          return { dataHandles: [handle, ...plan.dataHandles] };
        }
        if (failed > 0) {
          const reasons = results.filter((r) => r.outcome === "failed")
            .map((r) => `${r.op} ${r.id ?? r.key}: ${r.reason}`);
          logWarning(
            context.logger,
            "Plan against {project}: {failed} item(s) failed; the workItemPlan record lists each reason",
            { project: proj, failed },
          );
          if (!dryRun && !args.allowPartialFailure) {
            throw new Error(
              `applyWorkItemPlan: ${failed} item(s) failed in ${proj}: ${
                reasons.join("; ")
              }`,
            );
          }
        }
        return { dataHandles: [handle] };
      },
    },
  },
};

// Every method checks the resolved organization URL before it does anything,
// since the schema check above cannot see a value behind a vault expression.
for (const m of Object.values(model.methods)) {
  const inner = m.execute as (a: unknown, c: unknown) => Promise<unknown>;
  (m as { execute: unknown }).execute = (args: unknown, context: unknown) => {
    assertOrganizationUrl(
      (context as { globalArgs?: { organization?: unknown } })?.globalArgs
        ?.organization,
    );
    return inner(args, context);
  };
}
