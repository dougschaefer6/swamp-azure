/**
 * Regression tests for devops query construction: getProject must send one
 * --project, and project or user names containing a single quote must be
 * escaped inside WIQL and OData string literals.
 */
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.13";
import { model } from "./devops.ts";
import { fakeAz, fakeContext, flag, ok, run } from "./_test_fakes_b.ts";

const ORG = "https://dev.azure.com/acme";

Deno.test("getProject sends only the requested --project even with a default project set", async () => {
  const az = fakeAz(() =>
    ok({
      id: "p1",
      name: "Alpha",
      state: "wellFormed",
      visibility: "private",
    })
  );
  try {
    const { context, writes } = fakeContext({
      organization: ORG,
      project: "DefaultProj",
    });
    await run(model, "getProject", { project: "Alpha" }, context);
    const argv = az.calls[0];
    assertEquals(argv.filter((a) => a === "--project").length, 1);
    assertEquals(flag(argv, "--project"), "Alpha");
    assertEquals(argv.includes("DefaultProj"), false);
    assertEquals(flag(argv, "--org"), ORG);
    assertEquals(writes[0].name, "alpha");
  } finally {
    az.restore();
  }
});

Deno.test("listWorkItems doubles a quote in the project name inside WIQL", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext({ organization: ORG });
    await run(model, "listWorkItems", { project: "Acme's Board" }, context);
    const wiql = flag(az.calls[0], "--wiql") ?? "";
    assertStringIncludes(wiql, "[System.TeamProject] = 'Acme''s Board'");
    assertEquals(wiql.includes("'Acme's"), false);
  } finally {
    az.restore();
  }
});

Deno.test("snapshotWorkItems escapes the project literal", async () => {
  const az = fakeAz(() => ok([]));
  try {
    const { context } = fakeContext({ organization: ORG });
    await run(model, "snapshotWorkItems", { project: "O'Neil" }, context);
    const wiql = flag(az.calls[0], "--wiql") ?? "";
    assertStringIncludes(wiql, "[System.TeamProject] = 'O''Neil'");
  } finally {
    az.restore();
  }
});

Deno.test("addProjectsToUserEntitlement escapes the user inside the OData $filter", async () => {
  const az = fakeAz(() => ok({ members: [] }));
  try {
    const { context } = fakeContext({ organization: ORG });
    await run(model, "addProjectsToUserEntitlement", {
      user: "bob.o'example@example.com",
      projects: ["Alpha"],
    }, context).catch(() => undefined);
    const uri = flag(az.calls[0], "--uri") ?? "";
    const filter = decodeURIComponent(
      uri.slice(uri.indexOf("$filter=") + 8, uri.indexOf("&api-version")),
    );
    assertEquals(filter, "name eq 'bob.o''example@example.com'");
  } finally {
    az.restore();
  }
});
