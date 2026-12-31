// ──────────────────────────────────────────────────────────
// Crash-orphaned turn recovery — boot janitor with attribution
// ──────────────────────────────────────────────────────────
//
// A crash mid-turn leaves a `running` row whose finishTurn never ran: no post
// snapshot, no authored file set. The old janitor just flipped those rows to
// `failed` — which also made any files the agent wrote BEFORE the crash
// invisible to "Reset to this point" (the reset span only unwinds turns with a
// recorded file set). This janitor finishes the job instead: it takes the post
// snapshot NOW (at boot — the closest observable state to the crash), recovers
// the authored paths from the PERSISTED transcript (messages are upserted as
// they stream, so the crashed turn's tool calls are on disk), intersects them
// with the real pre→post diff exactly like the live finishTurn, and only then
// settles the row as `failed`.
//
// Known approximation: edits a user made between the crash and the next boot
// land in the boot-time post snapshot. The diff is restricted to the turn's own
// authored paths, so only files the agent itself touched can absorb such an
// edit — the same accuracy-over-omission trade the live path makes.
// ──────────────────────────────────────────────────────────

import { observedFiles } from "@zeros/protocol/turns";
import { isQuietTranscriptNotice } from "@zeros/protocol/provider-notice-policy";
import { LOCAL_INTERRUPTION_PREFIX } from "../../../shared/turn-failure";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import {
  finishTurn,
  listUnattributedFinishedTurns,
  listRunningTurns,
  listTurnsForChat,
  repairTurnFiles,
  type TurnFile,
  type TurnRow,
  type UnattributedTurn,
} from "../db/turns";
import { getChatMessagesFrom, upsertChatMessage } from "../db/messages";
import { getChatLocation } from "../db/chats";
import {
  TURN_ATTRIBUTION_REPAIR_CURSOR,
  readJanitorCursor,
  writeJanitorCursor,
} from "../db/janitor-state";
import {
  authoredPathsFromMessages,
  isGitWorkTree,
  snapshotRef,
  snapshotWorkingTree,
  turnFileDiffs,
} from "./turns-git";

/** The turn's persisted messages, bounded to BEFORE the next turn's opening
 *  user message — an orphaned row is normally the chat's last turn, but if an
 *  older row leaked (finishTurn itself failed) the later turns' tool calls must
 *  not be attributed to it.
 *
 *  `siblings` lets a caller that walks MANY turns of one chat resolve that
 *  boundary once instead of re-listing the chat's turns per row. The boundary
 *  also goes into the query, so reading one mid-chat turn costs that turn and
 *  not every message after it; the defensive in-memory cut stays for the case
 *  where the boundary message is missing and the read fell back to the tail. */
function persistedTurnMessages(
  row: TurnRow,
  siblings?: readonly TurnRow[],
): AgentMessage[] {
  const next = (siblings ?? listTurnsForChat(row.chatId)).find(
    (t) => t.ord > row.ord,
  );
  const captured = getChatMessagesFrom(row.chatId, row.turnId, next?.turnId);
  if (!captured) return [];
  let rows = captured.rows;
  if (next) {
    const cut = rows.findIndex((r) => r.msgId === next.turnId);
    if (cut >= 0) rows = rows.slice(0, cut);
  }
  const out: AgentMessage[] = [];
  for (const r of rows) {
    try {
      out.push(JSON.parse(r.payload) as AgentMessage);
    } catch {
      /* a malformed payload row contributes nothing */
    }
  }
  return out;
}

function recordInterruption(row: TurnRow, messages: AgentMessage[], createdAt: number): void {
  // A newer prompt can already be durable while its pre-snapshot has no turn row yet.
  const opening = messages[0];
  if (opening?.kind !== "text" || opening.role !== "user" || opening.id !== row.turnId) return;
  let failed = false;
  for (const message of messages) {
    if (message.kind === "text" && message.role === "user" && !message.steeredTurnId && message !== opening) return;
    if (message.turnId && message.turnId !== row.turnId) continue;
    if (!failed && message.kind !== "error_notice") continue;
    if (("parentToolId" in message && message.parentToolId) || isQuietTranscriptNotice(message)) continue;
    if (message.kind === "error_notice" && message.severity === "error" && !message.recoverable &&
        (!message.turnFailure || message.turnFailure.turnId === row.turnId)) {
      failed = true;
    } else if (message.kind === "text" && message.role === "agent" && typeof message.text === "string" && message.text.trim()) {
      failed = false;
    } else if (message.kind === "tool" &&
        (message.rawInput != null || message.status === "pending" || message.status === "in_progress")) {
      // A late tool result alone doesn't establish that the agent resumed.
      failed = false;
    }
  }
  if (failed) return;

  const notice: AgentMessage = {
    id: LOCAL_INTERRUPTION_PREFIX + row.turnId + "-" + createdAt,
    kind: "error_notice",
    message: "Zeros closed before this turn finished.",
    severity: "error",
    recoverable: false,
    turnId: row.turnId,
    turnFailure: { turnId: row.turnId, kind: "transport-closed" },
    createdAt,
  };
  upsertChatMessage(row.chatId, {
    msgId: notice.id, kind: notice.kind, payload: JSON.stringify(notice), createdAt,
  });
}

/** Settle every crash-orphaned `running` turn row: finish attribution where a
 *  pre snapshot + git folder allow it, then mark the row `failed`. Returns the
 *  number of rows settled. Best-effort per row — a git failure on one turn
 *  must not strand the others (they'd stay phantom "live" turns forever). */
export async function settleOrphanRunningTurns(
  endedAt: number,
  interrupted?: (turn: { chatId: string; turnId: string }) => void,
): Promise<number> {
  const rows = listRunningTurns();
  for (const row of rows) {
    let post: string | null = null;
    let files: TurnFile[] = [];
    const skippedFiles = row.skippedFiles ?? [];
    let messages: AgentMessage[] = [];
    try {
      const siblings = listTurnsForChat(row.chatId);
      messages = persistedTurnMessages(row, siblings);
      if (siblings.at(-1)?.turnId === row.turnId) recordInterruption(row, messages, endedAt);
    } catch {
      /* A transcript failure must not strand the running row or prevent a post snapshot. */
    }
    try {
      if (row.folder && row.preSnapshot && (await isGitWorkTree(row.folder))) {
        post = await snapshotWorkingTree(
          row.folder,
          snapshotRef(row.chatId, row.turnId, "post"),
          { largeFiles: skippedFiles, preSnapshot: row.preSnapshot, beforeUntracked: row.beforeUntracked },
        );
        if (post) {
          // row.folder is the worktree TOP (beginTurn stores the root); the
          // agent cwd may have been a subdirectory — resolve tool paths against
          // the chat's current folder when it still resolves, like finishTurn.
          const fromDir = getChatLocation(row.chatId)?.folder || row.folder;
          const authored = authoredPathsFromMessages(
            messages,
            fromDir,
            row.folder,
          );
          if (authored.length > 0) {
            files = (await turnFileDiffs(
              row.folder,
              row.preSnapshot,
              post,
              authored.map((a) => a.path),
            )) as TurnFile[];
            files = observedFiles(files, skippedFiles, new Set(authored.map(file => file.path)));
          }
        }
      }
    } catch {
      /* attribution is best-effort; the settle below must still happen */
    }
    if (row.preSnapshot && !post) skippedFiles.push({ path: "" });
    interrupted?.({ chatId: row.chatId, turnId: row.turnId });
    finishTurn(row.chatId, row.turnId, {
      endedAt,
      stopReason: null,
      status: "failed",
      postSnapshot: post, skippedFiles,
      files,
    });
  }
  return rows.length;
}

/** Rows per query. Small enough that a pass cut short by the budget below
 * wastes at most one page of reads, large enough that the common steady state
 * (a handful of new unattributed turns since the last launch) is one query. */
const REPAIR_PAGE_SIZE = 200;

/** Wall-clock ceiling for one boot's repair. This runs on the startup path, so
 * a large historical backlog must cost a bounded slice of it and resume from
 * the persisted cursor on the next launch rather than stall the engine once. */
const REPAIR_BUDGET_MS = 1_000;

/** Recover one finished turn's authored files, or false when there is nothing
 * to recover. Every "nothing to do" exit is a plain return rather than a
 * `continue` in the caller's loop, so the caller can record the row as examined
 * in one place — a skipped row that never advanced the cursor is exactly the
 * row that would be re-read on every boot. */
async function repairOneTurn(
  candidate: UnattributedTurn,
  siblings: readonly TurnRow[],
): Promise<boolean> {
  const { turn: row, observation } = candidate;
  if (!row.folder || !row.preSnapshot || !row.postSnapshot) return false;
  // Parse the persisted transcript before starting any Git process. Most
  // empty-attribution rows are legitimate conversational/concurrent turns;
  // making each one pay an is-worktree + tree-compare cost would turn a
  // compatibility repair into a startup regression.
  const fromDir = getChatLocation(row.chatId)?.folder || row.folder;
  const authored = authoredPathsFromMessages(
    persistedTurnMessages(row, siblings),
    fromDir,
    row.folder,
  );
  if (authored.length === 0) return false;
  if (!(await isGitWorkTree(row.folder))) return false;
  const files = observedFiles(await turnFileDiffs(
    row.folder,
    row.preSnapshot,
    row.postSnapshot,
    authored.map((candidate) => candidate.path),
  ), row.skippedFiles ?? []) as TurnFile[];
  if (files.length === 0) return false;
  let repairedObservation = observation;
  if (observation?.postSnapshot) {
    const observedPaths = new Set(observation.files.map(file => file.path));
    const missing = files.filter(file => !observedPaths.has(file.path));
    // An authored file can have changed again or been reverted in the public tree.
    const visible = observation.postSnapshot === row.postSnapshot ? missing :
      await turnFileDiffs(row.folder, row.preSnapshot, observation.postSnapshot, missing.map(file => file.path));
    repairedObservation = { ...observation,
      files: [...observation.files, ...visible].sort((a, b) => a.path.localeCompare(b.path)) as TurnFile[],
    };
  }
  return repairTurnFiles(candidate, files, repairedObservation);
}

/** Repair finished turns from older builds whose provider wrote files through
 * an unrecognized shell-patch shape. Only rows with retained pre/post snapshots
 * and an empty file list qualify; each recovered candidate is intersected with
 * that exact tree delta, preserving the same concurrent-agent isolation as the
 * live finish path.
 *
 * The walk is CURSORED, because the rows this decides to leave alone are
 * exactly the rows it does not write to — nothing in the history marks them as
 * examined. That set is not small either: a turn that merely ran while another
 * agent wrote to the same worktree keeps its snapshots with an empty file list
 * on purpose (see finishTurn), so an uncursored version re-reads a growing
 * backlog on every launch and never converges. The cursor is a `turns.rev`
 * high-water mark (db/janitor-state.ts): rows are immutable once finished, so a
 * row already examined can only be re-examined by a future build that resets
 * the cursor, and a turn that settles later always carries a higher rev.
 *
 * Returns the number of rows actually repaired in this pass. */
export async function repairUnattributedFinishedTurns(): Promise<number> {
  const startedAt = Date.now();
  let cursor = readJanitorCursor(TURN_ATTRIBUTION_REPAIR_CURSOR);
  let repaired = 0;
  // One turn list per chat for the whole pass: resolving each row's "next turn"
  // boundary independently is a full per-chat query per row, which is quadratic
  // in a chat's unattributed turns.
  const siblingTurns = new Map<string, TurnRow[]>();
  const siblingsFor = (chatId: string): TurnRow[] => {
    let cached = siblingTurns.get(chatId);
    if (!cached) {
      cached = listTurnsForChat(chatId);
      siblingTurns.set(chatId, cached);
    }
    return cached;
  };

  for (;;) {
    const page = listUnattributedFinishedTurns({
      afterRev: cursor,
      limit: REPAIR_PAGE_SIZE,
    });
    if (page.length === 0) break;
    let examinedRev = cursor;
    let budgetSpent = false;
    for (const candidate of page) {
      try {
        if (await repairOneTurn(candidate, siblingsFor(candidate.turn.chatId))) repaired += 1;
      } catch {
        // One missing worktree/ref or malformed legacy message must not block
        // the remaining repairs or engine startup. The row still counts as
        // examined: retrying it every boot is the loop this cursor exists to
        // close, and a genuinely transient cause is fixed by the live path.
      }
      // EVERY row this pass looked at advances the cursor, including the ones
      // it deliberately left alone — those are the majority and the whole point
      // of the cursor. A budget cut therefore resumes exactly where it stopped.
      examinedRev = Math.max(examinedRev, candidate.rev);
      if (Date.now() - startedAt >= REPAIR_BUDGET_MS) {
        budgetSpent = true;
        break;
      }
    }
    // Defensive: a page that could not advance the cursor would re-query the
    // same rows forever. Impossible while `rev` is monotonic and the query
    // filters on `rev > cursor`, but the cost of being wrong is a hung boot.
    if (examinedRev <= cursor) break;
    cursor = examinedRev;
    writeJanitorCursor(TURN_ATTRIBUTION_REPAIR_CURSOR, cursor);
    if (budgetSpent || page.length < REPAIR_PAGE_SIZE) break;
  }
  return repaired;
}
