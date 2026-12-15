import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import {
  model,
  readReviewerReply,
  reviewerKeys,
  reviewersToAdd,
} from "./devops.ts";
import {
  type AzReply,
  fail,
  fakeAz,
  fakeContext,
  fakeFetch,
  flag,
  methodNames,
  ok,
  run,
} from "./_test_fakes_a.ts";
import { assertGate } from "./_test_gates.ts";

const ORG = "https://dev.azure.com/Contoso";
const G = { organization: ORG, project: "Proj" };
const ADO = "499b84ac-1321-427f-aa17-267ca6975798";
const VSAEX = "https://vsaex.dev.azure.com/Contoso/_apis";
const RULES_URI = `${VSAEX}/groupentitlements?api-version=7.1-preview.1`;
const OUT = ["--output", "json"];

/** Decoded view of one `az rest` invocation. */
interface RestCall {
  method: string;
  uri: string;
  body: unknown;
  headers: string | undefined;
}

function rest(args: string[]): RestCall {
  const body = flag(args, "--body");
  return {
    method: flag(args, "--method") ?? "",
    uri: flag(args, "--uri") ?? "",
    body: body === undefined ? undefined : JSON.parse(body),
    headers: flag(args, "--headers"),
  };
}

function restCalls(calls: string[][]): RestCall[] {
  return calls.filter((c) => c[0] === "rest").map(rest);
}

const MUTATING = new Set(["post", "patch", "put", "delete"]);
function mutations(calls: string[][]): RestCall[] {
  return restCalls(calls).filter((r) => MUTATING.has(r.method.toLowerCase()));
}

Deno.test("devops exposes the expected methods", () => {
  assertEquals(
    methodNames(model),
    [
      "addProjectGroupMember",
      "addProjectsToGroupRules",
      "addProjectsToUserEntitlement",
      "addUserEntitlements",
      "applyWorkItemPlan",
      "auditGroupRuleCoverage",
      "createProject",
      "createPullRequests",
      "createRepo",
      "createWorkItem",
      "deleteRepo",
      "getBuild",
      "getPipeline",
      "getProject",
      "getPullRequest",
      "getRepo",
      "getServiceConnection",
      "getVariableGroup",
      "getWorkItem",
      "listAgentPools",
      "listBuilds",
      "listGroupRules",
      "listPipelines",
      "listProjectMembers",
      "listProjects",
      "listPullRequests",
      "listRepos",
      "listSecurityGroups",
      "listServiceConnections",
      "listVariableGroups",
      "listWorkItems",
      "rollupParentStates",
      "runPipeline",
      "snapshotWorkItems",
      "updateWorkItem",
    ].sort(),
  );
});

// ---------------------------------------------------------------------------
// Single-call CLI wrappers: exact argv, parsed output, written data, failure.
// ---------------------------------------------------------------------------

interface SimpleCase {
  label: string;
  method: string;
  globals?: Record<string, unknown>;
  args: Record<string, unknown>;
  argv: string[];
  reply: unknown;
  writes: Array<[string, string]>;
  invalid?: Record<string, unknown>;
}

const simple: SimpleCase[] = [
  {
    label: "listProjects reads value[] and never sends --project",
    method: "listProjects",
    args: {},
    argv: ["devops", "project", "list", "--top", "100", "--org", ORG],
    reply: {
      value: [
        { id: "p1", name: "Alpha", state: "wellFormed", visibility: "private" },
        { id: "p2", name: "Beta", state: "wellFormed", visibility: "private" },
      ],
    },
    writes: [
      ["project", "alpha"],
      ["project", "beta"],
      ["listRun", "listprojects-contoso"],
    ],
  },
  {
    label: "listProjects accepts a bare array",
    method: "listProjects",
    args: {},
    argv: ["devops", "project", "list", "--top", "100", "--org", ORG],
    reply: [{
      id: "p3",
      name: "Gamma",
      state: "wellFormed",
      visibility: "private",
    }],
    writes: [["project", "gamma"], ["listRun", "listprojects-contoso"]],
  },
  {
    label: "getProject shows the named project",
    method: "getProject",
    globals: { organization: ORG },
    args: { project: "Alpha" },
    argv: ["devops", "project", "show", "--project", "Alpha", "--org", ORG],
    reply: {
      id: "p1",
      name: "Alpha",
      state: "wellFormed",
      visibility: "private",
    },
    writes: [["project", "alpha"]],
    invalid: {},
  },
  {
    label: "listRepos uses the project override",
    method: "listRepos",
    args: { project: "Other" },
    argv: ["repos", "list", "--org", ORG, "--project", "Other"],
    reply: [{ id: "r1", name: "Repo.One" }],
    writes: [["repo", "other--repo.one"]],
  },
  {
    label: "getRepo shows the repository in the global project",
    method: "getRepo",
    args: { repository: "R1" },
    argv: [
      "repos",
      "show",
      "--repository",
      "R1",
      "--org",
      ORG,
      "--project",
      "Proj",
    ],
    reply: { id: "r1", name: "R1" },
    writes: [["repo", "proj--r1"]],
    invalid: {},
  },
  {
    label: "deleteRepo deletes by id with --yes and writes nothing",
    method: "deleteRepo",
    args: { id: "guid-1" },
    argv: [
      "repos",
      "delete",
      "--id",
      "guid-1",
      "--yes",
      "--org",
      ORG,
      "--project",
      "Proj",
    ],
    reply: undefined,
    writes: [],
    invalid: {},
  },
  {
    label: "listPipelines writes each pipeline",
    method: "listPipelines",
    args: {},
    argv: ["pipelines", "list", "--org", ORG, "--project", "Proj"],
    reply: [{ id: 1, name: "CI" }, { id: 2, name: "Release" }],
    writes: [["pipeline", "proj--ci"], ["pipeline", "proj--release"]],
  },
  {
    label: "getPipeline shows by numeric id",
    method: "getPipeline",
    args: { id: 5 },
    argv: ["pipelines", "show", "--id", "5", "--org", ORG, "--project", "Proj"],
    reply: { id: 5, name: "CI" },
    writes: [["pipeline", "proj--ci"]],
    invalid: { id: "5" },
  },
  {
    label: "runPipeline passes the branch and keys the build by run id",
    method: "runPipeline",
    args: { id: 5, branch: "refs/heads/main" },
    argv: [
      "pipelines",
      "run",
      "--id",
      "5",
      "--branch",
      "refs/heads/main",
      "--org",
      ORG,
      "--project",
      "Proj",
    ],
    reply: { id: 99, status: "notStarted" },
    writes: [["build", "99"]],
    invalid: {},
  },
  {
    label: "getBuild shows by id",
    method: "getBuild",
    args: { id: 7 },
    argv: [
      "pipelines",
      "build",
      "show",
      "--id",
      "7",
      "--org",
      ORG,
      "--project",
      "Proj",
    ],
    reply: { id: 7, result: "succeeded" },
    writes: [["build", "7"]],
    invalid: {},
  },
  {
    label: "listWorkItems runs the caller's WIQL",
    method: "listWorkItems",
    args: { wiql: "SELECT [System.Id] FROM WorkItems" },
    argv: [
      "boards",
      "query",
      "--wiql",
      "SELECT [System.Id] FROM WorkItems",
      "--org",
      ORG,
      "--project",
      "Proj",
    ],
    reply: [{ id: 3 }, { id: 4 }],
    writes: [["workItem", "3"], ["workItem", "4"]],
  },
  {
    label: "getWorkItem sends only --org",
    method: "getWorkItem",
    args: { id: 3 },
    argv: ["boards", "work-item", "show", "--id", "3", "--org", ORG],
    reply: { id: 3, fields: {} },
    writes: [["workItem", "3"]],
    invalid: {},
  },
  {
    label: "createWorkItem passes every optional field",
    method: "createWorkItem",
    args: {
      title: "T",
      type: "Task",
      assignedTo: "a@example.com",
      areaPath: "Proj\\Area",
      description: "D",
    },
    argv: [
      "boards",
      "work-item",
      "create",
      "--title",
      "T",
      "--type",
      "Task",
      "--assigned-to",
      "a@example.com",
      "--area",
      "Proj\\Area",
      "--description",
      "D",
      "--org",
      ORG,
      "--project",
      "Proj",
    ],
    reply: { id: 11 },
    writes: [["workItem", "11"]],
    invalid: { title: "T" },
  },
  {
    label: "updateWorkItem sends one --fields per pair and no --project",
    method: "updateWorkItem",
    args: { id: 3, fields: { "System.State": "Done", "System.Title": "X" } },
    argv: [
      "boards",
      "work-item",
      "update",
      "--id",
      "3",
      "--fields",
      "System.State=Done",
      "--fields",
      "System.Title=X",
      "--org",
      ORG,
    ],
    reply: { id: 3 },
    writes: [["workItem", "3"]],
    invalid: { id: 3 },
  },
  {
    label: "listServiceConnections writes by name",
    method: "listServiceConnections",
    args: {},
    argv: [
      "devops",
      "service-endpoint",
      "list",
      "--org",
      ORG,
      "--project",
      "Proj",
    ],
    reply: [{ id: "s1", name: "Azure Conn" }],
    writes: [["serviceConnection", "proj--azure conn"]],
  },
  {
    label: "getServiceConnection shows by id",
    method: "getServiceConnection",
    args: { id: "s1" },
    argv: [
      "devops",
      "service-endpoint",
      "show",
      "--id",
      "s1",
      "--org",
      ORG,
      "--project",
      "Proj",
    ],
    reply: { id: "s1", name: "Conn" },
    writes: [["serviceConnection", "proj--conn"]],
    invalid: {},
  },
  {
    label: "getVariableGroup shows by group id",
    method: "getVariableGroup",
    args: { id: 4 },
    argv: [
      "pipelines",
      "variable-group",
      "show",
      "--group-id",
      "4",
      "--org",
      ORG,
      "--project",
      "Proj",
    ],
    reply: { id: 4, name: "prod-vars" },
    writes: [["variableGroup", "4"]],
    invalid: {},
  },
  {
    label: "getPullRequest sends only --org",
    method: "getPullRequest",
    args: { id: 12 },
    argv: ["repos", "pr", "show", "--id", "12", "--org", ORG],
    reply: { pullRequestId: 12 },
    writes: [["pullRequest", "12"]],
    invalid: {},
  },
  {
    label: "listAgentPools is org-scoped and passes filters",
    method: "listAgentPools",
    args: { poolName: "Azure", poolType: "automation" },
    argv: [
      "pipelines",
      "pool",
      "list",
      "--org",
      ORG,
      "--pool-name",
      "Azure",
      "--pool-type",
      "automation",
    ],
    reply: [{ id: 1, name: "Azure Pipelines" }],
    writes: [["agentPool", "1"]],
    invalid: { poolType: "cloud" },
  },
  {
    label: "listSecurityGroups reads graphGroups at project scope",
    method: "listSecurityGroups",
    args: {},
    argv: [
      "devops",
      "security",
      "group",
      "list",
      "--org",
      ORG,
      "--project",
      "Proj",
    ],
    reply: {
      graphGroups: [{
        principalName: "[Proj]\\Contributors",
        descriptor: "d1",
      }],
    },
    writes: [
      ["securityGroup", "[proj]-contributors"],
      ["listRun", "listsecuritygroups-contoso-proj"],
    ],
    invalid: { scope: "tenant" },
  },
  {
    label: "listSecurityGroups organization scope drops --project",
    method: "listSecurityGroups",
    args: { scope: "organization" },
    argv: [
      "devops",
      "security",
      "group",
      "list",
      "--org",
      ORG,
      "--scope",
      "organization",
    ],
    reply: { graphGroups: [{ descriptor: "vssgp.X" }] },
    writes: [
      ["securityGroup", "vssgp.x"],
      ["listRun", "listsecuritygroups-contoso"],
    ],
  },
];

/**
 * Flags that make a gated (dry-run-by-default) method run live, keyed by
 * method. The simple cases assert the live argv, so they pass these.
 */
const LIVE: Record<string, Record<string, unknown>> = {
  createProject: { dryRun: false },
  createRepo: { dryRun: false },
  deleteRepo: { dryRun: false, confirm: true },
  runPipeline: { dryRun: false },
  createWorkItem: { dryRun: false },
  updateWorkItem: { dryRun: false },
};
const live = (c: SimpleCase) => ({ ...c.args, ...(LIVE[c.method] ?? {}) });

for (const c of simple) {
  Deno.test(`${c.label}`, async () => {
    const az = fakeAz(() => ok(c.reply));
    try {
      const { context, writes } = fakeContext(c.globals ?? G);
      const res = await run(model, c.method, live(c), context);
      assertEquals(az.commands, ["az"]);
      assertEquals(az.calls, [[...c.argv, ...OUT]]);
      assertEquals(writes.map((w) => [w.spec, w.name]), c.writes);
      assertEquals(res.dataHandles?.length, c.writes.length);
      if (!Array.isArray(c.reply) && c.writes.length === 1) {
        const r = c.reply as Record<string, unknown>;
        if (!("value" in r) && !("graphGroups" in r)) {
          assertEquals(writes[0].data, r);
        }
      }
    } finally {
      az.restore();
    }
  });
}

const failCases = new Map(simple.map((c) => [c.method, c]));
for (const c of failCases.values()) {
  Deno.test(`${c.method} surfaces a non-zero az exit and writes nothing`, async () => {
    const az = fakeAz(() => fail("ERROR: TF400813: not authorized"));
    try {
      const { context, writes } = fakeContext(c.globals ?? G);
      await assertRejects(
        () => run(model, c.method, live(c), context),
        Error,
        "TF400813",
      );
      assertEquals(az.calls.length, 1);
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  });

  if (c.invalid) {
    const invalid = c.invalid;
    Deno.test(`${c.method} rejects invalid arguments before calling az`, async () => {
      const az = fakeAz(() => ok({}));
      try {
        const { context } = fakeContext(c.globals ?? G);
        await assertRejects(() => run(model, c.method, invalid, context));
        assertEquals(az.calls.length, 0);
      } finally {
        az.restore();
      }
    });
  }
}

Deno.test("listWorkItems default WIQL targets the effective project", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext(G);
    await run(model, "listWorkItems", { project: "Other" }, context);
    const wiql = flag(az.calls[0], "--wiql")!;
    assertStringIncludes(wiql, "[System.TeamProject] = 'Other'");
    assertStringIncludes(wiql, "ORDER BY [System.ChangedDate] DESC");
    assertEquals(flag(az.calls[0], "--project"), "Other");
  } finally {
    az.restore();
  }
});

Deno.test("getServiceConnection falls back to the id when name is absent", async () => {
  const az = fakeAz(() => ok({ id: "S-9" }));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "getServiceConnection", { id: "S-9" }, context);
    assertEquals(writes[0].name, "proj--s-9");
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// rollupParentStates
// ---------------------------------------------------------------------------

function wi(
  id: number,
  type: string,
  state: string,
  parent?: number,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    fields: {
      "System.WorkItemType": type,
      "System.Title": `${type} ${id}`,
      "System.State": state,
      ...(parent === undefined ? {} : { "System.Parent": parent }),
      ...extra,
    },
  };
}

const ROLLUP_ROWS = [
  wi(1, "Epic", "To Do"),
  wi(2, "Issue", "To Do", 1),
  wi(3, "Task", "Done", 2),
  wi(4, "Task", "Doing", 2),
];

Deno.test("rollupParentStates defaults to dry run: computes changes, sends no update", async () => {
  const az = fakeAz(() => ok(ROLLUP_ROWS));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "rollupParentStates", {}, context);
    assertEquals(az.calls.length, 1);
    assertEquals(az.calls[0].slice(0, 2), ["boards", "query"]);
    const data = writes[0].data as {
      dryRun: boolean;
      changes: Array<{ applied: boolean }>;
    };
    assertEquals(data.dryRun, true);
    assertEquals(data.changes.length, 2);
    assert(data.changes.every((c) => !c.applied));
  } finally {
    az.restore();
  }
});

Deno.test("rollupParentStates dryRun computes changes and sends no update", async () => {
  const az = fakeAz(() => ok(ROLLUP_ROWS));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "rollupParentStates", { dryRun: true }, context);
    assertEquals(az.calls.length, 1);
    assertEquals(az.calls[0].slice(0, 2), ["boards", "query"]);
    assertStringIncludes(
      flag(az.calls[0], "--wiql")!,
      "[System.TeamProject] = 'Proj'",
    );
    assertEquals(writes.map((w) => w.spec), ["rollup", "plannedChange"]);
    assertEquals(writes[0].name, "proj");
    const data = writes[0].data as {
      dryRun: boolean;
      scanned: number;
      changed: number;
      failed: number;
      complete: boolean;
      changes: Array<
        { id: number; from: string; to: string; applied: boolean }
      >;
    };
    assertEquals(data.dryRun, true);
    assertEquals(data.scanned, 4);
    assertEquals(data.failed, 0);
    assertEquals(data.complete, true);
    assertEquals(
      data.changes.map((c) => [c.id, c.from, c.to, c.applied]).sort(),
      [[1, "To Do", "Doing", false], [2, "To Do", "Doing", false]],
    );
    // The plan records exactly the update argv a live run would spawn.
    const plan = writes[1].data as {
      method: string;
      dryRun: boolean;
      calls: Array<{ kind: string; args: string[] }>;
    };
    assertEquals(plan.method, "rollupParentStates");
    assertEquals(plan.dryRun, true);
    assertEquals(
      plan.calls.map((c) => [flag(c.args, "--id"), flag(c.args, "--fields")])
        .sort(),
      [["1", "System.State=Doing"], ["2", "System.State=Doing"]],
    );
    assert(plan.calls.every((c) => flag(c.args, "--org") === ORG));
  } finally {
    az.restore();
  }
});

Deno.test("rollupParentStates applies updates with --org only when dryRun is false", async () => {
  const az = fakeAz((args) =>
    args[0] === "boards" && args[1] === "query" ? ok(ROLLUP_ROWS) : ok({})
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "rollupParentStates", { dryRun: false }, context);
    const updates = az.calls.filter((c) => c[2] === "update");
    assertEquals(
      updates.map((u) => u).sort(),
      [
        [
          "boards",
          "work-item",
          "update",
          "--id",
          "1",
          "--fields",
          "System.State=Doing",
          "--org",
          ORG,
          ...OUT,
        ],
        [
          "boards",
          "work-item",
          "update",
          "--id",
          "2",
          "--fields",
          "System.State=Doing",
          "--org",
          ORG,
          ...OUT,
        ],
      ].sort(),
    );
    const data = writes[0].data as {
      dryRun: boolean;
      changes: Array<{ applied: boolean }>;
    };
    assertEquals(data.dryRun, false);
    assert(data.changes.every((c) => c.applied));
  } finally {
    az.restore();
  }
});

Deno.test("rollupParentStates records a per-item failure, finishes the sweep, then fails", async () => {
  const az = fakeAz((args) => {
    if (args[1] === "query") return ok(ROLLUP_ROWS);
    return flag(args, "--id") === "2" ? fail("ERROR: rule violation") : ok({});
  });
  try {
    const { context, writes, logs } = fakeContext(G);
    await assertRejects(
      () => run(model, "rollupParentStates", { dryRun: false }, context),
      Error,
      "1 of 2 parent update(s) failed",
    );
    // Both updates were attempted: one failure does not abandon the sweep.
    assertEquals(az.calls.filter((c) => c[2] === "update").length, 2);
    assertEquals(writes.map((w) => w.spec), ["rollup"]);
    const data = writes[0].data as {
      failed: number;
      complete: boolean;
      changes: Array<{ id: number; applied: boolean; error?: string }>;
    };
    assertEquals(data.failed, 1);
    assertEquals(data.complete, false);
    const two = data.changes.find((c) => c.id === 2)!;
    const one = data.changes.find((c) => c.id === 1)!;
    assertEquals(two.applied, false);
    assertStringIncludes(two.error!, "rule violation");
    assertEquals(one.applied, true);
    // Partial failure is visible by default: info level, WARNING: prefix.
    assert(
      logs.some((l) => l.level === "info" && l.message.startsWith("WARNING:")),
    );
  } finally {
    az.restore();
  }
});

Deno.test("rollupParentStates never regresses a parent unless allowed", async () => {
  const rows = [wi(1, "Issue", "Done"), wi(2, "Task", "Doing", 1)];
  const az = fakeAz(() => ok(rows));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "rollupParentStates", { dryRun: true }, context);
    assertEquals((writes[0].data as { changed: number }).changed, 0);
    await run(
      model,
      "rollupParentStates",
      { dryRun: true, allowRegression: true },
      context,
    );
    const changes = (writes[1].data as {
      changes: Array<{ id: number; to: string }>;
    }).changes;
    assertEquals(changes.map((c) => [c.id, c.to]), [[1, "Doing"]]);
  } finally {
    az.restore();
  }
});

Deno.test("rollupParentStates honours custom Agile state names", async () => {
  const rows = [wi(1, "Feature", "New"), wi(2, "Story", "Closed", 1)];
  const az = fakeAz(() => ok(rows));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "rollupParentStates", {
      dryRun: true,
      todoState: "New",
      doingState: "Active",
      doneState: "Closed",
    }, context);
    const changes = (writes[0].data as {
      changes: Array<{ id: number; to: string }>;
    }).changes;
    assertEquals(changes.map((c) => [c.id, c.to]), [[1, "Closed"]]);
  } finally {
    az.restore();
  }
});

Deno.test("rollupParentStates requires a project and fails on query error", async () => {
  const az = fakeAz(() => fail("ERROR: query failed"));
  try {
    const { context } = fakeContext({ organization: ORG });
    await assertRejects(
      () => run(model, "rollupParentStates", {}, context),
      Error,
      "requires a project",
    );
    assertEquals(az.calls.length, 0);
    const { context: c2, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "rollupParentStates", {}, c2),
      Error,
      "query failed",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// createPullRequests (az rest)
// ---------------------------------------------------------------------------

const PR_BASE = `${ORG}/Proj/_apis/git/repositories/My%20Repo/pullrequests`;

Deno.test("createPullRequests opens a PR then sets completion options", async () => {
  const az = fakeAz((args) => {
    const r = rest(args);
    if (r.method === "GET") return ok({ value: [] });
    if (r.method === "POST") return ok({ pullRequestId: 42 });
    return ok({ pullRequestId: 42, completionOptions: { x: 1 } });
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createPullRequests", {
      repository: "My Repo",
      dryRun: false,
      pullRequests: [{
        sourceBranch: "feat/x",
        title: "T",
        description: "D",
      }],
    }, context);
    assertEquals(az.calls.length, 3);
    assertEquals(az.calls[0].slice(0, 5), [
      "rest",
      "--method",
      "GET",
      "--resource",
      ADO,
    ]);
    const [get, post, patch] = restCalls(az.calls);
    assertEquals(
      get.uri,
      `${PR_BASE}?searchCriteria.status=active&searchCriteria.sourceRefName=${
        encodeURIComponent("refs/heads/feat/x")
      }&searchCriteria.targetRefName=${
        encodeURIComponent("refs/heads/main")
      }&api-version=7.1`,
    );
    assertEquals(get.body, undefined);
    assertEquals(post.uri, `${PR_BASE}?api-version=7.1`);
    assertEquals(post.body, {
      sourceRefName: "refs/heads/feat/x",
      targetRefName: "refs/heads/main",
      title: "T",
      description: "D",
      isDraft: false,
    });
    assertEquals(post.headers, "Content-Type=application/json");
    assertEquals(patch.method, "PATCH");
    assertEquals(patch.uri, `${PR_BASE}/42?api-version=7.1`);
    assertEquals(patch.body, {
      completionOptions: { deleteSourceBranch: true, mergeStrategy: "squash" },
    });
    assertEquals(writes.map((w) => [w.spec, w.name]), [["pullRequest", "42"]]);
    assertEquals(writes[0].data.completionOptions, { x: 1 });
  } finally {
    az.restore();
  }
});

Deno.test("createPullRequests returns an existing active PR without creating", async () => {
  const az = fakeAz(() =>
    ok({ value: [{ pullRequestId: 7, title: "existing" }] })
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createPullRequests", {
      repository: "My Repo",
      mergeStrategy: "rebase",
      deleteSourceBranch: false,
      pullRequests: [{
        sourceBranch: "refs/heads/a",
        targetBranch: "dev",
        title: "A",
      }],
    }, context);
    assertEquals(az.calls.length, 1);
    assertEquals(mutations(az.calls).length, 0);
    assertStringIncludes(
      restCalls(az.calls)[0].uri,
      `targetRefName=${encodeURIComponent("refs/heads/dev")}`,
    );
    assertEquals(writes[0].name, "7");
  } finally {
    az.restore();
  }
});

Deno.test("createPullRequests validates input and requires a project", async () => {
  const az = fakeAz(() => ok({}));
  try {
    const { context } = fakeContext(G);
    await assertRejects(() =>
      run(model, "createPullRequests", {
        repository: "R",
        pullRequests: [],
      }, context)
    );
    await assertRejects(() =>
      run(model, "createPullRequests", {
        repository: "R",
        pullRequests: [{ sourceBranch: "a", title: "t" }],
        mergeStrategy: "octopus",
      }, context)
    );
    const { context: noProj } = fakeContext({ organization: ORG });
    await assertRejects(
      () =>
        run(model, "createPullRequests", {
          repository: "R",
          pullRequests: [{ sourceBranch: "a", title: "t" }],
        }, noProj),
      Error,
      "requires a project",
    );
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("createPullRequests surfaces a REST failure", async () => {
  const az = fakeAz((args) =>
    rest(args).method === "GET" ? ok({ value: [] }) : fail("ERROR: TF401398")
  );
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "createPullRequests", {
          repository: "R",
          dryRun: false,
          pullRequests: [{ sourceBranch: "a", title: "t" }],
        }, context),
      Error,
      "TF401398",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// Group rules
// ---------------------------------------------------------------------------

function rule(id: string, name: string, projects: string[]) {
  return {
    id,
    status: "ok",
    group: { displayName: name, principalName: `[x]\\${name}`, origin: "aad" },
    licenseRule: { licenseDisplayName: "Basic" },
    projectEntitlements: projects.map((p) => ({
      projectRef: { id: `id-${p}`, name: p },
      group: { groupType: "projectContributor" },
    })),
  };
}

const PROJECTS = {
  value: [
    { id: "id-A", name: "A" },
    { id: "id-B", name: "B" },
    { id: "id-C", name: "C" },
  ],
};

function groupRuleAz(
  rules: unknown[],
  patchReply: AzReply = ok({ haveResultsSucceeded: true, status: "ok" }),
) {
  return fakeAz((args) => {
    if (args[0] === "devops") return ok(PROJECTS);
    const r = rest(args);
    if (r.method === "get") return ok({ members: rules });
    return patchReply;
  });
}

Deno.test("listGroupRules reads vsaex and flattens project entitlements", async () => {
  const az = fakeAz(() => ok({ members: [rule("g1", "Contoso Eng", ["A"])] }));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listGroupRules", {}, context);
    assertEquals(az.calls, [[
      "rest",
      "--method",
      "get",
      "--resource",
      ADO,
      "--uri",
      RULES_URI,
      ...OUT,
    ]]);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "groupRule");
    assertEquals(writes[0].name, "contoso eng");
    const d = writes[0].data;
    assertEquals(d.id, "g1");
    assertEquals(d.accessLevel, "Basic");
    assertEquals(d.projectCount, 1);
    assertEquals(d.projects, [{
      id: "id-A",
      name: "A",
      groupType: "projectContributor",
    }]);
  } finally {
    az.restore();
  }
});

Deno.test("listGroupRules strips a trailing slash from the org URL", async () => {
  const az = fakeAz(() => ok({ value: [] }));
  try {
    const { context, writes } = fakeContext({ organization: `${ORG}/` });
    await run(model, "listGroupRules", {}, context);
    assertEquals(flag(az.calls[0], "--uri"), RULES_URI);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("listGroupRules surfaces an az rest failure", async () => {
  const az = fakeAz(() => fail("ERROR: Forbidden"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "listGroupRules", {}, context),
      Error,
      "Forbidden",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("auditGroupRuleCoverage finds per-rule gaps and orphan projects", async () => {
  const az = groupRuleAz([
    rule("g1", "R1", ["A"]),
    rule("g2", "R2", ["A", "B"]),
  ]);
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "auditGroupRuleCoverage", {}, context);
    assertEquals(az.calls[0], [
      "devops",
      "project",
      "list",
      "--top",
      "100",
      "--org",
      ORG,
      ...OUT,
    ]);
    assertEquals(mutations(az.calls).length, 0);
    assertEquals(writes[0].spec, "groupRuleCoverage");
    assertEquals(writes[0].name, "coverage-contoso");
    const d = writes[0].data as {
      projectCount: number;
      ruleCount: number;
      expectedGroupType: string;
      rules: Array<{ displayName: string; missing: string[]; covered: number }>;
      missingFromAllRules: string[];
    };
    assertEquals(d.projectCount, 3);
    assertEquals(d.ruleCount, 2);
    assertEquals(d.expectedGroupType, "projectContributor");
    assertEquals(
      d.rules.map((r) => [r.displayName, r.covered, r.missing]),
      [["R1", 1, ["B", "C"]], ["R2", 2, ["C"]]],
    );
    assertEquals(d.missingFromAllRules, ["C"]);
  } finally {
    az.restore();
  }
});

Deno.test("auditGroupRuleCoverage filters by groupNames", async () => {
  const az = groupRuleAz([
    rule("g1", "R1", ["A"]),
    rule("g2", "R2", ["A", "B"]),
  ]);
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "auditGroupRuleCoverage", {
      groupNames: ["R2"],
      expectedGroupType: "projectReader",
    }, context);
    const d = writes[0].data as {
      ruleCount: number;
      missingFromAllRules: string[];
      expectedGroupType: string;
    };
    assertEquals(d.ruleCount, 1);
    assertEquals(d.missingFromAllRules, ["C"]);
    assertEquals(d.expectedGroupType, "projectReader");
  } finally {
    az.restore();
  }
});

Deno.test("auditGroupRuleCoverage fails when the project list fails", async () => {
  const az = fakeAz(() => fail("ERROR: unauthorized"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "auditGroupRuleCoverage", {}, context),
      Error,
      "unauthorized",
    );
    assertEquals(az.calls.length, 1);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("addProjectsToGroupRules dry run (default) sends no PATCH and plans the applyGroupRule call", async () => {
  const az = groupRuleAz([rule("g1", "R1", ["A"])]);
  try {
    const { context, writes } = fakeContext(G);
    const res = await run(model, "addProjectsToGroupRules", {}, context);
    // No live write of any kind, not even testApplyGroupRule.
    assertEquals(mutations(az.calls), []);
    assertEquals(writes.map((w) => w.spec), [
      "groupRuleUpdate",
      "plannedChange",
    ]);
    assertEquals(res.dataHandles?.length, 2);
    const plan = writes[1].data as {
      method: string;
      dryRun: boolean;
      calls: Array<{ kind: string; args: string[] }>;
    };
    assertEquals(plan.method, "addProjectsToGroupRules");
    assertEquals(plan.dryRun, true);
    const patches = plan.calls.map((c) => rest(c.args));
    assertEquals(patches.length, 1);
    assertEquals(patches[0].method, "PATCH");
    assertEquals(
      patches[0].uri,
      `${VSAEX}/groupentitlements/g1?ruleOption=applyGroupRule&api-version=7.1-preview.1`,
    );
    assertEquals(
      patches[0].headers,
      "Content-Type=application/json-patch+json",
    );
    assertEquals(
      patches[0].body,
      ["B", "C"].map((n) => ({
        from: "",
        op: "add",
        path: "/projectEntitlements",
        value: {
          projectRef: { id: `id-${n}` },
          group: { groupType: "projectContributor" },
        },
      })),
    );
    assertEquals(writes[0].spec, "groupRuleUpdate");
    assertEquals(writes[0].name, "rule-update-contoso-dryrun");
    const d = writes[0].data as {
      dryRun: boolean;
      complete: boolean;
      results: Array<
        { added: string[]; alreadyPresent: string[]; status: string }
      >;
    };
    assertEquals(d.dryRun, true);
    assertEquals(d.complete, true);
    assertEquals(d.results[0].added, ["B", "C"]);
    assertEquals(d.results[0].alreadyPresent, ["A"]);
    assertEquals(d.results[0].status, "dryRun");
  } finally {
    az.restore();
  }
});

Deno.test("addProjectsToGroupRules applies with applyGroupRule and groupType", async () => {
  const az = groupRuleAz(
    [rule("g1", "R1", ["A"]), rule("g2", "R2", [])],
    ok({
      haveResultsSucceeded: false,
      status: "partial",
      results: [{ errors: [{ key: "x", value: "bad" }] }],
    }),
  );
  try {
    const { context, writes, logs } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "addProjectsToGroupRules", {
          dryRun: false,
          groupNames: ["R1"],
          projects: ["B"],
          groupType: "projectReader",
        }, context),
      Error,
      "1 rule update(s) failed",
    );
    const patches = mutations(az.calls);
    assertEquals(patches.length, 1);
    assertStringIncludes(
      patches[0].uri,
      "/groupentitlements/g1?ruleOption=applyGroupRule",
    );
    assertEquals(
      (patches[0].body as Array<{ value: { group: { groupType: string } } }>)[0]
        .value.group.groupType,
      "projectReader",
    );
    // The record is written before the method fails.
    const d = writes[0].data as {
      complete: boolean;
      failedRules: number;
      results: Array<{
        isSuccess: boolean;
        status: string;
        errors: unknown[];
        added: string[];
        failedProjects?: string[];
        batches: Array<{ size: number; status?: string; isSuccess?: boolean }>;
      }>;
    };
    assertEquals(writes[0].name, "rule-update-contoso-applied");
    assertEquals(d.complete, false);
    assertEquals(d.failedRules, 1);
    assertEquals(d.results.length, 1);
    assertEquals(d.results[0].isSuccess, false);
    assertEquals(d.results[0].status, "failed");
    assertEquals(d.results[0].added, []);
    assertEquals(d.results[0].failedProjects, ["B"]);
    assertEquals(d.results[0].batches, [
      { size: 1, isSuccess: false, status: "partial" },
    ]);
    assertEquals(d.results[0].errors, [{ key: "x", value: "bad" }]);
    assert(
      logs.some((l) => l.level === "info" && l.message.startsWith("WARNING:")),
    );
  } finally {
    az.restore();
  }
});

Deno.test("addProjectsToGroupRules is a no-op when everything is covered", async () => {
  const az = groupRuleAz([rule("g1", "R1", ["A", "B", "C"])]);
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "addProjectsToGroupRules", { dryRun: false }, context);
    assertEquals(mutations(az.calls).length, 0);
    const d = writes[0].data as { results: Array<{ status: string }> };
    assertEquals(d.results[0].status, "noop");
  } finally {
    az.restore();
  }
});

Deno.test("addProjectsToGroupRules batches more than 50 projects", async () => {
  const many = Array.from({ length: 51 }, (_, i) => ({
    id: `id-${i}`,
    name: `P${String(i).padStart(2, "0")}`,
  }));
  const az = fakeAz((args) => {
    if (args[0] === "devops") return ok(many);
    const r = rest(args);
    if (r.method === "get") return ok({ members: [rule("g1", "R1", [])] });
    return ok({ haveResultsSucceeded: true });
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "addProjectsToGroupRules", {}, context);
    assertEquals(mutations(az.calls), []);
    const plan = writes.find((w) => w.spec === "plannedChange")!.data as {
      calls: Array<{ args: string[] }>;
    };
    const patches = plan.calls.map((c) => rest(c.args));
    assertEquals(patches.map((p) => (p.body as unknown[]).length), [50, 1]);
  } finally {
    az.restore();
  }
});

Deno.test("addProjectsToGroupRules judges success over every batch, not the last one", async () => {
  const many = Array.from({ length: 51 }, (_, i) => ({
    id: `id-${i}`,
    name: `P${String(i).padStart(2, "0")}`,
  }));
  let patchNo = 0;
  const az = fakeAz((args) => {
    if (args[0] === "devops") return ok(many);
    const r = rest(args);
    if (r.method === "get") return ok({ members: [rule("g1", "R1", [])] });
    patchNo++;
    // First batch fails, the last one succeeds: the old code reported success.
    return patchNo === 1
      ? ok({ haveResultsSucceeded: false, results: [{ errors: ["e1"] }] })
      : ok({ haveResultsSucceeded: true, status: "ok" });
  });
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "addProjectsToGroupRules", { dryRun: false }, context),
      Error,
      "failed",
    );
    assertEquals(mutations(az.calls).length, 2);
    const d = writes[0].data as {
      complete: boolean;
      results: Array<{
        isSuccess: boolean;
        added: string[];
        failedProjects: string[];
        batches: Array<{ isSuccess: boolean }>;
      }>;
    };
    assertEquals(d.complete, false);
    assertEquals(d.results[0].isSuccess, false);
    assertEquals(d.results[0].batches.map((b) => b.isSuccess), [false, true]);
    assertEquals(d.results[0].failedProjects.length, 50);
    assertEquals(d.results[0].added, ["P50"]);
  } finally {
    az.restore();
  }
});

Deno.test("addProjectsToGroupRules records a thrown batch and continues to the next rule", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "devops") return ok(PROJECTS);
    const r = rest(args);
    if (r.method === "get") {
      return ok({
        members: [rule("g1", "R1", ["A"]), rule("g2", "R2", ["A"])],
      });
    }
    return r.uri.includes("/g1?")
      ? fail("ERROR: Bad Request")
      : ok({ haveResultsSucceeded: true });
  });
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "addProjectsToGroupRules", { dryRun: false }, context),
      Error,
      "R1",
    );
    // Both rules were attempted.
    assertEquals(mutations(az.calls).length, 2);
    const d = writes[0].data as {
      failedRules: number;
      results: Array<{ displayName: string; isSuccess: boolean }>;
    };
    assertEquals(d.failedRules, 1);
    assertEquals(
      d.results.map((x) => [x.displayName, x.isSuccess]),
      [["R1", false], ["R2", true]],
    );
  } finally {
    az.restore();
  }
});

Deno.test("addProjectsToGroupRules rejects unknown projects and rules before patching", async () => {
  const az = groupRuleAz([rule("g1", "R1", ["A"])]);
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "addProjectsToGroupRules", { projects: ["Z"] }, context),
      Error,
      "Unknown project(s): Z",
    );
    await assertRejects(
      () =>
        run(
          model,
          "addProjectsToGroupRules",
          { groupNames: ["Nope"] },
          context,
        ),
      Error,
      "Group rule(s) not found: Nope",
    );
    assertEquals(mutations(az.calls).length, 0);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// User entitlements
// ---------------------------------------------------------------------------

const USER_FILTER = (u: string) =>
  `${VSAEX}/userentitlements?$filter=${
    encodeURIComponent(`name eq '${u}'`)
  }&api-version=7.1-preview.3`;

function userEntAz(opts: {
  matches?: unknown[];
  held?: string[];
  rules?: unknown[];
  patch?: AzReply;
}) {
  return fakeAz((args) => {
    if (args[0] === "devops") return ok(PROJECTS);
    const r = rest(args);
    if (r.method === "get" && r.uri.includes("$filter=")) {
      return ok({ members: opts.matches ?? [{ id: "u-1" }] });
    }
    if (r.method === "get" && r.uri.includes("/userentitlements/u-1")) {
      return ok({
        projectEntitlements: (opts.held ?? []).map((n) => ({
          projectRef: { name: n },
        })),
      });
    }
    if (r.method === "get") return ok({ members: opts.rules ?? [] });
    return opts.patch ?? ok({ isSuccess: true, status: "done" });
  });
}

Deno.test("addProjectsToUserEntitlement dry run (default) reads but never patches", async () => {
  const az = userEntAz({ held: ["A"] });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "addProjectsToUserEntitlement", {
      user: "a@example.com",
      projects: ["A", "B"],
    }, context);
    const calls = restCalls(az.calls);
    assertEquals(calls[0].uri, USER_FILTER("a@example.com"));
    assertEquals(
      calls[1].uri,
      `${VSAEX}/userentitlements/u-1?api-version=7.1-preview.3`,
    );
    assertEquals(mutations(az.calls).length, 0);
    assertEquals(writes.map((w) => w.spec), [
      "userEntitlementUpdate",
      "plannedChange",
    ]);
    assertEquals(writes[0].name, "user-grant-a@example.com-dryrun");
    const planned = (writes[1].data as {
      calls: Array<{ args: string[] }>;
    }).calls.map((c) => rest(c.args));
    assertEquals(planned.map((r) => [r.method, r.uri]), [
      ["PATCH", `${VSAEX}/userentitlements/u-1?api-version=7.1-preview.3`],
    ]);
    assertEquals(
      (planned[0].body as Array<{ value: { projectRef: { id: string } } }>)
        .map((o) => o.value.projectRef.id),
      ["id-B"],
    );
    const d = writes[0].data;
    assertEquals(d.dryRun, true);
    assertEquals(d.status, "dryRun");
    assertEquals(d.added, ["B"]);
    assertEquals(d.alreadyPresent, ["A"]);
    assertEquals(d.userId, "u-1");
  } finally {
    az.restore();
  }
});

Deno.test("addProjectsToUserEntitlement mirrors a group rule and applies", async () => {
  const az = userEntAz({
    held: ["A"],
    rules: [rule("g1", "Contoso Eng", ["A", "C"])],
    patch: ok({ isSuccess: true, status: "applied-ok" }),
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "addProjectsToUserEntitlement", {
      user: "a@example.com",
      mirrorGroupRule: "Contoso Eng",
      dryRun: false,
      groupType: "projectReader",
    }, context);
    const patches = mutations(az.calls);
    assertEquals(patches.length, 1);
    assertEquals(patches[0].method, "patch");
    assertEquals(
      patches[0].uri,
      `${VSAEX}/userentitlements/u-1?api-version=7.1-preview.3`,
    );
    assertEquals(patches[0].body, [{
      from: "",
      op: "add",
      path: "/projectEntitlements",
      value: {
        projectRef: { id: "id-C" },
        group: { groupType: "projectReader" },
      },
    }]);
    const d = writes[0].data;
    assertEquals(d.mirroredFrom, "Contoso Eng");
    assertEquals(d.added, ["C"]);
    assertEquals(d.status, "applied");
    assertEquals(d.batches, [{
      size: 1,
      isSuccess: true,
      status: "applied-ok",
    }]);
    assertEquals(d.isSuccess, true);
  } finally {
    az.restore();
  }
});

Deno.test("addProjectsToUserEntitlement reports a failed patch as isSuccess=false", async () => {
  const az = userEntAz({
    patch: ok({ isSuccess: false, results: [{ errors: ["denied"] }] }),
  });
  try {
    const { context, writes, logs } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "addProjectsToUserEntitlement", {
          user: "a@example.com",
          projects: ["B"],
          dryRun: false,
        }, context),
      Error,
      "denied",
    );
    // Written before the method fails.
    assertEquals(writes[0].data.isSuccess, false);
    assertEquals(writes[0].data.status, "failed");
    assertEquals(writes[0].data.added, []);
    assertEquals(writes[0].data.failedProjects, ["B"]);
    assertEquals(writes[0].data.errors, ["denied"]);
    assert(
      logs.some((l) => l.level === "info" && l.message.startsWith("WARNING:")),
    );
  } finally {
    az.restore();
  }
});

Deno.test("addProjectsToUserEntitlement is a no-op when everything is held", async () => {
  const az = userEntAz({ held: ["A"] });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "addProjectsToUserEntitlement", {
      user: "a@example.com",
      projects: ["A"],
      dryRun: false,
    }, context);
    assertEquals(mutations(az.calls).length, 0);
    assertEquals(writes[0].data.status, "noop");
  } finally {
    az.restore();
  }
});

Deno.test("addProjectsToUserEntitlement failure paths never patch", async () => {
  const cases: Array<
    [Parameters<typeof userEntAz>[0], Record<string, unknown>, string]
  > = [
    [{ matches: [] }, { projects: ["A"] }, "Expected exactly one entitlement"],
    [{}, {}, "Supply either mirrorGroupRule or projects"],
    [{ rules: [] }, { mirrorGroupRule: "Nope" }, "Group rule not found: Nope"],
    [{}, { projects: ["Z"] }, "Unknown project(s): Z"],
  ];
  for (const [opts, extra, msg] of cases) {
    const az = userEntAz(opts);
    try {
      const { context, writes } = fakeContext(G);
      await assertRejects(
        () =>
          run(model, "addProjectsToUserEntitlement", {
            user: "a@example.com",
            dryRun: false,
            ...extra,
          }, context),
        Error,
        msg,
      );
      assertEquals(mutations(az.calls).length, 0);
      assertEquals(writes.length, 0);
    } finally {
      az.restore();
    }
  }
  const { context } = fakeContext(G);
  await assertRejects(() =>
    run(model, "addProjectsToUserEntitlement", { projects: ["A"] }, context)
  );
});

Deno.test("addUserEntitlements dry run (default) never posts", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "devops") return ok(PROJECTS);
    const r = rest(args);
    return r.uri.includes(encodeURIComponent("old@example.com"))
      ? ok({
        members: [{ id: "u-old", user: { principalName: "old@example.com" } }],
      })
      : ok({ members: [] });
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "addUserEntitlements", {
      users: ["old@example.com", "new@example.com"],
      projects: ["A"],
    }, context);
    assertEquals(mutations(az.calls).length, 0);
    assertEquals(writes.map((w) => w.spec), ["userInvite", "plannedChange"]);
    // Named by the people AND the projects (sorted), not the projects alone.
    assertEquals(
      writes[0].name,
      "user-invite-new@example.com-old@example.com-a-dryrun",
    );
    const planned = (writes[1].data as {
      calls: Array<{ args: string[] }>;
    }).calls.map((c) => rest(c.args));
    // Only the person who does not exist yet would be invited.
    assertEquals(planned.length, 1);
    assertEquals(planned[0].method, "POST");
    assertEquals(
      (planned[0].body as { user: { principalName: string } }).user
        .principalName,
      "new@example.com",
    );
    const d = writes[0].data as {
      dryRun: boolean;
      accessLevel: string;
      users: Array<{ user: string; outcome: string; userId: string | null }>;
    };
    assertEquals(d.dryRun, true);
    assertEquals(d.accessLevel, "express");
    assertEquals(d.users, [
      { user: "old@example.com", outcome: "alreadyExists", userId: "u-old" },
      { user: "new@example.com", outcome: "wouldAdd", userId: null },
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("addUserEntitlements posts the entitlement when applied", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "devops") return ok(PROJECTS);
    const r = rest(args);
    if (r.method === "get") return ok({ members: [] });
    return ok({ operationResult: { isSuccess: true, userId: "u-new" } });
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "addUserEntitlements", {
      users: ["new@example.com"],
      projects: ["A", "B"],
      accessLevel: "stakeholder",
      groupType: "projectReader",
      dryRun: false,
    }, context);
    const posts = mutations(az.calls);
    assertEquals(posts.length, 1);
    assertEquals(posts[0].method, "post");
    assertEquals(
      posts[0].uri,
      `${VSAEX}/userentitlements?api-version=7.1-preview.3`,
    );
    assertEquals(posts[0].body, {
      accessLevel: { accountLicenseType: "stakeholder" },
      user: { principalName: "new@example.com", subjectKind: "user" },
      projectEntitlements: [
        { group: { groupType: "projectReader" }, projectRef: { id: "id-A" } },
        { group: { groupType: "projectReader" }, projectRef: { id: "id-B" } },
      ],
    });
    assertEquals(writes[0].name, "user-invite-new@example.com-a-b-applied");
    const users = (writes[0].data as {
      users: Array<{ outcome: string; userId: string }>;
    }).users;
    assertEquals(users[0].outcome, "added");
    assertEquals(users[0].userId, "u-new");
  } finally {
    az.restore();
  }
});

Deno.test("addUserEntitlements records then throws on a failed add", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "devops") return ok(PROJECTS);
    const r = rest(args);
    if (r.method === "get") return ok({ members: [] });
    return ok({
      operationResult: { isSuccess: false, errors: [{ value: "guest off" }] },
    });
  });
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "addUserEntitlements", {
          users: ["guest@contoso.com"],
          projects: ["A"],
          dryRun: false,
        }, context),
      Error,
      "Failed to add 1 user(s)",
    );
    assertEquals(writes.length, 1);
    const users = (writes[0].data as {
      users: Array<{ outcome: string }>;
    }).users;
    assertEquals(users[0].outcome, "failed");
  } finally {
    az.restore();
  }
});

Deno.test("addUserEntitlements validates input and unknown projects", async () => {
  const az = fakeAz((args) => args[0] === "devops" ? ok(PROJECTS) : ok({}));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(() =>
      run(model, "addUserEntitlements", { users: [], projects: ["A"] }, context)
    );
    assertEquals(az.calls.length, 0);
    await assertRejects(
      () =>
        run(model, "addUserEntitlements", {
          users: ["a@example.com"],
          projects: ["Z"],
        }, context),
      Error,
      "Unknown project(s): Z",
    );
    assertEquals(restCalls(az.calls).length, 0);
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// snapshotWorkItems
// ---------------------------------------------------------------------------

Deno.test("snapshotWorkItems captures sorted items with people and tags", async () => {
  const rows = [
    wi(5, "Task", "Doing", 2, {
      "System.CreatedBy": {
        displayName: "Alice Example",
        uniqueName: "alice@example.com",
      },
      "System.AssignedTo": {
        displayName: "Bob Example",
        uniqueName: "bob@example.com",
      },
      "System.Tags": "a; b",
    }),
    wi(2, "Issue", "To Do"),
  ];
  const az = fakeAz(() => ok(rows));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "snapshotWorkItems", {
      where: "[System.State] <> 'Done'",
      name: "Board",
    }, context);
    const wiql = flag(az.calls[0], "--wiql")!;
    assertStringIncludes(wiql, "[System.TeamProject] = 'Proj'");
    assert(wiql.endsWith(" AND ([System.State] <> 'Done')"));
    assertEquals(writes[0].spec, "workItemSnapshot");
    assertEquals(writes[0].name, "board");
    const d = writes[0].data as {
      count: number;
      items: Array<Record<string, unknown>>;
    };
    assertEquals(d.count, 2);
    assertEquals(d.items.map((i) => i.id), [2, 5]);
    assertEquals(d.items[1], {
      id: 5,
      type: "Task",
      title: "Task 5",
      state: "Doing",
      parent: 2,
      createdBy: "Alice Example",
      createdByEmail: "alice@example.com",
      assignedTo: "Bob Example",
      assignedToEmail: "bob@example.com",
      tags: "a; b",
    });
    assertEquals(d.items[0].parent, undefined);
  } finally {
    az.restore();
  }
});

Deno.test("snapshotWorkItems treats empty az output as an empty board", async () => {
  const az = fakeAz(() => ok());
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "snapshotWorkItems", {}, context);
    assertEquals(writes[0].name, "proj");
    assertEquals(writes[0].data.count, 0);
  } finally {
    az.restore();
  }
});

Deno.test("snapshotWorkItems requires a project and surfaces az failure", async () => {
  const az = fakeAz(() => fail("ERROR: bad WIQL"));
  try {
    const { context } = fakeContext({ organization: ORG });
    await assertRejects(
      () => run(model, "snapshotWorkItems", {}, context),
      Error,
      "requires a project",
    );
    assertEquals(az.calls.length, 0);
    const { context: c2, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "snapshotWorkItems", {}, c2),
      Error,
      "bad WIQL",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// Project membership
// ---------------------------------------------------------------------------

const GROUPS = {
  graphGroups: [
    { principalName: "[Proj]\\Readers", descriptor: "vssgp.readers" },
    { principalName: "[Proj]\\Contributors", descriptor: "vssgp.contrib" },
  ],
};

Deno.test("listProjectMembers walks nested groups and dedupes users", async () => {
  const membership: Record<string, unknown> = {
    "vssgp.contrib": {
      "aad.alice": {
        subjectKind: "user",
        descriptor: "aad.alice",
        displayName: "Alice Example",
        mailAddress: "alice@example.com",
      },
      "vssgp.team": {
        subjectKind: "group",
        descriptor: "vssgp.team",
        principalName: "[Proj]\\Proj Team",
      },
    },
    "vssgp.team": [
      {
        subjectKind: "user",
        descriptor: "aad.alice",
        displayName: "Alice Example",
        mailAddress: "alice@example.com",
      },
      {
        subjectKind: "user",
        descriptor: "aad.bob",
        principalName: "bob@example.com",
      },
      { subjectKind: "user", descriptor: "aad.noemail" },
      {
        subjectKind: "group",
        descriptor: "vssgp.contrib",
        principalName: "[Proj]\\Contributors",
      },
    ],
  };
  const az = fakeAz((args) => {
    if (args[3] === "list" && args[4] !== undefined && args[3] === "list") {
      return ok(GROUPS);
    }
    return ok(membership[flag(args, "--id")!]);
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listProjectMembers", {}, context);
    assertEquals(az.calls[0], [
      "devops",
      "security",
      "group",
      "list",
      "--org",
      ORG,
      "--project",
      "Proj",
      ...OUT,
    ]);
    assertEquals(az.calls[1], [
      "devops",
      "security",
      "group",
      "membership",
      "list",
      "--id",
      "vssgp.contrib",
      "--org",
      ORG,
      ...OUT,
    ]);
    assertEquals(az.calls.length, 3);
    assertEquals(writes[0].spec, "projectMembers");
    assertEquals(writes[0].name, "proj-contributors");
    const d = writes[0].data as {
      group: string;
      count: number;
      members: Array<Record<string, string>>;
    };
    assertEquals(d.group, "[Proj]\\Contributors");
    assertEquals(d.count, 2);
    assertEquals(d.members, [
      {
        displayName: "Alice Example",
        email: "alice@example.com",
        descriptor: "aad.alice",
        via: "[Proj]\\Contributors",
      },
      {
        displayName: "bob@example.com",
        email: "bob@example.com",
        descriptor: "aad.bob",
        via: "[Proj]\\Proj Team",
      },
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("listProjectMembers fails on an unknown group or a missing project", async () => {
  const az = fakeAz(() => ok(GROUPS));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "listProjectMembers", { group: "Admins" }, context),
      Error,
      "no group named 'Admins'",
    );
    assertEquals(az.calls.length, 1);
    const { context: noProj } = fakeContext({ organization: ORG });
    await assertRejects(
      () => run(model, "listProjectMembers", {}, noProj),
      Error,
      "requires a project",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("listProjectMembers surfaces a membership read failure", async () => {
  const az = fakeAz((args) =>
    args[3] === "membership" ? fail("ERROR: denied") : ok(GROUPS)
  );
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "listProjectMembers", { group: "readers" }, context),
      Error,
      "denied",
    );
    assertEquals(flag(az.calls[1], "--id"), "vssgp.readers");
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("addProjectGroupMember adds a user who is not yet a member", async () => {
  const az = fakeAz((args) => {
    if (args[3] === "list") return ok(GROUPS);
    if (args[4] === "list") {
      return ok({
        x: { subjectKind: "user", mailAddress: "other@example.com" },
      });
    }
    return ok({});
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(
      model,
      "addProjectGroupMember",
      { user: " New@Example.com ", dryRun: false },
      context,
    );
    assertEquals(az.calls[2], [
      "devops",
      "security",
      "group",
      "membership",
      "add",
      "--group-id",
      "vssgp.contrib",
      "--member-id",
      "New@Example.com",
      "--org",
      ORG,
      ...OUT,
    ]);
    assertEquals(writes[0].spec, "groupMembership");
    assertEquals(writes[0].name, "proj-contributors-new@example.com");
    assertEquals(writes[0].data.outcome, "added");
    assertEquals(writes[0].data.group, "[Proj]\\Contributors");
  } finally {
    az.restore();
  }
});

Deno.test("addProjectGroupMember is idempotent for an existing direct member", async () => {
  const az = fakeAz((args) => {
    if (args[3] === "list") return ok(GROUPS);
    return ok([{ subjectKind: "user", principalName: "ALICE@example.com" }]);
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(
      model,
      "addProjectGroupMember",
      { user: "alice@example.com" },
      context,
    );
    assertEquals(az.calls.length, 2);
    assert(!az.calls.some((c) => c[4] === "add"));
    assertEquals(writes[0].data.outcome, "already-member");
  } finally {
    az.restore();
  }
});

Deno.test("addProjectGroupMember failure paths", async () => {
  const az = fakeAz((args) => {
    if (args[3] === "list") return ok(GROUPS);
    if (args[4] === "list") return ok([]);
    return fail("ERROR: identity not found");
  });
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(() => run(model, "addProjectGroupMember", {}, context));
    await assertRejects(
      () =>
        run(model, "addProjectGroupMember", {
          user: "a@example.com",
          group: "Nope",
        }, context),
      Error,
      "no group named 'Nope'",
    );
    await assertRejects(
      () =>
        run(model, "addProjectGroupMember", {
          user: "a@example.com",
          dryRun: false,
        }, context),
      Error,
      "identity not found",
    );
    const { context: noProj } = fakeContext({ organization: ORG });
    await assertRejects(
      () =>
        run(model, "addProjectGroupMember", { user: "a@example.com" }, noProj),
      Error,
      "requires a project",
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// applyWorkItemPlan
// ---------------------------------------------------------------------------

const ME = { displayName: "Alice Example", uniqueName: "alice@example.com" };
const BOB = { displayName: "Bob Example", uniqueName: "bob@example.com" };
const PLAN_ROWS = [
  {
    id: 10,
    fields: {
      "System.WorkItemType": "Epic",
      "System.Title": "Platform",
      "System.State": "Doing",
      "System.CreatedBy": ME,
    },
  },
  {
    id: 20,
    fields: {
      "System.WorkItemType": "Issue",
      "System.Title": "Old issue",
      "System.State": "To Do",
      "System.Parent": 10,
      "System.CreatedBy": ME,
      "System.AssignedTo": {
        displayName: "Alice Example",
        uniqueName: "alice@example.com",
      },
    },
  },
  {
    id: 30,
    fields: {
      "System.WorkItemType": "Epic",
      "System.Title": "Other",
      "System.State": "Done",
      "System.CreatedBy": BOB,
    },
  },
];

type PlanResult = {
  op: string;
  key?: string;
  id?: number;
  parent?: number;
  outcome: string;
  reason?: string;
  refusedLinks?: string[];
  stateFrom?: string;
  stateTo?: string;
  assignedFrom?: string;
  assignedTo?: string;
  commentsAdded?: number;
  commentsAlreadyPresent?: number;
};

function planResults(data: Record<string, unknown>): PlanResult[] {
  return data.results as PlanResult[];
}

Deno.test("applyWorkItemPlan dry run (default) plans, guards, and never writes", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "boards") return ok(PLAN_ROWS);
    return ok({ comments: [{ text: "<p>hi</p>" }] });
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "applyWorkItemPlan", {
      editableCreators: ["ALICE@example.com"],
      items: [
        { key: "e", type: "epic", title: " platform " },
        { key: "a", type: "Task", title: "Under bob", parent: 30 },
        { key: "b", type: "Task", title: "Child", parent: "e" },
        { key: "c", type: "Task", title: "Bad parent", parent: "nokey" },
        { key: "d", type: "Task", title: "Linky", related: [30, "b"] },
      ],
      moves: [
        { id: 30, parent: 10 },
        { id: 999, parent: 10 },
        { id: 20, parent: 10 },
        { id: 20, parent: "b" },
        { id: 20, parent: "zzz" },
      ],
      updates: [
        { id: 30, state: "Doing" },
        { id: 20 },
        { id: 999 },
        { id: 20, state: "Done", comments: ["hi", "new one"] },
      ],
    }, context);
    assertEquals(mutations(az.calls).length, 0);
    assertEquals(az.calls[0].slice(0, 2), ["boards", "query"]);
    assertEquals(writes[0].spec, "workItemPlan");
    assertEquals(writes[0].name, "proj");
    assertEquals(writes[0].data.dryRun, true);
    assertEquals(writes[0].data.scanned, 3);
    const r = planResults(writes[0].data);
    assertEquals(r.map((x) => x.outcome), [
      "exists",
      "refused",
      "planned",
      "failed",
      "planned",
      "refused",
      "failed",
      "unchanged",
      "planned",
      "failed",
      "refused",
      "unchanged",
      "failed",
      "planned",
    ]);
    assertEquals(r[0].id, 10);
    assertStringIncludes(
      r[1].reason!,
      "parent: work item 30 was created by someone outside editableCreators",
    );
    assertEquals(r[2].parent, 10);
    assertStringIncludes(r[3].reason!, "'nokey' is not an id");
    assertEquals(r[4].refusedLinks?.length, 1);
    assertStringIncludes(r[4].refusedLinks![0], "30:");
    assertEquals(r[8].parent, -1);
    assertEquals(r[13].stateTo, "Done");
    assertEquals(r[13].commentsAdded, 1);
    assertEquals(r[13].commentsAlreadyPresent, 1);
    // Failures are counted on the record; a dry run does not throw.
    assertEquals(writes[0].data.failed, 4);
    assertEquals(writes[0].data.complete, false);
    // The plan records every call a live run would send, in order.
    assertEquals(writes.map((w) => w.spec), ["workItemPlan", "plannedChange"]);
    const planned = (writes[1].data as {
      method: string;
      calls: Array<{ args: string[] }>;
    }).calls.map((c) => rest(c.args));
    assertEquals(planned.map((p) => [p.method, p.uri]), [
      ["POST", `${ORG}/Proj/_apis/wit/workitems/$Task?api-version=7.1`],
      ["POST", `${ORG}/Proj/_apis/wit/workitems/$Task?api-version=7.1`],
      ["PATCH", `${ORG}/_apis/wit/workitems/20?api-version=7.1`],
      [
        "POST",
        `${ORG}/Proj/_apis/wit/workItems/20/comments?api-version=7.1-preview.4`,
      ],
      ["PATCH", `${ORG}/_apis/wit/workitems/20?api-version=7.1`],
    ]);
    assertEquals(planned[3].body, { text: "new one" });
    assertEquals(planned[4].body, [
      { op: "add", path: "/fields/System.State", value: "Done" },
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("applyWorkItemPlan applies creates, moves and updates via az rest", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "boards") return ok(PLAN_ROWS);
    const r = rest(args);
    if (r.method === "POST" && r.uri.includes("/workitems/$Task")) {
      return ok({ id: 101, fields: { "System.State": "To Do" } });
    }
    if (r.method === "GET" && r.uri.includes("$expand=relations")) {
      return ok({
        rev: 4,
        relations: [
          { rel: "System.LinkTypes.Related" },
          { rel: "System.LinkTypes.Hierarchy-Reverse" },
        ],
      });
    }
    if (r.method === "GET") {
      return ok({ comments: [{ text: "<p>already&nbsp;there</p>" }] });
    }
    return ok({});
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "applyWorkItemPlan", {
      dryRun: false,
      items: [{
        key: "t1",
        type: "Task",
        title: "New task",
        parent: 10,
        tags: "a; b",
        assignedTo: "alice@example.com",
        description: "desc",
        state: "Doing",
        related: [20],
      }],
      moves: [{ id: 20, parent: "t1" }],
      updates: [{
        id: 20,
        state: "Done",
        assignedTo: "bob@example.com",
        comments: ["already there", "x < y"],
      }],
    }, context);
    const muts = mutations(az.calls);
    const wiBase = `${ORG}/_apis/wit/workItems`;
    assertEquals(
      muts[0].uri,
      `${ORG}/Proj/_apis/wit/workitems/$Task?api-version=7.1`,
    );
    assertEquals(muts[0].headers, "Content-Type=application/json-patch+json");
    assertEquals(muts[0].body, [
      { op: "add", path: "/fields/System.Title", value: "New task" },
      { op: "add", path: "/fields/System.Tags", value: "a; b" },
      {
        op: "add",
        path: "/fields/System.AssignedTo",
        value: "alice@example.com",
      },
      { op: "add", path: "/fields/System.Description", value: "desc" },
      {
        op: "add",
        path: "/relations/-",
        value: {
          rel: "System.LinkTypes.Hierarchy-Reverse",
          url: `${wiBase}/10`,
        },
      },
      {
        op: "add",
        path: "/relations/-",
        value: { rel: "System.LinkTypes.Related", url: `${wiBase}/20` },
      },
    ]);
    assertEquals(muts[1].method, "PATCH");
    assertEquals(muts[1].uri, `${ORG}/_apis/wit/workitems/101?api-version=7.1`);
    assertEquals(muts[1].body, [
      { op: "add", path: "/fields/System.State", value: "Doing" },
    ]);
    assertEquals(muts[2].uri, `${ORG}/_apis/wit/workitems/20?api-version=7.1`);
    assertEquals(muts[2].body, [
      { op: "test", path: "/rev", value: 4 },
      { op: "remove", path: "/relations/1" },
      {
        op: "add",
        path: "/relations/-",
        value: {
          rel: "System.LinkTypes.Hierarchy-Reverse",
          url: `${wiBase}/101`,
        },
      },
    ]);
    assertEquals(muts[3].method, "POST");
    assertEquals(
      muts[3].uri,
      `${ORG}/Proj/_apis/wit/workItems/20/comments?api-version=7.1-preview.4`,
    );
    assertEquals(muts[3].body, { text: "x &lt; y" });
    assertEquals(muts[3].headers, "Content-Type=application/json");
    assertEquals(muts[4].body, [
      { op: "add", path: "/fields/System.State", value: "Done" },
      {
        op: "add",
        path: "/fields/System.AssignedTo",
        value: "bob@example.com",
      },
    ]);
    assertEquals(muts.length, 5);
    const r = planResults(writes[0].data);
    assertEquals(r.map((x) => [x.op, x.outcome]), [
      ["create", "created"],
      ["move", "moved"],
      ["update", "updated"],
    ]);
    assertEquals(r[0].id, 101);
    assertEquals(r[1].parent, 101);
    assertEquals(r[2].assignedFrom, "Alice Example");
    assertEquals(r[2].assignedTo, "bob@example.com");
    assertEquals(r[2].commentsAdded, 1);
    assertEquals(r[2].commentsAlreadyPresent, 1);
  } finally {
    az.restore();
  }
});

Deno.test("applyWorkItemPlan records REST failures per entry and never leaves Done", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "boards") return ok(PLAN_ROWS);
    const r = rest(args);
    if (r.method === "POST") return fail("ERROR: TF401320 required field");
    if (r.uri.includes("$expand=relations")) return fail("ERROR: gone");
    if (r.method === "GET") return fail("ERROR: comments unavailable");
    return ok({});
  });
  try {
    const { context, writes, logs } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "applyWorkItemPlan", {
          dryRun: false,
          items: [{ key: "x", type: "Task", title: "Will fail" }],
          moves: [{ id: 20, parent: 30 }],
          updates: [
            { id: 20, comments: ["hello"] },
            { id: 30, state: "Doing", assignedTo: "" },
          ],
        }, context),
      Error,
      "3 item(s) failed",
    );
    // The record is written before the method fails.
    assertEquals(writes.map((w) => w.spec), ["workItemPlan"]);
    assertEquals(writes[0].data.failed, 3);
    assertEquals(writes[0].data.complete, false);
    assert(
      logs.some((l) => l.level === "info" && l.message.startsWith("WARNING:")),
    );
    const r = planResults(writes[0].data);
    assertEquals(r.map((x) => x.outcome), [
      "failed",
      "failed",
      "failed",
      "unchanged",
    ]);
    assertStringIncludes(r[0].reason!, "TF401320");
    assertStringIncludes(r[1].reason!, "gone");
    assertStringIncludes(r[2].reason!, "reading existing comments");
    assertEquals(r[3].stateFrom, "Done");
    assertEquals(mutations(az.calls).length, 1);
  } finally {
    az.restore();
  }
});

Deno.test("applyWorkItemPlan allowPartialFailure succeeds with failed entries recorded", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "boards") return ok(PLAN_ROWS);
    return fail("ERROR: TF401320 required field");
  });
  try {
    const { context, writes } = fakeContext(G);
    const res = await run(model, "applyWorkItemPlan", {
      dryRun: false,
      allowPartialFailure: true,
      items: [{ key: "x", type: "Task", title: "Will fail" }],
    }, context);
    assertEquals(res.dataHandles?.length, 1);
    assertEquals(writes[0].data.failed, 1);
    assertEquals(writes[0].data.complete, false);
    assertEquals(planResults(writes[0].data)[0].outcome, "failed");
  } finally {
    az.restore();
  }
});

Deno.test("applyWorkItemPlan pages comments by continuationToken before posting", async () => {
  let page = 0;
  const az = fakeAz((args) => {
    if (args[0] === "boards") return ok(PLAN_ROWS);
    const r = rest(args);
    if (r.method === "GET") {
      page++;
      return page === 1
        ? ok({ comments: [{ text: "first" }], continuationToken: "tok 1" })
        : ok({ comments: [{ text: "second" }] });
    }
    return ok({});
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "applyWorkItemPlan", {
      dryRun: false,
      updates: [{ id: 20, comments: ["second", "third"] }],
    }, context);
    const gets = restCalls(az.calls).filter((r) => r.method === "GET");
    assertEquals(gets.length, 2);
    assertStringIncludes(gets[1].uri, "continuationToken=tok%201");
    // "second" was on page two, so only "third" is posted.
    const posts = mutations(az.calls);
    assertEquals(posts.map((p) => p.body), [{ text: "third" }]);
    assertEquals(planResults(writes[0].data)[0].commentsAlreadyPresent, 1);
  } finally {
    az.restore();
  }
});

Deno.test("applyWorkItemPlan retries a throttled read but never a write", async () => {
  let gets = 0;
  const az = fakeAz((args) => {
    if (args[0] === "boards") return ok(PLAN_ROWS);
    const r = rest(args);
    if (r.method === "GET") {
      gets++;
      return gets === 1
        ? fail("ERROR: Too Many Requests(429)")
        : ok({ comments: [] });
    }
    return fail("ERROR: Service Unavailable (503)");
  });
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "applyWorkItemPlan", {
          dryRun: false,
          updates: [{ id: 20, comments: ["c"] }],
        }, context),
      Error,
      "1 item(s) failed",
    );
    assertEquals(gets, 2);
    // The failing POST was sent exactly once.
    assertEquals(mutations(az.calls).length, 1);
    assertEquals(planResults(writes[0].data)[0].outcome, "failed");
  } finally {
    az.restore();
  }
});

Deno.test("addUserEntitlements records a thrown invite, finishes the rest, then fails", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "devops") return ok(PROJECTS);
    const r = rest(args);
    if (r.method === "get") return ok({ members: [] });
    const body = r.body as { user: { principalName: string } };
    return body.user.principalName === "bad@example.com"
      ? fail("ERROR: Bad Request")
      : ok({ operationResult: { isSuccess: true, userId: "u-ok" } });
  });
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "addUserEntitlements", {
          users: ["bad@example.com", "good@example.com"],
          projects: ["A"],
          dryRun: false,
        }, context),
      Error,
      "Failed to add 1 user(s)",
    );
    assertEquals(mutations(az.calls).length, 2);
    const d = writes[0].data as {
      complete: boolean;
      failed: number;
      users: Array<{ user: string; outcome: string }>;
    };
    assertEquals(d.complete, false);
    assertEquals(d.failed, 1);
    assertEquals(d.users.map((u) => [u.user, u.outcome]), [
      ["bad@example.com", "failed"],
      ["good@example.com", "added"],
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("applyWorkItemPlan requires a project and fails on query error", async () => {
  const az = fakeAz(() => fail("ERROR: WIQL error"));
  try {
    const { context } = fakeContext({ organization: ORG });
    await assertRejects(
      () => run(model, "applyWorkItemPlan", {}, context),
      Error,
      "requires a project",
    );
    assertEquals(az.calls.length, 0);
    const { context: c2, writes } = fakeContext(G);
    await assertRejects(
      () => run(model, "applyWorkItemPlan", {}, c2),
      Error,
      "WIQL error",
    );
    await assertRejects(() =>
      run(model, "applyWorkItemPlan", { items: [{ key: "k" }] }, c2)
    );
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// dry-run-by-default gate
// ---------------------------------------------------------------------------

const gateCases: Array<
  {
    method: string;
    args: Record<string, unknown>;
    destructive?: boolean;
    reply?: unknown;
    /** Reply for a `show` read the method makes before it plans. */
    showFails?: string;
  }
> = [
  {
    method: "createProject",
    args: { name: "Acme" },
    showFails: "ERROR: TF200016: The following project does not exist: Acme",
    reply: {
      id: "p1",
      name: "Acme",
      state: "wellFormed",
      visibility: "private",
    },
  },
  {
    method: "createRepo",
    args: { name: "acme-repo" },
    showFails:
      "ERROR: TF401019: The Git repository with name or identifier acme-repo does not exist or you do not have permissions",
    reply: { id: "r1", name: "acme-repo" },
  },
  { method: "deleteRepo", args: { id: "guid-1" }, destructive: true },
  { method: "runPipeline", args: { id: 5, branch: "main" }, reply: { id: 77 } },
  {
    method: "createWorkItem",
    args: { title: "T", type: "Task" },
    reply: { id: 9 },
  },
  {
    method: "updateWorkItem",
    args: { id: 3, fields: { "System.State": "Done" } },
    reply: { id: 3 },
  },
];

for (const c of gateCases) {
  Deno.test(`gate: ${c.method} plans by default and sends only when live`, async () => {
    const plan = await assertGate({
      model,
      method: c.method,
      args: c.args,
      destructive: c.destructive,
      az: (args) =>
        c.showFails && args.includes("show")
          ? fail(c.showFails)
          : ok(c.reply ?? {}),
      globalArgs: G,
    });
    assertEquals(plan.method, c.method);
  });
}

Deno.test("gate: addProjectGroupMember reads the group but plans the add", async () => {
  const reply = (args: string[]): AzReply => {
    if (args[3] === "list") return ok(GROUPS);
    if (args[4] === "list") return ok([]);
    return ok({});
  };
  const plan = await assertGate({
    model,
    method: "addProjectGroupMember",
    args: { user: "alice@example.com" },
    az: reply,
    globalArgs: G,
  });
  const calls = plan.calls as Array<{ args: string[] }>;
  assertEquals(calls.length, 1);
  assertEquals(calls[0].args.slice(3, 5), ["membership", "add"]);
  assertEquals(flag(calls[0].args, "--member-id"), "alice@example.com");
});

Deno.test("gate: createPullRequests looks up existing PRs but plans the create", async () => {
  const az = fakeAz((args) =>
    rest(args).method === "GET" ? ok({ value: [] }) : ok({ pullRequestId: 1 })
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createPullRequests", {
      repository: "My Repo",
      pullRequests: [{ sourceBranch: "feat/x", title: "T" }],
    }, context);
    assertEquals(mutations(az.calls), []);
    assertEquals(restCalls(az.calls).map((r) => r.method), ["GET"]);
    assertEquals(writes.map((w) => w.spec), ["plannedChange"]);
    const plan = writes[0].data as {
      dryRun: boolean;
      calls: Array<{ kind: string; args: string[] }>;
    };
    assertEquals(plan.dryRun, true);
    const planned = plan.calls.map((c) => rest(c.args));
    assertEquals(planned.map((r) => [r.method, r.uri]), [
      ["POST", `${PR_BASE}?api-version=7.1`],
      ["PATCH", `${PR_BASE}/{pullRequestId}?api-version=7.1`],
    ]);
    assertEquals((planned[0].body as { title: string }).title, "T");
    assertEquals(planned[1].body, {
      completionOptions: { deleteSourceBranch: true, mergeStrategy: "squash" },
    });
  } finally {
    az.restore();
  }
});

Deno.test("gate: createPullRequests dry run with an existing PR plans nothing", async () => {
  const az = fakeAz(() =>
    ok({
      value: [{
        pullRequestId: 7,
        completionOptions: {
          deleteSourceBranch: true,
          mergeStrategy: "squash",
        },
      }],
    })
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createPullRequests", {
      repository: "My Repo",
      pullRequests: [{ sourceBranch: "feat/x", title: "T" }],
    }, context);
    assertEquals(mutations(az.calls), []);
    assertEquals(writes.map((w) => [w.spec, w.name]), [["pullRequest", "7"]]);
  } finally {
    az.restore();
  }
});

Deno.test("gate: deleteRepo refuses dryRun false without confirm before any call", async () => {
  const az = fakeAz(() => ok({}));
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () => run(model, "deleteRepo", { id: "guid-1", dryRun: false }, context),
      Error,
      "confirm: true",
    );
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// Round-2 gate fixes: project paging, idempotent deleteRepo, reconcile on
// re-run, exact identity match, bounded and project-scoped names.
// ---------------------------------------------------------------------------

function projectPage(from: number, count: number, token?: string) {
  return {
    value: Array.from({ length: count }, (_, i) => ({
      id: `id-P${from + i}`,
      name: `P${from + i}`,
      state: "wellFormed",
      visibility: "private",
    })),
    ...(token ? { continuationToken: token } : {}),
  };
}

Deno.test("listProjects follows the continuation token past 100 projects", async () => {
  const az = fakeAz((args) =>
    flag(args, "--continuation-token") === "t1"
      ? ok(projectPage(100, 30))
      : ok(projectPage(0, 100, "t1"))
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listProjects", {}, context);
    assertEquals(az.calls.length, 2);
    assertEquals(flag(az.calls[0], "--top"), "100");
    assertEquals(flag(az.calls[1], "--continuation-token"), "t1");
    assertEquals(writes.filter((w) => w.spec === "project").length, 130);
    const run_ = writes.find((w) => w.spec === "listRun")!.data;
    assertEquals(run_.count, 130);
    assertEquals(run_.pages, 2);
    assertEquals(run_.truncated, false);
  } finally {
    az.restore();
  }
});

Deno.test("listProjects records truncated and warns when the pager hits its cap", async () => {
  let n = 0;
  const az = fakeAz(() => ok(projectPage(n++ * 100, 100, `t${n}`)));
  try {
    const { context, writes, logs } = fakeContext(G);
    await run(model, "listProjects", {}, context);
    assertEquals(az.calls.length, 50);
    const run_ = writes.find((w) => w.spec === "listRun")!.data;
    assertEquals(run_.truncated, true);
    assert(
      logs.some((l) =>
        l.level === "info" && l.message.startsWith("WARNING:") &&
        l.message.includes("truncated")
      ),
    );
  } finally {
    az.restore();
  }
});

Deno.test("addProjectsToGroupRules finds a named project on the second page", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "devops") {
      return flag(args, "--continuation-token") === "t1"
        ? ok(projectPage(100, 30))
        : ok(projectPage(0, 100, "t1"));
    }
    return ok({ members: [rule("g1", "R1", [])] });
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "addProjectsToGroupRules", {
      projects: ["P120"],
    }, context);
    assertEquals(mutations(az.calls).length, 0);
    const d = writes.find((w) => w.spec === "groupRuleUpdate")!.data as {
      results: Array<{ added: string[] }>;
    };
    assertEquals(d.results[0].added, ["P120"]);
  } finally {
    az.restore();
  }
});

Deno.test("addProjectsToGroupRules refuses every-project when the listing is truncated", async () => {
  let n = 0;
  const az = fakeAz((args) =>
    args[0] === "devops"
      ? ok(projectPage(n++ * 100, 100, `t${n}`))
      : ok({ members: [rule("g1", "R1", [])] })
  );
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () => run(model, "addProjectsToGroupRules", {}, context),
      Error,
      "truncated",
    );
    assertEquals(mutations(az.calls).length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("auditGroupRuleCoverage records projectsTruncated", async () => {
  const az = groupRuleAz([rule("g1", "R1", ["A"])]);
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "auditGroupRuleCoverage", {}, context);
    assertEquals(writes[0].data.projectsTruncated, false);
  } finally {
    az.restore();
  }
});

Deno.test("deleteRepo treats an already-absent repository as success, but not a missing project", async () => {
  const gone = fakeAz(() =>
    fail(
      "ERROR: TF401019: The Git repository with name or identifier guid-1 does not exist or you do not have permissions for the operation you are attempting.",
    )
  );
  try {
    const { context, writes, logs } = fakeContext(G);
    const res = await run(model, "deleteRepo", {
      id: "guid-1",
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(res.dataHandles, []);
    assertEquals(writes, []);
    assert(logs.some((l) => l.message.includes("already absent")));
  } finally {
    gone.restore();
  }
  const noProject = fakeAz(() =>
    fail("ERROR: TF200016: The following project does not exist: Proj.")
  );
  try {
    const { context } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "deleteRepo", {
          id: "guid-1",
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "TF200016",
    );
  } finally {
    noProject.restore();
  }
});

Deno.test("deleteRepo plan target includes the project", async () => {
  const az = fakeAz(() => ok({}));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "deleteRepo", { id: "guid-1" }, context);
    assertEquals(writes[0].spec, "plannedChange");
    assertEquals(writes[0].data.target, "Proj/guid-1");
  } finally {
    az.restore();
  }
});

Deno.test("createPullRequests reconciles completion options on an existing PR", async () => {
  const existing = {
    pullRequestId: 7,
    completionOptions: {
      deleteSourceBranch: false,
      mergeStrategy: "noFastForward",
    },
  };
  const az = fakeAz((args) => {
    const r = rest(args);
    if (r.method === "GET") return ok({ value: [existing] });
    return ok({
      pullRequestId: 7,
      completionOptions: { deleteSourceBranch: true, mergeStrategy: "squash" },
    });
  });
  try {
    // Dry run: the PATCH is planned, not sent.
    const dry = fakeContext(G);
    await run(model, "createPullRequests", {
      repository: "My Repo",
      pullRequests: [{ sourceBranch: "feat/x", title: "T" }],
    }, dry.context);
    assertEquals(mutations(az.calls), []);
    const plan = dry.writes.find((w) => w.spec === "plannedChange")!.data as {
      target: string;
      calls: Array<{ args: string[] }>;
    };
    assertEquals(plan.target, "Proj/My Repo");
    const planned = plan.calls.map((c) => rest(c.args));
    assertEquals(planned.length, 1);
    assertEquals(planned[0].method, "PATCH");
    assertStringIncludes(planned[0].uri, "/pullrequests/7?");
    assertEquals(planned[0].body, {
      completionOptions: { deleteSourceBranch: true, mergeStrategy: "squash" },
    });

    // Live: the PATCH is sent to the existing PR; no new PR is opened.
    const live = fakeContext(G);
    await run(model, "createPullRequests", {
      repository: "My Repo",
      pullRequests: [{ sourceBranch: "feat/x", title: "T" }],
      dryRun: false,
    }, live.context);
    const sent = mutations(az.calls);
    assertEquals(sent.map((m) => m.method), ["PATCH"]);
    assertEquals(live.writes.map((w) => [w.spec, w.name]), [[
      "pullRequest",
      "7",
    ]]);
  } finally {
    az.restore();
  }
});

Deno.test("applyWorkItemPlan applies the declared state and parent to an item that already exists", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "boards") return ok(PLAN_ROWS);
    const r = rest(args);
    if (r.method === "GET" && r.uri.includes("$expand=relations")) {
      return ok({
        rev: 2,
        relations: [{ rel: "System.LinkTypes.Hierarchy-Reverse" }],
      });
    }
    return ok({});
  });
  try {
    const { context, writes } = fakeContext(G);
    // "Old issue" (id 20) exists under 10 in To Do; the plan says Doing under 30.
    await run(model, "applyWorkItemPlan", {
      dryRun: false,
      items: [{
        key: "i",
        type: "Issue",
        title: "Old issue",
        parent: 30,
        state: "Doing",
      }],
    }, context);
    const d = writes.find((w) => w.spec === "workItemPlan")!.data;
    const res = planResults(d);
    assertEquals(
      res.find((r) => r.op === "create")?.outcome,
      "exists",
    );
    const upd = res.find((r) => r.op === "update" && r.id === 20);
    assertEquals(upd?.stateTo, "Doing");
    const mv = res.find((r) => r.op === "move" && r.id === 20);
    assertEquals(mv?.parent, 30);
    const patches = mutations(az.calls).filter((m) =>
      m.uri.includes("/workitems/20")
    );
    assert(patches.length >= 2, "state and parent PATCHes were sent");
    assert(
      !mutations(az.calls).some((m) => m.method === "POST"),
      "no duplicate item was created",
    );
  } finally {
    az.restore();
  }
});

Deno.test("applyWorkItemPlan leaves an existing item alone when it already matches", async () => {
  const az = fakeAz((args) => args[0] === "boards" ? ok(PLAN_ROWS) : ok({}));
  try {
    const { context } = fakeContext(G);
    await run(model, "applyWorkItemPlan", {
      dryRun: false,
      items: [{
        key: "i",
        type: "Issue",
        title: "Old issue",
        parent: 10,
        state: "To Do",
      }],
    }, context);
    assertEquals(mutations(az.calls), []);
  } finally {
    az.restore();
  }
});

Deno.test("addUserEntitlements counts only an exact identity match as already present", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "devops") return ok(PROJECTS);
    // `name eq` also returns a different person with a similar name.
    return ok({
      members: [{
        id: "u-other",
        user: {
          principalName: "old@example.com.au",
          mailAddress: "x@contoso.com",
        },
      }],
    });
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "addUserEntitlements", {
      users: ["OLD@example.com"],
      projects: ["A"],
    }, context);
    const d = writes[0].data as {
      users: Array<{ user: string; outcome: string }>;
    };
    assertEquals(
      d.users,
      [{
        user: "OLD@example.com",
        outcome: "wouldAdd",
        userId: null,
      }] as unknown as typeof d.users,
    );
  } finally {
    az.restore();
  }
});

Deno.test("addUserEntitlements bounds a long invite name with a hash", async () => {
  const az = fakeAz((args) =>
    args[0] === "devops" ? ok(PROJECTS) : ok({ members: [] })
  );
  try {
    const users = Array.from(
      { length: 20 },
      (_, i) => `person${i}@example.com`,
    );
    const a = fakeContext(G);
    await run(
      model,
      "addUserEntitlements",
      { users, projects: ["A"] },
      a.context,
    );
    const b = fakeContext(G);
    await run(model, "addUserEntitlements", {
      users: [...users.slice(0, 19), "someone-else@example.com"],
      projects: ["A"],
    }, b.context);
    const nameA = a.writes[0].name;
    const nameB = b.writes[0].name;
    assert(nameA.length < 130, `bounded: ${nameA.length}`);
    assert(/-[0-9a-f]{8}-dryrun$/.test(nameA), nameA);
    assert(nameA !== nameB, "different invites keep different names");
  } finally {
    az.restore();
  }
});

Deno.test("listSecurityGroups follows the continuation token", async () => {
  const az = fakeAz((args) =>
    flag(args, "--continuation-token") === "g2"
      ? ok({ graphGroups: [{ descriptor: "d2" }] })
      : ok({ graphGroups: [{ descriptor: "d1" }], continuationToken: "g2" })
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listSecurityGroups", {}, context);
    assertEquals(az.calls.length, 2);
    assertEquals(
      writes.filter((w) => w.spec === "securityGroup").map((w) => w.name),
      ["d1", "d2"],
    );
    const r = writes.find((w) => w.spec === "listRun")!.data;
    assertEquals([r.count, r.pages, r.truncated], [2, 2, false]);
  } finally {
    az.restore();
  }
});

Deno.test("repos from two projects with the same name keep separate records", async () => {
  const az = fakeAz(() => ok([{ id: "r1", name: "App" }]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listRepos", { project: "One" }, context);
    await run(model, "listRepos", { project: "Two" }, context);
    assertEquals(writes.map((w) => w.name), ["one--app", "two--app"]);
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// listVariableGroups: REST paging via x-ms-continuationtoken, truncation and
// secret redaction.
// ---------------------------------------------------------------------------

function vgPage(ids: number[], token?: string): Response {
  return new Response(
    JSON.stringify({
      count: ids.length,
      value: ids.map((id) => ({
        id,
        name: `vars-${id}`,
        type: "Vsts",
        variables: {
          plain: { value: "visible" },
          pwd: { isSecret: true, value: id === 1 ? "should-not-store" : null },
        },
      })),
    }),
    {
      status: 200,
      headers: token
        ? {
          "content-type": "application/json",
          "x-ms-continuationtoken": token,
        }
        : { "content-type": "application/json" },
    },
  );
}

const TOKEN_ROUTE = fakeAzToken();
function fakeAzToken() {
  return (args: string[]): AzReply =>
    args.includes("get-access-token")
      ? ok({ accessToken: "ado-token" })
      : fail(`unexpected az call: ${args.join(" ")}`);
}

Deno.test("listVariableGroups pages through x-ms-continuationtoken and writes a listRun", async () => {
  const az = fakeAz(TOKEN_ROUTE);
  const f = fakeFetch((call) => {
    const u = new URL(call.url);
    const t = u.searchParams.get("continuationToken");
    if (!t) return vgPage([1, 2], "3");
    if (t === "3") return vgPage([3, 4], "5");
    return vgPage([5]);
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listVariableGroups", { groupName: "prod*" }, context);
    assertEquals(f.calls.length, 3);
    const first = new URL(f.calls[0].url);
    assertEquals(
      first.origin + first.pathname,
      "https://dev.azure.com/Contoso/Proj/_apis/distributedtask/variablegroups",
    );
    assertEquals(first.searchParams.get("groupName"), "prod*");
    assertEquals(first.searchParams.get("$top"), "100");
    assertEquals(first.searchParams.get("queryOrder"), "IdAscending");
    assertEquals(first.searchParams.get("api-version"), "7.1");
    assertEquals(
      new URL(f.calls[2].url).searchParams.get("continuationToken"),
      "5",
    );
    assertEquals(f.calls[0].headers.authorization, "Bearer ado-token");
    assertEquals(f.calls.every((c) => c.method === "GET"), true);
    const groups = writes.filter((w) => w.spec === "variableGroup");
    assertEquals(groups.map((w) => w.name), ["1", "2", "3", "4", "5"]);
    const runRec = writes.find((w) => w.spec === "listRun")!;
    assertEquals(runRec.data.count, 5);
    assertEquals(runRec.data.pages, 3);
    assertEquals(runRec.data.truncated, false);
    assertEquals(runRec.data.method, "listVariableGroups");
  } finally {
    f.restore();
    az.restore();
  }
});

Deno.test("listVariableGroups never stores a secret variable value", async () => {
  const az = fakeAz(TOKEN_ROUTE);
  const f = fakeFetch(() => vgPage([1, 2]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listVariableGroups", {}, context);
    const groups = writes.filter((w) => w.spec === "variableGroup");
    for (const w of groups) {
      const vars = w.data.variables as Record<string, { value: unknown }>;
      assertEquals(vars.pwd.value, "<redacted>");
      assertEquals(vars.plain.value, "visible");
    }
    assertEquals(JSON.stringify(writes).includes("should-not-store"), false);
  } finally {
    f.restore();
    az.restore();
  }
});

Deno.test("listVariableGroups marks truncated at the top limit and at the page cap", async () => {
  const az = fakeAz(TOKEN_ROUTE);
  let n = 0;
  const f = fakeFetch(() => {
    n++;
    return vgPage([n * 10, n * 10 + 1], String(n * 10 + 2));
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listVariableGroups", { top: 3 }, context);
    assertEquals(f.calls.length, 2, "stops once top is reached");
    assertEquals(writes.filter((w) => w.spec === "variableGroup").length, 3);
    assertEquals(
      writes.find((w) => w.spec === "listRun")!.data.truncated,
      true,
    );

    n = 0;
    const capped = fakeContext(G);
    await run(model, "listVariableGroups", {}, capped.context);
    assertEquals(f.calls.length, 2 + 50, "stops at the 50-page cap");
    const rec = capped.writes.find((w) => w.spec === "listRun")!;
    assertEquals(rec.data.truncated, true);
    assertEquals(rec.data.pages, 50);
    assert(
      capped.logs.some((l) =>
        l.level === "info" && l.message.startsWith("WARNING:")
      ),
    );
  } finally {
    f.restore();
    az.restore();
  }
});

Deno.test("listVariableGroups retries a GET on 429 and surfaces a hard failure", async () => {
  const az = fakeAz(TOKEN_ROUTE);
  let n = 0;
  const f = fakeFetch(() => {
    n++;
    if (n === 1) return new Response("slow down", { status: 429 });
    if (n === 2) return vgPage([7]);
    return new Response("forbidden", { status: 403 });
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listVariableGroups", {}, context);
    assertEquals(writes.filter((w) => w.spec === "variableGroup").length, 1);
    await assertRejects(
      () => run(model, "listVariableGroups", {}, fakeContext(G).context),
      Error,
      "HTTP 403",
    );
  } finally {
    f.restore();
    az.restore();
  }
});

Deno.test("getVariableGroup redacts a secret value returned by az", async () => {
  const az = fakeAz(() =>
    ok({
      id: 4,
      name: "prod-vars",
      variables: { k: { isSecret: true, value: "leaked" }, p: { value: "v" } },
    })
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "getVariableGroup", { id: 4 }, context);
    const vars = writes[0].data.variables as Record<string, { value: unknown }>;
    assertEquals(vars.k.value, "<redacted>");
    assertEquals(vars.p.value, "v");
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// Round 4: read-before-create, PR/build paging, Retry-After, non-JSON bodies,
// organization validation, and token hygiene.
// ---------------------------------------------------------------------------

const PROJECT_GONE =
  "ERROR: TF200016: The following project does not exist: New";
const REPO_GONE =
  "ERROR: TF401019: The Git repository with name or identifier R2 does not exist or you do not have permissions";

Deno.test("createProject creates with Basic, git, private when the project is absent", async () => {
  const az = fakeAz((args) =>
    args.includes("show")
      ? fail(PROJECT_GONE)
      : ok({ id: "p9", name: "New", state: "wellFormed", visibility: "public" })
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createProject", {
      name: "New",
      description: "d",
      process: "Agile",
      visibility: "public",
      dryRun: false,
    }, context);
    assertEquals(az.calls[0].slice(0, 5), [
      "devops",
      "project",
      "show",
      "--project",
      "New",
    ]);
    assertEquals(az.calls[1], [
      "devops",
      "project",
      "create",
      "--name",
      "New",
      "--process",
      "Agile",
      "--source-control",
      "git",
      "--visibility",
      "public",
      "--description",
      "d",
      "--org",
      ORG,
      ...OUT,
    ]);
    assertEquals(writes.map((w) => [w.spec, w.name]), [["project", "new"]]);
  } finally {
    az.restore();
  }
});

Deno.test("createProject converges on an existing project: no create, live or dry", async () => {
  const az = fakeAz(() =>
    ok({ id: "p1", name: "New", state: "wellFormed", visibility: "private" })
  );
  try {
    const live = fakeContext(G);
    await run(
      model,
      "createProject",
      { name: "New", dryRun: false },
      live.context,
    );
    assertEquals(az.calls.length, 1, "only the read");
    assertEquals(live.writes.map((w) => [w.spec, w.name]), [[
      "project",
      "new",
    ]]);
    const dry = fakeContext(G);
    await run(model, "createProject", { name: "New" }, dry.context);
    const plan = dry.writes[0];
    assertEquals(plan.spec, "plannedChange");
    assertEquals((plan.data.calls as unknown[]).length, 0);
    assertStringIncludes(String(plan.data.note), "already exists");
  } finally {
    az.restore();
  }
});

Deno.test("createProject fails closed when the read fails for another reason", async () => {
  const az = fakeAz(() => fail("ERROR: TF400813: not authorized"));
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "createProject", { name: "New", dryRun: false }, context),
      Error,
      "TF400813",
    );
    assertEquals(az.calls.length, 1, "no create after a failed read");
    assertEquals(writes.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("createRepo creates when absent, converges when present, fails closed otherwise", async () => {
  let mode: "absent" | "present" | "denied" = "absent";
  const az = fakeAz((args) => {
    if (args.includes("show")) {
      if (mode === "absent") return fail(REPO_GONE);
      if (mode === "denied") return fail("ERROR: TF200016: project gone");
      return ok({ id: "r2", name: "R2" });
    }
    return ok({ id: "r2", name: "R2" });
  });
  try {
    const a = fakeContext(G);
    await run(model, "createRepo", { name: "R2", dryRun: false }, a.context);
    assertEquals(az.calls[1], [
      "repos",
      "create",
      "--name",
      "R2",
      "--org",
      ORG,
      "--project",
      "Proj",
      ...OUT,
    ]);
    assertEquals(a.writes.map((w) => [w.spec, w.name]), [["repo", "proj--r2"]]);

    mode = "present";
    const n = az.calls.length;
    const b = fakeContext(G);
    await run(model, "createRepo", { name: "R2", dryRun: false }, b.context);
    assertEquals(az.calls.length, n + 1, "read only, no create");
    assertEquals(b.writes.map((w) => [w.spec, w.name]), [["repo", "proj--r2"]]);

    mode = "denied";
    const m = az.calls.length;
    await assertRejects(
      () =>
        run(
          model,
          "createRepo",
          { name: "R2", dryRun: false },
          fakeContext(G).context,
        ),
      Error,
      "TF200016",
    );
    assertEquals(
      az.calls.length,
      m + 1,
      "no create when the project is missing",
    );
  } finally {
    az.restore();
  }
});

Deno.test("listBuilds asks for one extra build and records truncated", async () => {
  const az = fakeAz((args) => {
    const top = Number(flag(args, "--top"));
    return ok(Array.from({ length: top }, (_, i) => ({ id: i + 1 })));
  });
  try {
    const { context, writes, logs } = fakeContext(G);
    await run(model, "listBuilds", { top: 3 }, context);
    assertEquals(flag(az.calls[0], "--top"), "4");
    assertEquals(writes.filter((w) => w.spec === "build").length, 3);
    const rec = writes.find((w) => w.spec === "listRun")!;
    assertEquals(rec.data.truncated, true);
    assertEquals(rec.data.count, 3);
    assert(logs.some((l) => l.message.startsWith("WARNING:")));
  } finally {
    az.restore();
  }
  const az2 = fakeAz(() => ok([{ id: 7 }, { id: 8 }]));
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listBuilds", {}, context);
    assertEquals(flag(az2.calls[0], "--top"), "21");
    assertEquals(
      writes.find((w) => w.spec === "listRun")!.data.truncated,
      false,
    );
    await assertRejects(() =>
      run(model, "listBuilds", { top: "3" }, fakeContext(G).context)
    );
  } finally {
    az2.restore();
  }
});

Deno.test("listPullRequests passes every filter and pages with --top/--skip", async () => {
  const az = fakeAz((args) => {
    const skip = Number(flag(args, "--skip"));
    const n = skip === 0 ? 100 : skip === 100 ? 100 : 30;
    return ok(
      Array.from({ length: n }, (_, i) => ({ pullRequestId: skip + i + 1 })),
    );
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "listPullRequests", {
      repository: "R",
      status: "active",
      sourceBranch: "feat",
      targetBranch: "main",
      creator: "a@example.com",
    }, context);
    assertEquals(az.calls.length, 3);
    assertEquals(az.calls[0], [
      "repos",
      "pr",
      "list",
      "--repository",
      "R",
      "--status",
      "active",
      "--source-branch",
      "feat",
      "--target-branch",
      "main",
      "--creator",
      "a@example.com",
      "--top",
      "100",
      "--skip",
      "0",
      "--org",
      ORG,
      "--project",
      "Proj",
      ...OUT,
    ]);
    assertEquals(flag(az.calls[2], "--skip"), "200");
    assertEquals(writes.filter((w) => w.spec === "pullRequest").length, 230);
    const rec = writes.find((w) => w.spec === "listRun")!;
    assertEquals(rec.data.truncated, false);
    assertEquals(rec.data.pages, 3);
    await assertRejects(() =>
      run(
        model,
        "listPullRequests",
        { status: "merged" },
        fakeContext(G).context,
      )
    );
  } finally {
    az.restore();
  }
});

Deno.test("listPullRequests stops at max and records truncated", async () => {
  const az = fakeAz((args) => {
    const skip = Number(flag(args, "--skip"));
    return ok(
      Array.from({ length: 100 }, (_, i) => ({ pullRequestId: skip + i + 1 })),
    );
  });
  try {
    const { context, writes, logs } = fakeContext(G);
    await run(model, "listPullRequests", { max: 150 }, context);
    assertEquals(az.calls.length, 2);
    assertEquals(writes.filter((w) => w.spec === "pullRequest").length, 150);
    assertEquals(
      writes.find((w) => w.spec === "listRun")!.data.truncated,
      true,
    );
    assert(logs.some((l) => l.message.startsWith("WARNING:")));
  } finally {
    az.restore();
  }
});

Deno.test("adoGetWithToken honours Retry-After and rejects a non-JSON 2xx body clearly", async () => {
  const { httpRetryPolicy } = await import("./_helpers.ts");
  const saved = { ...httpRetryPolicy };
  httpRetryPolicy.baseDelayMs = 1;
  httpRetryPolicy.maxDelayMs = 50;
  const az = fakeAz(() => ok({ accessToken: "ado-tk-0001" }));
  let n = 0;
  const started = Date.now();
  const f = fakeFetch(() => {
    n++;
    if (n === 1) {
      return new Response("slow", {
        status: 429,
        headers: { "retry-after": "1" },
      });
    }
    return new Response("<html>gateway</html>", { status: 200 });
  });
  try {
    const { context, writes } = fakeContext(G);
    const err = await assertRejects(
      () => run(model, "listVariableGroups", {}, context),
      Error,
      "non-JSON body",
    );
    assert(
      Date.now() - started >= 40,
      "waited Retry-After (capped at maxDelayMs)",
    );
    assertStringIncludes(String(err), "HTTP 200");
    assertEquals(String(err).includes("ado-tk-0001"), false);
    assertEquals(writes.length, 0);
  } finally {
    Object.assign(httpRetryPolicy, saved);
    f.restore();
    az.restore();
  }
});

Deno.test("the DevOps token never reaches errors or stored data", async () => {
  const TOKEN = "ado-tk-0000";
  const az = fakeAz((args) =>
    args.includes("get-access-token")
      ? ok({ accessToken: TOKEN })
      : fail("ERROR: 401")
  );
  const f = fakeFetch((call) => {
    assertEquals(call.headers.authorization, `Bearer ${TOKEN}`);
    return new Response(
      JSON.stringify({ value: [{ id: 1, name: "v", variables: {} }] }),
      { status: 200 },
    );
  });
  try {
    const ok1 = fakeContext(G);
    await run(model, "listVariableGroups", {}, ok1.context);
    assertEquals(JSON.stringify(ok1.writes).includes(TOKEN), false);
    assertEquals(JSON.stringify(ok1.logs).includes(TOKEN), false);
  } finally {
    f.restore();
  }
  const f2 = fakeFetch(() => new Response(`denied`, { status: 403 }));
  try {
    const err = await assertRejects(() =>
      run(model, "listVariableGroups", {}, fakeContext(G).context)
    );
    assertEquals(String(err).includes(TOKEN), false);
    // adoRest path: az rest acquires its own token; the error carries none.
    const err2 = await assertRejects(() =>
      run(model, "listGroupRules", {}, fakeContext(G).context)
    );
    assertEquals(String(err2).includes(TOKEN), false);
  } finally {
    f2.restore();
    az.restore();
  }
});

Deno.test("organization must be an https dev.azure.com or visualstudio.com URL", async () => {
  const { organizationUrlProblem } = await import("./devops.ts");
  assertEquals(
    organizationUrlProblem("https://dev.azure.com/Contoso"),
    undefined,
  );
  assertEquals(
    organizationUrlProblem("https://dev.azure.com/Contoso/"),
    undefined,
  );
  assertEquals(
    organizationUrlProblem("https://contoso.visualstudio.com"),
    undefined,
  );
  for (
    const bad of [
      "http://dev.azure.com/Contoso",
      "https://dev.azure.com",
      "https://dev.azure.com/Contoso/Proj",
      "https://evil.example.com/Contoso",
      "https://dev.azure.com.example.com/Contoso",
      "https://user:pw@dev.azure.com/Contoso",
      "not a url",
    ]
  ) {
    assert(organizationUrlProblem(bad), `${bad} must be rejected`);
  }
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext({
      organization: "https://evil.example.com/Contoso",
      project: "Proj",
    });
    await assertRejects(
      () => run(model, "listRepos", {}, context),
      Error,
      "refused before any call",
    );
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

// ---------------------------------------------------------------------------
// createPullRequests reviewers (az repos pr reviewer add)
// ---------------------------------------------------------------------------

function reviewerCalls(calls: string[][]): string[][] {
  return calls.filter((c) =>
    c.slice(0, 4).join(" ") === "repos pr reviewer add"
  );
}

/** The values passed after `--reviewers`, up to the next flag. */
function reviewerValues(args: string[]): string[] {
  const i = args.indexOf("--reviewers");
  const out: string[] = [];
  for (let j = i + 1; j < args.length && !args[j].startsWith("--"); j++) {
    out.push(args[j]);
  }
  return out;
}

let idSeq = 0;
/**
 * What `az repos pr reviewer add` returns: one resolved identity per name,
 * with the required flag of the call.
 */
function resolvedReply(args: string[]): AzReply {
  const required = flag(args, "--required") === "true";
  return ok(
    reviewerValues(args).map((name) => ({
      id: `00000000-0000-0000-0000-${String(++idSeq).padStart(12, "0")}`,
      uniqueName: name,
      isRequired: required,
    })),
  );
}

Deno.test("createPullRequests adds declared reviewers to a new PR with the exact argv", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "repos") return resolvedReply(args);
    const r = rest(args);
    if (r.method === "GET") return ok({ value: [] });
    return ok({ pullRequestId: 42 });
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createPullRequests", {
      repository: "My Repo",
      dryRun: false,
      pullRequests: [{
        sourceBranch: "feat/x",
        title: "T",
        requiredReviewers: ["alice@example.com", " Platform Team "],
        optionalReviewers: ["bob@example.com", "ALICE@example.com"],
      }],
    }, context);
    assertEquals(reviewerCalls(az.calls), [
      [
        "repos",
        "pr",
        "reviewer",
        "add",
        "--id",
        "42",
        "--reviewers",
        "alice@example.com",
        "Platform Team",
        "--required",
        "true",
        "--org",
        ORG,
        ...OUT,
      ],
      [
        "repos",
        "pr",
        "reviewer",
        "add",
        "--id",
        "42",
        "--reviewers",
        "bob@example.com",
        "--required",
        "false",
        "--org",
        ORG,
        ...OUT,
      ],
    ]);
    // Reviewers are added only after the PR exists and its options are set.
    assertEquals(
      az.calls.map((c) => c[0] === "rest" ? rest(c).method : c[0]),
      ["GET", "POST", "PATCH", "repos", "repos"],
    );
    // The POST body is unchanged: reviewers do not ride on the REST create.
    assertEquals(
      Object.keys(mutations(az.calls)[0].body as object).sort(),
      ["description", "isDraft", "sourceRefName", "targetRefName", "title"],
    );
    assertEquals(writes.map((w) => [w.spec, w.name]), [["pullRequest", "42"]]);
    assertEquals(writes[0].data.reviewersAdded, [
      { reviewer: "alice@example.com", required: true },
      { reviewer: "Platform Team", required: true },
      { reviewer: "bob@example.com", required: false },
    ]);
    assertEquals(writes[0].data.reviewersUnresolved, undefined);
  } finally {
    az.restore();
  }
});

Deno.test("createPullRequests re-run adds only the missing reviewers and never demotes", async () => {
  const existing = {
    pullRequestId: 7,
    completionOptions: { deleteSourceBranch: true, mergeStrategy: "squash" },
    reviewers: [
      // Already required; declared optional below: must stay required.
      {
        id: "00000000-0000-0000-0000-0000000000a1",
        uniqueName: "Alice@Example.com",
        displayName: "Alice Example",
        isRequired: true,
      },
      // Already optional; declared optional: nothing to do.
      {
        id: "00000000-0000-0000-0000-0000000000b2",
        uniqueName: "bob@example.com",
        displayName: "Bob Example",
      },
      // Optional team in this project, declared required: promoted.
      {
        id: "00000000-0000-0000-0000-0000000000c3",
        uniqueName: "vstfs:///Classification/TeamProject/0",
        displayName: "[Proj]\\Platform Team",
        isContainer: true,
        isRequired: false,
      },
    ],
  };
  const az = fakeAz((args) =>
    args[0] === "repos" ? resolvedReply(args) : ok({ value: [existing] })
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createPullRequests", {
      repository: "My Repo",
      dryRun: false,
      pullRequests: [{
        sourceBranch: "feat/x",
        title: "T",
        requiredReviewers: ["platform team", "carol@example.com"],
        optionalReviewers: [
          "alice@example.com",
          "bob@example.com",
          "dave@example.com",
        ],
      }],
    }, context);
    assertEquals(mutations(az.calls), []);
    const added = reviewerCalls(az.calls);
    assertEquals(added.length, 2);
    assertEquals(flag(added[0], "--id"), "7");
    assertEquals(reviewerValues(added[0]), [
      "platform team",
      "carol@example.com",
    ]);
    assertEquals(flag(added[0], "--required"), "true");
    assertEquals(reviewerValues(added[1]), ["dave@example.com"]);
    assertEquals(flag(added[1], "--required"), "false");
    // No call ever names alice (required on the PR) or bob (already there).
    for (const c of added) {
      assert(!reviewerValues(c).some((r) => /alice|bob/i.test(r)));
    }
    assertEquals(writes[0].data.reviewersAdded, [
      { reviewer: "platform team", required: true },
      { reviewer: "carol@example.com", required: true },
      { reviewer: "dave@example.com", required: false },
    ]);
    assertEquals(writes[0].data.reviewersNotPromoted, undefined);
  } finally {
    az.restore();
  }
});

Deno.test("createPullRequests re-run with every reviewer present makes no reviewer call", async () => {
  const az = fakeAz(() =>
    ok({
      value: [{
        pullRequestId: 7,
        completionOptions: {
          deleteSourceBranch: true,
          mergeStrategy: "squash",
        },
        reviewers: [{ uniqueName: "alice@example.com", isRequired: true }],
      }],
    })
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createPullRequests", {
      repository: "My Repo",
      dryRun: false,
      pullRequests: [{
        sourceBranch: "feat/x",
        title: "T",
        requiredReviewers: ["alice@example.com"],
      }],
    }, context);
    assertEquals(az.calls.length, 1);
    assertEquals(writes[0].data.reviewersAdded, []);
  } finally {
    az.restore();
  }
});

Deno.test("reviewerKeys matches by id and unique name, and a team only when qualified with this project", () => {
  const person = {
    id: "00000000-0000-0000-0000-0000000000A1",
    uniqueName: "alice@example.com",
    displayName: "Alice Example",
  };
  assertEquals(reviewerKeys(person, "Proj"), [
    "00000000-0000-0000-0000-0000000000a1",
    "alice@example.com",
  ]);
  const team = {
    id: "00000000-0000-0000-0000-0000000000c3",
    displayName: "[Proj]\\Platform Team",
    isContainer: true,
  };
  assertEquals(reviewerKeys(team, "proj"), [
    "00000000-0000-0000-0000-0000000000c3",
    "[proj]\\platform team",
    "platform team",
  ]);
  // Same team name in another project: only its id answers.
  assertEquals(reviewerKeys(team, "Other"), [
    "00000000-0000-0000-0000-0000000000c3",
  ]);
  // A bare display name is never a key.
  assertEquals(
    reviewerKeys({ displayName: "Platform Team", isContainer: true }, "Proj"),
    [],
  );
});

Deno.test("reviewersToAdd: GUID declarations match, other-project teams and bare display names do not", () => {
  const existing = [
    {
      id: "00000000-0000-0000-0000-0000000000a1",
      uniqueName: "alice@example.com",
      isRequired: true,
    },
    {
      id: "00000000-0000-0000-0000-0000000000c3",
      displayName: "[Other]\\Platform Team",
      isContainer: true,
      isRequired: true,
    },
    { id: "00000000-0000-0000-0000-0000000000d4", displayName: "Ops Team" },
  ];
  const toAdd = reviewersToAdd(existing, [
    { reviewer: "00000000-0000-0000-0000-0000000000A1", required: true },
    { reviewer: "Platform Team", required: true },
    { reviewer: "Ops Team", required: false },
  ], "Proj");
  assertEquals(toAdd.map((r) => r.reviewer), ["Platform Team", "Ops Team"]);
});

Deno.test("createPullRequests records an unconfirmed promotion as not promoted", async () => {
  const existing = {
    pullRequestId: 7,
    completionOptions: { deleteSourceBranch: true, mergeStrategy: "squash" },
    reviewers: [{
      id: "00000000-0000-0000-0000-0000000000a1",
      uniqueName: "alice@example.com",
      isRequired: false,
    }],
  };
  const az = fakeAz((args) =>
    args[0] === "repos"
      ? ok([{
        id: "00000000-0000-0000-0000-0000000000a1",
        uniqueName: "alice@example.com",
        isRequired: false,
      }])
      : ok({ value: [existing] })
  );
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createPullRequests", {
      repository: "My Repo",
      dryRun: false,
      pullRequests: [{
        sourceBranch: "feat/x",
        title: "T",
        requiredReviewers: ["alice@example.com"],
      }],
    }, context);
    assertEquals(flag(reviewerCalls(az.calls)[0], "--required"), "true");
    assertEquals(writes[0].data.reviewersAdded, [
      { reviewer: "alice@example.com", required: false },
    ]);
    assertEquals(writes[0].data.reviewersNotPromoted, ["alice@example.com"]);
  } finally {
    az.restore();
  }
});

Deno.test("createPullRequests fails for a reviewer az returns no identity for, after writing the record", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "repos") {
      return ok([
        {
          id: "00000000-0000-0000-0000-0000000000b2",
          uniqueName: "bob@example.com",
          isRequired: true,
        },
        { id: null, uniqueName: "nobody@example.com", isRequired: true },
      ]);
    }
    const r = rest(args);
    if (r.method === "GET") return ok({ value: [] });
    return ok({ pullRequestId: 42 });
  });
  try {
    const { context, writes } = fakeContext(G);
    await assertRejects(
      () =>
        run(model, "createPullRequests", {
          repository: "R",
          dryRun: false,
          pullRequests: [{
            sourceBranch: "a",
            title: "t",
            requiredReviewers: ["bob@example.com", "nobody@example.com"],
          }],
        }, context),
      Error,
      "pull request 42: az did not resolve these reviewers to an identity: nobody@example.com",
    );
    assertEquals(writes.map((w) => [w.spec, w.name]), [["pullRequest", "42"]]);
    assertEquals(writes[0].data.reviewersAdded, [
      { reviewer: "bob@example.com", required: true },
    ]);
    assertEquals(writes[0].data.reviewersUnresolved, [
      { reviewer: "nobody@example.com", required: true },
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("createPullRequests: required batch lands, optional batch fails; record kept, error names both", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "repos") {
      return flag(args, "--required") === "true"
        ? resolvedReply(args)
        : fail("ERROR: could not resolve identity");
    }
    const r = rest(args);
    if (r.method === "GET") return ok({ value: [] });
    return ok({ pullRequestId: 42 });
  });
  try {
    const { context, writes } = fakeContext(G);
    const err = await assertRejects(
      () =>
        run(model, "createPullRequests", {
          repository: "R",
          dryRun: false,
          pullRequests: [{
            sourceBranch: "a",
            title: "t",
            requiredReviewers: ["alice@example.com"],
            optionalReviewers: ["nobody@example.com", "bob@example.com"],
          }],
        }, context),
      Error,
    );
    const msg = (err as Error).message;
    assertStringIncludes(msg, "pull request 42");
    assertStringIncludes(
      msg,
      "adding the optional reviewers (nobody@example.com, bob@example.com) failed",
    );
    assertStringIncludes(msg, "already added: alice@example.com");
    assertStringIncludes(msg, "could not resolve identity");
    assertEquals(reviewerCalls(az.calls).length, 2);
    assertEquals(writes.map((w) => [w.spec, w.name]), [["pullRequest", "42"]]);
    assertEquals(writes[0].data.reviewersAdded, [
      { reviewer: "alice@example.com", required: true },
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("gate: createPullRequests dry run plans reviewer adds and sends no write", async () => {
  const az = fakeAz((args) => {
    if (args[0] === "repos") return resolvedReply(args);
    const r = rest(args);
    if (
      r.uri.includes("sourceRefName=" + encodeURIComponent("refs/heads/old"))
    ) {
      return ok({
        value: [{
          pullRequestId: 9,
          completionOptions: {
            deleteSourceBranch: true,
            mergeStrategy: "squash",
          },
          reviewers: [{ uniqueName: "alice@example.com", isRequired: false }],
        }],
      });
    }
    return ok({ value: [] });
  });
  try {
    const { context, writes } = fakeContext(G);
    await run(model, "createPullRequests", {
      repository: "My Repo",
      pullRequests: [
        {
          sourceBranch: "new",
          title: "N",
          optionalReviewers: ["bob@example.com"],
        },
        {
          sourceBranch: "old",
          title: "O",
          requiredReviewers: ["alice@example.com"],
        },
      ],
    }, context);
    // Only the two lookups ran: no az rest write and no reviewer add.
    assertEquals(mutations(az.calls), []);
    assertEquals(reviewerCalls(az.calls), []);
    assertEquals(az.calls.length, 2);
    const plan = writes.find((w) => w.spec === "plannedChange")!.data as {
      calls: Array<{ args: string[] }>;
    };
    const planned = plan.calls.map((c) => c.args).filter((a) =>
      a[0] === "repos"
    );
    assertEquals(planned.length, 2);
    assertEquals(flag(planned[0], "--id"), "{pullRequestId}");
    assertEquals(reviewerValues(planned[0]), ["bob@example.com"]);
    assertEquals(flag(planned[0], "--required"), "false");
    // The optional alice on PR 9 is planned for promotion to required.
    assertEquals(flag(planned[1], "--id"), "9");
    assertEquals(reviewerValues(planned[1]), ["alice@example.com"]);
    assertEquals(flag(planned[1], "--required"), "true");
    // The new PR writes no record on a dry run; the existing one does.
    const prRecords = writes.filter((w) => w.spec === "pullRequest");
    assertEquals(prRecords.map((w) => w.name), ["9"]);
    assertEquals(prRecords[0].data.reviewersAdded, []);
    assertEquals(prRecords[0].data.reviewersPlanned, [
      { reviewer: "alice@example.com", required: true },
    ]);
  } finally {
    az.restore();
  }
});

Deno.test("createPullRequests rejects empty, flag-shaped, @file-shaped and 'me' reviewers before any call", async () => {
  const az = fakeAz(() => ok({ value: [] }));
  try {
    const { context } = fakeContext(G);
    const cases: Array<[Record<string, unknown>, string | undefined]> = [
      [{ requiredReviewers: [""] }, "non-empty"],
      [{ optionalReviewers: ["   "] }, "non-empty"],
      [{ requiredReviewers: ["--debug"] }, "must not start with '-'"],
      [{ optionalReviewers: [42] }, undefined],
      [{ requiredReviewers: ["@reviewers.txt"] }, "file reference"],
      [{ optionalReviewers: ["@-"] }, "file reference"],
      [{ requiredReviewers: ["x=@secrets.txt"] }, "file reference"],
      [{ optionalReviewers: ["Me"] }, "'me' is not accepted"],
    ];
    for (const [bad, text] of cases) {
      const err = await assertRejects(() =>
        run(model, "createPullRequests", {
          repository: "R",
          dryRun: false,
          pullRequests: [{ sourceBranch: "a", title: "t", ...bad }],
        }, context)
      );
      if (text) assertStringIncludes(String(err), text);
    }
    assertEquals(az.calls.length, 0);
  } finally {
    az.restore();
  }
});

Deno.test("readReviewerReply: key matches claim entries first, position pairs only the rest", () => {
  // The reply comes back reordered: the team entry (no matching key for its
  // declared bare name in another project) sits where alice was asked.
  const reply = [
    {
      id: "00000000-0000-0000-0000-0000000000c3",
      displayName: "[Other]\\Platform Team",
      isRequired: true,
    },
    {
      id: "00000000-0000-0000-0000-0000000000a1",
      uniqueName: "alice@example.com",
      isRequired: true,
    },
  ];
  const read = readReviewerReply(reply, [
    { reviewer: "alice@example.com", required: true },
    { reviewer: "Platform Team", required: true },
  ], "Proj");
  // alice claims entry 1 by key; Platform Team may not take entry 1 by
  // position, and pairs with the unclaimed entry 0 only if it is at its own
  // position — it is not, so it is unresolved rather than mis-attributed.
  assertEquals(read.added, [{ reviewer: "alice@example.com", required: true }]);
  assertEquals(read.unresolved, [{
    reviewer: "Platform Team",
    required: true,
  }]);

  // Same reply in request order: position pairs the unmatched name.
  const inOrder = readReviewerReply([reply[1], reply[0]], [
    { reviewer: "alice@example.com", required: true },
    { reviewer: "Platform Team", required: true },
  ], "Proj");
  assertEquals(inOrder.added.map((r) => r.reviewer), [
    "alice@example.com",
    "Platform Team",
  ]);
  assertEquals(inOrder.unresolved, []);
});
