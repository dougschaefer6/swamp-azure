import { z } from "npm:zod@4.3.6";
import {
  az,
  azCall,
  azOpts,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  ConfirmArg,
  DryRunArg,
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

// Raw Azure SQL record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const SqlServerSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    fullyQualifiedDomainName: z.string().optional(),
    administratorLogin: z.string().optional(),
    version: z.string().optional(),
    state: z.string().optional(),
    publicNetworkAccess: z.string().optional(),
    minimalTlsVersion: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

// Raw Azure SQL record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const SqlDatabaseSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    sku: z.record(z.string(), z.unknown())
      .optional(),
    status: z.string().optional(),
    maxSizeBytes: z.number().optional(),
    collation: z.string().optional(),
    zoneRedundant: z.boolean().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

const ListServersArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetServerArgs = z.object({
  name: z.string().describe("SQL server name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncServerArgs = z.object({
  name: z.string().describe("SQL server name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncDatabaseArgs = z.object({
  name: z.string().describe("Database name"),
  serverName: z.string().describe("SQL server name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateServerArgs = z.object({
  name: z
    .string()
    .describe(
      "SQL server name (globally unique, becomes <name>.database.windows.net)",
    ),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region, e.g. eastus2"),
  adminUser: z.string().describe("Server admin username"),
  adminPassword: z
    .string()
    .meta({ sensitive: true })
    .describe(
      "Server admin password. Use: ${{ vault.get('azure', 'SQL_ADMIN_PASSWORD') }}",
    ),
  minimalTlsVersion: z
    .enum(["1.2", "1.3"])
    .optional()
    .describe(
      "Minimum TLS version for inbound connections: 1.2 or 1.3. TLS 1.0 and 1.1 are retired for Azure SQL and are not offered.",
    ),
  publicNetworkAccess: z
    .enum(["Enabled", "Disabled"])
    .optional()
    .describe("Enable or disable public network access"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: z.boolean().default(false).describe(
    "Needed (with dryRun false) only when the server already exists and a declared setting (minimal TLS, public network access, tags) differs: those settings are changed in place with sql server update.",
  ),
});

const DeleteServerArgs = z.object({
  name: z.string().describe("SQL server name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const ListDatabasesArgs = z.object({
  serverName: z.string().describe("SQL server name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const GetDatabaseArgs = z.object({
  name: z.string().describe("Database name"),
  serverName: z.string().describe("SQL server name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateDatabaseArgs = z.object({
  name: z.string().describe("Database name"),
  serverName: z.string().describe("SQL server name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  edition: z
    .enum([
      "Basic",
      "Standard",
      "Premium",
      "GeneralPurpose",
      "BusinessCritical",
      "Hyperscale",
    ])
    .optional()
    .describe("Database edition/tier"),
  computeModel: z
    .enum(["Provisioned", "Serverless"])
    .optional()
    .describe("Compute model (GeneralPurpose only)"),
  maxSizeGb: z
    .number()
    .optional()
    .describe("Maximum database size in GB"),
  zoneRedundant: z
    .boolean()
    .optional()
    .describe("Enable zone redundancy"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Needed only when the database already exists and a declared field differs: the live run then applies just those fields with az sql db update. Moving into or out of Hyperscale is refused.",
  ),
});

const DeleteDatabaseArgs = z.object({
  name: z.string().describe("Database name"),
  serverName: z.string().describe("SQL server name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * `@dougschaefer/azure-sql` model — Azure SQL logical-server and
 * database lifecycle, wrapping the `az sql` CLI. Server methods
 * (listServers, getServer, syncServer, createServer, deleteServer)
 * cover the SQL logical-server resource with its FQDN, admin login,
 * version, public-network-access setting, and minimal TLS version.
 * Database methods (listDatabases, getDatabase, syncDatabase,
 * createDatabase, deleteDatabase) operate on the databases hosted on
 * a logical server with SKU/tier, max size, collation, and zone-
 * redundancy. Useful as the inventory and provisioning surface for
 * application database servers and their data plane;
 * pair with the private-endpoint model to remove public exposure.
 */
export const model = {
  type: "@dougschaefer/azure-sql",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. globalArguments unchanged, so stored attributes carry over as-is. createServer minimalTlsVersion now accepts 1.2 or 1.3; the retired 1.0 and 1.1 are rejected before any call. " +
        "createServer reads the server first: an identical server sends nothing (the admin password is never compared or stored); a differing TLS floor, public network access or declared tag is changed with sql server update (confirm true); a different admin login or location is refused; " +
        "a read error other than not found stops the method. The plan target is now <rg>/<name>. " +
        "createDatabase reads the database first: an identical database sends nothing; a differing edition, compute model, max size, zone redundancy or declared tag is applied with sql db update (confirm true), moving into or out of Hyperscale is refused, and the full create is never re-sent. Its plan target is now <rg>/<server>/<database>.",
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
    server: {
      description: "Azure SQL logical server",
      schema: SqlServerSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    database: {
      description: "Azure SQL database",
      schema: SqlDatabaseSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    listServers: {
      description:
        "List all SQL servers in a resource group (or all in the subscription).",
      arguments: ListServersArgs,
      execute: async (
        args: z.infer<typeof ListServersArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["sql", "server", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const servers =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} SQL servers", {
          count: servers.length,
        });

        const handles = [];
        for (const server of servers) {
          const handle = await context.writeResource(
            "server",
            sanitizeInstanceName(server.name as string),
            server,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getServer: {
      description: "Get a single SQL server.",
      arguments: GetServerArgs,
      execute: async (
        args: z.infer<typeof GetServerArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("getServer: reading {target}", {
          target: args.name,
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const server = await az(
          [
            "sql",
            "server",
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
          "server",
          sanitizeInstanceName(args.name),
          server,
        );
        return { dataHandles: [handle] };
      },
    },

    syncServer: {
      description:
        "Refresh the stored state of a SQL server without making changes.",
      arguments: SyncServerArgs,
      execute: async (
        args: z.infer<typeof SyncServerArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const server = await az(
          [
            "sql",
            "server",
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
          "server",
          sanitizeInstanceName(args.name),
          server,
        );
        context.logger.info("Synced SQL server {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    syncDatabase: {
      description:
        "Refresh the stored state of a database without making changes.",
      arguments: SyncDatabaseArgs,
      execute: async (
        args: z.infer<typeof SyncDatabaseArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const db = await az(
          [
            "sql",
            "db",
            "show",
            "--name",
            args.name,
            "--server",
            args.serverName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );

        const instanceName = `${args.serverName}--${args.name}`;
        const handle = await context.writeResource(
          "database",
          sanitizeInstanceName(instanceName),
          db,
        );
        context.logger.info("Synced database {name} on {server}", {
          name: args.name,
          server: args.serverName,
        });
        return { dataHandles: [handle] };
      },
    },

    createServer: {
      description:
        "Create an Azure SQL logical server. dryRun defaults true (plan only); pass dryRun false to apply.",
      arguments: CreateServerArgs,
      execute: async (
        args: z.infer<typeof CreateServerArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "sql",
          "server",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--admin-user",
          args.adminUser,
          "--admin-password",
          args.adminPassword,
        ];

        if (args.minimalTlsVersion) {
          cmdArgs.push("--minimal-tls-version", args.minimalTlsVersion);
        }
        if (args.publicNetworkAccess) {
          cmdArgs.push(
            "--public-network-access",
            args.publicNetworkAccess,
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
              "sql",
              "server",
              "show",
              "--name",
              args.name,
              "--resource-group",
              rg,
            ],
            g.subscriptionId,
            azOpts(context),
          );
        // The admin password is never compared or stored: an existing server
        // keeps its password (rotate it with a deliberate update).
        const { dataHandles } = await convergeCreate(context, args, {
          method: "createServer",
          target: `${rg}/${args.name}`,
          what: `SQL server ${rg}/${args.name}`,
          read: async () => (await show()) as Record<string, unknown> | null,
          desired: {
            location: args.location.replace(/\s+/g, ""),
            adminUser: args.adminUser,
            minimalTlsVersion: args.minimalTlsVersion,
            publicNetworkAccess: args.publicNetworkAccess,
            tags: declaredTags(args.tags),
          },
          compare: {
            view: (c) => ({
              location: String(c.location ?? "").replace(/\s+/g, ""),
              adminUser: c.administratorLogin,
              minimalTlsVersion: c.minimalTlsVersion,
              publicNetworkAccess: c.publicNetworkAccess,
              tags: c.tags ?? {},
            }),
          },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          reread: show,
          childConfig:
            "its databases, firewall rules, Entra admin and auditing settings",
          applyDiff: (diff) => {
            const bad = firstNonUpdatable(diff, [
              "minimalTlsVersion",
              "publicNetworkAccess",
              "tags.",
            ]);
            if (bad) {
              return {
                refuse: `${bad} cannot be changed on an existing server`,
              };
            }
            const upd = [
              "sql",
              "server",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
            ];
            const has = (p: string) => diff.some((d) => d.path === p);
            if (has("minimalTlsVersion") && args.minimalTlsVersion) {
              upd.push("--minimal-tls-version", args.minimalTlsVersion);
            }
            if (has("publicNetworkAccess") && args.publicNetworkAccess) {
              upd.push(
                "--enable-public-network",
                String(args.publicNetworkAccess === "Enabled"),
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
              "server",
              sanitizeInstanceName(args.name),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    deleteServer: {
      description:
        "Delete an Azure SQL logical server and all its databases. dryRun defaults true; a live delete needs dryRun false AND confirm true.",
      arguments: DeleteServerArgs,
      execute: async (
        args: z.infer<typeof DeleteServerArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "sql.deleteServer");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "sql",
          "server",
          "delete",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--yes",
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteServer",
            target: args.name,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info("Deleted SQL server {name}", {
          name: args.name,
        });
        return { dataHandles: [] };
      },
    },

    // --- Database operations ---

    listDatabases: {
      description: "List all databases on a SQL server.",
      arguments: ListDatabasesArgs,
      execute: async (
        args: z.infer<typeof ListDatabasesArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const dbs = (await az(
          [
            "sql",
            "db",
            "list",
            "--server",
            args.serverName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} databases on {server}", {
          count: dbs.length,
          server: args.serverName,
        });

        const handles = [];
        for (const db of dbs) {
          const instanceName = `${args.serverName}--${db.name as string}`;
          const handle = await context.writeResource(
            "database",
            sanitizeInstanceName(instanceName),
            db,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    getDatabase: {
      description: "Get a single database on a SQL server.",
      arguments: GetDatabaseArgs,
      execute: async (
        args: z.infer<typeof GetDatabaseArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("getDatabase: reading {target}", {
          target: args.name,
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const db = await az(
          [
            "sql",
            "db",
            "show",
            "--name",
            args.name,
            "--server",
            args.serverName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );

        const instanceName = `${args.serverName}--${args.name}`;
        const handle = await context.writeResource(
          "database",
          sanitizeInstanceName(instanceName),
          db,
        );
        return { dataHandles: [handle] };
      },
    },

    createDatabase: {
      description:
        "Create a database on a SQL server. dryRun defaults true (plan only); pass dryRun false to apply.",
      arguments: CreateDatabaseArgs,
      execute: async (
        args: z.infer<typeof CreateDatabaseArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "sql",
          "db",
          "create",
          "--name",
          args.name,
          "--server",
          args.serverName,
          "--resource-group",
          rg,
        ];

        if (args.edition) {
          cmdArgs.push("--edition", args.edition);
        }
        if (args.computeModel) {
          cmdArgs.push("--compute-model", args.computeModel);
        }
        if (args.maxSizeGb) {
          cmdArgs.push("--max-size", `${args.maxSizeGb * 1073741824}`);
        }
        if (args.zoneRedundant !== undefined) {
          cmdArgs.push(
            "--zone-redundant",
            args.zoneRedundant.toString(),
          );
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const showDb = () =>
          az(
            [
              "sql",
              "db",
              "show",
              "--name",
              args.name,
              "--server",
              args.serverName,
              "--resource-group",
              rg,
            ],
            g.subscriptionId,
            azOpts(context),
          ) as Promise<Record<string, unknown> | null>;

        const instanceName = `${args.serverName}--${args.name}`;
        const { dataHandles } = await convergeCreate<Record<string, unknown>>(
          context,
          args,
          {
            method: "createDatabase",
            target: `${rg}/${args.serverName}/${args.name}`,
            what: `Database ${args.serverName}/${args.name}`,
            read: showDb,
            desired: {
              edition: args.edition,
              computeModel: args.computeModel,
              maxSizeBytes: args.maxSizeGb === undefined
                ? undefined
                : args.maxSizeGb * 1073741824,
              zoneRedundant: args.zoneRedundant,
              tags: declaredTags(args.tags),
            },
            compare: {
              view: (cur) => ({
                edition: cur.edition,
                computeModel: String(cur.kind ?? "").toLowerCase().includes(
                    "serverless",
                  )
                  ? "Serverless"
                  : "Provisioned",
                maxSizeBytes: cur.maxSizeBytes,
                zoneRedundant: cur.zoneRedundant ?? false,
                tags: cur.tags ?? {},
              }),
            },
            calls: [azCall(cmdArgs, g.subscriptionId)],
            write: async () => {
              const db = await az(cmdArgs, g.subscriptionId, azOpts(context));
              context.logger.info("Created database {name} on {server}", {
                name: args.name,
                server: args.serverName,
              });
              return db;
            },
            applyDiff: (diff, cur) => {
              const bad = firstNonUpdatable(diff, [
                "edition",
                "computeModel",
                "maxSizeBytes",
                "zoneRedundant",
                "tags.",
              ]);
              if (bad) return { refuse: `${bad} cannot change in place` };
              const paths = diff.map((d) => d.path);
              if (
                paths.includes("edition") &&
                (String(cur.edition) === "Hyperscale" ||
                  args.edition === "Hyperscale")
              ) {
                return {
                  refuse:
                    "moving a database into or out of Hyperscale is a one-way migration, not an in-place update",
                };
              }
              const upd = [
                "sql",
                "db",
                "update",
                "--name",
                args.name,
                "--server",
                args.serverName,
                "--resource-group",
                rg,
              ];
              if (paths.includes("edition")) {
                upd.push("--edition", args.edition!);
              }
              if (paths.includes("computeModel")) {
                upd.push("--compute-model", args.computeModel!);
              }
              if (paths.includes("maxSizeBytes")) {
                upd.push("--max-size", `${args.maxSizeGb! * 1073741824}`);
              }
              if (paths.includes("zoneRedundant")) {
                upd.push("--zone-redundant", String(args.zoneRedundant));
              }
              upd.push(...tagSetArgs(diff));
              return {
                calls: [azCall(upd, g.subscriptionId)],
                write: () => az(upd, g.subscriptionId, azOpts(context)),
              };
            },
            childConfig:
              "its backup retention, auditing, geo-replication links and data",
            persist: (db) =>
              context.writeResource(
                "database",
                sanitizeInstanceName(instanceName),
                db,
              ),
          },
        );
        return { dataHandles };
      },
    },

    deleteDatabase: {
      description:
        "Delete a database from a SQL server. dryRun defaults true; a live delete needs dryRun false AND confirm true.",
      arguments: DeleteDatabaseArgs,
      execute: async (
        args: z.infer<typeof DeleteDatabaseArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "sql.deleteDatabase");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "sql",
          "db",
          "delete",
          "--name",
          args.name,
          "--server",
          args.serverName,
          "--resource-group",
          rg,
          "--yes",
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteDatabase",
            target: `${args.serverName}--${args.name}`,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info("Deleted database {name} from {server}", {
          name: args.name,
          server: args.serverName,
        });

        return { dataHandles: [] };
      },
    },
  },
};
