import { randomUUID } from "node:crypto";
import type { LocalMessageNote } from "@zeros/protocol/agent-messages";
import { formatLocalLink } from "@zeros/protocol/local-orchestration";
import { AUTO_FIX_WORDS, autoFixPrompt } from "../../../shared/auto-fix";
import { getChat, type ChatRow } from "../db/chats";
import { recordLocalMessageOrigin } from "../db/local-orchestration";
import { getTurn, hasTurnDuring } from "../db/turns";
import type { LocalEnginePorts } from "../local-orchestration/engine-ports";
import { chatModeOf, resolveChildSettings } from "../local-orchestration/spawn-settings";
import { opSettingsResolve } from "../settings/ops";
import type { AutoFixChat, AutoFixDependencies, AutoFixNote, AutoFixSent } from "./auto-fix";
import { runGitRead } from "./git-exec";
import { pushedHead, watchedWorkspaces } from "./pull-request-watch-ports";
import { forkPushError, workspacePushTarget } from "./push-target";

const ACCOUNT_FAILURES: ReadonlySet<string> = new Set(["auth-required", "verification-required", "cloud-credentials-unavailable", "rate-limited"]);

const MADE_COMMIT = /^(?:(?:commit|revert|am)\b|cherry-pick: (?!fast-forward$)|(?:rebase|pull\b.*) ?\((?:pick|reword|edit|squash|fixup|continue)\):)|: Merge made by /;
/** How far back a checkout's own history is read for the moment a commit was made. */
const REFLOG_ENTRIES = 1_000;

/** `AutoFix` over this engine's database, Git and chats. */
export function autoFixPorts(host: {
  chats(): LocalEnginePorts | null;
  /** The agent goes on in the background after its turn. */
  worksInBackground(executionId: string): boolean;
  agentsWork(workspaceId: string): boolean;
  workspaceOfFolder(folder: string): string | null;
  look(pullRequest: string): Promise<boolean>;
  isNewest(pullRequest: string, headSha: string): Promise<boolean>;
  want(pullRequest: string): void;
  changed(): void;
  log(line: string): void;
}): AutoFixDependencies {
  return {
    workspace: (id) => watchedWorkspaces().find((workspace) => workspace.id === id) ?? null,
    checkout: async (workspace) => {
      const branch = (await runGitRead(workspace.path, ["branch", "--show-current"])).stdout.trim() || null;
      const target = branch ? await workspacePushTarget(workspace.repoRoot, branch) : null;
      return { branch, publish: target?.remote && !target.fork && target.branch !== branch ? { remote: target.remote, branch: target.branch } : null };
    },
    assertCanPush: async (workspace) => {
      const target = await workspacePushTarget(workspace.repoRoot, workspace.branch);
      if (target?.fork) throw forkPushError(target);
    },
    pushedHead,
    madeByPerson: async (workspace, commit) => {
      const at = await madeAt(workspace.path, commit);
      return at !== null && !host.agentsWork(workspace.id) && !hasTurnDuring(workspace, at, at + 999);
    },
    chat: (chatId) => stateOf(chatId, host),
    chatWorkspace: (chatId) => {
      const chat = getChat(chatId);
      return chat ? host.workspaceOfFolder(chat.folder) : null;
    },
    turnCommits: (chatId, turnId) => getTurn(chatId, turnId)?.commits ?? [],
    newTurnId: () => `user-${randomUUID()}`,
    look: host.look,
    isNewest: host.isNewest,
    want: host.want,
    send: async (note) => {
      const chat = getChat(note.chatId), chats = host.chats();
      return chat?.agentId && chats && note.wanted() ? await send(note, { ...chat, agentId: chat.agentId }, chats) : "later";
    },
    changed: host.changed,
    log: (line) => host.log(`[pull requests] ${line}`),
  };
}

/** When this checkout made the commit, to the second. Null for one that came from elsewhere, such as with a pull. */
async function madeAt(checkout: string, commit: string): Promise<number | null> {
  const { stdout } = await runGitRead(checkout, ["log", "--walk-reflogs", "--date=unix", "--format=%H %gd %gs", `--max-count=${REFLOG_ENTRIES}`, "HEAD"]);
  // Newest first: a later checkout or reset to the same commit says nothing about where it is from.
  const first = stdout.split("\n").filter((line) => line.startsWith(`${commit} `)).at(-1);
  const [, at, action] = /^\S+ HEAD@\{(\d+)\} (.*)$/.exec(first ?? "") ?? [];
  return action !== undefined && MADE_COMMIT.test(action) ? Number(at) * 1_000 : null;
}

function stateOf(chatId: string, host: Parameters<typeof autoFixPorts>[0]): AutoFixChat {
  const chat = getChat(chatId), chats = host.chats();
  if (!chat) return { state: "gone", turnId: null, working: false };
  if (!chats) return { state: "later", turnId: null, working: false };
  const live = chats.liveChat(chatId), turn = live.activeTurn;
  const works = { turnId: turn?.turnId ?? null, working: turn !== null || (live.executionId !== null && host.worksInBackground(live.executionId)) };
  if (chat.archived || !chat.agentId || !chats.agentConnection(chat.agentId).connected || !mayWork(chat, live.modeId)) return { ...works, state: "no-turn" };
  return { ...works, state: turn?.cancelled || chats.pendingCards().some((card) => card.chatId === chatId) ? "later" : "ready" };
}

function mayWork(chat: ChatRow, liveModeId: string | null): boolean {
  try {
    const { level } = chatModeOf(chat, liveModeId);
    return level !== null && level !== "plan";
  } catch {
    return false;
  }
}

async function send(note: AutoFixNote, chat: ChatRow & { agentId: string }, chats: LocalEnginePorts): Promise<AutoFixSent> {
  const { workspace, chatId, turnId, prNumber } = note;
  const settings = opSettingsResolve(workspace.path, workspace.repoRoot, workspace.organizationId ? { organizationId: workspace.organizationId } : undefined).effective as
    { prompts?: { fix_errors?: unknown } };
  const instructions = settings.prompts?.fix_errors;
  const text = autoFixPrompt({ ...note, ...(typeof instructions === "string" ? { instructions } : {}) });
  const detail = AUTO_FIX_WORDS.noteDetail(note.checks.map((check) => check.name), prNumber);
  // An older app knows the row by its detail alone.
  const localNote: LocalMessageNote = { chatId, title: chat.title || "Untitled", agentId: chat.agentId, link: formatLocalLink(chats.linkScheme(), "chat", chatId), event: "check", cardTitle: detail };
  const presentation = { displayText: `${AUTO_FIX_WORDS.note}: ${detail}`, localNote };
  const live = chats.liveChat(chatId);
  if (note.join) {
    if (!live.executionId || live.activeTurn?.turnId !== turnId || live.activeTurn.cancelled) return "later";
    const messageId = `user-${randomUUID()}`;
    recordLocalMessageOrigin({ chatId, messageId, kind: "zeros" });
    const joined = await chats.steer({ chatId, executionId: live.executionId, agentId: chat.agentId, text, messageId, presentation });
    return joined.kind === "delivered" ? "told" : joined.kind === "unknown" ? "unknown" : "later";
  }
  const { env } = resolveChildSettings({
    parent: chat, parentLiveModeId: live.modeId, requested: {}, sameFolder: true,
    initialize: (agentId) => chats.initializeSnapshot(agentId), isKnownAgent: () => true, userSettings: settings as Record<string, unknown>,
  });
  recordLocalMessageOrigin({ chatId, messageId: turnId, kind: "zeros" });
  const started = await chats.startTurn({ chatId, agentId: chat.agentId, folder: chat.folder, workspaceId: workspace.id, env, text, turnId, presentation, wanted: note.wanted });
  if (started.kind === "accepted") return "told";
  if (started.kind !== "failed" || !note.wanted()) return "later";
  if (started.code === "OUTCOME_UNKNOWN") return "unknown";
  return started.failureKind && ACCOUNT_FAILURES.has(started.failureKind) ? "refused" : "failed";
}
