import { z } from "npm:zod@4.3.6";
import {
  convergeCreate,
  declaredTags,
  firstNonUpdatable,
  tagSetArgs,
} from "./_converge_create.ts";
import {
  az,
  azCall,
  azOpts,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  ConfirmArg,
  DryRunArg,
  isAzNotFound,
  plannedChangeResource,
  requireConfirm,
  requireResourceGroup,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";

// Raw managed identity record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const ManagedIdentitySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    clientId: z.string().optional(),
    principalId: z.string().optional(),
    tenantId: z.string().optional(),
    type: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

// Raw managed identity record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const FederatedCredentialSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    issuer: z.string().optional(),
    subject: z.string().nullish(),
    audiences: z.array(z.string()).optional(),
  })
  .passthrough();

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("Identity name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("Identity name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("Identity name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "Needed (with dryRun false) only when an identity of this name already exists and a declared tag differs: the live run then sets just those tags (other tags are kept).",
    ),
});

const UpdateArgs = z.object({
  name: z.string().describe("Identity name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  tags: z
    .record(z.string(), z.string())
    .describe(
      "Tags to set as key=value pairs. Each is set with --set tags.<key>=<value> (other tags are kept); at least one is required, and keys may not contain a dot.",
    ),
  dryRun: DryRunArg,
});

const ListFederatedCredentialsArgs = z.object({
  identityName: z.string().describe("Managed identity name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateFederatedCredentialArgs = z.object({
  identityName: z.string().describe("Managed identity name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  name: z.string().describe("Federated credential name"),
  issuer: z
    .string()
    .describe(
      "OIDC issuer URL, e.g. https://token.actions.githubusercontent.com",
    ),
  subject: z
    .string()
    .optional()
    .describe(
      "Exact subject claim to match, e.g. repo:org/repo:ref:refs/heads/main. Mutually exclusive with claimsMatchingExpression.",
    ),
  claimsMatchingExpression: z
    .string()
    .optional()
    .describe(
      "Wildcard claims-matching expression instead of an exact subject, e.g. claims['sub'] matches 'repo:org/*:ref:refs/heads/*' (az CLI 2.87+, preview). Mutually exclusive with subject.",
    ),
  audiences: z
    .array(z.string())
    .optional()
    .describe(
      "Token audiences; defaults to api://AzureADTokenExchange when omitted",
    ),
  dryRun: DryRunArg,
  confirm: z
    .boolean()
    .default(false)
    .describe(
      "Needed (with dryRun false) only when a credential of this name already exists with a different issuer, subject, claims expression or audiences: changing it re-points workload-identity trust.",
    ),
});

const DeleteFederatedCredentialArgs = z.object({
  identityName: z.string().describe("Managed identity name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  name: z.string().describe("Federated credential name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const DeleteArgs = z.object({
  name: z.string().describe("Identity name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * The one instance name for managed identity: resource group plus name, because the
 * name is only unique within a resource group (a subscription-wide list
 * would otherwise overwrite same-named managed identitys from different groups).
 */
function identityInstanceName(
  resourceGroup: unknown,
  ...names: string[]
): string {
  return sanitizeInstanceName(
    [String(resourceGroup ?? ""), ...names].join("--"),
  );
}

/**
 * `@dougschaefer/azure-managed-identity` model — user-assigned managed-
 * identity lifecycle, wrapping the `az identity` CLI. list enumerates
 * user-assigned identities across a subscription or resource group
 * with clientId, principalId (the Entra service-principal object id),
 * and tenantId. get and sync return or refresh one identity. create
 * provisions a new user-assigned identity that can then be attached
 * to VMs, Key Vaults, Storage accounts, etc.; update replaces its tags
 * and delete removes it. Federated identity credentials (workload
 * identity federation for GitHub Actions, Kubernetes, or any OIDC
 * issuer) are managed with listFederatedCredentials,
 * createFederatedCredential, and deleteFederatedCredential — including
 * the az 2.87+ preview claims-matching expressions that replace an
 * exact subject match. RBAC role-assignment to these identities stays
 * out of scope and belongs to `@dougschaefer/azure-role-assignment`.
 */
export const model = {
  type: "@dougschaefer/azure-managed-identity",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "create and createFederatedCredential read first: an identical resource sends nothing; a read error other than not found stops the method. Only declared tag keys are compared (none declared: tags are not compared). " +
        "An existing resource is never re-created: a differing declared tag is changed with identity update --set (confirm true), a federated credential with a different issuer, subject, claims expression or audiences (re-pointing workload-identity trust) is changed with federated-credential update (confirm true), and an identity in another location is refused. " +
        "The old already-exists fallback is gone. " +
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. globalArguments unchanged, so stored attributes carry over as-is. " +
        "Instance names are now <resourceGroup>--<identity> for identities and <resourceGroup>--<identity>--<credential> for federated credentials (lowercased), so same-named identities in different resource groups no longer overwrite each other; read existing data under the new names after the next list or get. " +
        "Dry-run plannedChange records are now named with the resource group (method-<rg>-<name>), so same-named dry runs in different resource groups no longer overwrite each other. update now sets each declared tag with --set tags.<key>=<value> --force-string and keeps tags it does not name (it used to replace the whole set with --tags); an empty tag set is refused instead of sending a bare --tags.",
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
    identity: {
      description: "Azure user-assigned managed identity",
      schema: ManagedIdentitySchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    federatedCredential: {
      description:
        "Federated identity credential on a user-assigned managed identity",
      schema: FederatedCredentialSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List all user-assigned managed identities in a resource group (or subscription).",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["identity", "list"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) cmdArgs.push("--resource-group", rg);

        const identities =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} managed identities", {
          count: identities.length,
        });

        const handles = [];
        for (const id of identities) {
          const handle = await context.writeResource(
            "identity",
            identityInstanceName(id.resourceGroup, id.name as string),
            id,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single user-assigned managed identity.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        context.logger.info("get: reading {target}", { target: args.name });
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const id = await az(
          [
            "identity",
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
          "identity",
          identityInstanceName(rg, args.name),
          id,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a managed identity without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const id = await az(
          [
            "identity",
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
          "identity",
          identityInstanceName(rg, args.name),
          id,
        );
        context.logger.info("Synced managed identity {name}", {
          name: args.name,
        });
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create a user-assigned managed identity. dryRun defaults true (plan only).",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "identity",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
        ];

        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const { dataHandles } = await convergeCreate(context, args, {
          method: "create",
          target: `${rg}/${args.name}`,
          what: `Managed identity ${rg}/${args.name}`,
          read: async () =>
            (await az(
              ["identity", "show", "--name", args.name, "--resource-group", rg],
              g.subscriptionId,
              azOpts(context),
            )) as Record<string, unknown> | null,
          desired: {
            location: args.location.replace(/\s+/g, ""),
            tags: declaredTags(args.tags),
          },
          compare: {
            view: (c) => ({
              location: String(c.location ?? "").replace(/\s+/g, ""),
              tags: c.tags ?? {},
            }),
          },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          childConfig:
            "its principal and client ids, federated credentials and every role assignment granted to it",
          applyDiff: (diff) => {
            const bad = firstNonUpdatable(diff, ["tags."]);
            if (bad) {
              return {
                refuse: `${bad} cannot be changed on an existing identity`,
              };
            }
            const upd = [
              "identity",
              "update",
              "--name",
              args.name,
              "--resource-group",
              rg,
              ...tagSetArgs(diff),
            ];
            return {
              calls: [azCall(upd, g.subscriptionId)],
              write: () => az(upd, g.subscriptionId, azOpts(context)),
            };
          },
          persist: (record) =>
            context.writeResource(
              "identity",
              identityInstanceName(rg, args.name),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    update: {
      description:
        "Set tags on a user-assigned managed identity (az CLI 2.87+): each declared tag is set with --set tags.<key>=<value> --force-string and tags not named are kept. dryRun defaults true (plan only).",
      arguments: UpdateArgs,
      execute: async (
        args: z.infer<typeof UpdateArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "identity",
          "update",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        const entries = Object.entries(args.tags);
        if (!entries.length) {
          throw new Error(
            "update needs at least one tag; an empty tag set would send a bare --tags, which clears every tag. Nothing was sent.",
          );
        }
        cmdArgs.push(
          ...tagSetArgs(
            entries.map(([k, v]) => ({
              path: `tags.${k}`,
              current: undefined,
              desired: v,
            })),
          ),
        );

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "update",
            target: `${rg}/${args.name}`,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        const id = await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info("Updated managed identity {name}", {
          name: args.name,
        });

        const handle = await context.writeResource(
          "identity",
          identityInstanceName(rg, args.name),
          id,
        );
        return { dataHandles: [handle] };
      },
    },

    listFederatedCredentials: {
      description:
        "List federated identity credentials configured on a managed identity.",
      arguments: ListFederatedCredentialsArgs,
      execute: async (
        args: z.infer<typeof ListFederatedCredentialsArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const credentials = (await az(
          [
            "identity",
            "federated-credential",
            "list",
            "--identity-name",
            args.identityName,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info(
          "Found {count} federated credentials on {identity}",
          { count: credentials.length, identity: args.identityName },
        );

        const handles = [];
        for (const fc of credentials) {
          const handle = await context.writeResource(
            "federatedCredential",
            identityInstanceName(rg, args.identityName, fc.name as string),
            fc,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    createFederatedCredential: {
      description:
        "Create a federated identity credential on a managed identity for workload identity federation (GitHub Actions, Kubernetes, or any OIDC issuer). Identify the incoming token by exact subject OR by a claims-matching expression (az CLI 2.87+ preview) — exactly one of the two. dryRun defaults true (plan only).",
      arguments: CreateFederatedCredentialArgs,
      execute: async (
        args: z.infer<typeof CreateFederatedCredentialArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        if (!args.subject === !args.claimsMatchingExpression) {
          throw new Error(
            "Provide exactly one of subject or claimsMatchingExpression",
          );
        }

        const cmdArgs = [
          "identity",
          "federated-credential",
          "create",
          "--name",
          args.name,
          "--identity-name",
          args.identityName,
          "--resource-group",
          rg,
          "--issuer",
          args.issuer,
        ];
        if (args.subject) cmdArgs.push("--subject", args.subject);
        if (args.claimsMatchingExpression) {
          cmdArgs.push(
            "--claims-matching-expression-value",
            args.claimsMatchingExpression,
            "--claims-matching-expression-version",
            "1",
          );
        }
        if (args.audiences) cmdArgs.push("--audiences", ...args.audiences);

        const showArgs = [
          "identity",
          "federated-credential",
          "show",
          "--name",
          args.name,
          "--identity-name",
          args.identityName,
          "--resource-group",
          rg,
        ];
        const desired: Record<string, unknown> = {
          issuer: args.issuer,
          subject: args.subject,
          claimsMatchingExpression: args.claimsMatchingExpression
            ? { value: args.claimsMatchingExpression }
            : undefined,
          audiences: args.audiences ?? ["api://AzureADTokenExchange"],
        };
        const { dataHandles } = await convergeCreate(context, args, {
          method: "createFederatedCredential",
          target: `${rg}/${args.identityName}/${args.name}`,
          what: `Federated credential ${args.name} on ${args.identityName}`,
          read: async () =>
            (await az(showArgs, g.subscriptionId, azOpts(context))) as
              | Record<string, unknown>
              | null,
          desired,
          // Issuer and subject are matched exactly: OIDC claims are
          // case-sensitive.
          compare: { caseInsensitive: false },
          calls: [azCall(cmdArgs, g.subscriptionId)],
          write: () => az(cmdArgs, g.subscriptionId, azOpts(context)),
          // A federated credential has no child configuration: the update
          // verb re-points issuer/subject/audiences in place. Changing it
          // re-points workload-identity trust, hence the confirm.
          applyDiff: () => {
            const upd = ["update", ...cmdArgs.slice(3)];
            const full = ["identity", "federated-credential", ...upd];
            return {
              calls: [azCall(full, g.subscriptionId)],
              write: () => az(full, g.subscriptionId, azOpts(context)),
            };
          },
          persist: (record) =>
            context.writeResource(
              "federatedCredential",
              identityInstanceName(rg, args.identityName, args.name),
              record,
            ),
        });
        return { dataHandles };
      },
    },

    deleteFederatedCredential: {
      description:
        "Delete a federated identity credential from a managed identity. dryRun defaults true; a live delete also needs confirm: true.",
      arguments: DeleteFederatedCredentialArgs,
      execute: async (
        args: z.infer<typeof DeleteFederatedCredentialArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "managed-identity.deleteFederatedCredential");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "identity",
          "federated-credential",
          "delete",
          "--name",
          args.name,
          "--identity-name",
          args.identityName,
          "--resource-group",
          rg,
          "--yes",
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deleteFederatedCredential",
            target: `${rg}/${args.identityName}/${args.name}`,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        try {
          await az(cmdArgs, g.subscriptionId, azOpts(context));
          context.logger.info(
            "Deleted federated credential {name} from {identity}",
            { name: args.name, identity: args.identityName },
          );
        } catch (err) {
          if (isAzNotFound(err)) {
            context.logger.info(
              "Federated credential {name} already absent from {identity}",
              { name: args.name, identity: args.identityName },
            );
          } else {
            throw err;
          }
        }
        return { dataHandles: [] };
      },
    },

    delete: {
      description:
        "Delete a user-assigned managed identity. dryRun defaults true; a live delete also needs confirm: true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "managed-identity.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "identity",
          "delete",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "delete",
            target: `${rg}/${args.name}`,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        try {
          await az(cmdArgs, g.subscriptionId, azOpts(context));
          context.logger.info("Deleted managed identity {name}", {
            name: args.name,
          });
        } catch (err) {
          if (!isAzNotFound(err)) throw err;
          context.logger.info("Managed identity {name} already absent", {
            name: args.name,
          });
        }
        return { dataHandles: [] };
      },
    },
  },
};
