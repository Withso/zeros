export type DiskContentSyncResult = {
  kind: "unchanged" | "acknowledge-save" | "keep-draft" | "adopt-disk";
  baseline: string;
  draft: string;
  pendingSave: string | null;
};

/** An echo advances the saved baseline without replacing newer edits. Only
 * adopt a different disk revision when it leaves no unsaved text behind. */
export function resolveDiskContentSync(args: {
  incoming: string;
  lastSeen: string;
  baseline: string;
  draft: string;
  pendingSave: string | null;
  /** Completed writes whose refresh echoes may still be in flight. */
  saveEchoes?: readonly string[];
}): DiskContentSyncResult {
  if (args.incoming === args.lastSeen) {
    return {
      kind: "unchanged",
      baseline: args.baseline,
      draft: args.draft,
      pendingSave: args.pendingSave,
    };
  }

  if (args.pendingSave !== null && args.saveEchoes?.includes(args.incoming) && args.incoming !== args.pendingSave) {
    return { kind: "acknowledge-save", baseline: args.baseline,
      draft: args.draft, pendingSave: args.pendingSave };
  }

  if (
    args.incoming === args.baseline ||
    args.incoming === args.pendingSave
  ) {
    return {
      kind: "acknowledge-save",
      baseline: args.incoming,
      draft: args.draft,
      pendingSave:
        args.incoming === args.pendingSave ? null : args.pendingSave,
    };
  }

  if (args.draft !== args.baseline && args.draft !== args.incoming) {
    return { kind: "keep-draft", baseline: args.incoming, draft: args.draft, pendingSave: null };
  }

  return {
    kind: "adopt-disk",
    baseline: args.incoming,
    draft: args.incoming,
    pendingSave: null,
  };
}
