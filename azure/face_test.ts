import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { model } from "./face.ts";
import { AzureFaceGlobalArgsSchema } from "./_face_client.ts";
import {
  fakeContext,
  fakeFetch,
  type FetchCall,
  json,
  methodNames,
  run,
} from "./_test_fakes_a.ts";
import { assertGate } from "./_test_gates.ts";

const BASE = "https://face.example.com/face/v1.0";
const KEY = "test-key-not-a-secret";
const PG = "acme-pg";
const PERSON = "00000000-0000-0000-0000-000000000001";

function ctx() {
  return fakeContext(
    AzureFaceGlobalArgsSchema.parse({
      endpoint: "https://face.example.com/",
      key: KEY,
    }) as Record<string, unknown>,
  );
}

function query(c: FetchCall): Record<string, string> {
  return Object.fromEntries(new URL(c.url).searchParams.entries());
}

function path(c: FetchCall): string {
  const u = new URL(c.url);
  return `${u.origin}${u.pathname}`;
}

const azureError = (status: number, message = "Access denied") =>
  json({ error: { code: "Err", message } }, status);

Deno.test("face exposes the expected methods", () => {
  assertEquals(methodNames(model), [
    "addPerson",
    "addPersonFace",
    "createPersonGroup",
    "deletePersonGroup",
    "detect",
    "getPersonGroupTrainingStatus",
    "identify",
    "listPersonGroups",
    "listPersons",
    "trainPersonGroup",
  ]);
});

Deno.test("detect POSTs the image url with default query and key header", async () => {
  const f = fakeFetch(() => json([{ faceId: "f1" }, { faceId: "f2" }]));
  try {
    const { context, writes } = ctx();
    await run(model, "detect", {
      imageUrl: "https://img.example.com/a.jpg",
      returnFaceAttributes: "age,headPose",
    }, context);
    const c = f.calls[0];
    assertEquals(c.method, "POST");
    assertEquals(path(c), `${BASE}/detect`);
    assertEquals(query(c), {
      returnFaceId: "true",
      returnFaceLandmarks: "false",
      recognitionModel: "recognition_04",
      detectionModel: "detection_03",
      returnFaceAttributes: "age,headPose",
    });
    assertEquals(c.headers["ocp-apim-subscription-key"], KEY);
    assertEquals(c.headers["content-type"], "application/json");
    assertEquals(JSON.parse(c.body!), { url: "https://img.example.com/a.jpg" });
    assertEquals(writes[0].spec, "detectionResult");
    assertEquals(writes[0].name, "detect-https-img-example-com-a-jpg");
    assertEquals(writes[0].data.faceCount, 2);
  } finally {
    f.restore();
  }
});

Deno.test("detect omits empty returnFaceAttributes and surfaces HTTP errors", async () => {
  const f = fakeFetch((_c, i) =>
    i === 0 ? json({ not: "an array" }) : azureError(400, "Invalid image URL")
  );
  try {
    const { context, writes } = ctx();
    await run(
      model,
      "detect",
      { imageUrl: "https://img.example.com/b" },
      context,
    );
    assertEquals("returnFaceAttributes" in query(f.calls[0]), false);
    assertEquals(writes[0].data.faceCount, 0);
    await assertRejects(
      () => run(model, "detect", { imageUrl: "x" }, context),
      Error,
      "Face POST /detect -> HTTP 400: Invalid image URL",
    );
    await assertRejects(() => run(model, "detect", {}, context));
  } finally {
    f.restore();
  }
});

Deno.test("identify posts the body and resolves the top candidate userData", async () => {
  const f = fakeFetch((c) =>
    c.method === "POST"
      ? json([{
        faceId: "f1",
        candidates: [{ personId: PERSON, confidence: 0.91 }],
      }])
      : json({
        personId: PERSON,
        userData: "00000000-0000-0000-0000-0000000000aa",
      })
  );
  try {
    const { context, writes } = ctx();
    await run(
      model,
      "identify",
      { faceIds: ["f1"], personGroupId: PG },
      context,
    );
    assertEquals(path(f.calls[0]), `${BASE}/identify`);
    assertEquals(JSON.parse(f.calls[0].body!), {
      faceIds: ["f1"],
      personGroupId: PG,
      maxNumOfCandidatesReturned: 1,
      confidenceThreshold: 0.5,
    });
    assertEquals(f.calls[1].method, "GET");
    assertEquals(
      path(f.calls[1]),
      `${BASE}/persongroups/${PG}/persons/${PERSON}`,
    );
    assertEquals(writes[0].spec, "identifyResult");
    assertEquals(writes[0].name, `identify-${PG}`);
    assertEquals(writes[0].data.topPersonId, PERSON);
    assertEquals(writes[0].data.topConfidence, 0.91);
    assertEquals(writes[0].data.candidateCount, 1);
    assertEquals(
      writes[0].data.topUserData,
      "00000000-0000-0000-0000-0000000000aa",
    );
  } finally {
    f.restore();
  }
});

Deno.test("identify tolerates a failed person lookup and no candidates", async () => {
  const f = fakeFetch((c, i) => {
    if (c.method === "GET") return azureError(404, "Person not found");
    return i === 0
      ? json([{
        faceId: "f1",
        candidates: [{ personId: PERSON, confidence: 0.7 }],
      }])
      : json([{ faceId: "f1", candidates: [] }]);
  });
  try {
    const { context, writes, logs } = ctx();
    await run(
      model,
      "identify",
      { faceIds: ["f1"], personGroupId: PG },
      context,
    );
    assertEquals(writes[0].data.topUserData, "");
    assertStringIncludes(
      String(writes[0].data.userDataLookupError),
      "Person not found",
    );
    assertEquals(
      logs.some((l) => l.level === "info" && l.message.startsWith("WARNING:")),
      true,
    );
    await run(
      model,
      "identify",
      { faceIds: ["f1"], personGroupId: PG },
      context,
    );
    assertEquals(writes[1].data.topPersonId, "");
    assertEquals(writes[1].data.candidateCount, 0);
    assertEquals(f.calls.filter((c) => c.method === "GET").length, 1);
  } finally {
    f.restore();
  }
});

Deno.test("identify fails on HTTP 401 (Limited Access not granted)", async () => {
  const f = fakeFetch(() => azureError(401, "Unsupported feature"));
  try {
    const { context, writes } = ctx();
    await assertRejects(
      () =>
        run(model, "identify", { faceIds: ["f1"], personGroupId: PG }, context),
      Error,
      "HTTP 401: Unsupported feature",
    );
    assertEquals(writes.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("createPersonGroup PUTs the group and writes it", async () => {
  const f = fakeFetch(() => new Response(null, { status: 200 }));
  try {
    const { context, writes } = ctx();
    await run(
      model,
      "createPersonGroup",
      { personGroupId: PG, name: "Acme", dryRun: false },
      context,
    );
    assertEquals(f.calls[0].method, "PUT");
    assertEquals(path(f.calls[0]), `${BASE}/persongroups/${PG}`);
    assertEquals(JSON.parse(f.calls[0].body!), {
      name: "Acme",
      userData: "",
      recognitionModel: "recognition_04",
    });
    assertEquals(writes[0].spec, "personGroup");
    assertEquals(writes[0].name, PG);
  } finally {
    f.restore();
  }
});

Deno.test("createPersonGroup rejects a missing name before any request", async () => {
  const f = fakeFetch(() => json({}));
  try {
    const { context } = ctx();
    await assertRejects(() =>
      run(
        model,
        "createPersonGroup",
        { personGroupId: PG, dryRun: false },
        context,
      )
    );
    assertEquals(f.calls.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("createPersonGroup converges on 409 PersonGroupExists by reading the existing group", async () => {
  const f = fakeFetch((c) =>
    c.method === "PUT"
      ? json({ error: { code: "PersonGroupExists", message: "exists" } }, 409)
      : json({
        personGroupId: PG,
        name: "Existing Acme",
        userData: "u1",
        recognitionModel: "recognition_04",
      })
  );
  try {
    const { context, writes, logs } = ctx();
    await run(
      model,
      "createPersonGroup",
      { personGroupId: PG, name: "Acme", dryRun: false },
      context,
    );
    assertEquals(f.calls.map((c) => c.method), ["PUT", "GET"]);
    assertEquals(path(f.calls[1]), `${BASE}/persongroups/${PG}`);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].data.name, "Existing Acme");
    assertEquals(writes[0].data.userData, "u1");
    assertEquals(logs.some((l) => l.message.includes("already exists")), true);
  } finally {
    f.restore();
  }
});

Deno.test("createPersonGroup still fails on other errors", async () => {
  const f = fakeFetch(() => azureError(403, "Forbidden"));
  try {
    const { context, writes } = ctx();
    await assertRejects(
      () =>
        run(
          model,
          "createPersonGroup",
          { personGroupId: PG, name: "A", dryRun: false },
          context,
        ),
      Error,
      "HTTP 403: Forbidden",
    );
    assertEquals(writes.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("listPersonGroups clamps top, passes start, writes list", async () => {
  const f = fakeFetch(() => json([{ personGroupId: "a" }]));
  try {
    const { context, writes } = ctx();
    await run(model, "listPersonGroups", { top: 5000, start: "a" }, context);
    assertEquals(f.calls[0].method, "GET");
    assertEquals(path(f.calls[0]), `${BASE}/persongroups`);
    assertEquals(query(f.calls[0]), {
      top: "1000",
      returnRecognitionModel: "true",
      start: "a",
    });
    assertEquals(writes[0].spec, "personGroupList");
    assertEquals(writes[0].data.count, 1);
  } finally {
    f.restore();
  }
});

Deno.test("listPersonGroups fails on HTTP error with non-JSON body", async () => {
  const f = fakeFetch(() => new Response("gateway down", { status: 502 }));
  try {
    const { context } = ctx();
    await assertRejects(
      () => run(model, "listPersonGroups", {}, context),
      Error,
      "HTTP 502: gateway down",
    );
  } finally {
    f.restore();
  }
});

Deno.test("deletePersonGroup sends DELETE and writes nothing", async () => {
  const f = fakeFetch(() => new Response(null, { status: 200 }));
  try {
    const { context, writes } = ctx();
    const r = await run(
      model,
      "deletePersonGroup",
      { personGroupId: "a b", dryRun: false, confirm: true },
      context,
    );
    assertEquals(f.calls[0].method, "DELETE");
    assertEquals(f.calls[0].url, `${BASE}/persongroups/a%20b`);
    assertEquals(r.dataHandles, []);
    assertEquals(writes.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("deletePersonGroup treats 404 as already absent", async () => {
  const f = fakeFetch(() =>
    json({
      error: {
        code: "PersonGroupNotFound",
        message: "Person group is not found.",
      },
    }, 404)
  );
  try {
    const { context, writes, logs } = ctx();
    const r = await run(model, "deletePersonGroup", {
      personGroupId: PG,
      dryRun: false,
      confirm: true,
    }, context);
    assertEquals(f.calls.length, 1);
    assertEquals(r.dataHandles, []);
    assertEquals(writes.length, 0);
    assertEquals(logs.some((l) => l.message.includes("already absent")), true);
  } finally {
    f.restore();
  }
});

Deno.test("deletePersonGroup does not treat a 404 without PersonGroupNotFound as absent", async () => {
  const f = fakeFetch(() =>
    json({ error: { code: "ResourceNotFound", message: "No such path" } }, 404)
  );
  try {
    const { context, writes, logs } = ctx();
    await assertRejects(
      () =>
        run(model, "deletePersonGroup", {
          personGroupId: PG,
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "HTTP 404 (ResourceNotFound)",
    );
    assertEquals(writes.length, 0);
    assertEquals(logs.some((l) => l.message.includes("already absent")), false);
  } finally {
    f.restore();
  }
});

Deno.test("deletePersonGroup still fails on other errors", async () => {
  const f = fakeFetch(() => azureError(403, "Forbidden"));
  try {
    const { context } = ctx();
    await assertRejects(
      () =>
        run(model, "deletePersonGroup", {
          personGroupId: PG,
          dryRun: false,
          confirm: true,
        }, context),
      Error,
      "HTTP 403",
    );
  } finally {
    f.restore();
  }
});

Deno.test("listPersonGroups and listPersons flag a full page as truncated with nextStart", async () => {
  const f = fakeFetch((c) =>
    c.url.includes("/persons")
      ? json([{ personId: "p1" }, { personId: "p2" }])
      : json([{ personGroupId: "g1" }, { personGroupId: "g2" }])
  );
  try {
    const { context, writes, logs } = ctx();
    await run(model, "listPersonGroups", { top: 2 }, context);
    assertEquals(writes[0].data.truncated, true);
    assertEquals(writes[0].data.nextStart, "g2");
    await run(model, "listPersons", { personGroupId: PG, top: 2 }, context);
    assertEquals(writes[1].data.truncated, true);
    assertEquals(writes[1].data.nextStart, "p2");
    assertEquals(
      logs.filter((l) => l.message.startsWith("WARNING:")).length,
      2,
    );
    await run(model, "listPersons", { personGroupId: PG, top: 5 }, context);
    assertEquals(writes[2].data.truncated, false);
    assertEquals("nextStart" in writes[2].data, false);
  } finally {
    f.restore();
  }
});

Deno.test("addPerson POSTs name/userData and writes the person", async () => {
  const f = fakeFetch(() => json({ personId: PERSON }));
  try {
    const { context, writes } = ctx();
    await run(model, "addPerson", {
      personGroupId: PG,
      name: "Alice Example",
      userData: "00000000-0000-0000-0000-0000000000aa",
      dryRun: false,
    }, context);
    assertEquals(path(f.calls[0]), `${BASE}/persongroups/${PG}/persons`);
    assertEquals(JSON.parse(f.calls[0].body!), {
      name: "Alice Example",
      userData: "00000000-0000-0000-0000-0000000000aa",
    });
    assertEquals(writes[0].spec, "person");
    assertEquals(writes[0].name, `${PG}-${PERSON}`);
    assertEquals(writes[0].data.persistedFaceIds, []);
  } finally {
    f.restore();
  }
});

Deno.test("addPerson fails on missing userData and HTTP error", async () => {
  const f = fakeFetch(() => azureError(403, "Quota exceeded"));
  try {
    const { context } = ctx();
    await assertRejects(() =>
      run(
        model,
        "addPerson",
        { personGroupId: PG, name: "x", dryRun: false },
        context,
      )
    );
    assertEquals(f.calls.length, 0);
    await assertRejects(
      () =>
        run(model, "addPerson", {
          personGroupId: PG,
          name: "x",
          userData: "y",
          dryRun: false,
        }, context),
      Error,
      "Quota exceeded",
    );
  } finally {
    f.restore();
  }
});

Deno.test("addPersonFace POSTs with query options and writes the persisted face", async () => {
  const f = fakeFetch(() => json({ persistedFaceId: "PF1" }));
  try {
    const { context, writes } = ctx();
    await run(model, "addPersonFace", {
      personGroupId: PG,
      personId: PERSON,
      imageUrl: "https://img.example.com/a.jpg",
      userData: "front",
      targetFace: "1,2,3,4",
      dryRun: false,
    }, context);
    assertEquals(
      path(f.calls[0]),
      `${BASE}/persongroups/${PG}/persons/${PERSON}/persistedfaces`,
    );
    assertEquals(query(f.calls[0]), {
      detectionModel: "detection_03",
      userData: "front",
      targetFace: "1,2,3,4",
    });
    assertEquals(JSON.parse(f.calls[0].body!), {
      url: "https://img.example.com/a.jpg",
    });
    assertEquals(writes[0].spec, "addPersonFaceResult");
    assertEquals(writes[0].name, "PF1");
  } finally {
    f.restore();
  }
});

Deno.test("addPersonFace falls back to a slug name, and fails on HTTP error", async () => {
  const f = fakeFetch((_c, i) =>
    i === 0 ? json({}) : azureError(400, "NoFaceDetected")
  );
  try {
    const { context, writes } = ctx();
    await run(model, "addPersonFace", {
      personGroupId: PG,
      personId: PERSON,
      imageUrl: "https://img.example.com/a.jpg",
      dryRun: false,
    }, context);
    assertEquals(query(f.calls[0]), { detectionModel: "detection_03" });
    assertEquals(writes[0].name, "face-https-img-example-com-a-jpg");
    await assertRejects(
      () =>
        run(model, "addPersonFace", {
          personGroupId: PG,
          personId: PERSON,
          imageUrl: "x",
          dryRun: false,
        }, context),
      Error,
      "NoFaceDetected",
    );
  } finally {
    f.restore();
  }
});

Deno.test("listPersons clamps top and writes the list", async () => {
  const f = fakeFetch(() => json([{ personId: PERSON }]));
  try {
    const { context, writes } = ctx();
    await run(model, "listPersons", { personGroupId: PG, top: 0 }, context);
    assertEquals(path(f.calls[0]), `${BASE}/persongroups/${PG}/persons`);
    assertEquals(query(f.calls[0]), { top: "1" });
    assertEquals(writes[0].spec, "personList");
    assertEquals(writes[0].name, PG);
    assertEquals(writes[0].data.count, 1);
  } finally {
    f.restore();
  }
});

Deno.test("listPersons fails on HTTP error", async () => {
  const f = fakeFetch(() => azureError(404, "PersonGroupNotFound"));
  try {
    const { context } = ctx();
    await assertRejects(
      () => run(model, "listPersons", { personGroupId: PG }, context),
      Error,
      "GET /persongroups/acme-pg/persons -> HTTP 404",
    );
  } finally {
    f.restore();
  }
});

Deno.test("trainPersonGroup POSTs train and writes nothing", async () => {
  const f = fakeFetch(() => new Response(null, { status: 202 }));
  try {
    const { context, writes } = ctx();
    await run(
      model,
      "trainPersonGroup",
      { personGroupId: PG, dryRun: false },
      context,
    );
    assertEquals(f.calls[0].method, "POST");
    assertEquals(f.calls[0].url, `${BASE}/persongroups/${PG}/train`);
    assertEquals(f.calls[0].body, undefined);
    assertEquals(writes.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("trainPersonGroup fails on HTTP error", async () => {
  const f = fakeFetch(() => azureError(401, "Unsupported feature"));
  try {
    const { context } = ctx();
    await assertRejects(
      () =>
        run(
          model,
          "trainPersonGroup",
          { personGroupId: PG, dryRun: false },
          context,
        ),
      Error,
      "HTTP 401",
    );
  } finally {
    f.restore();
  }
});

Deno.test("getPersonGroupTrainingStatus writes the status", async () => {
  const f = fakeFetch(() =>
    json({ status: "succeeded", createdDateTime: "2026-01-01T00:00:00Z" })
  );
  try {
    const { context, writes } = ctx();
    await run(
      model,
      "getPersonGroupTrainingStatus",
      { personGroupId: PG },
      context,
    );
    assertEquals(f.calls[0].url, `${BASE}/persongroups/${PG}/training`);
    assertEquals(writes[0].spec, "trainingStatus");
    assertEquals(writes[0].data.status, "succeeded");
    assertEquals(writes[0].data.createdDateTime, "2026-01-01T00:00:00Z");
    assertEquals(writes[0].data.message, "");
  } finally {
    f.restore();
  }
});

Deno.test("getPersonGroupTrainingStatus fails on HTTP error", async () => {
  const f = fakeFetch(() => azureError(404, "PersonGroupNotTrained"));
  try {
    const { context } = ctx();
    await assertRejects(
      () =>
        run(
          model,
          "getPersonGroupTrainingStatus",
          { personGroupId: PG },
          context,
        ),
      Error,
      "PersonGroupNotTrained",
    );
  } finally {
    f.restore();
  }
});

// --- dry-run-by-default gate ---

const FACE_G = AzureFaceGlobalArgsSchema.parse({
  endpoint: "https://face.example.com/",
  key: KEY,
}) as Record<string, unknown>;

Deno.test("gate: createPersonGroup, addPerson, addPersonFace and trainPersonGroup plan by default", async () => {
  const pg = await assertGate({
    model,
    method: "createPersonGroup",
    args: { personGroupId: PG, name: "Acme" },
    globalArgs: FACE_G,
  });
  const call = (pg.calls as Array<
    { method: string; url: string; body: Record<string, unknown> }
  >)[0];
  assertEquals([call.method, call.url], ["PUT", `${BASE}/persongroups/${PG}`]);
  assertEquals(call.body.recognitionModel, "recognition_04");
  // The subscription key never reaches a plan.
  assertEquals(JSON.stringify(pg).includes(KEY), false);

  await assertGate({
    model,
    method: "addPerson",
    args: { personGroupId: PG, name: "Alice Example", userData: PERSON },
    fetch: () => json({ personId: PERSON }),
    globalArgs: FACE_G,
  });
  const face = await assertGate({
    model,
    method: "addPersonFace",
    args: {
      personGroupId: PG,
      personId: PERSON,
      imageUrl: "https://example.com/alice.jpg",
    },
    fetch: () => json({ persistedFaceId: "f1" }),
    globalArgs: FACE_G,
  });
  assertStringIncludes(
    (face.calls as Array<{ url: string }>)[0].url,
    "detectionModel=detection_03",
  );
  await assertGate({
    model,
    method: "trainPersonGroup",
    args: { personGroupId: PG },
    fetch: () => new Response(null, { status: 202 }),
    globalArgs: FACE_G,
  });
});

Deno.test("gate: deletePersonGroup needs dryRun false and confirm true", async () => {
  await assertGate({
    model,
    method: "deletePersonGroup",
    args: { personGroupId: PG },
    destructive: true,
    globalArgs: FACE_G,
  });
});

const SAS_URL =
  "https://acmeframes.blob.core.windows.net/frames/a.jpg?sv=2024-01-01&sp=r&sig=SECRETSIGNATURE0000";

Deno.test("detect sends the full SAS URL but never logs, stores or names it", async () => {
  const f = fakeFetch(() => json([{ faceId: "f1" }]));
  try {
    const { context, writes, logs } = ctx();
    await run(model, "detect", { imageUrl: SAS_URL }, context);
    // The live request needs the SAS to fetch the frame.
    assertEquals(JSON.parse(f.calls[0].body!), { url: SAS_URL });
    const stored = JSON.stringify(writes);
    assertEquals(stored.includes("SECRETSIGNATURE"), false);
    assertEquals(stored.includes("sig="), false);
    assertEquals(
      writes[0].data.imageUrl,
      "https://acmeframes.blob.core.windows.net/frames/a.jpg",
    );
    assertEquals(
      writes[0].name,
      "detect-https-acmeframes-blob-core-windows-net-frames-a-",
    );
    assertEquals(JSON.stringify(logs).includes("SECRETSIGNATURE"), false);
  } finally {
    f.restore();
  }
});

Deno.test("addPersonFace dry run plans without the SAS query string", async () => {
  const f = fakeFetch(() => json({}));
  try {
    const { context, writes } = ctx();
    await run(model, "addPersonFace", {
      personGroupId: PG,
      personId: PERSON,
      imageUrl: SAS_URL,
    }, context);
    assertEquals(f.calls.length, 0);
    assertEquals(writes[0].spec, "plannedChange");
    assertEquals(JSON.stringify(writes).includes("SECRETSIGNATURE"), false);
  } finally {
    f.restore();
  }
});

Deno.test("face errors never echo a SAS signature", async () => {
  const f = fakeFetch(() =>
    json({ error: { code: "InvalidURL", message: `Bad URL ${SAS_URL}` } }, 400)
  );
  try {
    const { context } = ctx();
    const err = await assertRejects(
      () => run(model, "detect", { imageUrl: SAS_URL }, context),
      Error,
    );
    assertEquals(String(err).includes("SECRETSIGNATURE"), false);
    assertStringIncludes(String(err), "sig=<redacted>");
  } finally {
    f.restore();
  }
});
