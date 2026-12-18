import { z } from "npm:zod@4.3.6";
import {
  az,
  azCall,
  azOpts,
  type AzureCheckContext,
  type AzureMethodContext,
  ConfirmArg,
  DryRunArg,
  type EntraGlobalArgs,
  EntraGlobalArgsSchema,
  graphRequest,
  httpCall,
  isAzAlreadyExists,
  isAzNotFound,
  plannedChangeResource,
  requireConfirm,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";

// Raw Entra group record (az ad group / Graph): declared fields are the ones
// read by this extension and its workflows; the rest of the payload is kept
// verbatim.
const GroupSchema = z
  .object({
    id: z.string(),
    displayName: z.string().optional(),
    description: z.string().nullish(),
    mail: z.string().nullish(),
    mailNickname: z.string().nullish(),
    mailEnabled: z.boolean().optional(),
    securityEnabled: z.boolean().optional(),
    groupTypes: z.array(z.string()).optional(),
    membershipRule: z.string().nullish(),
    onPremisesSyncEnabled: z.boolean().nullish(),
    createdDateTime: z.string().nullish(),
  })
  .passthrough();

// Raw Entra group-member record: declared fields are the ones read by this
// extension and its workflows; the rest of the payload is kept verbatim.
const MemberSchema = z
  .object({
    id: z.string(),
    displayName: z.string().nullish(),
    userPrincipalName: z.string().nullish(),
  })
  .passthrough();

/**
 * An OData string literal body: single quotes doubled, per the OData ABNF.
 * The az CLI URL-encodes the whole `--filter` value when it builds the Graph
 * request, so the value is NOT percent-encoded here (doing so would encode it
 * twice and the filter would match nothing).
 */
export function odataString(value: string): string {
  return value.replace(/'/g, "''");
}

const ListArgs = z.object({
  filter: z
    .string()
    .optional()
    .describe(
      'OData filter, e.g. "startswith(displayName,\'AV\')" or "securityEnabled eq true"',
    ),
});

const GetArgs = z.object({
  group: z.string().describe("Group object id or display name"),
});

const SyncArgs = z.object({
  group: z.string().describe("Group object id or display name"),
});

const ListMembersArgs = z.object({
  group: z.string().describe("Group object id or display name"),
});

const AddMemberArgs = z.object({
  group: z.string().describe("Group object id or display name"),
  memberId: z
    .string()
    .describe("Object id of the user, group, or service principal"),
  dryRun: DryRunArg,
});

const RemoveMemberArgs = z.object({
  group: z.string().describe("Group object id or display name"),
  memberId: z.string().describe("Object id of the principal to remove"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const CreateArgs = z.object({
  displayName: z.string().describe("Group display name"),
  mailNickname: z.string().describe("Mail nickname (alias)"),
  description: z.string().optional().describe("Group description"),
  dryRun: DryRunArg,
});

const UpdateArgs = z.object({
  group: z.string().describe("Group object id or display name"),
  securityEnabled: z
    .boolean()
    .optional()
    .describe("Make the group security-enabled (true) or not (false)"),
  displayName: z.string().optional().describe("New display name"),
  description: z.string().optional().describe("New description"),
  dryRun: z
    .boolean()
    .default(true)
    .describe(
      "Default true: resolve the group and report the patch without sending it. Pass false to write.",
    ),
});

const DeleteArgs = z.object({
  group: z.string().describe("Group object id or display name"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

/**
 * `@dougschaefer/azure-ad-group` model — Entra ID (Azure AD) group
 * lifecycle and membership management, wrapping the `az ad group`
 * CLI. This model is tenant-scoped, not subscription-scoped:
 * authentication uses the active `az login` session and no
 * `--subscription` flag is emitted. list and get/sync read groups
 * (optionally narrowed by an OData `$filter`); listMembers enumerates
 * the principals in a group; addMember and removeMember adjust
 * membership (the common access-automation write); create and delete
 * manage security/M365 groups; update patches group properties through
 * Microsoft Graph — chiefly `securityEnabled`, which a Microsoft 365
 * group needs before Azure RBAC will honour it as a role assignee. Mutations touch live directory state —
 * adding a member can grant access through group-based RBAC or app
 * assignment, so verify the group before writing.
 */
export const model = {
  type: "@dougschaefer/azure-ad-group",
  version: "2026.12.17.1",
  globalArguments: EntraGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. globalArguments unchanged, so stored attributes carry over as-is. Member records are now named <group>--<member id>, so two groups' members never overwrite each other. removeMember now fails when the group itself does not exist, instead of reporting the member as already absent.",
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
    group: {
      description: "Entra ID group",
      schema: GroupSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    member: {
      description: "Member principal of a group",
      schema: MemberSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List groups in the directory. Optionally narrow with an OData $filter.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const cmdArgs = ["ad", "group", "list"];
        if (args.filter) cmdArgs.push("--filter", args.filter);

        const groups = (await az(cmdArgs, undefined, azOpts(context))) as Array<
          Record<string, unknown>
        >;

        context.logger.info("Found {count} groups", { count: groups.length });

        const handles = [];
        for (const grp of groups) {
          const handle = await context.writeResource(
            "group",
            sanitizeInstanceName(grp.id as string),
            grp,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single group by object id or display name.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        context.logger.info("get: reading {target}", { target: args.group });
        const grp = (await az(
          ["ad", "group", "show", "--group", args.group],
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const handle = await context.writeResource(
          "group",
          sanitizeInstanceName(grp.id as string),
          grp,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a group without making changes.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const grp = (await az(
          ["ad", "group", "show", "--group", args.group],
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const handle = await context.writeResource(
          "group",
          sanitizeInstanceName(grp.id as string),
          grp,
        );
        context.logger.info("Synced group {group}", { group: args.group });
        return { dataHandles: [handle] };
      },
    },

    listMembers: {
      description: "List the member principals of a group.",
      arguments: ListMembersArgs,
      execute: async (
        args: z.infer<typeof ListMembersArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const members = (await az(
          ["ad", "group", "member", "list", "--group", args.group],
          undefined,
          azOpts(context),
        )) as Array<Record<string, unknown>>;

        context.logger.info("Group {group} has {count} members", {
          group: args.group,
          count: members.length,
        });

        const handles = [];
        for (const m of members) {
          const handle = await context.writeResource(
            "member",
            sanitizeInstanceName(`${args.group}--${m.id as string}`),
            m,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    addMember: {
      description:
        "Add a principal (user, group, or SP) to a group. dryRun defaults true (plan only).",
      arguments: AddMemberArgs,
      execute: async (
        args: z.infer<typeof AddMemberArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const cmdArgs = [
          "ad",
          "group",
          "member",
          "add",
          "--group",
          args.group,
          "--member-id",
          args.memberId,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "addMember",
            target: `${args.group}--${args.memberId}`,
            calls: [azCall(cmdArgs, undefined)],
          });
        }
        try {
          await az(cmdArgs, undefined, azOpts(context));
          context.logger.info("Added member {memberId} to group {group}", {
            memberId: args.memberId,
            group: args.group,
          });
        } catch (err) {
          if (isAzAlreadyExists(err)) {
            context.logger.info(
              "Member {memberId} already in group {group} — no change",
              { memberId: args.memberId, group: args.group },
            );
          } else {
            throw err;
          }
        }
        return { dataHandles: [] };
      },
    },

    removeMember: {
      description:
        "Remove a principal from a group. dryRun defaults true; a live removal also needs confirm: true.",
      arguments: RemoveMemberArgs,
      execute: async (
        args: z.infer<typeof RemoveMemberArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        requireConfirm(args, "ad-group.removeMember");
        const cmdArgs = [
          "ad",
          "group",
          "member",
          "remove",
          "--group",
          args.group,
          "--member-id",
          args.memberId,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "removeMember",
            target: `${args.group}--${args.memberId}`,
            destructive: true,
            calls: [azCall(cmdArgs, undefined)],
          });
        }
        try {
          await az(cmdArgs, undefined, azOpts(context));
          context.logger.info("Removed member {memberId} from group {group}", {
            memberId: args.memberId,
            group: args.group,
          });
        } catch (err) {
          if (!isAzNotFound(err)) throw err;
          // "Not found" is ambiguous: the member may not be in the group, or
          // the group itself may not exist. Only the first is a no-op; a
          // missing group (a typo) must fail rather than report success.
          try {
            await az(
              ["ad", "group", "show", "--group", args.group],
              undefined,
              azOpts(context),
            );
          } catch (showErr) {
            throw new Error(
              `Group ${args.group} could not be found, so nothing was removed: ${
                String(showErr)
              }`,
            );
          }
          context.logger.info(
            "Member {memberId} not in group {group} — nothing to remove",
            { memberId: args.memberId, group: args.group },
          );
        }
        return { dataHandles: [] };
      },
    },

    create: {
      description:
        "Create a new Entra ID group. dryRun defaults true (plan only).",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const cmdArgs = [
          "ad",
          "group",
          "create",
          "--display-name",
          args.displayName,
          "--mail-nickname",
          args.mailNickname,
        ];
        if (args.description) cmdArgs.push("--description", args.description);

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "create",
            target: args.mailNickname,
            calls: [azCall(cmdArgs, undefined)],
          });
        }

        let grp: Record<string, unknown>;
        try {
          grp = (await az(cmdArgs, undefined, azOpts(context))) as Record<
            string,
            unknown
          >;
          context.logger.info("Created group {name}", {
            name: args.displayName,
          });
        } catch (err) {
          if (!isAzAlreadyExists(err)) throw err;
          // Converge on the existing group with the same mailNickname.
          const existing = (await az(
            [
              "ad",
              "group",
              "list",
              "--filter",
              `mailNickname eq '${odataString(args.mailNickname)}'`,
            ],
            undefined,
            azOpts(context),
          )) as Array<Record<string, unknown>>;
          if (!existing || existing.length === 0) throw err;
          grp = existing[0];
          context.logger.info(
            "Group {name} already exists — returning existing",
            { name: args.displayName },
          );
        }

        const handle = await context.writeResource(
          "group",
          sanitizeInstanceName(grp.id as string),
          grp,
        );
        return { dataHandles: [handle] };
      },
    },

    update: {
      description:
        "Patch properties of an existing group through Microsoft Graph. The main use is securityEnabled: a Microsoft 365 group created without it is ignored by Azure RBAC (role assignments to it grant its members nothing), and setting it true makes the group usable as an RBAC assignee without changing its mail, Teams, or SharePoint behaviour. Only the properties you pass are sent. dryRun defaults true.",
      arguments: UpdateArgs,
      execute: async (
        args: z.infer<typeof UpdateArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        const patch: Record<string, unknown> = {};
        if (args.securityEnabled !== undefined) {
          patch.securityEnabled = args.securityEnabled;
        }
        if (args.displayName !== undefined) {
          patch.displayName = args.displayName;
        }
        if (args.description !== undefined) {
          patch.description = args.description;
        }
        if (Object.keys(patch).length === 0) {
          throw new Error(
            "update needs at least one of securityEnabled, displayName, description",
          );
        }

        const before = (await az(
          ["ad", "group", "show", "--group", args.group],
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        const id = before.id as string;

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "update",
            target: id,
            current: before,
            note: `fields: ${Object.keys(patch).join(", ")}`,
            calls: [
              httpCall(
                "PATCH",
                `https://graph.microsoft.com/v1.0/groups/${id}`,
                patch,
              ),
            ],
          });
        }

        const res = await graphRequest(
          "PATCH",
          `/groups/${id}`,
          patch,
          azOpts(context),
        );
        if (res.status < 200 || res.status >= 300) {
          throw new Error(
            `Graph PATCH /groups/${id} returned HTTP ${res.status}: ${
              JSON.stringify(res.data).slice(0, 600)
            }`,
          );
        }

        // Graph answers 204 with no body; read back to record the new state.
        const after = (await az(
          ["ad", "group", "show", "--group", id],
          undefined,
          azOpts(context),
        )) as Record<string, unknown>;
        for (const k of Object.keys(patch)) {
          if (JSON.stringify(after[k]) !== JSON.stringify(patch[k])) {
            throw new Error(
              `Graph accepted the update but ${k} reads back as ${
                JSON.stringify(after[k])
              }, not ${JSON.stringify(patch[k])}`,
            );
          }
        }
        context.logger.info("Updated group {name}: {fields}", {
          name: after.displayName as string,
          fields: Object.keys(patch).join(", "),
        });

        const handle = await context.writeResource(
          "group",
          sanitizeInstanceName(id),
          after,
        );
        return { dataHandles: [handle] };
      },
    },

    delete: {
      description:
        "Delete a group by object id or display name. dryRun defaults true; a live delete also needs confirm: true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext<EntraGlobalArgs>,
      ) => {
        requireConfirm(args, "ad-group.delete");
        const cmdArgs = ["ad", "group", "delete", "--group", args.group];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "delete",
            target: args.group,
            destructive: true,
            calls: [azCall(cmdArgs, undefined)],
          });
        }
        try {
          await az(cmdArgs, undefined, azOpts(context));
          context.logger.info("Deleted group {group}", { group: args.group });
        } catch (err) {
          if (isAzNotFound(err)) {
            context.logger.info("Group {group} already absent", {
              group: args.group,
            });
          } else {
            throw err;
          }
        }
        return { dataHandles: [] };
      },
    },
  },

  checks: {
    "directory-access": {
      description:
        "Verify the active az login session can read the Entra directory before mutating group state.",
      labels: ["live"],
      appliesTo: ["create", "update", "delete", "addMember", "removeMember"],
      execute: async (context: AzureCheckContext<EntraGlobalArgs>) => {
        try {
          await az(
            ["ad", "signed-in-user", "show"],
            undefined,
            azOpts(context),
          );
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [
              `No Entra directory access from the active az session: ${
                String(err)
              }`,
            ],
          };
        }
      },
    },
  },
};
