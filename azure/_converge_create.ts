import {
  type AzureDataHandle,
  type AzureMethodContext,
  describeDiff,
  type FieldDiff,
  type PlannedCall,
  readBeforeWrite,
  requireConfirmToReplace,
  writePlannedChange,
} from "./_helpers.ts";

/**
 * Run a create-or-update write the read-before-write way (see
 * {@link readBeforeWrite}):
 *
 * - absent: a dry run plans `calls`; a live run sends `write` and persists
 *   its result (or `reread`'s, when given).
 * - same (every declared field already matches): nothing is sent. A dry run
 *   plans zero calls with the current state; a live run persists the existing
 *   resource and logs that nothing changed.
 * - differs: the full create is NEVER re-sent (a create-or-update PUT would
 *   reset child configuration the call does not carry: routes, rules, pools,
 *   probes, hub connections, access policies, network ACLs, ...). Instead
 *   `applyDiff` turns the differing declared fields into a targeted update
 *   (the resource's `update` verb, `--set`), planned as destructive with the
 *   current state (redacted) and the diff; a live run needs `confirm: true`
 *   ({@link requireConfirmToReplace}). When no `applyDiff` is given, or it
 *   returns `{ refuse }` because a field cannot be changed without a full
 *   PUT (location, SKU tier, address space, ...), the method refuses: a dry
 *   run records the refusal in its plan with zero calls, a live run throws
 *   before sending anything.
 * - the read fails any way other than "not found": the error propagates and
 *   nothing is written (fail closed).
 */
export async function convergeCreate<T>(
  context: Pick<
    AzureMethodContext<unknown>,
    "logger" | "writeResource" | "signal"
  >,
  args: { dryRun: boolean; confirm?: boolean },
  o: {
    method: string;
    target: string;
    /** Human label for errors and logs, e.g. "Federated credential x". */
    what: string;
    read: () => Promise<T | null | undefined>;
    desired: Record<string, unknown>;
    compare?: {
      caseInsensitive?: boolean;
      orderedArrays?: boolean;
      view?: (current: T) => unknown;
    };
    calls: PlannedCall[];
    write: () => Promise<unknown>;
    /**
     * Turn the differing declared fields into a targeted update that leaves
     * everything else (child configuration included) untouched, or refuse.
     * Omit it for resources that have no update path: a difference is then
     * always refused.
     */
    applyDiff?: (
      diff: FieldDiff[],
      current: T,
    ) => DiffUpdate | { refuse: string };
    /** Child configuration a full PUT would lose, named in refusals. */
    childConfig?: string;
    reread?: () => Promise<unknown>;
    persist: (record: unknown) => Promise<AzureDataHandle>;
    /**
     * Marks the plan destructive (with a note) even when the resource is
     * absent, for creates with an irreversible setting.
     */
    irreversible?: string;
  },
): Promise<{ dataHandles: AzureDataHandle[]; outcome: string }> {
  const rbw = await readBeforeWrite(o.read, o.desired, o.compare);

  if (rbw.state === "differs") {
    const upd = o.applyDiff
      ? o.applyDiff(rbw.diff, rbw.current)
      : { refuse: "it has no targeted update path" };
    if ("refuse" in upd) {
      const reason = `${o.what} already exists and differs (${
        describeDiff(rbw.diff)
      }), and ${upd.refuse}; re-sending the full create would reset ${
        o.childConfig ?? "its existing configuration"
      }. Change it deliberately (or delete and recreate it). Nothing was sent.`;
      if (args.dryRun) {
        const r = await writePlannedChange(context, {
          method: o.method,
          target: o.target,
          calls: [],
          current: rbw.current,
          note: `Refused: ${reason}`,
        });
        return { ...r, outcome: "refused" };
      }
      throw new Error(reason);
    }
    if (args.dryRun) {
      const r = await writePlannedChange(context, {
        method: o.method,
        target: o.target,
        calls: upd.calls,
        destructive: true,
        current: rbw.current,
        note: `${o.what} already exists and differs (${
          describeDiff(rbw.diff)
        }); a live run updates only those fields and needs confirm: true.`,
      });
      return { ...r, outcome: "wouldUpdate" };
    }
    requireConfirmToReplace(args, rbw, o.what);
    const written = await upd.write();
    const record = o.reread ? await o.reread() : written;
    context.logger.info("Updated {what} ({diff})", {
      what: o.what,
      diff: describeDiff(rbw.diff),
    });
    return { dataHandles: [await o.persist(record)], outcome: "updated" };
  }

  if (rbw.state === "same") {
    if (args.dryRun) {
      const r = await writePlannedChange(context, {
        method: o.method,
        target: o.target,
        calls: [],
        current: rbw.current,
        note: `No change: ${o.what} already exists and matches.`,
      });
      return { ...r, outcome: "unchanged" };
    }
    context.logger.info(
      "{what} already exists and matches; nothing sent",
      { what: o.what },
    );
    return {
      dataHandles: [await o.persist(rbw.current)],
      outcome: "unchanged",
    };
  }

  if (args.dryRun) {
    const r = await writePlannedChange(context, {
      method: o.method,
      target: o.target,
      calls: o.calls,
      ...(o.irreversible ? { destructive: true, note: o.irreversible } : {}),
    });
    return { ...r, outcome: "wouldCreate" };
  }

  const written = await o.write();
  const record = o.reread ? await o.reread() : written;
  context.logger.info("Created {what}", { what: o.what });
  return { dataHandles: [await o.persist(record)], outcome: "created" };
}

/** A targeted update for the differing fields of an existing resource. */
export interface DiffUpdate {
  calls: PlannedCall[];
  write: () => Promise<unknown>;
}

/** Field paths in a diff (`tags.env`, `sku`, ...). */
export function diffPaths(diff: FieldDiff[]): string[] {
  return diff.map((d) => d.path);
}

/**
 * The first diff path that a targeted update cannot change, or undefined.
 * `updatable` lists exact paths or prefixes ending in `.` (`"tags."`).
 */
export function firstNonUpdatable(
  diff: FieldDiff[],
  updatable: string[],
): string | undefined {
  return diff.map((d) => d.path).find((p) =>
    !updatable.some((u) => u.endsWith(".") ? p.startsWith(u) : p === u)
  );
}

/**
 * `--set tags.<key>=<value>` arguments for every differing declared tag, for
 * an az generic `update`. Only declared keys appear in a diff, so tags the
 * resource already carries are kept.
 */
export function tagSetArgs(diff: FieldDiff[]): string[] {
  const tags = diff.filter((d) => d.path.startsWith("tags."));
  if (!tags.length) return [];
  const out: string[] = [];
  for (const d of tags) {
    const key = d.path.slice("tags.".length);
    // `--set tags.a.b=v` would address a nested property, not a tag named
    // "a.b"; refuse rather than write the wrong thing.
    if (key.includes(".")) {
      throw new Error(
        `Tag key "${key}" contains a dot, which az --set cannot address as a single tag, so this model cannot change it in place. Use a tag key without a dot, or change that tag outside this model. Nothing was sent.`,
      );
    }
    out.push("--set", `tags.${key}=${String(d.desired)}`);
  }
  // Keep values such as "true", "123" or JSON-looking text as strings.
  out.push("--force-string");
  return out;
}

/**
 * Declared tags as a comparable object, or undefined when none were declared
 * (so tags are not compared at all). Accepts `{k: v}` or `["k=v", ...]`.
 */
export function declaredTags(
  tags: Record<string, string> | string[] | undefined,
): Record<string, string> | undefined {
  if (!tags) return undefined;
  const obj = Array.isArray(tags)
    ? Object.fromEntries(tags.map((t) => {
      const i = t.indexOf("=");
      return i < 0 ? [t, ""] : [t.slice(0, i), t.slice(i + 1)];
    }))
    : tags;
  return Object.keys(obj).length ? obj : undefined;
}
