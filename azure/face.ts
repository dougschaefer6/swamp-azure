import { z } from "npm:zod@4.3.6";
import {
  type AzureFaceGlobalArgs,
  AzureFaceGlobalArgsSchema,
  type DataHandle,
  faceRequest,
  faceUrl,
  type MethodContext,
  slugify,
} from "./_face_client.ts";
import {
  azOpts,
  ConfirmArg,
  DryRunArg,
  httpCall,
  logWarning,
  plannedChangeResource,
  requireConfirm,
  stripQuery,
  writePlannedChange,
} from "./_helpers.ts";

/**
 * Dry-run record for a Face REST write: the method, URL (no key — the key is
 * only ever a request header) and JSON body the live call would send.
 */
function planFace(
  context: MethodContext,
  plan: {
    method: string;
    target: string;
    destructive?: boolean;
    http: string;
    path: string;
    query?: Record<string, string>;
    json?: unknown;
  },
  g: AzureFaceGlobalArgs = context.globalArgs,
): Promise<{ dataHandles: DataHandle[] }> {
  return writePlannedChange(
    context as unknown as Parameters<typeof writePlannedChange>[0],
    {
      method: plan.method,
      target: plan.target,
      destructive: plan.destructive,
      calls: [
        httpCall(plan.http, faceUrl(g, plan.path, plan.query), plan.json),
      ],
    },
  ) as unknown as Promise<{ dataHandles: DataHandle[] }>;
}

const DetectArgs = z.object({
  imageUrl: z.string().describe(
    "Publicly accessible URL of the image frame to analyze",
  ),
  returnFaceId: z.boolean().default(true).describe(
    "Whether to return a faceId (required for identify)",
  ),
  returnFaceLandmarks: z.boolean().default(false).describe(
    "Whether to return face landmark points",
  ),
  returnFaceAttributes: z.string().default("").describe(
    "Comma-separated face attribute names to return, e.g. `age,gender,headPose`. Leave empty to minimize quota usage.",
  ),
  recognitionModel: z.string().default("recognition_04").describe(
    "Recognition model to use. recognition_04 is the most accurate as of 2024.",
  ),
  detectionModel: z.string().default("detection_03").describe(
    "Detection model to use. detection_03 is recommended for still images.",
  ),
});

const IdentifyArgs = z.object({
  faceIds: z.array(z.string()).describe(
    "One or more faceIds returned by `detect` (max 10, TTL 24h)",
  ),
  personGroupId: z.string().describe(
    "Id of the PersonGroup to search against. Each Person's userData must hold the Entra objectId.",
  ),
  maxNumOfCandidatesReturned: z.number().int().default(1).describe(
    "Max candidates per face (1-5). Default 1 returns only the best match.",
  ),
  confidenceThreshold: z.number().default(0.5).describe(
    "Minimum confidence score to include a candidate (0.0-1.0). Default 0.5.",
  ),
});

const CreatePersonGroupArgs = z.object({
  personGroupId: z.string().describe(
    "Unique id for the group (lowercase, alphanumeric, hyphens, underscores; max 64 chars)",
  ),
  name: z.string().describe(
    "Human-readable display name for the group (max 128 chars)",
  ),
  userData: z.string().default("").describe(
    "Optional metadata string (max 16KB). Useful for tagging the deployment site or environment.",
  ),
  recognitionModel: z.string().default("recognition_04").describe(
    "Recognition model for faces enrolled in this group. Must match the model used during detect.",
  ),
  dryRun: DryRunArg,
});

const ListPersonGroupsArgs = z.object({
  start: z.string().default("").describe(
    "List groups with id > start (for pagination)",
  ),
  top: z.number().int().default(1000).describe(
    "Max groups to return (1-1000)",
  ),
  returnRecognitionModel: z.boolean().default(true).describe(
    "Include the recognitionModel field in each group",
  ),
});

const DeletePersonGroupArgs = z.object({
  personGroupId: z.string().describe("Id of the PersonGroup to delete"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const AddPersonArgs = z.object({
  personGroupId: z.string().describe("Id of the PersonGroup to add to"),
  name: z.string().describe(
    "Display name for the person (e.g. the employee's full name)",
  ),
  userData: z.string().describe(
    "Entra objectId of the employee — this is what `identify` returns as the identity assertion. Max 16KB.",
  ),
  dryRun: DryRunArg,
});

const AddPersonFaceArgs = z.object({
  personGroupId: z.string().describe("Id of the PersonGroup"),
  personId: z.string().describe(
    "Id of the Person (returned by `addPerson`)",
  ),
  imageUrl: z.string().describe(
    "Publicly accessible URL of the enrollment image (face clearly visible)",
  ),
  userData: z.string().default("").describe(
    "Optional metadata for this specific face image",
  ),
  targetFace: z.string().default("").describe(
    "Optional bounding box to target a specific face in the image: left,top,width,height (pixels)",
  ),
  detectionModel: z.string().default("detection_03").describe(
    "Detection model to use when adding the face",
  ),
  dryRun: DryRunArg,
});

const ListPersonsArgs = z.object({
  personGroupId: z.string().describe("Id of the PersonGroup"),
  start: z.string().default("").describe(
    "List persons with id > start (for pagination)",
  ),
  top: z.number().int().default(1000).describe(
    "Max persons to return (1-1000)",
  ),
});

const TrainPersonGroupArgs = z.object({
  personGroupId: z.string().describe(
    "Id of the PersonGroup to train",
  ),
  dryRun: DryRunArg,
});

const GetPersonGroupTrainingStatusArgs = z.object({
  personGroupId: z.string().describe(
    "Id of the PersonGroup to check",
  ),
});

/**
 * `@dougschaefer/azure-face` model type — wraps the Azure AI Vision Face REST
 * API (https://learn.microsoft.com/en-us/rest/api/face/) for identity-aware
 * room workflows. Part of the multi-type `@dougschaefer/azure` extension.
 *
 * Unlike the other types in this extension (which shell out to the `az` CLI
 * against an `az login` session), the Face API is a data-plane REST service
 * authenticated by a per-resource subscription key, so this type keeps its own
 * fetch-based client (`_face_client.ts`) and its own globalArguments schema.
 *
 * The recognition pipeline:
 *   camera frame → `detect` (returns faceIds) → `identify` (1:N match against
 *   a PersonGroup) → candidate Person whose `userData` field holds the Entra
 *   objectId → a downstream room-presence workflow loads the AV scene.
 *
 * Credentials resolve from vault — create a vault named `azure-face` with two
 * keys before running any method. Extensions have no vault API in model
 * context; the values arrive via globalArguments:
 *   endpoint: ${{ vault.get('azure-face', 'endpoint') }}
 *   key:      ${{ vault.get('azure-face', 'key') }}
 *
 * **GATE — Microsoft Limited Access**: the `identify` method (1:N face
 * recognition) and `addPersonFace` / `trainPersonGroup` are gated behind
 * Microsoft's Limited Access program for the Face API. The scaffold is
 * complete and methods are correctly wired; live calls will fail with HTTP 401
 * until Limited Access is approved and the Azure resource is provisioned.
 * `detect` works today at all subscription tiers without Limited Access.
 * File at: https://aka.ms/facerecognition
 */
export const model = {
  type: "@dougschaefer/azure-face",
  version: "2026.12.17.1",
  globalArguments: AzureFaceGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. Image URLs are now logged, stored and planned without their query string (a SAS token never persists), so detect's detectionResult is named detect-<slug of the URL without its query>. globalArguments unchanged, so stored attributes carry over as-is." +
        " createPersonGroup now converges on an existing group (409 PersonGroupExists returns the existing group unchanged) and deletePersonGroup treats a 404 with error code PersonGroupNotFound as already absent (any other 404 is an error). listPersonGroups and listPersons write truncated and nextStart when a full page comes back. The detectLiveness stub (it always threw) is removed.",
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
    detectionResult: {
      description:
        "Detected faces from a single image: faceIds, bounding rectangles, and optional attributes",
      schema: z.object({
        imageUrl: z.string().describe("Image URL without its query string"),
        faceCount: z.number(),
        faces: z.array(z.unknown()),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "1h",
      garbageCollection: 20,
    },
    personGroup: {
      description:
        "A Face API PersonGroup: id, name, userData, and training status",
      schema: z.object({
        personGroupId: z.string(),
        name: z.string(),
        userData: z.string(),
        recognitionModel: z.string(),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    personGroupList: {
      description: "List of all PersonGroups under this Face resource",
      schema: z.object({
        groups: z.array(z.unknown()),
        count: z.number(),
        truncated: z.boolean().describe(
          "True when a full page came back, so more may exist; continue with start=nextStart",
        ),
        nextStart: z.string().optional().describe(
          "Last id on this page; pass as start to fetch the next page",
        ),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "1d",
      garbageCollection: 5,
    },
    person: {
      description:
        "A Person in a PersonGroup: personId, name, and userData (holds the Entra objectId)",
      schema: z.object({
        personGroupId: z.string(),
        personId: z.string(),
        name: z.string(),
        userData: z.string(),
        persistedFaceIds: z.array(z.string()),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    personList: {
      description: "List of Persons in a PersonGroup",
      schema: z.object({
        personGroupId: z.string(),
        persons: z.array(z.unknown()),
        count: z.number(),
        truncated: z.boolean().describe(
          "True when a full page came back, so more may exist; continue with start=nextStart",
        ),
        nextStart: z.string().optional().describe(
          "Last id on this page; pass as start to fetch the next page",
        ),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "1d",
      garbageCollection: 5,
    },
    trainingStatus: {
      description:
        "Training status for a PersonGroup: running, succeeded, or failed",
      schema: z.object({
        personGroupId: z.string(),
        status: z.string(),
        createdDateTime: z.string(),
        lastActionDateTime: z.string(),
        lastSuccessfulTrainingDateTime: z.string(),
        message: z.string(),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "5m",
      garbageCollection: 10,
    },
    identifyResult: {
      description:
        "1:N identification result: for each faceId, an ordered list of candidate Persons with confidence scores. The top candidate's userData holds the Entra objectId for a downstream room-presence workflow.",
      schema: z.object({
        personGroupId: z.string(),
        results: z.array(z.unknown()),
        candidateCount: z.number(),
        topPersonId: z.string(),
        topUserData: z.string(),
        topConfidence: z.number(),
        userDataLookupError: z.string().optional().describe(
          "Set when the top candidate's userData lookup failed (topUserData is then empty)",
        ),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "1h",
      garbageCollection: 20,
    },
    addPersonFaceResult: {
      description:
        "Confirmation that a face image was added to a Person in a PersonGroup",
      schema: z.object({
        personGroupId: z.string(),
        personId: z.string(),
        persistedFaceId: z.string(),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "30d",
      garbageCollection: 50,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    detect: {
      description:
        "POST /face/v1.0/detect — detect faces in an image supplied as a URL. Returns one faceId per detected face. faceIds are ephemeral (24h TTL) and are passed directly to `identify`. " +
        "Set returnFaceAttributes to a comma-separated list (e.g. `age,gender,headPose`) to include optional attributes; leave empty to save quota. " +
        "GATE: this method works at all Face API subscription tiers; no Limited Access required for detection alone.",
      arguments: DetectArgs,
      execute: async (
        args: {
          imageUrl: string;
          returnFaceId: boolean;
          returnFaceLandmarks: boolean;
          returnFaceAttributes: string;
          recognitionModel: string;
          detectionModel: string;
        },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        // The image URL may carry a SAS token (?sig=...): only the URL without
        // its query string is ever logged, stored or used as a name. The full
        // URL goes only into the request body.
        const imageRef = stripQuery(args.imageUrl);
        context.logger.info("Face detect: {url}", { url: imageRef });
        const query: Record<string, string> = {
          returnFaceId: String(args.returnFaceId),
          returnFaceLandmarks: String(args.returnFaceLandmarks),
          recognitionModel: args.recognitionModel,
          detectionModel: args.detectionModel,
        };
        if (args.returnFaceAttributes) {
          query.returnFaceAttributes = args.returnFaceAttributes;
        }
        const { data } = await faceRequest(
          context.globalArgs,
          "POST",
          "/detect",
          {
            query,
            json: { url: args.imageUrl },
            signal: context.signal,
          },
        );
        const faces = Array.isArray(data) ? data : [];
        const handle = await context.writeResource(
          "detectionResult",
          `detect-${slugify(imageRef)}`,
          {
            imageUrl: imageRef,
            faceCount: faces.length,
            faces,
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info("Detected {n} face(s)", { n: faces.length });
        return { dataHandles: [handle] };
      },
    },

    identify: {
      description:
        "POST /face/v1.0/identify — 1:N identification: given one or more faceIds (from `detect`) and a personGroupId, return ordered candidate Persons with confidence scores. " +
        "The top candidate's `userData` field holds the Entra objectId consumed by a downstream room-presence workflow. " +
        "GATE: requires Microsoft Limited Access approval. Live calls will fail with HTTP 401 until approved. See: https://aka.ms/facerecognition",
      arguments: IdentifyArgs,
      execute: async (
        args: {
          faceIds: string[];
          personGroupId: string;
          maxNumOfCandidatesReturned: number;
          confidenceThreshold: number;
        },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        context.logger.info(
          "Face identify: {n} faceId(s) against personGroup {pg}",
          { n: args.faceIds.length, pg: args.personGroupId },
        );
        const { data } = await faceRequest(
          context.globalArgs,
          "POST",
          "/identify",
          {
            json: {
              faceIds: args.faceIds,
              personGroupId: args.personGroupId,
              maxNumOfCandidatesReturned: args.maxNumOfCandidatesReturned,
              confidenceThreshold: args.confidenceThreshold,
            },
            signal: context.signal,
          },
        );
        const results = Array.isArray(data) ? data : [];
        // Extract the top candidate from the first result for quick CEL access
        const firstResult = (results[0] ?? {}) as Record<string, unknown>;
        const candidates = Array.isArray(firstResult.candidates)
          ? firstResult.candidates
          : [];
        const top = (candidates[0] ?? {}) as Record<string, unknown>;
        const topPersonId = String(top.personId ?? "");
        const topConfidence = Number(top.confidence ?? 0);
        // Resolve the top candidate's userData (the Entra objectId) by
        // reading the Person record — Azure's identify response returns only the
        // personId, not userData. Best-effort: a lookup failure leaves topUserData
        // empty and never breaks identification. This is the value a room-presence workflow
        // consumes, so resolving it here saves the caller a separate lookup.
        let topUserData = "";
        let userDataLookupError: string | undefined;
        if (topPersonId) {
          try {
            const { data: person } = await faceRequest(
              context.globalArgs,
              "GET",
              `/persongroups/${
                encodeURIComponent(args.personGroupId)
              }/persons/${encodeURIComponent(topPersonId)}`,
              azOpts(context),
            );
            topUserData = String(
              (person as Record<string, unknown>)?.userData ?? "",
            );
          } catch (err) {
            userDataLookupError = String(err);
            logWarning(
              context.logger,
              "identify: could not resolve userData for person {pid}: {err}",
              { pid: topPersonId, err: userDataLookupError },
            );
          }
        }
        const handle = await context.writeResource(
          "identifyResult",
          `identify-${args.personGroupId}`,
          {
            personGroupId: args.personGroupId,
            results,
            candidateCount: candidates.length,
            topPersonId,
            topUserData,
            topConfidence,
            ...(userDataLookupError === undefined
              ? {}
              : { userDataLookupError }),
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info(
          "Top candidate: {pid} (confidence {conf})",
          { pid: topPersonId || "none", conf: topConfidence },
        );
        return { dataHandles: [handle] };
      },
    },

    createPersonGroup: {
      description:
        "PUT /face/v1.0/persongroups/{personGroupId} — create a new PersonGroup. " +
        "For room presence: create one group per deployment (e.g. `presence-building-a`). Each Person's `userData` field stores the Entra objectId. " +
        "Use recognitionModel `recognition_04` (most accurate). " +
        "GATE: requires Limited Access for training/identify; creation itself may succeed on standard tier. " +
        "dryRun defaults true (plan only).",
      arguments: CreatePersonGroupArgs,
      execute: async (
        args: {
          personGroupId: string;
          name: string;
          userData: string;
          recognitionModel: string;
          dryRun: boolean;
        },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        if (args.dryRun) {
          return await planFace(context, {
            method: "createPersonGroup",
            target: args.personGroupId,
            http: "PUT",
            path: `/persongroups/${encodeURIComponent(args.personGroupId)}`,
            json: {
              name: args.name,
              userData: args.userData,
              recognitionModel: args.recognitionModel,
            },
          });
        }
        context.logger.info(
          "Creating PersonGroup {id} (model: {model})",
          { id: args.personGroupId, model: args.recognitionModel },
        );
        const groupPath = `/persongroups/${
          encodeURIComponent(args.personGroupId)
        }`;
        const created = await faceRequest(
          context.globalArgs,
          "PUT",
          groupPath,
          {
            json: {
              name: args.name,
              userData: args.userData,
              recognitionModel: args.recognitionModel,
            },
            signal: context.signal,
            allowStatus: [409],
          },
        );
        if (created.status === 409) {
          // PersonGroupExists: converge on the existing group (read it back)
          // instead of failing a re-run. The existing group is not modified.
          const { data } = await faceRequest(
            context.globalArgs,
            "GET",
            groupPath,
            {
              query: { returnRecognitionModel: "true" },
              signal: context.signal,
            },
          );
          const d = (data ?? {}) as Record<string, unknown>;
          const handle = await context.writeResource(
            "personGroup",
            args.personGroupId,
            {
              personGroupId: args.personGroupId,
              name: String(d.name ?? args.name),
              userData: String(d.userData ?? ""),
              recognitionModel: String(
                d.recognitionModel ?? args.recognitionModel,
              ),
              capturedAt: new Date().toISOString(),
            },
          );
          context.logger.info(
            "PersonGroup {id} already exists; returning the existing group unchanged",
            { id: args.personGroupId },
          );
          return { dataHandles: [handle] };
        }
        const handle = await context.writeResource(
          "personGroup",
          args.personGroupId,
          {
            personGroupId: args.personGroupId,
            name: args.name,
            userData: args.userData,
            recognitionModel: args.recognitionModel,
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info("PersonGroup {id} created", {
          id: args.personGroupId,
        });
        return { dataHandles: [handle] };
      },
    },

    listPersonGroups: {
      description:
        "GET /face/v1.0/persongroups — list PersonGroups under this Face resource, with optional pagination. Returns a snapshot of groups available for identify.",
      arguments: ListPersonGroupsArgs,
      execute: async (
        args: {
          start: string;
          top: number;
          returnRecognitionModel: boolean;
        },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        const query: Record<string, string> = {
          top: String(Math.max(1, Math.min(1000, args.top))),
          returnRecognitionModel: String(args.returnRecognitionModel),
        };
        if (args.start) query.start = args.start;
        const { data } = await faceRequest(
          context.globalArgs,
          "GET",
          "/persongroups",
          { query, ...azOpts(context) },
        );
        const groups = Array.isArray(data) ? data : [];
        // A full page means there may be more: page on with start=nextStart.
        const top = Number(query.top);
        const truncated = groups.length >= top;
        const last = groups[groups.length - 1] as
          | Record<string, unknown>
          | undefined;
        const nextStart = truncated && last?.personGroupId
          ? String(last.personGroupId)
          : undefined;
        const handle = await context.writeResource(
          "personGroupList",
          "list",
          {
            groups,
            count: groups.length,
            truncated,
            ...(nextStart ? { nextStart } : {}),
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info("Found {n} PersonGroup(s)", { n: groups.length });
        if (truncated) {
          logWarning(
            context.logger,
            "PersonGroup list returned a full page of {n}; it may be TRUNCATED. Continue with start={next}",
            { n: groups.length, next: nextStart ?? "" },
          );
        }
        return { dataHandles: [handle] };
      },
    },

    deletePersonGroup: {
      description:
        "DELETE /face/v1.0/persongroups/{personGroupId} — delete a PersonGroup and all its Persons and faces. " +
        "DESTRUCTIVE: irreversible. Run `listPersonGroups` first to verify the id. " +
        "dryRun defaults true; a live delete also needs confirm: true.",
      arguments: DeletePersonGroupArgs,
      execute: async (
        args: { personGroupId: string; dryRun: boolean; confirm: boolean },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        requireConfirm(args, "face.deletePersonGroup");
        if (args.dryRun) {
          return await planFace(context, {
            method: "deletePersonGroup",
            target: args.personGroupId,
            destructive: true,
            http: "DELETE",
            path: `/persongroups/${encodeURIComponent(args.personGroupId)}`,
          });
        }
        logWarning(
          context.logger,
          "Deleting PersonGroup {id} — all enrolled persons and faces will be removed",
          { id: args.personGroupId },
        );
        const res = await faceRequest(
          context.globalArgs,
          "DELETE",
          `/persongroups/${encodeURIComponent(args.personGroupId)}`,
          { ...azOpts(context), allowStatus: [404] },
        );
        if (res.status === 404) {
          // Only Face's own "this group does not exist" counts as already
          // absent. Any other 404 (a wrong endpoint path, a missing Face
          // resource) is an error, not a successful delete.
          const code = (res.data as { error?: { code?: unknown } } | null)
            ?.error?.code;
          if (code !== "PersonGroupNotFound") {
            throw new Error(
              `Face DELETE /persongroups/${args.personGroupId} -> HTTP 404 (${
                typeof code === "string" ? code : "no Face error code"
              }); not treated as already absent`,
            );
          }
          context.logger.info(
            "PersonGroup {id} already absent; nothing to delete",
            { id: args.personGroupId },
          );
          return { dataHandles: [] };
        }
        context.logger.info("PersonGroup {id} deleted", {
          id: args.personGroupId,
        });
        return { dataHandles: [] };
      },
    },

    addPerson: {
      description:
        "POST /face/v1.0/persongroups/{personGroupId}/persons — add a named Person to a PersonGroup. " +
        "For room presence: set `userData` to the Entra objectId of the employee. This is the value `identify` returns and a room-presence workflow consumes. " +
        "Returns a personId which is then passed to `addPersonFace`. dryRun defaults true (plan only).",
      arguments: AddPersonArgs,
      execute: async (
        args: {
          personGroupId: string;
          name: string;
          userData: string;
          dryRun: boolean;
        },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        if (args.dryRun) {
          return await planFace(context, {
            method: "addPerson",
            target: `${args.personGroupId}-${args.name}`,
            http: "POST",
            path: `/persongroups/${
              encodeURIComponent(args.personGroupId)
            }/persons`,
            json: { name: args.name, userData: args.userData },
          });
        }
        context.logger.info(
          "Adding person {name} to PersonGroup {pg}",
          { name: args.name, pg: args.personGroupId },
        );
        const { data } = await faceRequest(
          context.globalArgs,
          "POST",
          `/persongroups/${encodeURIComponent(args.personGroupId)}/persons`,
          {
            json: { name: args.name, userData: args.userData },
            signal: context.signal,
          },
        );
        const d = (data ?? {}) as Record<string, unknown>;
        const personId = String(d.personId ?? "");
        const handle = await context.writeResource(
          "person",
          `${args.personGroupId}-${personId}`,
          {
            personGroupId: args.personGroupId,
            personId,
            name: args.name,
            userData: args.userData,
            persistedFaceIds: [],
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info("Person {name} created: personId={pid}", {
          name: args.name,
          pid: personId,
        });
        return { dataHandles: [handle] };
      },
    },

    addPersonFace: {
      description:
        "POST /face/v1.0/persongroups/{personGroupId}/persons/{personId}/persistedfaces — add a face image to an enrolled Person. " +
        "Accepts an image URL. Add at least 1 face per person before training; more faces (different angles, lighting) improve accuracy. " +
        "GATE: requires Microsoft Limited Access approval. dryRun defaults true (plan only).",
      arguments: AddPersonFaceArgs,
      execute: async (
        args: {
          personGroupId: string;
          personId: string;
          imageUrl: string;
          userData: string;
          targetFace: string;
          detectionModel: string;
          dryRun: boolean;
        },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        const query: Record<string, string> = {
          detectionModel: args.detectionModel,
        };
        if (args.userData) query.userData = args.userData;
        if (args.targetFace) query.targetFace = args.targetFace;
        if (args.dryRun) {
          return await planFace(context, {
            method: "addPersonFace",
            target: `${args.personGroupId}-${args.personId}`,
            http: "POST",
            path: `/persongroups/${
              encodeURIComponent(args.personGroupId)
            }/persons/${encodeURIComponent(args.personId)}/persistedfaces`,
            query,
            json: { url: stripQuery(args.imageUrl) },
          });
        }
        context.logger.info(
          "Adding face to person {pid} in group {pg}",
          { pid: args.personId, pg: args.personGroupId },
        );
        const { data } = await faceRequest(
          context.globalArgs,
          "POST",
          `/persongroups/${encodeURIComponent(args.personGroupId)}/persons/${
            encodeURIComponent(args.personId)
          }/persistedfaces`,
          {
            query,
            json: { url: args.imageUrl },
            signal: context.signal,
          },
        );
        const d = (data ?? {}) as Record<string, unknown>;
        const persistedFaceId = String(d.persistedFaceId ?? "");
        const handle = await context.writeResource(
          "addPersonFaceResult",
          persistedFaceId || `face-${slugify(stripQuery(args.imageUrl))}`,
          {
            personGroupId: args.personGroupId,
            personId: args.personId,
            persistedFaceId,
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info("Face enrolled: persistedFaceId={fid}", {
          fid: persistedFaceId,
        });
        return { dataHandles: [handle] };
      },
    },

    listPersons: {
      description:
        "GET /face/v1.0/persongroups/{personGroupId}/persons — list all Persons in a PersonGroup. " +
        "Use this to verify enrollment or to look up a personId's `userData` (Entra objectId) outside of an identify call.",
      arguments: ListPersonsArgs,
      execute: async (
        args: { personGroupId: string; start: string; top: number },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        const query: Record<string, string> = {
          top: String(Math.max(1, Math.min(1000, args.top))),
        };
        if (args.start) query.start = args.start;
        const { data } = await faceRequest(
          context.globalArgs,
          "GET",
          `/persongroups/${encodeURIComponent(args.personGroupId)}/persons`,
          { query, ...azOpts(context) },
        );
        const persons = Array.isArray(data) ? data : [];
        const top = Number(query.top);
        const truncated = persons.length >= top;
        const last = persons[persons.length - 1] as
          | Record<string, unknown>
          | undefined;
        const nextStart = truncated && last?.personId
          ? String(last.personId)
          : undefined;
        const handle = await context.writeResource(
          "personList",
          args.personGroupId,
          {
            personGroupId: args.personGroupId,
            persons,
            count: persons.length,
            truncated,
            ...(nextStart ? { nextStart } : {}),
            capturedAt: new Date().toISOString(),
          },
        );
        if (truncated) {
          logWarning(
            context.logger,
            "Person list for {pg} returned a full page of {n}; it may be TRUNCATED. Continue with start={next}",
            {
              pg: args.personGroupId,
              n: persons.length,
              next: nextStart ?? "",
            },
          );
        }
        context.logger.info("PersonGroup {pg}: {n} person(s) enrolled", {
          pg: args.personGroupId,
          n: persons.length,
        });
        return { dataHandles: [handle] };
      },
    },

    trainPersonGroup: {
      description:
        "POST /face/v1.0/persongroups/{personGroupId}/train — trigger training on a PersonGroup after adding or removing Persons/faces. " +
        "Training is required before `identify` will work. Check progress with `getPersonGroupTrainingStatus`. " +
        "GATE: requires Microsoft Limited Access approval. dryRun defaults true (plan only).",
      arguments: TrainPersonGroupArgs,
      execute: async (
        args: { personGroupId: string; dryRun: boolean },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        if (args.dryRun) {
          return await planFace(context, {
            method: "trainPersonGroup",
            target: args.personGroupId,
            http: "POST",
            path: `/persongroups/${
              encodeURIComponent(args.personGroupId)
            }/train`,
          });
        }
        context.logger.info("Triggering training for PersonGroup {pg}", {
          pg: args.personGroupId,
        });
        await faceRequest(
          context.globalArgs,
          "POST",
          `/persongroups/${encodeURIComponent(args.personGroupId)}/train`,
          azOpts(context),
        );
        context.logger.info(
          "Training started for PersonGroup {pg} — poll getPersonGroupTrainingStatus",
          { pg: args.personGroupId },
        );
        return { dataHandles: [] };
      },
    },

    getPersonGroupTrainingStatus: {
      description:
        "GET /face/v1.0/persongroups/{personGroupId}/training — get the current training status for a PersonGroup. " +
        "Returns `status` (running | succeeded | failed), last training timestamps, and an error message on failure. " +
        "Poll this after `trainPersonGroup` until status is `succeeded` before running `identify`.",
      arguments: GetPersonGroupTrainingStatusArgs,
      execute: async (
        args: { personGroupId: string },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        const { data } = await faceRequest(
          context.globalArgs,
          "GET",
          `/persongroups/${encodeURIComponent(args.personGroupId)}/training`,
          azOpts(context),
        );
        const d = (data ?? {}) as Record<string, unknown>;
        const status = String(d.status ?? "unknown");
        const handle = await context.writeResource(
          "trainingStatus",
          args.personGroupId,
          {
            personGroupId: args.personGroupId,
            status,
            createdDateTime: String(d.createdDateTime ?? ""),
            lastActionDateTime: String(d.lastActionDateTime ?? ""),
            lastSuccessfulTrainingDateTime: String(
              d.lastSuccessfulTrainingDateTime ?? "",
            ),
            message: String(d.message ?? ""),
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info("PersonGroup {pg} training status: {status}", {
          pg: args.personGroupId,
          status,
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
