import { createHash } from "node:crypto";
import { ArchiveLossSchema } from "@zeros/protocol/remote-archive";
import { openZerosDb } from "../db/database";
import { isGitError } from "./errors";
import { beginWorkspaceLifecycle, clearWorkspaceLifecycle, getWorkspaceMeta, setWorkspaceMeta, type WorkspaceLifecycleJournal } from "./state";
import type { ArchiveOptions } from "./types";

const KEY = "archive.script-question.v1";
type Answer = Pick<ArchiveOptions, "workspaceId" | "confirmedSubmodules" | "confirmedLoss" | "remoteAnswer">;

/** Preserve the host's existing question format, including the order of the loss counts. */
export const archiveHash = (...what: unknown[]) => createHash("sha256").update(JSON.stringify(what)).digest("hex");

function question(opts: Answer, names: unknown, counts: unknown) {
  const loss = ArchiveLossSchema.safeParse(counts).data;
  if (Array.isArray(names) && loss) return archiveHash("submodules", opts.remoteAnswer?.workspaceId ?? opts.workspaceId, names, loss);
}

export function forgetArchiveScript(id: string) {
  openZerosDb().prepare("DELETE FROM workspace_meta WHERE workspace_id = ? AND key = ?").run(id, KEY);
}

/** Dismissal sends nothing. The next attempt forgets the note unless it answers that exact question.
 * This can only suppress a repeated command. Neither inspection nor recovery takes approval from it. */
export function answeredScript(opts: Answer) {
  const saved = getWorkspaceMeta(opts.workspaceId, KEY);
  if (saved === null) return;
  const match = typeof saved === "string" && /^([a-f0-9]{64}):([a-f0-9]{64})$/.exec(saved);
  if (match && (opts.remoteAnswer ? opts.remoteAnswer.confirmed.includes(match[2]!)
    : question(opts, opts.confirmedSubmodules, opts.confirmedLoss) === match[2])) {
    return { commandHash: match[1]!, saved };
  }
  forgetArchiveScript(opts.workspaceId);
}

function remember(opts: Answer, error: unknown, commandHash: string | undefined) {
  if (!commandHash || !isGitError(error)) return;
  const asked = question(opts, error.context?.unsavedSubmodules, error.context?.archiveLoss);
  if (asked) setWorkspaceMeta(opts.workspaceId, KEY, commandHash + ":" + asked);
}

/** New work during the preview or shutdown can require another question. A late preview
 * must not overwrite a newer attempt's note. */
export function followArchiveQuestion(opts: Answer) {
  const answer = answeredScript(opts);
  return (error: unknown): never => {
    if (answer && getWorkspaceMeta(opts.workspaceId, KEY) === answer.saved) remember(opts, error, answer.commandHash);
    throw error;
  };
}

/** Move the command hash into the accepted archive so recovery also knows it already ran. */
export function prepareArchive(opts: Answer, journal: WorkspaceLifecycleJournal) {
  const answer = answeredScript(opts);
  const begin = () => beginWorkspaceLifecycle(journal, {
    stashRef: null, archivedHead: journal.archivedHead, archiveSnapshot: journal.archiveSnapshot,
  });
  if (!answer) return begin();
  openZerosDb().transaction(() => {
    journal.payload.answeredArchiveCommandHash = answer.commandHash;
    begin();
    forgetArchiveScript(opts.workspaceId);
  })();
}

/** An unanswered question must never leave behind an instruction to remove a checkout. */
export function abandonArchive(opts: Answer, error: unknown, commandHash: string | undefined) {
  openZerosDb().transaction(() => {
    clearWorkspaceLifecycle(opts.workspaceId);
    remember(opts, error, commandHash);
  })();
}
