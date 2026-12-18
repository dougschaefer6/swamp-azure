import { z } from "npm:zod@4.3.6";
import {
  asAzOpts,
  az,
  type AzOptions,
  azOpts,
  type AzureCheckContext,
  type AzureMethodContext,
  ConfirmArg,
  type EntraGlobalArgs,
  EntraGlobalArgsSchema,
  graphRequest,
  graphToken,
  httpCall,
  plannedChangeResource,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";

const GRAPH = "https://graph.microsoft.com/v1.0";

// Raw Entra service principal record: declared fields are the ones read by this extension
// and its workflows; the rest of the payload is kept verbatim.
const ServicePrincipalSchema = z
  .object({
    id: z.string(),
    appId: z.string().optional(),
    displayName: z.string().optional(),
    servicePrincipalType: z.string().nullish(),
    accountEnabled: z.boolean().optional(),
    appOwnerOrganizationId: z.string().nullish(),
    appRoleAssignmentRequired: z.boolean().optional(),
    servicePrincipalNames: z.array(z.string()).optional(),
    tags: z.array(z.string()).optional(),
  })
  .passthrough();

// Raw Entra credential-metadata record: declared fields are the ones read by this extension
// and its workflows; the rest of the payload is kept verbatim.
const CredentialSchema = z
  .object({
    keyId: z.string().optional(),
    displayName: z.string().nullish(),
    startDateTime: z.string().nullish(),
    endDateTime: z.string().nullish(),
    hint: z.string().nullish(),
    type: z.string().nullish(),
    usage: z.string().nullish(),
  })
  .passthrough();

// Raw Entra owner record: declared fields are the ones read by this extension
// and its workflows; the rest of the payload is kept verbatim.
const OwnerSchema = z
  .object({
    id: z.string(),
    displayName: z.string().nullish(),
    userPrincipalName: z.string().nullish(),
  })
  .passthrough();

// Raw Graph appRoleAssignment record: declared fields are the ones read by this extension
// and its workflows; the rest of the payload is kept verbatim.
const AppRoleAssignmentSchema = z
  .object({
    id: z.string(),
    appRoleId: z.string().nullish(),
    principalId: z.string(),
    principalDisplayName: z.string().nullish(),
    principalType: z.string().nullish(),
    resourceDisplayName: z.string().nullish(),
  })
  .passthrough();

/**
 * Graph `synchronizationSchema` document. Its four documented top-level
 * properties are declared; the directory and rule entries are large,
 * template-specific documents and stay open records.
 */
const SynchronizationSchemaSchema = z.object({
  id: z.string().optional(),
  version: z.string().nullish(),
  directories: z.array(z.record(z.string(), z.unknown())).optional(),
  synchronizationRules: z.array(z.record(z.string(), z.unknown())).optional(),
});

// Raw Graph synchronizationJob record: declared fields are the ones read by this extension
// and its workflows; the rest of the payload is kept verbatim.
const SynchronizationJobSchema = z
  .object({
    id: z.string(),
    templateId: z.string().nullish(),
    schedule: z.record(z.string(), z.unknown()).nullish(),
    status: z.record(z.string(), z.unknown()).nullish(),
  })
  .passthrough();

const ListArgs = z.object({
  all: z
    .boolean()
    .optional()
    .describe("List every SP in the tenant (slow on large orgs)"),
  displayName: z
    .string()
    .optional()
    .describe("Display name or prefix"),
  filter: z.string().optional().describe("OData filter"),
  spn: z.string().optional().describe("Service principal name"),
});

const GetArgs = z.object({
  id: z.string().describe("Application (client) id or object id"),
});

const SyncArgs = z.object({
  id: z.string().describe("Application (client) id or object id"),
});

const ListCredentialsArgs = z.object({
  id: z.string().describe("Application (client) id or object id"),
  cert: z
    .boolean()
    .optional()
    .describe("List certificate credentials instead of passwords"),
});

const ListOwnersArgs = z.object({
  id: z.string().describe("Application (client) id or object id"),
});

const ListAppRoleAssignmentsArgs = z.object({
  id: z.string().describe("Service principal object id"),
});

const ListSynchronizationJobsArgs = z.object({
  id: z.string().describe("Service principal object id"),
});

const GetSynchronizationSchemaArgs = z.object({
  id: z.string().describe("Service principal object id"),
  jobId: z.string().describe("Synchronization job id"),
});

const AddSynchronizationAttributeArgs = z.object({
  id: z.string().describe("Service principal object id"),
  jobId: z.string().describe("Synchronization job id"),
  attributeName: z
    .string()
    .describe(
      "Attribute name, e.g. urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:officelocation",
    ),
  directoryName: z
    .string()
    .default("customappsso")
    .describe(
      "Schema directory to add to (target app is usually customappsso)",
    ),
  objectName: z.string().default("User").describe("Directory object"),
  type: z
    .enum([
      "String",
      "Boolean",
      "Integer",
      "DateTime",
      "Reference",
      "Binary",
    ])
    .default("String"),
  multivalued: z.boolean().default(false),
  required: z.boolean().default(false),
  dryRun: z
    .boolean()
    .default(true)
    .describe(
      "Default true: report what would change without writing the schema. Pass false to write.",
    ),
});

const AddSynchronizationAttributeMappingArgs = z.object({
  id: z.string().describe("Service principal object id"),
  jobId: z.string().describe("Synchronization job id"),
  sourceAttribute: z
    .string()
    .describe(
      "Source (Entra) attribute, e.g. physicalDeliveryOfficeName",
    ),
  targetAttribute: z.string().describe("Target app attribute name"),
  sourceObjectName: z.string().default("User"),
  targetObjectName: z
    .string()
    .optional()
    .describe(
      "Target object name; when omitted, the single enabled mapping whose source is sourceObjectName is used",
    ),
  flowType: z
    .enum(["Always", "ObjectAddOnly"])
    .default("Always")
    .describe("Apply on create and update (Always) or create only"),
  dryRun: z
    .boolean()
    .default(true)
    .describe(
      "Default true: report what would change without writing the schema. Pass false to write.",
    ),
});

const RestartSynchronizationJobArgs = z.object({
  id: z.string().describe("Service principal object id"),
  jobId: z.string().describe("Synchronization job id"),
  resetScope: z
    .string()
    .default("Full")
    .describe(
      "Graph resetScope: Full, or a comma list of Watermark, Escrows, QuarantineState, ConnectorDataStore",
    ),
  dryRun: z
    .boolean()
    .default(true)
    .describe(
      "Default true: read the job and report the restart without sending it. Pass false to restart.",
    ),
  confirm: ConfirmArg.describe(
    "Needed for a live restart with resetScope Full (the default): a full reset discards the job's watermark and state, so the next cycle re-evaluates and can re-provision or de-provision every in-scope object. Not needed for a narrower resetScope.",
  ),
});

/** True when a resetScope value requests a full reset. */
function isFullReset(resetScope: string): boolean {
  return resetScope.split(",").some((p) => p.trim().toLowerCase() === "full");
}

/**
 * `@dougschaefer/azure-ad-service-principal` model — Entra ID service
 * principal reads and credential auditing, wrapping the `az ad sp`
 * CLI. This model is tenant-scoped, not subscription-scoped:
 * authentication uses the active `az login` session and no
 * `--subscription` flag is emitted. list enumerates service
 * principals (require one of all/displayName/filter/spn to bound the
 * query — a tenant-wide `--all` can be slow), get and sync read one
 * SP by appId or object id, listCredentials surfaces password and
 * certificate credential metadata (including `endDateTime` for
 * expiry auditing — secret values are never returned by Graph), and
 * listOwners resolves who controls the SP. listAppRoleAssignments and
 * listSynchronizationJobs call Microsoft Graph directly via
 * {@link graphRequest} because the `az ad sp` CLI has no equivalent
 * subcommands: the former resolves which users/groups actually hold
 * access (the source of truth behind a SAML app's role assignments),
 * the latter surfaces SCIM provisioning job status for an enterprise
 * app. getSynchronizationSchema reads a provisioning job's schema
 * (directories, attributes, mapping rules); addSynchronizationAttribute
 * and addSynchronizationAttributeMapping extend it idempotently, and
 * restartSynchronizationJob clears the job's watermark — all three
 * writes default to dryRun. Creation is intentionally out of scope because `create-for-rbac`
 * emits secret material that should not flow through stored model data.
 */
export const model = {
  type: "@dougschaefer/azure-ad-service-principal",
  version: "2026.12.17.1",
  globalArguments: EntraGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "globalArguments unchanged. Dry runs of addSynchronizationAttribute, addSynchronizationAttributeMapping and restartSynchronizationJob now write a plannedChange record (the PUT or POST they would send) instead of re-writing the current schema or job. " +
        "Owner records are now named <sp id>--<owner id>, so two service principals' owners never overwrite each other. listSynchronizationJobs now fails when the service principal itself does not exist, instead of reporting zero jobs. " +
        "restartSynchronizationJob with resetScope Full (the default) now needs confirm: true to run live, and its plan is marked destructive.",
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
    servicePrincipal: {
      description: "Entra ID service principal",
      schema: ServicePrincipalSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    credential: {
      description: "Service principal password or certificate credential",
      schema: CredentialSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    owner: {
      description: "Owner of a service principal",
      schema: OwnerSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    appRoleAssignment: {
      description:
        "Principal (user or group) assigned an app role on a service principal",
      schema: AppRoleAssignmentSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    synchronizationJob: {
      description:
        "SCIM provisioning synchronization job on a service principal",
      schema: SynchronizationJobSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    synchronizationSchema: {
      description:
        "Provisioning schema (directories, attributes, mapping rules) of a synchronization job",
      schema: SynchronizationSchemaSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List service principals. Provide one of all/displayName/filter/spn to bound the query.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const cmdArgs = ["ad", "sp", "list"];
        if (args.all) {
          cmdArgs.push("--all");
        } else if (args.displayName) {
          cmdArgs.push("--display-name", args.displayName);
        } else if (args.filter) {
          cmdArgs.push("--filter", args.filter);
        } else if (args.spn) {
          cmdArgs.push("--spn", args.spn);
        } else {
          throw new Error(
            "Provide one of all, displayName, filter, or spn to bound the SP query",
          );
        }

        const sps = (await az(cmdArgs, undefined, azOpts(context))) as Array<
          Record<string, unknown>
        >;

        context.logger.info("Found {count} service principals", {
          count: sps.length,
        });

        const handles = [];
        for (const sp of sps) {
          const handle = await context.writeResource(
            "servicePrincipal",
            sanitizeInstanceName(sp.id as string),
            sp,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single service principal by appId or object id.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        context.logger.info("get: reading {target}", { target: args.id });
        const sp = (await az(
          ["ad", "sp", "show", "--id", args.id],
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const handle = await context.writeResource(
          "servicePrincipal",
          sanitizeInstanceName(sp.id as string),
          sp,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a service principal without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const sp = (await az(
          ["ad", "sp", "show", "--id", args.id],
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const handle = await context.writeResource(
          "servicePrincipal",
          sanitizeInstanceName(sp.id as string),
          sp,
        );
        context.logger.info("Synced service principal {id}", { id: args.id });
        return { dataHandles: [handle] };
      },
    },

    listCredentials: {
      description:
        "List a service principal's credential metadata for expiry auditing. Secret values are never returned.",
      arguments: ListCredentialsArgs,
      execute: async (
        args: z.infer<typeof ListCredentialsArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const cmdArgs = ["ad", "sp", "credential", "list", "--id", args.id];
        if (args.cert) cmdArgs.push("--cert");

        const creds = (await az(cmdArgs, undefined, azOpts(context))) as Array<
          Record<string, unknown>
        >;

        context.logger.info("SP {id} has {count} credentials", {
          id: args.id,
          count: creds.length,
        });

        const handles = [];
        for (const cred of creds) {
          const handle = await context.writeResource(
            "credential",
            sanitizeInstanceName(
              (cred.keyId as string) ?? crypto.randomUUID(),
            ),
            cred,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    listOwners: {
      description: "List the owners of a service principal.",
      arguments: ListOwnersArgs,
      execute: async (
        args: z.infer<typeof ListOwnersArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const owners = (await az(
          ["ad", "sp", "owner", "list", "--id", args.id],
          undefined,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("SP {id} has {count} owners", {
          id: args.id,
          count: owners.length,
        });

        const handles = [];
        for (const o of owners) {
          const handle = await context.writeResource(
            "owner",
            sanitizeInstanceName(`${args.id}--${o.id as string}`),
            o,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    listAppRoleAssignments: {
      description:
        "List principals (users/groups) assigned an app role on this service principal — the source of truth for who actually has access.",
      arguments: ListAppRoleAssignmentsArgs,
      execute: async (
        args: z.infer<typeof ListAppRoleAssignmentsArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const assignments: Array<Record<string, unknown>> = [];
        let path: string | null =
          `/servicePrincipals/${args.id}/appRoleAssignedTo`;

        while (path) {
          const { status, data } = await graphRequest(
            "GET",
            path,
            undefined,
            azOpts(context),
          );
          if (status !== 200) {
            throw new Error(
              `Graph list appRoleAssignedTo failed for ${args.id} (HTTP ${status})`,
            );
          }

          const page = data as {
            value?: Array<Record<string, unknown>>;
            "@odata.nextLink"?: string;
          };
          assignments.push(...(page?.value ?? []));

          // appRoleAssignedTo pages at 100 via @odata.nextLink; graphRequest
          // prefixes the Graph v1.0 base URL, so strip it back off before
          // following the link — otherwise the base URL doubles up.
          const nextLink = page?.["@odata.nextLink"];
          path = nextLink
            ? nextLink.replace(/^https:\/\/[^/]+\/v1\.0/, "")
            : null;
        }

        context.logger.info("SP {id} has {count} app role assignments", {
          id: args.id,
          count: assignments.length,
        });

        const handles = [];
        for (const a of assignments) {
          const handle = await context.writeResource(
            "appRoleAssignment",
            sanitizeInstanceName(a.id as string),
            a,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    listSynchronizationJobs: {
      description:
        "List SCIM provisioning synchronization jobs configured on this service principal.",
      arguments: ListSynchronizationJobsArgs,
      execute: async (
        args: z.infer<typeof ListSynchronizationJobsArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const { status, data } = await graphRequest(
          "GET",
          `/servicePrincipals/${args.id}/synchronization/jobs`,
          undefined,
          azOpts(context),
        );
        if (status !== 200 && status !== 404) {
          throw new Error(
            `Graph list synchronization jobs failed for ${args.id} (HTTP ${status})`,
          );
        }

        // A 404 can mean two different things: the SP exists but has no
        // synchronization template provisioned (zero jobs), or the SP id is
        // wrong. Read the SP itself to tell them apart, so a typo never reads
        // as "no provisioning configured".
        if (status === 404) {
          const sp = await graphRequest(
            "GET",
            `/servicePrincipals/${args.id}?$select=id`,
            undefined,
            azOpts(context),
          );
          if (sp.status !== 200) {
            throw new Error(
              `Service principal ${args.id} could not be read (HTTP ${sp.status}); cannot tell whether it has synchronization jobs`,
            );
          }
        }
        const jobs = status === 404
          ? []
          : ((data as { value?: Array<Record<string, unknown>> })?.value) ??
            [];

        context.logger.info("SP {id} has {count} synchronization jobs", {
          id: args.id,
          count: jobs.length,
        });

        const handles = [];
        for (const j of jobs) {
          const handle = await context.writeResource(
            "synchronizationJob",
            sanitizeInstanceName(j.id as string),
            j,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },
    getSynchronizationSchema: {
      description:
        "Read the provisioning schema (directories, objects, attributes, mappings) of one synchronization job.",
      arguments: GetSynchronizationSchemaArgs,
      execute: async (
        args: z.infer<typeof GetSynchronizationSchemaArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        context.logger.info("getSynchronizationSchema: reading {target}", {
          target: args.id,
        });
        const schema = await fetchSyncSchema(
          args.id,
          args.jobId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "synchronizationSchema",
          sanitizeInstanceName(args.jobId),
          schema,
        );
        return { dataHandles: [handle] };
      },
    },
    addSynchronizationAttribute: {
      description:
        "Add an attribute to a directory object in a synchronization job's schema (the portal's 'Edit attribute list for <app>'). Idempotent: an attribute already present is left untouched. Does not create an attribute mapping.",
      arguments: AddSynchronizationAttributeArgs,
      execute: async (
        args: z.infer<typeof AddSynchronizationAttributeArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const schema = await fetchSyncSchema(
          args.id,
          args.jobId,
          azOpts(context),
        );
        const directories = (schema.directories ?? []) as Array<
          Record<string, unknown>
        >;
        const dir = directories.find(
          (d) =>
            String(d.name).toLowerCase() === args.directoryName.toLowerCase(),
        );
        if (!dir) {
          throw new Error(
            `Directory '${args.directoryName}' not in schema; have: ${
              directories.map((d) => d.name).join(", ")
            }`,
          );
        }
        const objects = (dir.objects ?? []) as Array<Record<string, unknown>>;
        const obj = objects.find(
          (o) => String(o.name).toLowerCase() === args.objectName.toLowerCase(),
        );
        if (!obj) {
          throw new Error(
            `Object '${args.objectName}' not in directory '${dir.name}'; have: ${
              objects.map((o) => o.name).join(", ")
            }`,
          );
        }
        const attrs = (obj.attributes ??= []) as Array<Record<string, unknown>>;
        const existing = attrs.find(
          (a) =>
            String(a.name).toLowerCase() === args.attributeName.toLowerCase(),
        );

        const schemaPath =
          `/servicePrincipals/${args.id}/synchronization/jobs/${args.jobId}/schema`;
        let action: string;
        if (existing) {
          action = "already-present";
          if (args.dryRun) {
            return await writePlannedChange(context, {
              method: "addSynchronizationAttribute",
              target: `${args.jobId}--${args.attributeName}`,
              calls: [],
              note: `no change: ${args.attributeName} already present on ${
                String(dir.name)
              }/${String(obj.name)}`,
            });
          }
        } else {
          attrs.push({
            anchor: false,
            caseExact: false,
            defaultValue: null,
            flowNullValues: false,
            multivalued: args.multivalued,
            mutability: "ReadWrite",
            name: args.attributeName,
            required: args.required,
            type: args.type,
            apiExpressions: [],
            metadata: [],
            referencedObjects: [],
          });
          if (args.dryRun) {
            // The plan carries the full schema document the PUT would send.
            return await writePlannedChange(context, {
              method: "addSynchronizationAttribute",
              target: `${args.jobId}--${args.attributeName}`,
              calls: [httpCall("PUT", `${GRAPH}${schemaPath}`, schema)],
              note: `adds ${args.attributeName} to ${String(dir.name)}/${
                String(obj.name)
              }`,
            });
          }
          const { status, data } = await graphRequest(
            "PUT",
            schemaPath,
            schema,
            azOpts(context),
          );
          if (status !== 204 && status !== 200) {
            throw new Error(
              `Graph schema update failed (HTTP ${status}): ${
                JSON.stringify(data)
              }`,
            );
          }
          action = "added";
        }

        context.logger.info("{attr} on {dir}/{obj}: {action}", {
          attr: args.attributeName,
          dir: dir.name,
          obj: obj.name,
          action,
        });

        const after = action === "added"
          ? await fetchSyncSchema(args.id, args.jobId, azOpts(context))
          : schema;
        const handle = await context.writeResource(
          "synchronizationSchema",
          sanitizeInstanceName(args.jobId),
          after,
        );
        return { dataHandles: [handle] };
      },
    },
    addSynchronizationAttributeMapping: {
      description:
        "Add a direct attribute mapping (source attribute -> target attribute) to a synchronization job's object mapping. Idempotent: if the target attribute is already mapped, nothing changes. The target attribute must already exist in the target directory (see addSynchronizationAttribute).",
      arguments: AddSynchronizationAttributeMappingArgs,
      execute: async (
        args: z.infer<typeof AddSynchronizationAttributeMappingArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const schema = await fetchSyncSchema(
          args.id,
          args.jobId,
          azOpts(context),
        );
        const rules = (schema.synchronizationRules ?? []) as Array<
          Record<string, unknown>
        >;
        const candidates: Array<Record<string, unknown>> = [];
        for (const r of rules) {
          for (
            const om of (r.objectMappings ?? []) as Array<
              Record<string, unknown>
            >
          ) {
            const srcOk = String(om.sourceObjectName).toLowerCase() ===
              args.sourceObjectName.toLowerCase();
            const tgtOk = args.targetObjectName
              ? String(om.targetObjectName).toLowerCase() ===
                args.targetObjectName.toLowerCase()
              : om.enabled !== false;
            if (srcOk && tgtOk) candidates.push(om);
          }
        }
        if (candidates.length !== 1) {
          throw new Error(
            `Expected exactly one object mapping for source '${args.sourceObjectName}'${
              args.targetObjectName ? ` -> '${args.targetObjectName}'` : ""
            }, found ${candidates.length}; pass targetObjectName to disambiguate`,
          );
        }
        const om = candidates[0];
        const maps = (om.attributeMappings ??= []) as Array<
          Record<string, unknown>
        >;
        const existing = maps.find(
          (m) =>
            String(m.targetAttributeName).toLowerCase() ===
              args.targetAttribute.toLowerCase(),
        );

        const schemaPath =
          `/servicePrincipals/${args.id}/synchronization/jobs/${args.jobId}/schema`;
        let action: string;
        if (existing) {
          action = `already-mapped from ${
            JSON.stringify(
              (existing.source as Record<string, unknown>)?.expression,
            )
          }`;
          if (args.dryRun) {
            return await writePlannedChange(context, {
              method: "addSynchronizationAttributeMapping",
              target: `${args.jobId}--${args.targetAttribute}`,
              calls: [],
              note: `no change: ${args.targetAttribute} ${action}`,
            });
          }
        } else {
          maps.push({
            defaultValue: "",
            exportMissingReferences: false,
            flowBehavior: "FlowWhenChanged",
            flowType: args.flowType,
            matchingPriority: 0,
            targetAttributeName: args.targetAttribute,
            source: {
              expression: `[${args.sourceAttribute}]`,
              name: args.sourceAttribute,
              parameters: [],
              type: "Attribute",
            },
          });
          if (args.dryRun) {
            return await writePlannedChange(context, {
              method: "addSynchronizationAttributeMapping",
              target: `${args.jobId}--${args.targetAttribute}`,
              calls: [httpCall("PUT", `${GRAPH}${schemaPath}`, schema)],
              note: `maps ${args.sourceAttribute} -> ${args.targetAttribute}`,
            });
          }
          const { status, data } = await graphRequest(
            "PUT",
            schemaPath,
            schema,
            azOpts(context),
          );
          if (status !== 204 && status !== 200) {
            throw new Error(
              `Graph schema update failed (HTTP ${status}): ${
                JSON.stringify(data)
              }`,
            );
          }
          action = "mapped";
        }

        context.logger.info("{src} -> {tgt} ({om}): {action}", {
          src: args.sourceAttribute,
          tgt: args.targetAttribute,
          om: `${om.sourceObjectName} -> ${om.targetObjectName}`,
          action,
        });

        const after = action === "mapped"
          ? await fetchSyncSchema(args.id, args.jobId, azOpts(context))
          : schema;
        const handle = await context.writeResource(
          "synchronizationSchema",
          sanitizeInstanceName(args.jobId),
          after,
        );
        return { dataHandles: [handle] };
      },
    },
    restartSynchronizationJob: {
      description:
        "Restart a provisioning job, clearing its watermark so the next cycle re-evaluates every in-scope object (the portal's 'Restart provisioning'). Does not change the schedule. dryRun defaults true.",
      arguments: RestartSynchronizationJobArgs,
      execute: async (
        args: z.infer<typeof RestartSynchronizationJobArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const full = isFullReset(args.resetScope);
        if (full && !args.dryRun && !args.confirm) {
          throw new Error(
            "restartSynchronizationJob with resetScope Full is destructive: a live run needs dryRun: false AND confirm: true. Refused before any call.",
          );
        }
        if (args.dryRun) {
          const current = await graphRequest(
            "GET",
            `/servicePrincipals/${args.id}/synchronization/jobs/${args.jobId}`,
            undefined,
            azOpts(context),
          );
          if (current.status !== 200) {
            throw new Error(
              `Reading job ${args.id}/${args.jobId} failed (HTTP ${current.status})`,
            );
          }
          return await writePlannedChange(context, {
            method: "restartSynchronizationJob",
            target: args.jobId,
            destructive: full,
            current: current.data,
            calls: [
              httpCall(
                "POST",
                `${GRAPH}/servicePrincipals/${args.id}/synchronization/jobs/${args.jobId}/restart`,
                { criteria: { resetScope: args.resetScope } },
              ),
            ],
          });
        }
        const { status, data } = await graphRequest(
          "POST",
          `/servicePrincipals/${args.id}/synchronization/jobs/${args.jobId}/restart`,
          { criteria: { resetScope: args.resetScope } },
          azOpts(context),
        );
        if (status !== 204 && status !== 200) {
          throw new Error(
            `Graph restart failed for ${args.id}/${args.jobId} (HTTP ${status}): ${
              JSON.stringify(data)
            }`,
          );
        }
        context.logger.info("Restarted {job} (resetScope={scope})", {
          job: args.jobId,
          scope: args.resetScope,
        });

        const job = await graphRequest(
          "GET",
          `/servicePrincipals/${args.id}/synchronization/jobs/${args.jobId}`,
          undefined,
          azOpts(context),
        );
        if (job.status !== 200) {
          throw new Error(
            `Restart accepted but re-reading job failed (HTTP ${job.status})`,
          );
        }
        const handle = await context.writeResource(
          "synchronizationJob",
          sanitizeInstanceName(args.jobId),
          job.data as Record<string, unknown>,
        );
        return { dataHandles: [handle] };
      },
    },
  },
  checks: {
    "graph-access": {
      description:
        "Verify the active az session can obtain a Microsoft Graph token before changing a synchronization job or its schema.",
      labels: ["live"],
      appliesTo: [
        "addSynchronizationAttribute",
        "addSynchronizationAttributeMapping",
        "restartSynchronizationJob",
      ],
      execute: async (context: AzureCheckContext<EntraGlobalArgs>) => {
        try {
          await graphToken(azOpts(context));
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [
              `No Microsoft Graph access with the configured auth: ${
                String(err)
              }`,
            ],
          };
        }
      },
    },
  },
};

/** GET a synchronization job's schema, failing loudly on any non-200. */
async function fetchSyncSchema(
  spId: string,
  jobId: string,
  signal?: AbortSignal | AzOptions,
): Promise<Record<string, unknown>> {
  const { status, data } = await graphRequest(
    "GET",
    `/servicePrincipals/${spId}/synchronization/jobs/${jobId}/schema`,
    undefined,
    asAzOpts(signal),
  );
  if (status !== 200) {
    throw new Error(
      `Graph get synchronization schema failed for ${spId}/${jobId} (HTTP ${status}): ${
        JSON.stringify(data)
      }`,
    );
  }
  return data as Record<string, unknown>;
}
