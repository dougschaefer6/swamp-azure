import { z } from "npm:zod@4.3.6";
import {
  convergeCreate,
  declaredTags,
  firstNonUpdatable,
} from "./_converge_create.ts";
import { deletionResource, idempotentDelete } from "./_rg_scoped.ts";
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

// Raw SSH public key record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const SshKeySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    publicKey: z.string().optional().nullable(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("SSH public key name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("SSH public key name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("SSH public key name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region, e.g. eastus2"),
  publicKey: z
    .string()
    .describe(
      "SSH public key content (e.g. starting with 'ssh-rsa AAAA…' or 'ssh-ed25519 AAAA…')",
    ),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "Needed (with dryRun false) only when a key of this name already exists and differs from the requested location, public key or tags: create would change it in place.",
    ),
});

const DeleteArgs = z.object({
  name: z.string().describe("SSH public key name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * The one instance name for SSH public key: resource group plus name, because the
 * name is only unique within a resource group (a subscription-wide list
 * would otherwise overwrite same-named SSH public keys from different groups).
 */
function sshKeyInstanceName(
  resourceGroup: unknown,
  ...names: string[]
): string {
  return sanitizeInstanceName(
    [String(resourceGroup ?? ""), ...names].join("--"),
  );
}

/**
 * `@dougschaefer/azure-ssh-key` model — SSH public key lifecycle for
 * Azure (Microsoft.Compute/sshPublicKeys) wrapping the `az sshkey` CLI.
 * list enumerates keys in a resource group or subscription-wide. get
 * and sync return or refresh a single key. create provisions a new
 * key with a supplied public-key PEM and optional tags. delete removes
 * a key. Used by VM provisioning workflows that need a pre-registered
 * SSH key resource (referenced by ID from `azure-vm` create), keeping
 * key material out of VM custom data and centralizing key rotation.
 */
export const model = {
  type: "@dougschaefer/azure-ssh-key",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "create reads the key first: an identical key sends nothing and a read error other than not found stops the method. Only declared tag keys are compared; a differing declared tag is merged into the key's tags with sshkey update (confirm true). A different public key or location is refused: replacing key material is a deliberate delete and recreate. delete reads first and writes a deletion record (deleted or alreadyAbsent); Deleted is logged only when a key existed. " +
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. globalArguments unchanged, so stored attributes carry over as-is. " +
        "Instance names are now <resourceGroup>--<key> (lowercased) for list, get, sync and create, so same-named keys in different resource groups no longer overwrite each other; read existing data under the new names after the next list or get. " +
        "Dry-run plannedChange records are now named with the resource group (method-<rg>-<name>), so same-named dry runs in different resource groups no longer overwrite each other.",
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
    deletion: deletionResource,
    sshKey: {
      description: "Azure SSH public key resource",
      schema: SshKeySchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all SSH public keys in a resource group (or all in the subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["sshkey", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const keys =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} SSH public keys", {
          count: keys.length,
        });

        const handles = [];
        for (const key of keys) {
          const handle = await context.writeResource(
            "sshKey",
            sshKeyInstanceName(key.resourceGroup, key.name as string),
            key,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single SSH public key by name.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("get: reading {target}", { target: args.name });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const key = await az(
          [
            "sshkey",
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
          "sshKey",
          sshKeyInstanceName(rg, args.name),
          key,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of an SSH public key without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const key = await az(
          [
            "sshkey",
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
          "sshKey",
          sshKeyInstanceName(rg, args.name),
          key,
        );
        context.logger.info("Synced SSH public key {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create an SSH public key resource. dryRun defaults true (plan only); pass dryRun false to apply.",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "sshkey",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--public-key",
          args.publicKey,
        ];

        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const show = () =>
          az(
            ["sshkey", "show", "--name", args.name, "--resource-group", rg],
            g.subscriptionId,
            azOpts(context),
          );
        const { dataHandles } = await convergeCreate(context, args, {
          method: "create",
          target: `${rg}/${args.name}`,
          what: `SSH public key ${rg}/${args.name}`,
          read: async () => (await show()) as Record<string, unknown> | null,
          desired: {
            location: args.location.replace(/\s+/g, "").toLowerCase(),
            publicKey: args.publicKey.trim(),
            tags: declaredTags(args.tags),
          },
          // Public key material is compared exactly.
          compare: {
            caseInsensitive: false,
            view: (c) => ({
              location: String(c.location ?? "").replace(/\s+/g, "")
                .toLowerCase(),
              publicKey: String(c.publicKey ?? "").trim(),
              tags: c.tags ?? {},
            }),
          },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          childConfig: "the key material every VM provisioned from it trusts",
          applyDiff: (diff, current) => {
            const bad = firstNonUpdatable(diff, ["tags."]);
            if (bad) {
              return {
                refuse: bad === "publicKey"
                  ? "its public key differs (replacing key material is not done by a create; delete and recreate the key deliberately)"
                  : `${bad} cannot be changed on an existing SSH key`,
              };
            }
            // `az sshkey update --tags` replaces the whole tag set, so send
            // the current tags merged with the declared ones: tags the key
            // already carries are kept.
            const merged = {
              ...((current.tags ?? {}) as Record<string, string>),
              ...(args.tags ?? {}),
            };
            const upd = [
              "sshkey",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
              "--tags",
              ...Object.entries(merged).map(([k, v]) => `${k}=${v}`),
            ];
            return {
              calls: [azCall(upd, g.subscriptionId)],
              write: () => az(upd, g.subscriptionId, azOpts(context)),
            };
          },
          reread: show,
          persist: (record) =>
            context.writeResource(
              "sshKey",
              sshKeyInstanceName(rg, args.name),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    delete: {
      description:
        "Delete an SSH public key resource. dryRun defaults true; a live delete needs dryRun false AND confirm true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "ssh_key.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "sshkey",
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
            target: `${rg}/${args.name}`,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        return await idempotentDelete(context, {
          resourceType: "sshKey",
          target: args.name,
          resourceGroup: rg,
          instanceName: sshKeyInstanceName(rg, args.name),
          // Read first so "Deleted" is only reported when a key existed.
          run: async () => {
            await az(
              ["sshkey", "show", "--name", args.name, "--resource-group", rg],
              g.subscriptionId,
              azOpts(context),
            );
            await az(cmdArgs, g.subscriptionId, azOpts(context));
          },
        });
      },
    },
  },
};
