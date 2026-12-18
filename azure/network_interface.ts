import { z } from "npm:zod@4.3.6";
import {
  az,
  azOpts,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  requireResourceGroup,
} from "./_helpers.ts";
import { resourceGroupOf, rgScopedName } from "./_rg_scoped.ts";

// Raw NIC record: declared fields are the ones read by this extension and its
// workflows; the rest of the payload is kept verbatim.
const NetworkInterfaceSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    macAddress: z.string().optional().nullable(),
    enableIPForwarding: z.boolean().optional(),
    ipConfigurations: z.array(z.record(z.string(), z.unknown())).optional(),
    networkSecurityGroup: z.record(z.string(), z.unknown()).optional()
      .nullable(),
    virtualMachine: z.record(z.string(), z.unknown()).optional().nullable(),
    dnsSettings: z.record(z.string(), z.unknown()).optional().nullable(),
    provisioningState: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional().nullable(),
  })
  .passthrough();

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("Network interface (NIC) name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Network interface (NIC) name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

/**
 * `@dougschaefer/azure-network-interface` model — read-only view of
 * Azure network interfaces (NICs), wrapping the `az network nic` CLI.
 * list enumerates NICs across a resource group (or the whole
 * subscription) and get/sync return or refresh one NIC. Each NIC
 * exposes its MAC address, IP forwarding flag, per-`ipConfiguration`
 * private IP (with allocation method), attached subnet id and public
 * IP id, the associated network security group id
 * (`networkSecurityGroup.id`), the attached virtual machine id
 * (`virtualMachine.id`), and DNS settings. This model is deliberately
 * read-only — NIC creation, IP-config edits, and NSG/VM attach or
 * detach are out of scope; use the `az network nic` CLI directly for
 * those.
 */
export const model = {
  type: "@dougschaefer/azure-network-interface",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Instance names are now <resourceGroup>--<name>, so same-named NICs in different resource groups no longer overwrite each other; records under the old name-only instance names stop being refreshed (callers that read records by spec are unaffected). globalArguments unchanged.",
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
    networkInterface: {
      description: "Azure network interface (NIC)",
      schema: NetworkInterfaceSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    list: {
      description:
        "List all network interfaces in a resource group (or all in the subscription if no resource group specified).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "network_interface.list",
        });
        const g = context.globalArgs;
        const cmdArgs = ["network", "nic", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const nics =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} network interfaces", {
          count: nics.length,
        });

        const handles = [];
        for (const nic of nics) {
          const handle = await context.writeResource(
            "networkInterface",
            rgScopedName(resourceGroupOf(nic, rg), nic.name as string),
            nic,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single network interface by name.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "network_interface.get",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const nic = await az(
          [
            "network",
            "nic",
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
          "networkInterface",
          rgScopedName(rg, args.name),
          nic,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a network interface without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("Running {method}", {
          method: "network_interface.sync",
        });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const nic = await az(
          [
            "network",
            "nic",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        context.logger.info("Synced network interface {name}", {
          name: args.name,
        });
        const handle = await context.writeResource(
          "networkInterface",
          rgScopedName(rg, args.name),
          nic,
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
