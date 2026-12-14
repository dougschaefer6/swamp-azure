/**
 * Converging create for the az-argv network models (firewall, nsg, vwan),
 * built on the shared `convergeCreate` in `_converge_create.ts`, so every
 * create in the extension follows one read-before-write contract.
 *
 * - absent: plan the create (dry run) or send it and re-read (live).
 * - same: nothing is sent; a dry run records a plan with zero calls and the
 *   current state, a live run re-records the existing resource.
 * - differs: the plan carries `current`, the diff and `destructive: true`; a
 *   live run needs `confirm: true` ({@link requireConfirmToReplace}).
 * - the read fails any other way: the error propagates and nothing is sent.
 */
import {
  az,
  azCall,
  type AzureDataHandle,
  type AzureMethodContext,
  type FieldDiff,
} from "./_helpers.ts";
import { convergeCreate as sharedConvergeCreate } from "./_converge_create.ts";

/** Inputs to {@link convergeCreate}. */
export interface ConvergeCreate {
  /** Method name, for the plan and logs. */
  method: string;
  /** plannedChange target (`<rg>/<name>`). */
  target: string;
  /** Human description of the object, for logs and the confirm error. */
  what: string;
  args: { dryRun: boolean; confirm?: boolean };
  subscriptionId: string;
  /** Reads the live object (an `az ... show`); not-found means absent. */
  read: () => Promise<unknown>;
  /** The declared fields to compare (undefined values are not compared). */
  desired: Record<string, unknown>;
  /** Comparable view of the live object (default: as returned). */
  view?: (current: Record<string, unknown>) => unknown;
  /** argv sent when the object is absent. */
  createArgs: string[];
  /**
   * The targeted update argv for the differing declared fields (the
   * resource's `update` verb or `--set`), or `{ refuse }` when a field cannot
   * change without a full create PUT. Omitted: any difference is refused.
   * The full create argv is never re-sent for an existing resource.
   */
  updateArgsFor?: (
    diff: FieldDiff[],
    current: Record<string, unknown>,
  ) => string[] | { refuse: string };
  /** Child configuration a full PUT would lose, named in refusals. */
  childConfig?: string;
  /** Writes the record for the object and returns its handle. */
  record: (resource: unknown) => Promise<AzureDataHandle>;
}

/**
 * Run one converging create. A thin adapter over the shared
 * {@link sharedConvergeCreate} (one implementation of the read-before-write
 * contract for every model): it supplies the az argv for the create (or the
 * update, when the object exists and differs) and re-reads after a live write.
 */
export async function convergeCreate(
  context: AzureMethodContext,
  c: ConvergeCreate,
): Promise<{ dataHandles: AzureDataHandle[] }> {
  const { dataHandles } = await sharedConvergeCreate<Record<string, unknown>>(
    context,
    c.args,
    {
      method: c.method,
      target: c.target,
      what: c.what,
      read: async () => (await c.read()) as Record<string, unknown> | null,
      desired: c.desired,
      compare: c.view ? { view: c.view } : undefined,
      calls: [azCall(c.createArgs, c.subscriptionId)],
      write: () =>
        az(c.createArgs, c.subscriptionId, { signal: context.signal }),
      applyDiff: c.updateArgsFor
        ? (diff, current) => {
          const argv = c.updateArgsFor!(diff, current);
          if (!Array.isArray(argv)) return argv;
          return {
            calls: [azCall(argv, c.subscriptionId)],
            write: () => az(argv, c.subscriptionId, { signal: context.signal }),
          };
        }
        : undefined,
      childConfig: c.childConfig,
      reread: () => c.read(),
      persist: (record) => c.record(record),
    },
  );
  return { dataHandles };
}

/** Azure region names compare without case or spaces ("East US" = eastus). */
export { normLocation as normRegion } from "./_resource_view.ts";
