import { z } from "npm:zod@4.3.6";
import {
  az,
  azOpts,
  type AzureMethodContext,
  type EntraGlobalArgs,
  EntraGlobalArgsSchema,
  logWarning,
  sanitizeInstanceName,
} from "./_helpers.ts";

/** `az ad app list` returns at most this many apps unless `--all` is passed. */
const AZ_AD_LIST_PAGE = 100;

/** Summary of one list run: how many apps, and whether the list was cut short. */
const ListRunSchema = z.object({
  count: z.number(),
  all: z.boolean(),
  truncated: z.boolean().describe(
    "True when all was false and az returned its first-page cap, so more apps may exist",
  ),
  listedAt: z.string(),
});

/** Instance name of an owner record: the app and the owner, so apps never overwrite each other's owners. */
function ownerInstanceName(appId: string, ownerId: string): string {
  return sanitizeInstanceName(`${appId}--${ownerId}`);
}

// Raw Entra application record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const ApplicationSchema = z
  .object({
    id: z.string(),
    appId: z.string().optional(),
    displayName: z.string().optional(),
    signInAudience: z.string().nullish(),
    createdDateTime: z.string().nullish(),
    identifierUris: z.array(z.string()).optional(),
    publisherDomain: z.string().nullish(),
  })
  .passthrough();

// Raw Entra application record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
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

// Raw Entra application record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const OwnerSchema = z
  .object({
    id: z.string(),
    displayName: z.string().nullish(),
    userPrincipalName: z.string().nullish(),
  })
  .passthrough();

const ListArgs = z.object({
  displayName: z
    .string()
    .optional()
    .describe("Display name or prefix"),
  filter: z.string().optional().describe("OData filter"),
  all: z
    .boolean()
    .default(true)
    .describe(
      "Default true: page through every matching app (--all). Pass false for az's first page only (at most 100 apps); the listRun record then flags truncated when that cap is hit.",
    ),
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

/**
 * `@dougschaefer/azure-ad-app-registration` model — Entra ID
 * application registration reads and credential auditing, wrapping
 * the `az ad app` CLI. This model is tenant-scoped, not
 * subscription-scoped: authentication uses the active `az login`
 * session and no `--subscription` flag is emitted. list enumerates
 * app registrations (optionally narrowed by displayName or an OData
 * `$filter`), get and sync read one app by appId or object id,
 * listCredentials surfaces password and certificate credential
 * metadata — the `endDateTime` field makes this the primary tool for
 * catching expiring app secrets before they break an integration
 * (secret values themselves are never returned by Graph) — and
 * listOwners resolves who controls the registration. App creation,
 * update, and credential rotation are intentionally out of scope:
 * they emit secret material that should not flow through stored
 * model data and are better handled interactively.
 */
export const model = {
  type: "@dougschaefer/azure-ad-app-registration",
  version: "2026.12.17.1",
  globalArguments: EntraGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "globalArguments unchanged. list now passes --all by default (az otherwise returns only the first 100 apps) and writes a listRun record with a truncated flag; owner records are now named <app id>--<owner id> so two apps' owners never overwrite each other.",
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
    application: {
      description: "Entra ID application registration",
      schema: ApplicationSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    credential: {
      description: "Application password or certificate credential",
      schema: CredentialSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    listRun: {
      description: "Summary of a list run, with its truncated flag",
      schema: ListRunSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    owner: {
      description: "Owner of an application registration",
      schema: OwnerSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    list: {
      description:
        "List app registrations. Optionally narrow with displayName or an OData $filter.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        context.logger.info("list: listing app registrations (all={all})", {
          all: args.all,
        });
        const cmdArgs = ["ad", "app", "list"];
        if (args.displayName) {
          cmdArgs.push("--display-name", args.displayName);
        } else if (args.filter) {
          cmdArgs.push("--filter", args.filter);
        }
        if (args.all) cmdArgs.push("--all");

        const apps = ((await az(cmdArgs, undefined, azOpts(context))) ??
          []) as Array<Record<string, unknown>>;
        const truncated = !args.all && apps.length >= AZ_AD_LIST_PAGE;

        context.logger.info("Found {count} app registrations", {
          count: apps.length,
        });
        if (truncated) {
          logWarning(
            context.logger,
            "list returned az's first-page cap of {cap} apps; more may exist. Pass all true to list every app.",
            { cap: AZ_AD_LIST_PAGE },
          );
        }

        const handles = [];
        for (const app of apps) {
          const handle = await context.writeResource(
            "application",
            sanitizeInstanceName(app.id as string),
            app,
          );
          handles.push(handle);
        }
        handles.push(
          await context.writeResource("listRun", "list", {
            count: apps.length,
            all: args.all,
            truncated,
            listedAt: new Date().toISOString(),
          }),
        );
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single app registration by appId or object id.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        context.logger.info("get: reading {target}", { target: args.id });
        const app = (await az(
          ["ad", "app", "show", "--id", args.id],
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const handle = await context.writeResource(
          "application",
          sanitizeInstanceName(app.id as string),
          app,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of an app registration without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const app = (await az(
          ["ad", "app", "show", "--id", args.id],
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const handle = await context.writeResource(
          "application",
          sanitizeInstanceName(app.id as string),
          app,
        );
        context.logger.info("Synced app registration {id}", { id: args.id });
        return { dataHandles: [handle] };
      },
    },

    listCredentials: {
      description:
        "List an app's credential metadata for expiry auditing. Secret values are never returned.",
      arguments: ListCredentialsArgs,
      execute: async (
        args: z.infer<typeof ListCredentialsArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const cmdArgs = ["ad", "app", "credential", "list", "--id", args.id];
        if (args.cert) cmdArgs.push("--cert");

        const creds = (await az(cmdArgs, undefined, azOpts(context))) as Array<
          Record<string, unknown>
        >;

        context.logger.info("App {id} has {count} credentials", {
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
      description: "List the owners of an app registration.",
      arguments: ListOwnersArgs,
      execute: async (
        args: z.infer<typeof ListOwnersArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const owners = (await az(
          ["ad", "app", "owner", "list", "--id", args.id],
          undefined,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("App {id} has {count} owners", {
          id: args.id,
          count: owners.length,
        });

        const handles = [];
        for (const o of owners) {
          const handle = await context.writeResource(
            "owner",
            ownerInstanceName(args.id, o.id as string),
            o,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },
  },
};
