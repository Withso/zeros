// ──────────────────────────────────────────────────────────
// changeOpenIntent — the viewer intent for opening a change row
// ──────────────────────────────────────────────────────────
//
// Pure (no React/git) so the intent rules are unit-testable: an active turn
// filter wins (that turn's authored diff); otherwise the scope decides which
// diff the viewer shows and whether the Discard affordance applies (only the
// "All changes" filter on a file with uncommitted work). Used by the Changes
// tab so a row click, the Viewed auto-advance sweep, and the filter-change
// re-tag all agree.

import { fileMediaType } from "@zeros/protocol/file-media";
import type { TurnInfo } from "@/renderer/platform/turns";
import type { OpenFileOpts } from "../use-open-file";
import type { ChangedFile } from "./changes-parse";
import { isHistoryScope, type Scope } from "./changes-scope";

export function changeOpenIntent(
  scope: Scope,
  turnFilter: TurnInfo | null,
  file: ChangedFile,
): OpenFileOpts {
  // Turn filter active → the file's per-turn (authored) diff.
  if (turnFilter) {
    return {
      diff: true,
      diffScope: "turn",
      turnChatId: turnFilter.chatId,
      turnId: turnFilter.turnId,
    };
  }
  if (isHistoryScope(scope)) {
    return {
      diff: true,
      diffScope: "history",
      diffHistory: scope,
      discardable: false,
    };
  }
  const diffScope = scope.kind === "commit" ? "commit" : scope.kind;
  return {
    diff: true,
    diffScope,
    diffSha: scope.kind === "commit" ? scope.sha : undefined,
    discardable: scope.kind === "all" && file.committed === false,
    isNewFile: file.isNewFile === true,
  };
}

/** Preserve the historical diff identity while Viewed auto-advance swaps the
 * viewer to another path. `diffScope` alone is insufficient for commit/turn
 * diffs: their SHA or chat/turn ids select the actual comparison. */
export function changeAdvanceIntent(
  identity: Pick<
    OpenFileOpts,
    "diffScope" | "diffSha" | "diffHistory" | "turnChatId" | "turnId"
  >,
): OpenFileOpts {
  return { diff: true, ...identity };
}

/** A Changes card offers Edit file only for what the File tab edits as text:
 * not a deletion (nothing to open), a binary patch, or a path the File tab
 * shows as an image, video or document preview. A rename opens its new path. */
export function canEditChangedFile(file: ChangedFile): boolean {
  return file.status !== "deleted" && !file.binary && fileMediaType(file.path) === null;
}

/** Edit file opens the File tab in its editable Diff view for this tab only;
 * the shared Diff view preference is left as the user set it. */
export const CHANGE_EDIT_INTENT: OpenFileOpts = { diffView: true };
