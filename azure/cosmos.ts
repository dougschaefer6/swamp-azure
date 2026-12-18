import { z } from "npm:zod@4.3.6";
import {
  az,
  azOpts,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  requireResourceGroup,
  sanitizeInstanceName,
} from "./_helpers.ts";

// Raw Cosmos DB record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const CosmosAccountSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string().optional(),
    resourceGroup: z.string().optional(),
    kind: z.string().optional(),
    documentEndpoint: z.string().optional(),
    enableFreeTier: z.boolean().nullish(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

// Raw Cosmos DB record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const CosmosDatabaseSchema = z
  .object({
    id: z.string(),
    name: z.string().nullish(),
    resourceGroup: z.string().optional(),
  })
  .passthrough();

// Raw Cosmos DB record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const CosmosContainerSchema = z
  .object({
    id: z.string(),
    name: z.string().nullish(),
    resourceGroup: z.string().optional(),
  })
  .passthrough();

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("Cosmos DB account name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Cosmos DB account name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const ListDatabasesArgs = z.object({
  accountName: z.string().describe("Cosmos DB account name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const ListContainersArgs = z.object({
  accountName: z.string().describe("Cosmos DB account name"),
  databaseName: z.string().describe("SQL API database name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

/**
 * `@dougschaefer/azure-cosmos` model — read-only inventory of Azure
 * Cosmos DB accounts and their SQL (Core) API databases and
 * containers, wrapping the `az cosmosdb` CLI. list enumerates database
 * accounts across a subscription or resource group; get and sync
 * return or refresh one account; listDatabases and listContainers walk
 * the SQL API hierarchy beneath an account. This model covers the SQL
 * (Core) API surface only — Mongo, Cassandra, Gremlin, and Table
 * enumeration, along with account lifecycle (create/delete are
 * long-running ARM operations), are out of scope for now. Keys and
 * connection strings are deliberately excluded: secrets belong in
 * swamp vaults and never flow through model data.
 */
export const model = {
  type: "@dougschaefer/azure-cosmos",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "globalArguments unchanged. Child records are now joined with a double hyphen so names are unambiguous: database records are named <account>--<database> and container records <account>--<database>--<container>.",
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
    account: {
      description: "Azure Cosmos DB database account",
      schema: CosmosAccountSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    database: {
      description: "Azure Cosmos DB SQL API database",
      schema: CosmosDatabaseSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    container: {
      description: "Azure Cosmos DB SQL API container",
      schema: CosmosContainerSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    list: {
      description:
        "List Cosmos DB database accounts in a resource group (or subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["cosmosdb", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const accounts =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} Cosmos DB accounts", {
          count: accounts.length,
        });

        const handles = [];
        for (const account of accounts) {
          const handle = await context.writeResource(
            "account",
            sanitizeInstanceName(account.name as string),
            account,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single Cosmos DB database account.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("get: reading {target}", { target: args.name });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const account = await az(
          [
            "cosmosdb",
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
          "account",
          sanitizeInstanceName(args.name),
          account,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a Cosmos DB account without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const account = await az(
          [
            "cosmosdb",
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
          "account",
          sanitizeInstanceName(args.name),
          account,
        );
        context.logger.info("Synced Cosmos DB account {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    listDatabases: {
      description: "List the SQL API databases under a Cosmos DB account.",
      arguments: ListDatabasesArgs,
      execute: async (
        args: z.infer<typeof ListDatabasesArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const databases = (await az(
          [
            "cosmosdb",
            "sql",
            "database",
            "list",
            "--account-name",
            args.accountName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} SQL databases on {account}", {
          count: databases.length,
          account: args.accountName,
        });

        const handles = [];
        for (const db of databases) {
          // The CLI returns the database name in the `id` field.
          const dbName = (db.name ?? db.id) as string;
          const handle = await context.writeResource(
            "database",
            sanitizeInstanceName(`${args.accountName}--${dbName}`),
            db,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    listContainers: {
      description:
        "List the SQL API containers under a Cosmos DB SQL database.",
      arguments: ListContainersArgs,
      execute: async (
        args: z.infer<typeof ListContainersArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const containers = (await az(
          [
            "cosmosdb",
            "sql",
            "container",
            "list",
            "--account-name",
            args.accountName,
            "--database-name",
            args.databaseName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info(
          "Found {count} SQL containers in {account}/{database}",
          {
            count: containers.length,
            account: args.accountName,
            database: args.databaseName,
          },
        );

        const handles = [];
        for (const container of containers) {
          const containerName = (container.name ?? container.id) as string;
          const handle = await context.writeResource(
            "container",
            sanitizeInstanceName(
              `${args.accountName}--${args.databaseName}--${containerName}`,
            ),
            container,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },
  },
};
