import { z } from "npm:zod@4.3.6";
import {
  type AzureDataHandle,
  type AzureMethodContext,
  isAzNotFound,
  sanitizeInstanceName,
} from "./_helpers.ts";

/**
 * Shared naming and idempotent-delete helpers for the resource-group-scoped
 * network models (route table, public IP, NAT gateway, load balancer,
 * application gateway, bastion, private endpoint, network interface).
 */

/**
 * The instance name of a resource-group-scoped resource: `<rg>--<name>`,
 * plus any child segments (`<rg>--<parent>--<child>`). Azure names are only
 * unique within a resource group, so a subscription-wide list keyed by name
 * alone lets two same-named resources overwrite each other's record. list,
 * get, sync and create all name the same object through this one helper.
 */
export function rgScopedName(
  resourceGroup: string,
  ...parts: string[]
): string {
  return sanitizeInstanceName([resourceGroup, ...parts].join("--"));
}

/**
 * The resource group of a raw ARM/az record: its `resourceGroup` field, else
 * the `/resourceGroups/<rg>/` segment of its id, else the fallback.
 */
export function resourceGroupOf(
  record: Record<string, unknown>,
  fallback?: string,
): string {
  if (typeof record.resourceGroup === "string" && record.resourceGroup) {
    return record.resourceGroup;
  }
  const m = typeof record.id === "string"
    ? /\/resourceGroups\/([^/]+)/i.exec(record.id)
    : null;
  if (m) return m[1];
  if (fallback) return fallback;
  throw new Error(
    `cannot determine the resource group of ${
      String(record.name ?? record.id)
    }`,
  );
}

/** The record a live delete writes: what was targeted and what happened. */
export const DeletionSchema = z.object({
  resourceType: z.string().describe("Kind of resource deleted"),
  target: z.string().describe("Name of the deleted resource"),
  resourceGroup: z.string(),
  outcome: z
    .enum(["deleted", "alreadyAbsent"])
    .describe(
      "deleted: the delete call succeeded. alreadyAbsent: Azure reported the target not found, so there was nothing to delete.",
    ),
  deletedAt: z.string(),
});

/** Resource spec for {@link DeletionSchema}. */
export const deletionResource = {
  description:
    "Outcome of a live delete: deleted, or alreadyAbsent when the target did not exist.",
  schema: DeletionSchema,
  lifetime: "90d" as const,
  garbageCollection: 10,
};

/**
 * Run a live delete idempotently: a "not found" error from Azure means the
 * target is already gone, which is success. Any other error (including a
 * missing resource group or subscription, which isAzNotFound rejects)
 * propagates. Either way the outcome is logged and recorded as a `deletion`
 * record.
 */
export async function idempotentDelete(
  context: Pick<AzureMethodContext<unknown>, "logger" | "writeResource">,
  opts: {
    resourceType: string;
    target: string;
    resourceGroup: string;
    instanceName: string;
    run: () => Promise<unknown>;
    notFound?: (err: unknown) => boolean;
  },
): Promise<{ dataHandles: AzureDataHandle[] }> {
  const notFound = opts.notFound ?? isAzNotFound;
  let outcome: "deleted" | "alreadyAbsent" = "deleted";
  try {
    await opts.run();
    context.logger.info("Deleted {type} {name} in {rg}", {
      type: opts.resourceType,
      name: opts.target,
      rg: opts.resourceGroup,
    });
  } catch (err) {
    if (!notFound(err)) throw err;
    outcome = "alreadyAbsent";
    context.logger.info(
      "{type} {name} in {rg} was already absent; nothing to delete",
      { type: opts.resourceType, name: opts.target, rg: opts.resourceGroup },
    );
  }
  const handle = await context.writeResource("deletion", opts.instanceName, {
    resourceType: opts.resourceType,
    target: opts.target,
    resourceGroup: opts.resourceGroup,
    outcome,
    deletedAt: new Date().toISOString(),
  });
  return { dataHandles: [handle] };
}
