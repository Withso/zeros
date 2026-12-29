// Auto-fix through the engine's own doors: its note goes into a real chat, and what the person does there reaches it.

import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialAgentControlAvailability } from "@zeros/protocol/agent-control-rollout";
import { AUTO_FIX_WORDS } from "../../../shared/auto-fix";
import { setAgentControlAvailability } from "../agent-control/availability";
import { AgentFailureError } from "../agents/types";
import { closeZerosDb } from "../db";
import { upsertChat, type ChatRow } from "../db/chats";
import { isHumanStopped, recordHumanStop } from "../db/local-orchestration";
import { listChatMessagesAfterOrd } from "../db/messages";
import { getAutoFix, saveAutoFix } from "../db/pr-auto-fix";
import { finishTurn, startTurn } from "../db/turns";
import { upsertRepoByRoot } from "../db/projects";
import type { AutoFix, AutoFixDependencies, AutoFixNote } from "../git/auto-fix";
import type { PullRequestSeen, PullRequestWatch } from "../git/pull-request-watch";
import { setWorkspacePushTarget } from "../git/push-target";
import { insertWorkspace, setStateRootForTesting } from "../git/state";
import type { Workspace } from "../git/types";
import { ZerosEngine } from "../index";
import type { LocalEnginePorts } from "../local-orchestration/engine-ports";
import { patchLocalLayer } from "../settings/local-layers";
import type { TransportClient } from "../transport/types";
import type { EngineMessage } from "../types";
import type { WorkspaceService } from "../workspace/service";

interface Internals {
  agents: Record<"ensureAgent" | "newSession" | "prompt" | "steer" | "cancel", (...args: unknown[]) => Promise<unknown>> & { selectedAccountConnected(id: string): boolean };
  activeTurnSnapshots: Map<string, unknown>;
  activePromptContexts: Map<string, unknown>;
  pendingPermissionRequests: Map<string, unknown>;
  sessionAgent: Map<string, string>;
  sessionChat: Map<string, string>;
  sessionWorkspace: Map<string, string>;
  sessionLoadResponses: Map<string, unknown>;
  conversationExecution: Map<string, string>;
  localOrchestration: { ports: LocalEnginePorts };
  pullRequests: { watch: PullRequestWatch; autoFix: AutoFix; start(): void; stop(): void };
  router: { broadcastLocal(message: unknown): void };
  workspace: WorkspaceService;
  agentSpawnOpts(...args: unknown[]): Promise<unknown>;
  finishTurn(...args: unknown[]): Promise<void>;
  handleMessage(message: EngineMessage, client: TransportClient): Promise<void>;
  clearBusy(): void;
}

/** A machine that runs many test files at once starts a turn slowly. */
const soon = (check: () => void) => vi.waitFor(check, 10_000);
let root: string, repo: string, engine: Internals, ports: AutoFixDependencies;
/** Turns that run until the test ends them. */
const running = new Set<() => void>();
const turnsRun = () => vi.spyOn(engine.agents, "prompt").mockImplementation(() => new Promise((resolve) => {
  const finish = () => { running.delete(finish); resolve({ stopReason: "end_turn" }); };
  running.add(finish);
}));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], {
  encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" },
}).trim();
const KEY = "o/r#42";
const chatRow = (id: string, extra: Partial<ChatRow> = {}): ChatRow => ({
  id, folder: repo, agentId: "claude", agentName: "Claude Code", model: null, effort: "high", permissionMode: "auto", lastModeId: "auto", prePlanModeId: null,
  fast: false, additionalDirectories: [], title: id, createdAt: 1, updatedAt: 1, sessionId: null, providerBinding: null, providerMetadata: null,
  pinned: false, archived: false, sourceChatId: null, kind: null, ...extra,
});
const workspace = (extra: Partial<Workspace> = {}): Workspace => ({
  id: "ws", repoSlug: "app", repoRoot: repo, branch: "fix", baseBranch: "main", baseSha: "", path: repo, agentId: null, status: "in-progress",
  prNumber: 42, prState: "ready", prUrl: "https://github.com/o/r/pull/42", stack: null, createdAt: 1, archivedAt: null, notes: null, placement: "local", organizationId: null, ...extra,
} as Workspace);
const failed = (extra: Partial<PullRequestSeen> = {}): PullRequestSeen => ({
  key: KEY, owner: "o", repo: "r", number: 42, headSha: git(repo, "rev-parse", "HEAD"), open: true, succeeded: [], clear: false,
  failed: [{ name: "test (ubuntu-latest)", detailsUrl: "https://github.com/o/r/actions/runs/1/job/2" }], ...extra,
});
const bind = (chatId: string, turnId?: string) => {
  engine.sessionAgent.set(`exec-${chatId}`, "claude");
  engine.sessionChat.set(`exec-${chatId}`, chatId);
  engine.conversationExecution.set(chatId, `exec-${chatId}`);
  if (!turnId) return;
  engine.activePromptContexts.set(`exec-${chatId}`, { sessionId: `exec-${chatId}`, agentId: "claude", chatId, turnId, startedAt: Date.now(), lastActivityAt: Date.now() });
  engine.activeTurnSnapshots.set(`exec-${chatId}`, { turnId });
};
const messages = (chatId: string) => listChatMessagesAfterOrd(chatId, 0, 10).map((row) => JSON.parse(row.payload) as Record<string, unknown>).filter((row) => row.kind === "text");
const window: TransportClient = { id: "window", kind: "local", send: () => {}, close: vi.fn() };
const fromWindow = (message: Record<string, unknown>) =>
  engine.handleMessage({ id: "m", source: "browser", timestamp: 1, agentId: "claude", ...message } as EngineMessage, window);
const on = (chatId = "chat") => engine.pullRequests.autoFix.set({ workspaceId: "ws", prNumber: 42, chatId, on: true });

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-auto-fix-engine-")));
  setStateRootForTesting(root);
  repo = path.join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(path.join(repo, "a"), "a");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "one");
  git(repo, "switch", "-qc", "fix");
  upsertRepoByRoot({ repoRoot: repo, name: "repo" });
  insertWorkspace(workspace());
  setAgentControlAvailability({ ...initialAgentControlAvailability(), localOrchestration: true });
  engine = new ZerosEngine({ root, port: 29_921 } as never) as unknown as Internals;
  ports = (engine.pullRequests.autoFix as unknown as { deps: AutoFixDependencies }).deps;
  vi.spyOn(engine, "agentSpawnOpts").mockResolvedValue({ cwd: repo, env: {} });
  vi.spyOn(engine.agents, "ensureAgent").mockResolvedValue({});
  vi.spyOn(engine.agents, "selectedAccountConnected").mockReturnValue(true);
  vi.spyOn(engine.agents, "newSession").mockImplementation(async (...args) => {
    const chatId = JSON.stringify(args).includes("second") ? "second" : "chat";
    return { executionId: `exec-${chatId}`, sessionId: `exec-${chatId}` };
  });
  vi.spyOn(engine, "finishTurn").mockResolvedValue(undefined);
  // GitHub isn't asked: the failure still stands.
  vi.spyOn(engine.pullRequests.watch, "lookNow").mockResolvedValue(true);
  engine.pullRequests.start();
  upsertChat(chatRow("chat"));
});
afterEach(async () => {
  engine.pullRequests.stop();
  // A turn that still starts would write into the next test's database.
  const turns = [...engine.activePromptContexts.values()].filter((turn) => (turn as { promptId?: string }).promptId);
  if (turns.length > 0) await soon(() => expect(running.size).toBe(turns.length));
  for (const finish of running) finish();
  await soon(() => expect([...engine.activePromptContexts.values()].filter((turn) => turns.includes(turn))).toEqual([]));
  engine.clearBusy();
  setAgentControlAvailability(initialAgentControlAvailability());
  closeZerosDb();
  setStateRootForTesting(null);
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("Auto-fix's note", () => {
  it("starts a turn in the chat with the chat's own settings, and shows as one row there", async () => {
    const prompt = turnsRun();
    patchLocalLayer({ layer: "repo-local", repoRoot: repo }, { prompts: { fix_errors: "Run pnpm test first." } });
    await on();
    engine.pullRequests.autoFix.observed(failed());
    await soon(() => expect(prompt).toHaveBeenCalledTimes(1));
    const [, , blocks] = prompt.mock.calls[0] as unknown as [string, string, { text: string }[]];
    const text = blocks.map((block) => block.text).join("");
    expect(text).toContain("[Zeros] Auto-fix is on for PR #42 (branch `fix`). 1 check failed on commit ");
    expect(text).toContain("Read the failed job’s log with `gh api repos/o/r/actions/jobs/2/logs`.");
    expect(text).toContain("commit and push so the check re-runs.\n\nThis repository's instructions for this action:\nRun pnpm test first.");
    expect(messages("chat")).toEqual([expect.objectContaining({
      role: "user", text: "Check failed: test (ubuntu-latest) on #42",
      localNote: expect.objectContaining({ event: "check", chatId: "chat", cardTitle: "test (ubuntu-latest) on #42" }),
    })]);
    await soon(() => expect(getAutoFix(KEY)).toMatchObject({ toldState: "told", tries: 1, toldTurnId: messages("chat")[0]!.id }));
    for (const finish of running) finish();
    await soon(() => expect(getAutoFix(KEY)).toMatchObject({ toldState: "ended", tries: 1 }));
  });

  it("goes into a chat that was stopped long ago, which stays stopped for everything else", async () => {
    turnsRun();
    recordHumanStop("chat");
    upsertChat(chatRow("second"));
    recordHumanStop("second");
    await on();
    engine.pullRequests.autoFix.observed(failed());
    await soon(() => expect(getAutoFix(KEY)).toMatchObject({ toldState: "told" }));
    expect(isHumanStopped("chat")).toBe(true);
    const other = await engine.localOrchestration.ports.startTurn({ chatId: "second", agentId: "claude", folder: repo, env: {}, text: "from an agent", turnId: "user-2" });
    expect(other).toMatchObject({ kind: "failed", code: "STOPPED_BY_USER" });
  });

  it("joins the turn that runs", async () => {
    const steer = vi.spyOn(engine.agents, "steer").mockResolvedValue("delivered");
    bind("chat", "mine");
    await on();
    engine.pullRequests.autoFix.observed(failed());
    await soon(() => expect(getAutoFix(KEY)).toMatchObject({ toldState: "told", toldTurnId: "mine" }));
    expect(steer).toHaveBeenCalledTimes(1);
    expect(messages("chat")).toEqual([expect.objectContaining({ steeredTurnId: "mine", localNote: expect.objectContaining({ event: "check" }) })]);
  });

  it("isn't sent any more when the switch goes off while the agent still starts", async () => {
    const prompt = vi.spyOn(engine.agents, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    vi.spyOn(engine.agents, "newSession").mockImplementation(async () => {
      await engine.pullRequests.autoFix.set({ workspaceId: "ws", prNumber: 42, chatId: null, on: false });
      return { executionId: "exec-chat", sessionId: "exec-chat" };
    });
    await on();
    engine.pullRequests.autoFix.observed(failed());
    await soon(() => expect(engine.agents.newSession).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(prompt).not.toHaveBeenCalled();
    expect(messages("chat")).toEqual([]);
  });

  it("says how a workspace that continues another branch publishes, and refuses a pull request from a fork", async () => {
    await setWorkspacePushTarget(repo, "fix", { remote: "origin", branch: "alex/login" });
    await expect(ports.checkout(workspace())).resolves.toEqual({ branch: "fix", publish: { remote: "origin", branch: "alex/login" } });
    git(repo, "config", "branch.fix.zerosPushFork", "someone/r");
    await expect(on()).rejects.toThrow("is in someone/r");
    expect(getAutoFix(KEY)).toBeNull();
  });
});

describe("what a chat can take", () => {
  it.each([
    ["ready", "ready", {}],
    ["closed", "no-turn", { archived: true }],
    ["in plan mode", "no-turn", { lastModeId: "plan" }],
    ["without an agent", "no-turn", { agentId: null }],
  ] as const)("a chat that is %s", (_name, state, extra) => {
    upsertChat(chatRow("chat", extra));
    expect(ports.chat("chat")).toEqual({ state, turnId: null, working: false });
  });

  it("nothing while a question waits, the turn stops or the agent is signed out", () => {
    bind("chat", "mine");
    expect(ports.chat("chat")).toEqual({ state: "ready", turnId: "mine", working: true });
    engine.pendingPermissionRequests.set("card", { agentId: "claude", request: { sessionId: "exec-chat", options: [], toolCall: {} } });
    expect(ports.chat("chat").state).toBe("later");
    engine.pendingPermissionRequests.clear();
    (engine.activePromptContexts.get("exec-chat") as { cancelledByUser?: boolean }).cancelledByUser = true;
    expect(ports.chat("chat").state).toBe("later");
    vi.mocked(engine.agents.selectedAccountConnected).mockReturnValue(false);
    expect(ports.chat("chat").state).toBe("no-turn");
    expect(ports.chat("gone").state).toBe("gone");
  });

  it.each([["rate-limited", "refused"], ["auth-required", "refused"], ["protocol-error", "failed"]] as const)("a start that fails with %s is %s", async (kind, sent) => {
    vi.spyOn(engine.agents, "newSession").mockRejectedValue(new AgentFailureError({ kind, stage: "new-session", message: "no" } as never));
    const note = { workspace: workspace(), chatId: "chat", turnId: "user-1", join: false, owner: "o", repo: "r", prNumber: 42, branch: "fix",
      headSha: "a".repeat(40), checks: [{ name: "test", detailsUrl: null }], publish: null, wanted: () => true } satisfies AutoFixNote;
    await expect(ports.send(note)).resolves.toBe(sent);
  });
});

describe("who made the newest commit from here", () => {
  const commit = (cwd: string, name: string) => {
    writeFileSync(path.join(cwd, name), name);
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", name);
    return git(cwd, "rev-parse", "HEAD");
  };
  const turn = (startedAt: number, endedAt: number | null, extra: { chatId?: string; workspaceId?: string; folder?: string } = {}) => {
    const row = { chatId: "second", turnId: `turn-${startedAt}`, workspaceId: "ws", folder: repo, agentId: "claude", summary: null, startedAt, preSnapshot: null, ...extra };
    startTurn(row);
    if (endedAt !== null) finishTurn(row.chatId, row.turnId, { endedAt, stopReason: "end_turn", status: "completed", postSnapshot: null, files: [] });
  };
  const madeByPerson = (head: string, extra: Partial<Workspace> = {}) => ports.madeByPerson(workspace(extra), head);

  it("is the person, unless any chat of the workspace had a turn just then", async () => {
    const mine = commit(repo, "mine"), now = Date.now();
    turn(now - 60_000, now - 30_000);
    turn(now - 1, null, { workspaceId: "elsewhere", folder: "/elsewhere" });
    await expect(madeByPerson(mine)).resolves.toBe(true);
    turn(now - 5_000, null);
    await expect(madeByPerson(mine)).resolves.toBe(false);
  });

  it("is the agent for what a turn committed, also when the person pushes it later", async () => {
    const started = Date.now() - 5_000, theirs = commit(repo, "theirs");
    turn(started, Date.now() + 1_000);
    git(repo, "switch", "-q", "main");
    git(repo, "switch", "-q", "fix");
    await expect(madeByPerson(theirs)).resolves.toBe(false);
  });

  it("isn't the person while an agent goes on in the background", async () => {
    const head = commit(repo, "background");
    bind("chat");
    engine.sessionWorkspace.set("exec-chat", "ws");
    engine.sessionLoadResponses.set("exec-chat", { backgroundTasks: { tasks: [{}], activity: null } });
    await expect(madeByPerson(head)).resolves.toBe(false);
    engine.sessionLoadResponses.clear();
    await expect(madeByPerson(head)).resolves.toBe(true);
  });

  it("isn't known for a commit that came with a pull, and is the person for what they rebased, merged or amended", async () => {
    const remote = path.join(root, "remote.git"), other = path.join(root, "other");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "-q", "origin", "main", "fix");
    execFileSync("git", ["clone", "-q", "-b", "fix", remote, other]);
    const bots = commit(other, "bot");
    git(other, "push", "-q");
    git(repo, "fetch", "-q");
    await expect(madeByPerson(bots)).resolves.toBe(false);
    git(repo, "pull", "-q", "--ff-only", "origin", "fix");
    expect(git(repo, "rev-parse", "HEAD")).toBe(bots);
    await expect(madeByPerson(bots)).resolves.toBe(false);
    git(repo, "reset", "-q", "--hard", bots);
    await expect(madeByPerson(bots)).resolves.toBe(false);
    commit(repo, "local");
    commit(other, "bot-2");
    git(other, "push", "-q");
    git(repo, "pull", "-q", "--rebase", "origin", "fix");
    await expect(madeByPerson(git(repo, "rev-parse", "HEAD"))).resolves.toBe(true);
    await expect(madeByPerson(git(repo, "rev-parse", "HEAD~1"))).resolves.toBe(false);
    commit(other, "bot-3");
    git(other, "push", "-q");
    git(repo, "pull", "-q", "--no-rebase", "--no-edit", "origin", "fix");
    await expect(madeByPerson(git(repo, "rev-parse", "HEAD"))).resolves.toBe(true);
    git(repo, "commit", "-q", "--amend", "-m", "(start): fast-forward");
    await expect(madeByPerson(git(repo, "rev-parse", "HEAD"))).resolves.toBe(true);
  });
});

describe("what the person does in the chat", () => {
  beforeEach(async () => { await on(); });

  it("Stop in a window switches it off, an agent's own cancel doesn't", async () => {
    vi.spyOn(engine.agents, "cancel").mockResolvedValue(undefined);
    const told = vi.spyOn(engine.router, "broadcastLocal");
    bind("chat", "mine");
    await engine.localOrchestration.ports.cancelTurn("chat");
    expect(getAutoFix(KEY)).not.toBeNull();
    await fromWindow({ type: "AGENT_CANCEL", sessionId: "exec-chat" });
    expect(getAutoFix(KEY)).toBeNull();
    expect(told).toHaveBeenCalledWith(expect.objectContaining({ type: "DB_CHANGED", kinds: ["autoFix"] }));
  });

  it("Stop while the agent still starts, and Stop from the person's phone, switch it off too", async () => {
    await fromWindow({ type: "AGENT_CLOSE_SESSION", chatId: "chat" });
    expect(getAutoFix(KEY)).not.toBeNull();
    await fromWindow({ type: "AGENT_CLOSE_SESSION", chatId: "chat", userStop: true });
    expect(getAutoFix(KEY)).toBeNull();
    await on();
    vi.spyOn(engine.agents, "cancel").mockResolvedValue(undefined);
    bind("chat", "mine");
    await engine.localOrchestration.ports.cancelTurn("chat", "owner");
    expect(getAutoFix(KEY)).toBeNull();
  });

  it("the end of every turn is heard with its reason", async () => {
    const ended = vi.spyOn(engine.pullRequests.autoFix, "turnEnded");
    bind("chat");
    vi.spyOn(engine.agents, "prompt").mockRejectedValue(new AgentFailureError({ kind: "rate-limited", stage: "prompt", message: "limit" } as never));
    await fromWindow({ type: "AGENT_PROMPT", sessionId: "exec-chat", prompt: [{ type: "text", text: "hello" }], userMessageId: "user-9" });
    expect(ended).toHaveBeenCalledWith({ chatId: "chat", turnId: "user-9", failureKind: "rate-limited" });
  });
});

it("is the window's alone: another computer and Cloud neither read nor change it", async () => {
  const local = { hostLocalResources: true, remote: false, autoFix: engine.pullRequests.autoFix } as never;
  await expect(engine.workspace.handle("gh.setAutoFix", { workspaceId: "ws", prNumber: 42, chatId: "chat", on: true }, local))
    .resolves.toEqual([{ workspaceId: "ws", prNumber: 42, chatId: "chat", paused: false }]);
  await expect(engine.workspace.handle("gh.autoFix", {}, local)).resolves.toHaveLength(1);
  const again = vi.spyOn(engine.pullRequests.autoFix, "again");
  await engine.workspace.handle("gh.autoFixAgain", { chatId: "chat" }, local);
  expect(again).toHaveBeenCalledExactlyOnceWith("chat");
  for (const op of ["gh.autoFix", "gh.setAutoFix", "gh.autoFixAgain"]) {
    expect(engine.workspace.isRemoteAllowed(op)).toBe(false);
    await expect(engine.workspace.handle(op, { workspaceId: "ws", prNumber: 42, chatId: "chat", on: false }, { hostLocalResources: false, remote: true })).rejects.toThrow();
  }
  await expect(engine.workspace.handle("gh.setAutoFix", { workspaceId: "ws", prNumber: 42, on: false }, local)).resolves.toEqual([]);
});

it("works the same in a workspace of an organization on this Mac", async () => {
  const organizationId = "11111111-1111-4111-8111-111111111111", folder = path.join(root, "org");
  git(repo, "worktree", "add", "-q", "-b", "theirs", folder);
  insertWorkspace(workspace({ id: "org", path: folder, branch: "theirs", prNumber: 7, prUrl: "https://github.com/o/r/pull/7", organizationId }));
  upsertChat(chatRow("chat", { folder }));
  turnsRun();
  await engine.pullRequests.autoFix.set({ workspaceId: "org", prNumber: 7, chatId: "chat", on: true });
  engine.pullRequests.autoFix.observed(failed({ key: "o/r#7", number: 7 }));
  await soon(() => expect(getAutoFix("o/r#7")).toMatchObject({ toldState: "told" }));
  expect(messages("chat")).toHaveLength(1);
});

it("a switch from before a restart ends when an older app deleted its chat meanwhile", () => {
  saveAutoFix({ pullRequest: KEY, workspaceId: "ws", chatId: "deleted", branch: "fix", tries: 0, pausedAt: null, toldHead: null, toldState: null, toldTurnId: null,
    toldChecks: [], pushedHead: null, switchedOnAt: 1 });
  expect(engine.pullRequests.autoFix.list()).toEqual([]);
  expect(AUTO_FIX_WORDS.label).toBe("Auto-fix");
});
