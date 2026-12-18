import { z } from "npm:zod@4.3.6";
import {
  az,
  azOpts,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  requireResourceGroup,
  sanitizeInstanceName,
} from "./_helpers.ts";

// Raw PostgreSQL flexible server record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const PostgresFlexibleServerSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    version: z.string().optional(),
    minorVersion: z.string().optional(),
    administratorLogin: z.string().optional(),
    fullyQualifiedDomainName: z.string().optional(),
    state: z.string().optional(),
    availabilityZone: z.string().optional(),
    sku: z.record(z.string(), z.unknown())
      .optional(),
    storage: z.record(z.string(), z.unknown())
      .optional(),
    backup: z.record(z.string(), z.unknown())
      .optional(),
    highAvailability: z.record(z.string(), z.unknown())
      .optional(),
    network: z.record(z.string(), z.unknown())
      .optional(),
    authConfig: z.record(z.string(), z.unknown()).optional(),
    dataEncryption: z.record(z.string(), z.unknown()).optional(),
    maintenanceWindow: z.record(z.string(), z.unknown()).optional(),
    replicationRole: z.string().nullable().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

// Raw PostgreSQL flexible server record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const PostgresDatabaseSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    resourceGroup: z.string().optional(),
    charset: z.string().optional(),
    collation: z.string().optional(),
  })
  .passthrough();

// Raw PostgreSQL flexible server record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const PostgresFirewallRuleSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    resourceGroup: z.string().optional(),
    startIpAddress: z.string().optional(),
    endIpAddress: z.string().optional(),
  })
  .passthrough();

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("Flexible server name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Flexible server name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const ListDatabasesArgs = z.object({
  serverName: z.string().describe("Flexible server name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const ListFirewallRulesArgs = z.object({
  serverName: z.string().describe("Flexible server name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

/**
 * `@dougschaefer/azure-postgres-flexible-server` model — Azure Database
 * for PostgreSQL Flexible Server inventory, wrapping the `az postgres
 * flexible-server` CLI. list enumerates flexible servers across a
 * resource group or the whole subscription with engine version, SKU /
 * compute tier (Burstable, GeneralPurpose, MemoryOptimized), storage
 * size and tier, provisioning state, fully-qualified domain name,
 * backup retention and geo-redundancy, high-availability mode, and
 * network exposure (public access vs. delegated-subnet / private DNS).
 * get and sync return or refresh a single server. listDatabases and
 * listFirewallRules are read-only sub-listers over a given server's
 * databases and firewall (public-access) rules. This is intentionally
 * a read-only inventory surface — server/database/firewall creation,
 * deletion, and restart are out of scope; use the `az postgres
 * flexible-server` CLI directly for those. Note this targets the
 * FLEXIBLE server offering, not the retired single-server one.
 */
export const model = {
  type: "@dougschaefer/azure-postgres-flexible-server",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description: "No-op upgrade; globalArguments unchanged",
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
      description: "Azure Database for PostgreSQL Flexible Server",
      schema: PostgresFlexibleServerSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    database: {
      description: "Database hosted on a PostgreSQL flexible server",
      schema: PostgresDatabaseSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    firewallRule: {
      description:
        "Firewall (public-access) rule on a PostgreSQL flexible server",
      schema: PostgresFirewallRuleSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    list: {
      description:
        "List all PostgreSQL flexible servers in a resource group (or all in the subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["postgres", "flexible-server", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const servers =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} PostgreSQL flexible servers", {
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

    get: {
      description: "Get a single PostgreSQL flexible server.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("get: reading {target}", { target: args.name });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const server = await az(
          [
            "postgres",
            "flexible-server",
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

    sync: {
      description:
        "Refresh the stored state of a PostgreSQL flexible server without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const server = await az(
          [
            "postgres",
            "flexible-server",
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
        context.logger.info("Synced PostgreSQL flexible server {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    listDatabases: {
      description: "List all databases on a PostgreSQL flexible server.",
      arguments: ListDatabasesArgs,
      execute: async (
        args: z.infer<typeof ListDatabasesArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const dbs = (await az(
          [
            "postgres",
            "flexible-server",
            "db",
            "list",
            "--server-name",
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

    listFirewallRules: {
      description:
        "List all firewall (public-access) rules on a PostgreSQL flexible server.",
      arguments: ListFirewallRulesArgs,
      execute: async (
        args: z.infer<typeof ListFirewallRulesArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const rules = (await az(
          [
            "postgres",
            "flexible-server",
            "firewall-rule",
            "list",
            "--server-name",
            args.serverName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Found {count} firewall rules on {server}", {
          count: rules.length,
          server: args.serverName,
        });

        const handles = [];
        for (const rule of rules) {
          const instanceName = `${args.serverName}--${rule.name as string}`;
          const handle = await context.writeResource(
            "firewallRule",
            sanitizeInstanceName(instanceName),
            rule,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },
  },
};
