import { createHash } from "node:crypto";
import { z } from "npm:zod@4.3.6";
import {
  asAzOpts,
  az,
  azCall,
  type AzOptions,
  azOpts,
  type AzureCheckContext,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  ConfirmArg,
  DryRunArg,
  logWarning,
  plannedChangeResource,
  requireConfirm,
  requireResourceGroup,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";
import {
  convergeCreate,
  declaredTags,
  firstNonUpdatable,
  tagSetArgs,
} from "./_converge_create.ts";

// Raw Azure storage account record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const StorageAccountSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    kind: z.string(),
    sku: z.record(z.string(), z.unknown()),
    primaryEndpoints: z.record(z.string(), z.string()).optional(),
    primaryLocation: z.string().optional(),
    statusOfPrimary: z.string().optional(),
    allowBlobPublicAccess: z.boolean().optional(),
    minimumTlsVersion: z.string().optional(),
    networkRuleSet: z.record(z.string(), z.unknown()).optional(),
    encryption: z.record(z.string(), z.unknown()).optional(),
    tags: z.record(z.string(), z.string()).optional(),
    provisioningState: z.string().optional(),
  })
  .passthrough();

const ContainerListSchema = z
  .object({
    account: z.string(),
    count: z.number(),
    containers: z.array(
      z
        .object({
          name: z.string(),
          publicAccess: z.string().nullable().optional(),
          lastModified: z.string().optional(),
        }),
    ),
    truncated: z.boolean().describe(
      "True when the listing stopped at maxResults with more containers left",
    ),
    nextMarker: z.string().optional().describe(
      "Continuation marker to resume from when truncated",
    ),
    capturedAt: z.string(),
  });

const BlobListSchema = z
  .object({
    account: z.string(),
    container: z.string(),
    count: z.number(),
    blobs: z.array(
      z
        .object({
          name: z.string(),
          blobType: z.string().optional(),
          contentLength: z.number().optional(),
          contentType: z.string().nullable().optional(),
          lastModified: z.string().optional(),
        }),
    ),
    truncated: z.boolean().describe(
      "True when the listing stopped at maxResults with more blobs left",
    ),
    nextMarker: z.string().optional().describe(
      "Continuation marker to resume from when truncated",
    ),
    capturedAt: z.string(),
  });

const UploadGrantSchema = z.object({
  account: z.string(),
  container: z.string(),
  containerCreated: z.boolean(),
  permissions: z.string(),
  expiresAt: z.string(),
  uploadUrl: z.string().meta({ sensitive: true }).describe(
    "Container URL with a user-delegation SAS (create+write only). Sensitive: vault-held.",
  ),
  issuedAt: z.string(),
});

const LegalHoldSchema = z.object({
  account: z.string(),
  container: z.string(),
  hasLegalHold: z.boolean(),
  tags: z.array(z.string()),
  action: z.string(),
  checkedAt: z.string(),
});

const DownloadSchema = z.object({
  account: z.string(),
  container: z.string(),
  blob: z.string(),
  file: z.string(),
  bytes: z.number(),
  sha256: z.string(),
  downloadedAt: z.string(),
});

const BlobServicePropertiesSchema = z
  .object({
    account: z.string(),
    resourceGroup: z.string(),
    isVersioningEnabled: z.boolean().nullable(),
    deleteRetentionPolicy: z.record(z.string(), z.unknown()).nullable(),
    containerDeleteRetentionPolicy: z.record(z.string(), z.unknown())
      .nullable(),
    changeFeed: z.record(z.string(), z.unknown()).nullable(),
    restorePolicy: z.record(z.string(), z.unknown()).nullable(),
    capturedAt: z.string(),
  });

/**
 * SHA-256 (upper-case hex) and size of a local file, read as a stream so a
 * multi-gigabyte download (a disk image, an evidence archive) is never held
 * in memory at once.
 */
export async function hashFile(
  path: string,
): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  const file = await Deno.open(path, { read: true });
  for await (const chunk of file.readable) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest("hex").toUpperCase() };
}

/**
 * The single instance name of a downloadBlob record: account, container and
 * blob, so the same blob name in two accounts never shares a record.
 */
export function downloadInstanceName(
  account: string,
  container: string,
  blob: string,
): string {
  return sanitizeInstanceName(`dl-${account}-${container}-${blob}`);
}

function toBlobServiceRecord(
  account: string,
  resourceGroup: string,
  p: Record<string, unknown>,
) {
  return {
    account,
    resourceGroup,
    isVersioningEnabled: (p.isVersioningEnabled as boolean | undefined) ??
      null,
    deleteRetentionPolicy:
      (p.deleteRetentionPolicy as Record<string, unknown>) ?? null,
    containerDeleteRetentionPolicy:
      (p.containerDeleteRetentionPolicy as Record<string, unknown>) ?? null,
    changeFeed: (p.changeFeed as Record<string, unknown>) ?? null,
    restorePolicy: (p.restorePolicy as Record<string, unknown>) ?? null,
    capturedAt: new Date().toISOString(),
  };
}

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("Storage account name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Storage account name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z
    .string()
    .describe(
      "Storage account name (3-24 chars, lowercase alphanumeric only, globally unique)",
    ),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region, e.g. eastus2"),
  sku: z
    .enum([
      "Standard_LRS",
      "Standard_GRS",
      "Standard_RAGRS",
      "Standard_ZRS",
      "Premium_LRS",
      "Premium_ZRS",
    ])
    .optional()
    .describe(
      "Storage SKU / replication type. Default Standard_LRS on create; compared with an existing account only when supplied, so a bare re-run never plans a downgrade.",
    ),
  kind: z
    .enum(["StorageV2", "BlobStorage", "BlockBlobStorage", "FileStorage"])
    .optional()
    .describe(
      "Storage account kind. Default StorageV2 on create; compared with an existing account only when supplied.",
    ),
  accessTier: z
    .enum(["Hot", "Cool"])
    .optional()
    .describe("Default access tier for blob storage"),
  httpsOnly: z
    .boolean()
    .optional()
    .describe("Require HTTPS traffic only (default: true)"),
  minimumTlsVersion: z
    .enum(["TLS1_0", "TLS1_1", "TLS1_2"])
    .optional()
    .describe("Minimum TLS version"),
  allowBlobPublicAccess: z
    .boolean()
    .optional()
    .describe("Allow public access to blobs (default: false)"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: z.boolean().default(false).describe(
    "Needed (with dryRun false) only when the account already exists and a declared setting differs: those settings are changed in place with storage account update.",
  ),
});

/** Page size for container and blob listings (the az/service maximum). */
const LIST_PAGE = 5000;

/**
 * Run an `az storage container|blob list` in pages of {@link LIST_PAGE}
 * following the continuation marker (`--show-next-marker`), stopping at
 * maxResults. Returns the entries and whether more were left.
 */
async function azListPaged(
  baseArgs: string[],
  maxResults: number,
  subscriptionId: string | undefined,
  signal: AbortSignal | AzOptions | undefined,
): Promise<
  {
    items: Array<Record<string, unknown>>;
    truncated: boolean;
    nextMarker?: string;
  }
> {
  const items: Array<Record<string, unknown>> = [];
  let marker: string | undefined;
  while (true) {
    const want = Math.min(LIST_PAGE, maxResults - items.length);
    const a = [
      ...baseArgs,
      "--num-results",
      String(want),
      "--show-next-marker",
    ];
    if (marker) a.push("--marker", marker);
    const page =
      ((await az(a, subscriptionId, asAzOpts(signal))) ?? []) as Array<
        Record<string, unknown>
      >;
    marker = undefined;
    for (const e of page) {
      if (e && typeof e === "object" && "nextMarker" in e && !("name" in e)) {
        const m = e.nextMarker;
        marker = typeof m === "string" && m ? m : undefined;
      } else {
        items.push(e);
      }
    }
    if (!marker) return { items, truncated: false };
    if (items.length >= maxResults) {
      return { items, truncated: true, nextMarker: marker };
    }
  }
}

const ListContainersArgs = z.object({
  name: z.string().describe("Storage account name"),
  maxResults: z.number().int().min(1).max(1_000_000).default(5000).describe(
    "Stop after this many entries (paged 5000 at a time); the record's truncated flag says whether more were left",
  ),
});

const ListBlobsArgs = z.object({
  name: z.string().describe("Storage account name"),
  container: z.string().describe("Container name"),
  prefix: z
    .string()
    .optional()
    .describe("Only list blobs whose names start with this prefix"),
  maxResults: z.number().int().min(1).max(1_000_000).default(5000).describe(
    "Stop after this many entries (paged 5000 at a time); the record's truncated flag says whether more were left",
  ),
});

const UploadBlobArgs = z.object({
  name: z.string().describe("Storage account name"),
  container: z.string().describe("Destination container"),
  file: z.string().describe("Absolute path to the local file"),
  blobName: z
    .string()
    .optional()
    .describe("Destination blob name; defaults to the file's basename"),
  overwrite: z
    .boolean()
    .default(false)
    .describe("Replace an existing blob of the same name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Needed (with dryRun false) only when overwrite would replace a blob that already exists. A fresh upload needs no confirm.",
  ),
});

const GrantUploadArgs = z.object({
  name: z.string().describe("Storage account name"),
  container: z.string().describe(
    "Container name (created private if absent)",
  ),
  minutes: z.number().int().min(5).max(480).default(60).describe(
    "Validity in minutes",
  ),
  dryRun: DryRunArg,
});

const LegalHoldArgs = z.object({
  name: z.string().describe("Storage account name"),
  container: z.string().describe("Container name"),
  resourceGroup: z.string().optional().describe(
    "Resource group of the account",
  ),
  action: z.enum(["set", "clear", "show"]).default("show").describe(
    "set adds the tags, clear removes them, show only reports",
  ),
  tags: z.array(z.string().regex(/^[A-Za-z0-9]{3,23}$/)).default([])
    .describe("Hold tags (required for set and clear)"),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Needed (with dryRun false) for action clear, which lifts an evidence hold. set and show ignore it.",
  ),
});

const DownloadBlobArgs = z.object({
  name: z.string().describe("Storage account name"),
  container: z.string().describe("Container name"),
  blob: z.string().describe("Blob name"),
  file: z.string().describe("Absolute local destination path"),
});

const GetBlobServicePropertiesArgs = z.object({
  name: z.string().describe("Storage account name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SetBlobDataProtectionArgs = z.object({
  name: z.string().describe("Storage account name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  versioning: z
    .boolean()
    .optional()
    .describe("Enable (true) or disable (false) blob versioning"),
  blobSoftDeleteDays: z
    .number()
    .int()
    .min(0)
    .max(365)
    .optional()
    .describe("Blob soft-delete retention in days; 0 disables it"),
  containerSoftDeleteDays: z
    .number()
    .int()
    .min(0)
    .max(365)
    .optional()
    .describe("Container soft-delete retention in days; 0 disables it"),
  dryRun: DryRunArg,
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "Required (with dryRun false) when the change DISABLES versioning or a soft delete, since that removes recovery protection. Not needed to enable or extend protection.",
    ),
});

const DeleteArgs = z.object({
  name: z.string().describe("Storage account name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * `@dougschaefer/azure-storage-account` model — Azure Storage account
 * lifecycle, wrapping the `az storage account` CLI. list enumerates
 * storage accounts across a subscription or resource group with
 * kind, SKU (LRS, ZRS, GRS, RA-GRS), endpoints, primary location,
 * replication health, blob public-access flag, minimum TLS version,
 * network ACLs, and encryption configuration. get and sync return
 * or refresh one account. create provisions a new storage account
 * with the chosen kind/SKU, location, network rules, and TLS floor.
 * delete removes it. listContainers and listBlobs cover the blob
 * data plane read path and uploadBlob the write path — installer ISOs
 * and machine images — all authenticating as the signed-in principal
 * so no account key is ever handled, which means reads need Storage
 * Blob Data Reader and uploads need Contributor. grantUpload hands a
 * remote machine a way to deposit files without any credential of its own:
 * it ensures a private container and issues a short-lived user-delegation
 * SAS (signed with the caller's Entra login, never an account key) limited
 * to create+write on that one container, stored as a sensitive field.
 * downloadBlob pulls a blob back to a local path and records its SHA256.
 * legalHold sets, clears, or reports a container legal hold — the evidence
 * lock: while any tag is held, no blob in the container can be deleted or
 * overwritten by anyone, with no expiry, until the tags are cleared.
 * getBlobServiceProperties and setBlobDataProtection read and set the
 * account's blob recovery settings — versioning plus blob and container
 * soft delete — so an overwritten or deleted blob can be restored.
 * File-share and queue management remain out of scope.
 */
export const model = {
  type: "@dougschaefer/azure-storage-account",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. setBlobDataProtection's dry run now writes a plannedChange (was a blobServiceProperties record), and a live run that disables versioning or soft delete also needs confirm: true. downloadBlob records are now named dl-<account>-<container>-<blob> (were dl-<container>-<blob>). globalArguments unchanged, so stored attributes carry over as-is." +
        " create now reads the account first: an identical account sends nothing; a differing SKU, access tier, HTTPS-only, TLS floor, blob public access or declared tag is changed with storage account update (confirm true, so containers, network rules and blob properties are kept); a different kind or location is refused; a read error other than not found stops the method. The create plan target is now <rg>/<name>." +
        " listContainers and listBlobs now page with the continuation marker up to a new maxResults argument (default 5000) and write truncated (and nextMarker) into containerList and blobList. sku and kind no longer carry schema defaults: Standard_LRS and StorageV2 are applied on create only, and an existing account is compared on them only when they are supplied, so a bare re-run against a GRS or Premium account converges instead of planning a downgrade.",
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
    storageAccount: {
      description: "Azure storage account",
      schema: StorageAccountSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    containerList: {
      description: "Blob containers in one storage account",
      schema: ContainerListSchema,
      lifetime: "7d",
      garbageCollection: 5,
    },
    blobList: {
      description: "Blobs in one container",
      schema: BlobListSchema,
      lifetime: "7d",
      garbageCollection: 5,
    },
    uploadGrant: {
      description:
        "A short-lived write-only upload URL for one container (sensitive)",
      schema: UploadGrantSchema,
      lifetime: "1d",
      garbageCollection: 10,
    },
    legalHold: {
      description: "A container's legal-hold state",
      schema: LegalHoldSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    download: {
      description: "A blob downloaded to a local file, with its SHA256",
      schema: DownloadSchema,
      lifetime: "90d",
      garbageCollection: 20,
    },
    blobServiceProperties: {
      description:
        "Blob service recovery settings: versioning and blob/container soft delete",
      schema: BlobServicePropertiesSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all storage accounts in a resource group (or all in the subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["storage", "account", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const accounts =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} storage accounts", {
          count: accounts.length,
        });

        const handles = [];
        for (const acct of accounts) {
          const handle = await context.writeResource(
            "storageAccount",
            sanitizeInstanceName(acct.name as string),
            acct,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single storage account.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const acct = await az(
          [
            "storage",
            "account",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "storageAccount",
          sanitizeInstanceName(args.name),
          acct,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a storage account without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const acct = await az(
          [
            "storage",
            "account",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "storageAccount",
          sanitizeInstanceName(args.name),
          acct,
        );
        context.logger.info("Synced storage account {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create a storage account. dryRun defaults true (plan only); pass dryRun false to apply.",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "storage",
          "account",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--sku",
          args.sku ?? "Standard_LRS",
          "--kind",
          args.kind ?? "StorageV2",
        ];

        if (args.accessTier) {
          cmdArgs.push("--access-tier", args.accessTier);
        }
        if (args.httpsOnly !== undefined) {
          cmdArgs.push("--https-only", args.httpsOnly.toString());
        }
        if (args.minimumTlsVersion) {
          cmdArgs.push("--min-tls-version", args.minimumTlsVersion);
        }
        if (args.allowBlobPublicAccess !== undefined) {
          cmdArgs.push(
            "--allow-blob-public-access",
            args.allowBlobPublicAccess.toString(),
          );
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = () =>
          az(
            [
              "storage",
              "account",
              "show",
              "--name",
              args.name,
              "--resource-group",
              rg,
            ],
            g.subscriptionId,
            azOpts(context),
          );
        const { dataHandles } = await convergeCreate(context, args, {
          method: "create",
          target: `${rg}/${args.name}`,
          what: `Storage account ${rg}/${args.name}`,
          read: async () => (await show()) as Record<string, unknown> | null,
          desired: {
            location: args.location.replace(/\s+/g, ""),
            sku: args.sku,
            kind: args.kind,
            accessTier: args.accessTier,
            httpsOnly: args.httpsOnly,
            minimumTlsVersion: args.minimumTlsVersion,
            allowBlobPublicAccess: args.allowBlobPublicAccess,
            tags: declaredTags(args.tags),
          },
          compare: {
            view: (c) => ({
              location: String(c.location ?? "").replace(/\s+/g, ""),
              sku: (c.sku as { name?: string } | undefined)?.name,
              kind: c.kind,
              accessTier: c.accessTier,
              httpsOnly: c.enableHttpsTrafficOnly,
              minimumTlsVersion: c.minimumTlsVersion,
              allowBlobPublicAccess: c.allowBlobPublicAccess,
              tags: c.tags ?? {},
            }),
          },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          reread: show,
          childConfig:
            "its containers, network rules, blob service properties and keys",
          applyDiff: (diff) => {
            const bad = firstNonUpdatable(diff, [
              "sku",
              "accessTier",
              "httpsOnly",
              "minimumTlsVersion",
              "allowBlobPublicAccess",
              "tags.",
            ]);
            if (bad) {
              return {
                refuse: `${bad} cannot be changed on an existing account`,
              };
            }
            const upd = [
              "storage",
              "account",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
            ];
            const has = (p: string) => diff.some((d) => d.path === p);
            if (has("sku")) upd.push("--sku", args.sku!);
            if (has("accessTier") && args.accessTier) {
              upd.push("--access-tier", args.accessTier);
            }
            if (has("httpsOnly")) {
              upd.push("--https-only", String(args.httpsOnly));
            }
            if (has("minimumTlsVersion") && args.minimumTlsVersion) {
              upd.push("--min-tls-version", args.minimumTlsVersion);
            }
            if (has("allowBlobPublicAccess")) {
              upd.push(
                "--allow-blob-public-access",
                String(args.allowBlobPublicAccess),
              );
            }
            upd.push(...tagSetArgs(diff));
            return {
              calls: [azCall(upd, g.subscriptionId)],
              write: () => az(upd, g.subscriptionId, azOpts(context)),
            };
          },
          persist: (record) =>
            context.writeResource(
              "storageAccount",
              sanitizeInstanceName(args.name),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    listContainers: {
      description:
        "List blob containers in a storage account. Authenticates as the signed-in principal (--auth-mode login), so it needs Storage Blob Data Reader on the account and never touches an account key.",
      arguments: ListContainersArgs,
      execute: async (
        args: z.infer<typeof ListContainersArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const listed = await azListPaged(
          [
            "storage",
            "container",
            "list",
            "--account-name",
            args.name,
            "--auth-mode",
            "login",
          ],
          args.maxResults,
          g.subscriptionId,
          azOpts(context),
        );
        const containers = listed.items;

        context.logger.info(
          "Found {count} containers in {account}",
          { count: containers.length, account: args.name },
        );
        if (listed.truncated) {
          logWarning(
            context.logger,
            "container list for {account} TRUNCATED at {max}; more containers exist (raise maxResults)",
            { account: args.name, max: args.maxResults },
          );
        }

        const handle = await context.writeResource(
          "containerList",
          sanitizeInstanceName(`containers-${args.name}`),
          {
            account: args.name,
            count: containers.length,
            containers: containers.map((c) => ({
              name: c.name as string,
              publicAccess:
                (c.properties as Record<string, unknown>)?.publicAccess ?? null,
              lastModified: (c.properties as Record<string, unknown>)
                ?.lastModified as string | undefined,
            })),
            truncated: listed.truncated,
            ...(listed.nextMarker ? { nextMarker: listed.nextMarker } : {}),
            capturedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    listBlobs: {
      description:
        "List blobs in one container, with size and content type — enough to identify machine images and their formats. Authenticates as the signed-in principal (--auth-mode login); no account key is handled.",
      arguments: ListBlobsArgs,
      execute: async (
        args: z.infer<typeof ListBlobsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = [
          "storage",
          "blob",
          "list",
          "--account-name",
          args.name,
          "--container-name",
          args.container,
          "--auth-mode",
          "login",
        ];
        if (args.prefix) {
          cmdArgs.push("--prefix", args.prefix);
        }

        const listed = await azListPaged(
          cmdArgs,
          args.maxResults,
          g.subscriptionId,
          azOpts(context),
        );
        const blobs = listed.items;
        if (listed.truncated) {
          logWarning(
            context.logger,
            "blob list for {account}/{container} TRUNCATED at {max}; more blobs exist (raise maxResults)",
            {
              account: args.name,
              container: args.container,
              max: args.maxResults,
            },
          );
        }

        context.logger.info(
          "Found {count} blobs in {account}/{container}",
          {
            count: blobs.length,
            account: args.name,
            container: args.container,
          },
        );

        const handle = await context.writeResource(
          "blobList",
          sanitizeInstanceName(`blobs-${args.name}-${args.container}`),
          {
            account: args.name,
            container: args.container,
            count: blobs.length,
            blobs: blobs.map((b) => {
              const p = (b.properties ?? {}) as Record<string, unknown>;
              return {
                name: b.name as string,
                blobType: p.blobType as string | undefined,
                contentLength: p.contentLength as number | undefined,
                contentType: ((p.contentSettings as Record<string, unknown>)
                  ?.contentType as string | undefined) ?? null,
                lastModified: p.lastModified as string | undefined,
              };
            }),
            truncated: listed.truncated,
            ...(listed.nextMarker ? { nextMarker: listed.nextMarker } : {}),
            capturedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    uploadBlob: {
      description:
        "Upload a local file into a container — installer ISOs and machine images. Authenticates as the signed-in principal (--auth-mode login), which needs Storage Blob Data Contributor; Reader is not enough to write. Large files are chunked by the CLI, so allow a generous method timeout. dryRun defaults true (plan only, nothing uploaded); pass dryRun false to upload. With overwrite, the method first checks whether the blob exists; replacing an existing blob also needs confirm true.",
      arguments: UploadBlobArgs,
      execute: async (
        args: z.infer<typeof UploadBlobArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const blobName = args.blobName ||
          args.file.split("/").filter(Boolean).pop() as string;

        const cmdArgs = [
          "storage",
          "blob",
          "upload",
          "--account-name",
          args.name,
          "--container-name",
          args.container,
          "--file",
          args.file,
          "--name",
          blobName,
          "--auth-mode",
          "login",
        ];
        // Only an overwrite can replace data. Check (read-only) whether the
        // blob exists; replacing one needs confirm, a fresh upload does not.
        let replaces = false;
        if (args.overwrite) {
          cmdArgs.push("--overwrite", "true");
          const ex = (await az(
            [
              "storage",
              "blob",
              "exists",
              "--account-name",
              args.name,
              "--container-name",
              args.container,
              "--name",
              blobName,
              "--auth-mode",
              "login",
            ],
            g.subscriptionId,
            azOpts(context),
          )) as { exists?: boolean } | null;
          replaces = Boolean(ex?.exists);
          if (replaces) {
            requireConfirm(
              args,
              `storage_account.uploadBlob overwriting existing blob ${blobName}`,
            );
          }
        }

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "uploadBlob",
            target: `${args.name}-${args.container}-${blobName}`,
            destructive: replaces,
            calls: [azCall(cmdArgs, g.subscriptionId)],
            ...(replaces
              ? {
                note:
                  "Replaces an existing blob; a live run needs dryRun false and confirm true.",
              }
              : {}),
          });
        }

        context.logger.info(
          "Uploading {file} to {account}/{container}/{blob}",
          {
            file: args.file,
            account: args.name,
            container: args.container,
            blob: blobName,
          },
        );

        await az(cmdArgs, g.subscriptionId, azOpts(context));

        // Re-list so the stored blob inventory reflects the new artifact.
        const listed = await azListPaged(
          [
            "storage",
            "blob",
            "list",
            "--account-name",
            args.name,
            "--container-name",
            args.container,
            "--auth-mode",
            "login",
          ],
          LIST_PAGE,
          g.subscriptionId,
          azOpts(context),
        );
        const blobs = listed.items;

        const handle = await context.writeResource(
          "blobList",
          sanitizeInstanceName(`blobs-${args.name}-${args.container}`),
          {
            account: args.name,
            container: args.container,
            count: blobs.length,
            blobs: blobs.map((b) => {
              const p = (b.properties ?? {}) as Record<string, unknown>;
              return {
                name: b.name as string,
                blobType: p.blobType as string | undefined,
                contentLength: p.contentLength as number | undefined,
                contentType: ((p.contentSettings as Record<string, unknown>)
                  ?.contentType as string | undefined) ?? null,
                lastModified: p.lastModified as string | undefined,
              };
            }),
            truncated: listed.truncated,
            ...(listed.nextMarker ? { nextMarker: listed.nextMarker } : {}),
            capturedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    grantUpload: {
      description:
        "Ensure a private container exists and issue a short-lived user-delegation SAS limited to create+write on it, so a remote machine can upload (e.g. incident evidence) without holding any credential. Signed with the caller's Entra login (needs Storage Blob Delegator + Data Contributor), never an account key. The URL is stored as a sensitive field; it cannot read, list or delete. dryRun defaults true: plans the container create and the SAS request without creating anything or issuing a SAS; pass dryRun false to issue.",
      arguments: GrantUploadArgs,
      execute: async (
        args: z.infer<typeof GrantUploadArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const createArgs = [
          "storage",
          "container",
          "create",
          "--account-name",
          args.name,
          "--name",
          args.container,
          "--public-access",
          "off",
          "--auth-mode",
          "login",
        ];
        const expiry = new Date(Date.now() + args.minutes * 60_000)
          .toISOString().replace(/\.\d{3}Z$/, "Z");
        const sasArgs = [
          "storage",
          "container",
          "generate-sas",
          "--account-name",
          args.name,
          "--name",
          args.container,
          "--permissions",
          "cw",
          "--expiry",
          expiry,
          "--https-only",
          "--as-user",
          "--auth-mode",
          "login",
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "grantUpload",
            target: `${args.name}-${args.container}`,
            calls: [
              azCall(createArgs, g.subscriptionId),
              azCall(sasArgs, g.subscriptionId),
            ],
            note: "No container was created and no SAS was issued.",
          });
        }
        const created =
          (await az(createArgs, g.subscriptionId, azOpts(context))) as {
            created?: boolean;
          } | null;
        const sas =
          (await az(sasArgs, g.subscriptionId, azOpts(context))) as string;
        if (typeof sas !== "string" || !sas.includes("sig=")) {
          throw new Error("generate-sas returned no signature");
        }
        const handle = await context.writeResource(
          "uploadGrant",
          sanitizeInstanceName(`upload-${args.name}-${args.container}`),
          {
            account: args.name,
            container: args.container,
            containerCreated: Boolean(created?.created),
            permissions: "cw",
            expiresAt: expiry,
            uploadUrl:
              `https://${args.name}.blob.core.windows.net/${args.container}?${sas}`,
            issuedAt: new Date().toISOString(),
          },
        );
        // Never log the URL: it is a bearer credential until it expires.
        context.logger.info(
          "Upload grant for {account}/{container} (create+write) until {expiry}",
          { account: args.name, container: args.container, expiry },
        );
        return { dataHandles: [handle] };
      },
    },

    legalHold: {
      description:
        "Set, clear, or show a legal hold on a container (management plane; needs Contributor or Storage Account Contributor). While held, blobs cannot be deleted or overwritten by anyone — the evidence lock — and the hold never expires on its own. New blobs can still be added. Tags are 3-23 alphanumeric characters, e.g. case001. dryRun (default true) applies to set and clear only: the hold is read and the change planned, not sent; pass dryRun false to change it. clear lifts the evidence lock, so a live clear also needs confirm true. show is a read and ignores dryRun.",
      arguments: LegalHoldArgs,
      execute: async (
        args: z.infer<typeof LegalHoldArgs>,
        context: AzureMethodContext,
      ) => {
        if (args.action === "clear") {
          requireConfirm(args, "storage_account.legalHold clear");
        }
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const base = [
          "--account-name",
          args.name,
          "--container-name",
          args.container,
          "--resource-group",
          rg,
        ];
        if (args.action !== "show") {
          if (!args.tags.length) {
            throw new Error(`tags are required to ${args.action} a hold`);
          }
          const holdArgs = [
            "storage",
            "container",
            "legal-hold",
            args.action,
            ...base,
            "--tags",
            ...args.tags,
          ];
          if (args.dryRun) {
            const current = await az(
              ["storage", "container", "legal-hold", "show", ...base],
              g.subscriptionId,
              azOpts(context),
            );
            return await writePlannedChange(context, {
              method: "legalHold",
              target: `${args.name}-${args.container}`,
              destructive: args.action === "clear",
              calls: [azCall(holdArgs, g.subscriptionId)],
              current,
            });
          }
          await az(holdArgs, g.subscriptionId, azOpts(context));
        }
        const state = (await az(
          ["storage", "container", "legal-hold", "show", ...base],
          g.subscriptionId,
          azOpts(context),
        )) as { hasLegalHold?: boolean; tags?: { tag?: string }[] } | null;
        const tags = (state?.tags ?? []).map((t) => String(t.tag ?? ""))
          .filter(Boolean);
        const handle = await context.writeResource(
          "legalHold",
          sanitizeInstanceName(`hold-${args.name}-${args.container}`),
          {
            account: args.name,
            container: args.container,
            hasLegalHold: Boolean(state?.hasLegalHold),
            tags,
            action: args.action,
            checkedAt: new Date().toISOString(),
          },
        );
        context.logger.info(
          "Legal hold on {account}/{container}: {held} {tags}",
          {
            account: args.name,
            container: args.container,
            held: Boolean(state?.hasLegalHold),
            tags: tags.join(","),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    downloadBlob: {
      description:
        "Download one blob to a local file as the signed-in principal (--auth-mode login; needs Storage Blob Data Reader) and record its size and SHA256.",
      arguments: DownloadBlobArgs,
      execute: async (
        args: z.infer<typeof DownloadBlobArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        await az(
          [
            "storage",
            "blob",
            "download",
            "--account-name",
            args.name,
            "--container-name",
            args.container,
            "--name",
            args.blob,
            "--file",
            args.file,
            "--overwrite",
            "true",
            "--auth-mode",
            "login",
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const { bytes, sha256 } = await hashFile(args.file);
        const handle = await context.writeResource(
          "download",
          downloadInstanceName(args.name, args.container, args.blob),
          {
            account: args.name,
            container: args.container,
            blob: args.blob,
            file: args.file,
            bytes,
            sha256,
            downloadedAt: new Date().toISOString(),
          },
        );
        context.logger.info("Downloaded {blob} ({bytes} bytes, sha256 {sha})", {
          blob: args.blob,
          bytes,
          sha: sha256.slice(0, 16),
        });
        return { dataHandles: [handle] };
      },
    },

    getBlobServiceProperties: {
      description:
        "Read the account's blob service recovery settings — versioning, blob soft delete, container soft delete, change feed, point-in-time restore.",
      arguments: GetBlobServicePropertiesArgs,
      execute: async (
        args: z.infer<typeof GetBlobServicePropertiesArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const p = (await az(
          [
            "storage",
            "account",
            "blob-service-properties",
            "show",
            "--account-name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Record<string, unknown>;
        const handle = await context.writeResource(
          "blobServiceProperties",
          sanitizeInstanceName(`blobsvc-${args.name}`),
          toBlobServiceRecord(args.name, rg, p),
        );
        return { dataHandles: [handle] };
      },
    },

    setBlobDataProtection: {
      description:
        "Turn blob versioning and blob/container soft delete on or off for an account, so overwritten or deleted blobs can be recovered within the retention window. Only the settings you pass change. Versioning keeps every prior version until deleted, so it adds storage cost proportional to how often blobs are overwritten. dryRun defaults true.",
      arguments: SetBlobDataProtectionArgs,
      execute: async (
        args: z.infer<typeof SetBlobDataProtectionArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "storage",
          "account",
          "blob-service-properties",
          "update",
          "--account-name",
          args.name,
          "--resource-group",
          rg,
        ];
        const changed: string[] = [];
        if (args.versioning !== undefined) {
          cmdArgs.push("--enable-versioning", String(args.versioning));
          changed.push(`versioning=${args.versioning}`);
        }
        if (args.blobSoftDeleteDays !== undefined) {
          if (args.blobSoftDeleteDays === 0) {
            cmdArgs.push("--enable-delete-retention", "false");
          } else {
            cmdArgs.push(
              "--enable-delete-retention",
              "true",
              "--delete-retention-days",
              String(args.blobSoftDeleteDays),
            );
          }
          changed.push(`blobSoftDeleteDays=${args.blobSoftDeleteDays}`);
        }
        if (args.containerSoftDeleteDays !== undefined) {
          if (args.containerSoftDeleteDays === 0) {
            cmdArgs.push("--enable-container-delete-retention", "false");
          } else {
            cmdArgs.push(
              "--enable-container-delete-retention",
              "true",
              "--container-delete-retention-days",
              String(args.containerSoftDeleteDays),
            );
          }
          changed.push(
            `containerSoftDeleteDays=${args.containerSoftDeleteDays}`,
          );
        }
        if (changed.length === 0) {
          throw new Error(
            "setBlobDataProtection needs at least one of versioning, blobSoftDeleteDays, containerSoftDeleteDays",
          );
        }

        // Turning protection OFF is the destructive direction: it removes the
        // ability to recover overwritten or deleted blobs. A live run that
        // disables anything needs confirm true as well as dryRun false.
        const disables = args.versioning === false ||
          args.blobSoftDeleteDays === 0 || args.containerSoftDeleteDays === 0;
        if (disables) {
          requireConfirm(
            args,
            "storage_account.setBlobDataProtection (disabling versioning or soft delete)",
          );
        }

        if (args.dryRun) {
          const current = (await az(
            [
              "storage",
              "account",
              "blob-service-properties",
              "show",
              "--account-name",
              args.name,
              "--resource-group",
              rg,
            ],
            g.subscriptionId,
            azOpts(context),
          )) as Record<string, unknown>;
          return await writePlannedChange(context, {
            method: "setBlobDataProtection",
            target: args.name,
            destructive: disables,
            calls: [azCall(cmdArgs, g.subscriptionId)],
            current: toBlobServiceRecord(args.name, rg, current ?? {}),
            note: `Would set: ${changed.join(", ")}`,
          });
        }

        const p =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Record<
            string,
            unknown
          >;
        context.logger.info(
          "Set blob data protection on {account}: {changed}",
          {
            account: args.name,
            changed: changed.join(", "),
          },
        );
        const handle = await context.writeResource(
          "blobServiceProperties",
          sanitizeInstanceName(`blobsvc-${args.name}`),
          toBlobServiceRecord(args.name, rg, p),
        );
        return { dataHandles: [handle] };
      },
    },

    delete: {
      description:
        "Delete a storage account. dryRun defaults true; a live delete needs dryRun false AND confirm true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "storage_account.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "storage",
          "account",
          "delete",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--yes",
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "delete",
            target: args.name,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info("Deleted storage account {name}", {
          name: args.name,
        });
        return { dataHandles: [] };
      },
    },
  },
  checks: {
    "subscription-access": {
      description:
        "Verify the active az session can read the target subscription before changing blob data-protection settings.",
      labels: ["live"],
      appliesTo: ["setBlobDataProtection"],
      execute: async (context: AzureCheckContext) => {
        try {
          await az(["account", "show"], context.globalArgs.subscriptionId, {
            ...azOpts(context),
            timeoutMs: 60_000,
          });
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [
              `Subscription ${context.globalArgs.subscriptionId} is not reachable from the active az session: ${
                String(err)
              }`,
            ],
          };
        }
      },
    },
  },
};
