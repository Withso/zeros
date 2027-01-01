import { execFileSync } from "node:child_process";
import { chmodSync, truncateSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZerosEngine } from "../zeros-engine";
import { openZerosDb, closeZerosDb, setZerosDbPathForTesting } from "../db";
import { getChat, upsertChat, updateChatProviderIdentity, type ChatRow } from "../db/chats";
import { startTurn, finishTurn, getTurn, getRawTurnsFrom } from "../db/turns";
import { upsertChatMessagesBulk, windowChatMessages } from "../db/messages";
import { getConversationContext } from "../db/conversation-context";
import { providerBindingForResume } from "@zeros/protocol/identities";
import { synthesizeReplayPrompt } from "@zeros/protocol/conversation-replay";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import type { LoadSessionResponse, SessionNotification } from "@zeros/protocol/agent-events";
import type { EngineMessage } from "../types";
import type { TransportClient } from "../transport/types";
import type { WorkspaceService } from "../workspace/service";
import type { MessageRouter } from "../transport/router";
import { settleOrphanRunningTurns } from "../git/turn-recovery";
import * as turnsGit from "../git/turns-git";

interface Internals {
  workspace: WorkspaceService;
  router: MessageRouter;
  sessionAgent: Map<string, string>;
  sessionChat: Map<string, string>;
  sessionMessages: Map<string, AgentMessage[]>;
  sessionLoadResponses: Map<string, LoadSessionResponse>;
  conversationExecution: Map<string, string>;
  conversationCloseFlights: Map<string, Promise<void>>;
  agents: {
    endSession(agentId: string, executionId: string): Promise<void>;
    cancel(agentId: string, executionId: string): Promise<void>;
    prompt(...args: unknown[]): Promise<unknown>;
    loadSession(...args: unknown[]): Promise<unknown>;
    events: { onSessionUpdate(agentId: string, notification: SessionNotification): void };
  };
  handleMessage(message: EngineMessage, client: TransportClient): Promise<void>;
  beginTurn(...args: unknown[]): Promise<unknown>;
}

let root: string;
let state: Internals;
let replies: EngineMessage[];
let client: TransportClient;

function chat(id: string, provider: string): ChatRow {
  return { id, folder: root, agentId: provider, agentName: provider, model: null,
    effort: "", permissionMode: "auto", lastModeId: null, prePlanModeId: null,
    fast: false, additionalDirectories: [], title: id, createdAt: 1, updatedAt: 1,
    sessionId: `native-${id}`, providerBinding: providerBindingForResume(provider, `native-${id}`),
    pinned: false, archived: false, sourceChatId: null, kind: "chat" };
}

function route(chatId: string, provider: string, execution = `execution-${chatId}`) {
  state.sessionAgent.set(execution, provider);
  state.sessionChat.set(execution, chatId);
  state.conversationExecution.set(chatId, execution);
  state.sessionLoadResponses.set(execution, { providerBinding: getChat(chatId)?.providerBinding ?? undefined });
  return execution;
}

function seed(provider: string) {
  upsertChat(chat("a", provider));
  upsertChat(chat("b", provider));
  route("a", provider);
  route("b", provider);
  for (const chatId of ["a", "b"]) {
    upsertChatMessagesBulk(chatId, ["keep", "discard"].flatMap((turn, i) => [
      { msgId: `${turn}-user`, kind: "text", createdAt: i * 2 + 1,
        payload: JSON.stringify({ id: `${turn}-user`, kind: "text", role: "user", text: `${chatId} ${turn} prompt` }) },
      { msgId: `${turn}-answer`, kind: "text", createdAt: i * 2 + 2,
        payload: JSON.stringify({ id: `${turn}-answer`, kind: "text", role: "agent", text: `${chatId} ${turn} answer` }) },
    ]));
    startTurn({ chatId, turnId: "discard-user", workspaceId: null, folder: root, agentId: provider,
      summary: "discard", startedAt: 3, preSnapshot: null });
    finishTurn(chatId, "discard-user", { endedAt: 4, status: "completed", stopReason: "end_turn", postSnapshot: null, files: [] });
  }
}

async function request(op: string, params: Record<string, unknown>) {
  const id = `${op}-${replies.length}`;
  await state.handleMessage({ type: "WORKSPACE_REQUEST", source: "browser", id, timestamp: 1, op, params }, client);
  const response = replies.find((item) => "requestId" in item && item.requestId === id);
  expect(response?.type).toBe("WORKSPACE_RESPONSE");
  return (response as Extract<EngineMessage, { type: "WORKSPACE_RESPONSE" }>).result as { resetId: string; transcriptRestored?: boolean };
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "zeros-turn-context-"));
  setZerosDbPathForTesting(path.join(root, "zeros.db"));
  state = new ZerosEngine({ root, port: 29917 }) as unknown as Internals;
  replies = [];
  client = { id: "desktop", kind: "local", send: (message) => replies.push(message), close: vi.fn() };
  state.router.register(client);
  vi.spyOn(state.agents, "endSession").mockResolvedValue();
  vi.spyOn(state.agents, "cancel").mockResolvedValue();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeZerosDb();
  setZerosDbPathForTesting(null);
  rmSync(root, { recursive: true, force: true });
});

it("recovers a prompt interrupted inside the first pre-snapshot without attributing or rewinding files", async () => {
  execFileSync("git", ["init", "-q"], { cwd: root });
  upsertChat(chat("a", "codex"));
  const sessionId = route("a", "codex");
  const file = path.join(root, "mine.txt");
  writeFileSync(file, "mine");
  const provider = vi.spyOn(state.agents, "prompt").mockResolvedValue({ stopReason: "cancelled" });
  let entered!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const snapshot = new Promise<null>(resolve => { release = () => resolve(null); });
  vi.spyOn(turnsGit, "snapshotWorkingTree").mockImplementationOnce(() => {
    entered();
    return snapshot;
  });
  const send = state.handleMessage({ type: "AGENT_PROMPT", id: "send", timestamp: 1, source: "browser",
    sessionId, agentId: "codex", userMessageId: "first", prompt: [{ type: "text", text: "original" }] }, client);
  await reached;
  expect(provider).not.toHaveBeenCalled();
  expect(getTurn("a", "first")).toMatchObject({ status: "running", preSnapshot: null, files: [] });
  state.sessionChat.delete(sessionId);
  expect(await settleOrphanRunningTurns(5000)).toBe(1);
  release();
  await send;
  expect(getTurn("a", "first")).toMatchObject({ status: "failed", preSnapshot: null, postSnapshot: null, files: [] });
  expect(windowChatMessages("a", 10).map(row => JSON.parse(row.payload))).toMatchObject([
    { role: "user", text: "original" }, { kind: "error_notice", message: "Zeros closed before this turn finished." },
  ]);
  expect(await request("turns.diff", { chatId: "a", turnId: "first" })).toEqual({ patch: "" });
  await request("turns.reset", { chatId: "a", turnId: "first" });
  expect(readFileSync(file, "utf8")).toBe("mine");
  expect(getTurn("a", "first")).toBeNull();
});

it.for([false, true])("never resets an unreadable pre-image after a retry (tracked: %s)", async (tracked, { skip }) => {
  execFileSync("git", ["init", "-q"], { cwd: root });
  writeFileSync(path.join(root, ".gitignore"), "zeros.db*\n");
  const file = path.join(root, "own.txt");
  writeFileSync(file, "initial");
  if (tracked) {
    execFileSync("git", ["add", "own.txt"], { cwd: root });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "seed"], { cwd: root });
  }
  writeFileSync(file, "my private work");
  chmodSync(file, 0);
  if (await readFile(file).then(() => true, () => false)) skip("This account can read mode 000 files");
  upsertChat({ ...chat("a", "claude"), folder: realpathSync(root) });
  const sessionId = route("a", "claude");
  vi.spyOn(state.agents, "prompt").mockImplementation(async () => {
    chmodSync(file, 0o600);
    for (const name of ["own.txt", "new.txt"]) {
      writeFileSync(path.join(root, name), "edited");
      state.agents.events.onSessionUpdate("claude", { sessionId, update: {
        sessionUpdate: "tool_call", toolCallId: name, title: "Edit", kind: "edit", status: "completed", rawInput: { path: name },
      } });
    }
    return { stopReason: "end_turn" };
  });
  await state.handleMessage({ type: "AGENT_PROMPT", source: "browser", id: "start", timestamp: Date.now(),
    agentId: "claude", sessionId, userMessageId: "start", prompt: [{ type: "text", text: "edit" }] }, client);
  const { resetId } = await request("turns.reset", { chatId: "a", turnId: "start" });
  expect(readFileSync(file, "utf8")).toBe("edited");
  expect(existsSync(path.join(root, "new.txt"))).toBe(false);
  await request("turns.undoReset", { resetId });
  expect(readFileSync(file, "utf8")).toBe("edited");
  expect(getTurn("a", "start")?.files.map(file => file.path)).toEqual(["new.txt"]);
});

it("never unwinds a deletion across an unreadable observation", async () => {
  execFileSync("git", ["init", "-q"], { cwd: root });
  writeFileSync(path.join(root, ".gitignore"), "zeros.db*\n");
  upsertChat(chat("a", "claude"));
  const sessionId = route("a", "claude");
  vi.spyOn(state.agents, "prompt").mockImplementation(async () => {
    writeFileSync(path.join(root, "mine"), "own");
    state.agents.events.onSessionUpdate("claude", { sessionId, update: { sessionUpdate: "tool_call",
      toolCallId: "edit", title: "Edit", kind: "edit", status: "completed", rawInput: { path: "mine" } } });
    return { stopReason: "end_turn" };
  });
  await state.handleMessage({ type: "AGENT_PROMPT", source: "browser", id: "one", timestamp: Date.now(),
    agentId: "claude", sessionId, userMessageId: "one", prompt: [{ type: "text", text: "edit" }] }, client);
  expect(getTurn("a", "one")?.files).toHaveLength(1);
  const scope = () => request("turns.get", { chatId: "a", turnId: "one", resetScope: true });
  expect(await scope()).toMatchObject({ resetCount: 1 });
  openZerosDb().prepare("UPDATE turns SET observation = ? WHERE chat_id = ?").run("{", "a");
  expect(await scope()).toMatchObject({ resetCount: 0 });
  await request("turns.reset", { chatId: "a", turnId: "one", mode: "filesOnly" });
  expect(readFileSync(path.join(root, "mine"), "utf8")).toBe("own");
});

it("persists a skipped file before prompt and protects a skipped-only change through reset and undo", async () => {
  execFileSync("git", ["init", "-q"], { cwd: root });
  writeFileSync(path.join(root, ".gitignore"), "zeros.db*\n");
  const movie = path.join(root, "movie.mov");
  writeFileSync(movie, "before");
  truncateSync(movie, 51_000_000);
  upsertChat({ ...chat("a", "claude"), folder: realpathSync(root) });
  const sessionId = route("a", "claude");
  let saved;
  vi.spyOn(state.agents, "prompt").mockImplementation(async () => {
    saved = getTurn("a", "opening", { resettableOnly: true });
    writeFileSync(movie, "tiny");
    state.agents.events.onSessionUpdate("claude", { sessionId, update: {
      sessionUpdate: "tool_call", toolCallId: "edit", title: "Edit", kind: "edit",
      status: "completed", rawInput: { path: "movie.mov" },
    } });
    return { stopReason: "end_turn" };
  });
  await state.handleMessage({ type: "AGENT_PROMPT", source: "browser", id: "opening", timestamp: Date.now(),
    agentId: "claude", sessionId, userMessageId: "opening", prompt: [{ type: "text", text: "edit" }] }, client);
  expect(saved).toMatchObject({ preSnapshot: expect.any(String), skippedFiles: [{ path: "movie.mov" }] });
  expect(getTurn("a", "opening")?.files).toMatchObject([{ path: "movie.mov", status: "modified", tooLarge: true }]);
  expect(getTurn("a", "opening", { resettableOnly: true })?.files).toEqual([]);
  const { resetId } = await request("turns.reset", { chatId: "a", turnId: "opening" });
  expect(readFileSync(movie, "utf8")).toBe("tiny");
  writeFileSync(movie, "mine");
  await request("turns.undoReset", { resetId });
  expect(readFileSync(movie, "utf8")).toBe("mine");
  expect(getTurn("a", "opening")?.files).toMatchObject([{ path: "movie.mov", tooLarge: true }]);
});

describe("Local background file history", () => {
  it.each(["while taking the checkpoint for", "during", "with a metadata-only command during", "after", "with an idle chat after", "with another active chat after", "with another chat settled after", "with another chat settled during", "with opaque output and a sibling settled during", "with opaque output and a sibling settled after"])("keeps a background write observed %s the follow-up on that turn", async (when) => {
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(path.join(root, ".gitignore"), "zeros.db*\n");
    const original = "before agent\nkeep one\nkeep two\nbefore manual\n";
    const agentEdit = original.replace("before agent", "after agent");
    if (when === "after") {
      writeFileSync(path.join(root, "follow-up.txt"), original);
    }
    const metadataOnly = when === "with a metadata-only command during";
    const opaqueOverlap = when.startsWith("with opaque output");
    const siblingSettlesDuring = when === "with another chat settled during" || when === "with opaque output and a sibling settled during";
    const siblingSettlesAfter = when === "with another chat settled after" || when === "with opaque output and a sibling settled after";
    const finishesDuring = when === "during" || metadataOnly || siblingSettlesDuring;
    const manualAtCompletion = when === "after" || when === "during" || metadataOnly;
    if (manualAtCompletion) {
      writeFileSync(path.join(root, "manual-at-completion.txt"), "read-only copy source\n");
      execFileSync("git", ["add", "manual-at-completion.txt"], { cwd: root });
    }
    upsertChat({ ...chat("a", "claude"), folder: realpathSync(root) });
    const sessionId = route("a", "claude");
    const emit = (update: SessionNotification["update"]) =>
      state.agents.events.onSessionUpdate("claude", { sessionId, update });
    const run = (id: string) => state.handleMessage({
      type: "AGENT_PROMPT", source: "browser", id, timestamp: Date.now(),
      agentId: "claude", sessionId, userMessageId: id,
      prompt: [{ type: "text", text: id }],
    }, client);
    const task = (taskId: string) => ({
      taskId, taskType: "local_bash" as const, name: taskId, startedAt: 1, updatedAt: 1,
      ...(taskId === "finite-task" && manualAtCompletion ? {
        command: metadataOnly
          ? "touch -m manual-at-completion.txt; printf output > generated.txt"
          : "cp manual-at-completion.txt generated.txt",
      } : {}),
      ...(taskId === "finite-task" && (siblingSettlesDuring || siblingSettlesAfter) && !opaqueOverlap
        ? { command: "printf output > generated.txt" } : {}),
      ...(opaqueOverlap ? { command: "npm run dev" } : {}),
    });
    const tasks = (ids: string[]) => emit({ sessionUpdate: "background_tasks_update",
      tasks: ids.map(task), waiting: true, activity: { state: "idle", startedAt: 1 } });
    const finishTask = () => {
      writeFileSync(path.join(root, "generated.txt"), "late output\n");
      if (manualAtCompletion) writeFileSync(path.join(root, "manual-at-completion.txt"), "manual edit while the task was live\n");
      if (metadataOnly) execFileSync("touch", ["-m", "manual-at-completion.txt"], { cwd: root });
      tasks(["other-live-task"]);
    };
    const prompt = vi.spyOn(state.agents, "prompt");
    const settleSibling = async () => {
      upsertChat({ ...chat("b", "claude"), folder: realpathSync(root) });
      const other = route("b", "claude");
      prompt.mockImplementationOnce(async () => {
        writeFileSync(path.join(root, "other-chat.txt"), "separate chat edit\n");
        writeFileSync(path.join(root, "other-unrecorded.txt"), "unattributed sibling edit\n");
        state.agents.events.onSessionUpdate("claude", { sessionId: other, update: {
          sessionUpdate: "tool_call", toolCallId: "other-edit", title: "Edit", kind: "edit",
          status: "completed", rawInput: { path: "other-chat.txt" },
        } });
        return { stopReason: "end_turn" };
      });
      await state.handleMessage({
        type: "AGENT_PROMPT", source: "browser", id: "other", timestamp: Date.now(),
        agentId: "claude", sessionId: other, userMessageId: "other",
        prompt: [{ type: "text", text: "Edit another file" }],
      }, client);
      expect(getTurn("b", "other")?.files.map(file => file.path)).toEqual(["other-chat.txt"]);
    };
    prompt.mockImplementationOnce(async () => {
      tasks(["finite-task", "other-live-task"]);
      return { stopReason: "end_turn" };
    });
    await run("opening");
    const takingCheckpoint = when === "while taking the checkpoint for";
    if (!takingCheckpoint) writeFileSync(path.join(root, "manual.txt"), "manual edit before follow-up\n");
    prompt.mockImplementationOnce(async () => {
      writeFileSync(path.join(root, "follow-up.txt"), when === "after" ? agentEdit : "own edit\n");
      emit({ sessionUpdate: "tool_call", toolCallId: "edit", title: "Edit", kind: "edit",
        status: "completed", rawInput: { path: "follow-up.txt" } });
      if (siblingSettlesDuring) await settleSibling();
      if (finishesDuring) finishTask();
      return { stopReason: "end_turn" };
    });
    if (takingCheckpoint) {
      let snapshotStarted!: () => void;
      const reached = new Promise<void>(resolve => { snapshotStarted = resolve; });
      let release!: () => void;
      const heldSnapshot = new Promise<void>(resolve => { release = resolve; });
      const capture = turnsGit.snapshotWorkingTree;
      let held = false;
      const spy = vi.spyOn(turnsGit, "snapshotWorkingTree").mockImplementation(async (cwd, ref, options) => {
        if (!held && ref === turnsGit.snapshotRef("a", "follow-up", "pre")) {
          held = true;
          snapshotStarted();
          await heldSnapshot;
        }
        return capture(cwd, ref, options);
      });
      try {
        const followUp = run("follow-up");
        await reached;
        finishTask();
        release();
        await followUp;
      } finally { release(); spy.mockRestore(); }
    } else await run("follow-up");
    const terminal = getTurn("a", "follow-up");
    if (!finishesDuring) expect(terminal?.files.map(file => file.path)).toEqual(["follow-up.txt"]);
    if (siblingSettlesAfter) await settleSibling();
    if (when === "with an idle chat after" || when === "with another active chat after") {
      upsertChat({ ...chat("b", "claude"), folder: realpathSync(root) });
      const other = route("b", "claude");
      if (when === "with another active chat after") {
        state.agents.events.onSessionUpdate("claude", { sessionId: other, update: {
          sessionUpdate: "background_tasks_update", tasks: [task("other-chat-task")],
          waiting: true, activity: { state: "idle", startedAt: 1 },
        } });
        writeFileSync(path.join(root, "other-chat.txt"), "separate chat edit\n");
        emit({ sessionUpdate: "tool_call", toolCallId: "generated", title: "Edit", kind: "edit",
          status: "completed", rawInput: { path: "generated.txt" } });
      }
    }
    if (when === "after") {
      writeFileSync(path.join(root, "follow-up.txt"), agentEdit.replace("before manual", "after manual"));
    }
    if (!finishesDuring && !takingCheckpoint) finishTask();
    if (opaqueOverlap && siblingSettlesAfter) {
      await expect.poll(() => getTurn("a", "follow-up")?.postSnapshot).not.toBe(terminal?.postSnapshot);
      expect(getTurn("a", "follow-up")?.files.map(file => file.path)).toEqual(["follow-up.txt"]);
      writeFileSync(path.join(root, "later-generated.txt"), "uncontested background output\n");
      tasks([]);
    }
    await expect.poll(() => getTurn("a", "follow-up")?.files.map(file => file.path).sort())
      .toEqual(opaqueOverlap ? ["follow-up.txt", ...(siblingSettlesAfter ? ["later-generated.txt"] : [])]
        : takingCheckpoint ? ["follow-up.txt"] : ["follow-up.txt", "generated.txt",
        ...(manualAtCompletion ? ["manual-at-completion.txt"] : [])]);
    expect(getTurn("a", "follow-up")).toMatchObject({ endedAt: terminal?.endedAt, status: "completed", stopReason: "end_turn" });
    expect(getTurn("a", "opening")?.files.map(file => file.path)).toEqual(takingCheckpoint ? ["generated.txt"] : []);
    if (when === "during" || metadataOnly) {
      await request("turns.reset", { chatId: "a", turnId: "follow-up", mode: "filesOnly" });
      expect(readFileSync(path.join(root, "manual-at-completion.txt"), "utf8")).toBe("manual edit while the task was live\n");
      expect(existsSync(path.join(root, "generated.txt"))).toBe(false);
    }
    if (when === "after") {
      const observation = getTurn("a", "follow-up");
      const [legacy] = getRawTurnsFrom("a", "follow-up");
      expect(legacy?.post_snapshot).toBe(terminal?.postSnapshot);
      expect(JSON.parse(legacy?.files ?? "[]").map((file: { path: string }) => file.path)).toEqual(["follow-up.txt"]);
      closeZerosDb();
      expect(getTurn("a", "follow-up")).toEqual(observation);
      expect(getTurn("a", "follow-up", { resettableOnly: true })).toMatchObject({
        postSnapshot: terminal?.postSnapshot, files: [{ path: "follow-up.txt" }],
      });
      await request("turns.reset", { chatId: "a", turnId: "follow-up", mode: "filesOnly" });
      expect(readFileSync(path.join(root, "follow-up.txt"), "utf8"))
        .toBe(original.replace("before manual", "after manual"));
      expect(existsSync(path.join(root, "generated.txt"))).toBe(true);
      expect(readFileSync(path.join(root, "manual-at-completion.txt"), "utf8")).toBe("manual edit while the task was live\n");
      const cut = await request("turns.reset", { chatId: "a", turnId: "follow-up", mode: "transcriptOnly" }) as { resetId: string };
      execFileSync("git", ["gc", "--prune=now"], { cwd: root });
      expect(await request("turns.undoReset", { resetId: cut.resetId })).toMatchObject({ transcriptRestored: true });
      expect(getTurn("a", "follow-up")).toEqual(observation);
      const refs = execFileSync("git", ["for-each-ref", "--format=%(objectname)", "refs/zeros/turns"], { cwd: root, encoding: "utf8" });
      expect(refs).toContain(terminal?.postSnapshot);
      expect(refs).toContain(observation?.postSnapshot);
    }
    windowChatMessages("a", 20);
  });
});

describe("reset provider context", () => {
  it.each(["claude", "codex", "cursor"])("retires only the reset conversation and rejects stale identity writes for %s", async (provider) => {
    seed(provider);
    const staleChat = getChat("a")!;
    await request("turns.reset", { chatId: "a", turnId: "discard-user" });
    expect(state.agents.endSession).toHaveBeenCalledExactlyOnceWith(provider, "execution-a");
    expect(state.sessionAgent.has("execution-a")).toBe(false);
    expect(state.sessionAgent.get("execution-b")).toBe(provider);
    expect(getChat("a")).toMatchObject({ sessionId: null, providerBinding: null });
    expect(getChat("b")?.providerBinding?.resumeId).toBe("native-b");
    expect(replies).toContainEqual(expect.objectContaining({ type: "DB_CHANGED", chatIds: ["a"],
      kinds: ["messages", "chats", "conversationContext"] }));
    expect(windowChatMessages("a", 20).map((row) => row.msgId)).toEqual(["keep-user", "keep-answer"]);
    expect(windowChatMessages("b", 20)).toHaveLength(4);
    await request("chats.upsert", { chat: staleChat });
    expect(getChat("a")).toMatchObject({ sessionId: null, providerBinding: null });
    // Provider output already queued when disposal happened has no authority.
    state.agents.events.onSessionUpdate(provider, { sessionId: "execution-a", update: {
      sessionUpdate: "provider_binding_update", providerBinding: staleChat.providerBinding!,
    } });
    state.agents.events.onSessionUpdate(provider, { sessionId: "execution-a", update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late discarded answer" },
    } });
    expect(state.sessionLoadResponses.has("execution-a")).toBe(false);
    expect(getChat("a")?.providerBinding).toBeNull();
    expect(JSON.stringify(windowChatMessages("a", 20))).not.toContain("late discarded");
  });

  it.each(["claude", "codex", "cursor"])("rebuilds only retained history after engine restart for %s", async (provider) => {
    seed(provider);
    await request("turns.reset", { chatId: "a", turnId: "discard-user" });
    closeZerosDb();
    state = new ZerosEngine({ root, port: 29917 }) as unknown as Internals;
    state.router.register(client);
    updateChatProviderIdentity("a", provider, providerBindingForResume(provider, "fresh-native"));
    const execution = route("a", provider, "fresh-execution");
    const prompt = vi.spyOn(state.agents, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    await state.handleMessage({ type: "AGENT_PROMPT", id: "continue", timestamp: 5, source: "browser", agentId: provider,
      sessionId: execution, userMessageId: "new-user", prompt: [{ type: "text", text: "Continue with retained work" }] }, client);
    expect(prompt).toHaveBeenCalledTimes(1);
    const sent = JSON.stringify(prompt.mock.calls[0][2]);
    expect(sent).toContain("a keep prompt");
    expect(sent).toContain("a keep answer");
    expect(sent).not.toContain("discard");
    expect(sent).not.toContain("b keep");
    expect(JSON.stringify(windowChatMessages("a", 20))).not.toContain("previous_conversation");
    await state.handleMessage({ type: "AGENT_PROMPT", id: "next", timestamp: 6, source: "browser", agentId: provider,
      sessionId: execution, userMessageId: "next-user", prompt: [{ type: "text", text: "Next task" }] }, client);
    expect(JSON.stringify(prompt.mock.calls[1][2])).not.toContain("previous_conversation");
  });

  it("accepts the replacement in the same commit as the cut and keeps it on restart", async () => {
    seed("claude");
    const { resetId } = await request("turns.reset", { chatId: "a", turnId: "discard-user", edit: true, mode: "transcriptOnly",
      lastMsgId: "discard-answer", replacement: { id: "accepted", text: "new direction" } });
    closeZerosDb();
    expect(windowChatMessages("a", 20).map(row => row.msgId)).toEqual(["keep-user", "keep-answer", "accepted"]);
    expect(await request("turns.undoReset", { resetId })).toMatchObject({ transcriptRestored: true });
    expect(windowChatMessages("a", 20).at(-1)?.msgId).toBe("discard-answer");
  });

  it("refuses an edit from a stale window before stopping the new session", async () => {
    seed("claude");
    await state.handleMessage({ type: "WORKSPACE_REQUEST", source: "browser", id: "edit", timestamp: 1, op: "turns.reset",
      params: { chatId: "a", turnId: "keep-user", edit: true, mode: "transcriptOnly", lastMsgId: "keep-answer",
        replacement: { id: "stale", text: "new" } } }, client);
    expect(windowChatMessages("a", 20)).toHaveLength(4);
    expect(state.agents.endSession).not.toHaveBeenCalled();
  });

  it("keeps Undo after an accepted edit failed to start and identifies only its queued replacement", async () => {
    seed("claude");
    const { resetId } = await request("turns.reset", { chatId: "a", turnId: "discard-user", edit: true, mode: "transcriptOnly",
      lastMsgId: "discard-answer", replacement: { id: "accepted", text: "new direction" } });
    upsertChatMessagesBulk("a", [{ msgId: "failure", kind: "error_notice", createdAt: 9,
      payload: JSON.stringify({ kind: "error_notice", turnFailure: { turnId: "accepted" } }) }]);
    expect(await request("turns.undoReset", { resetId })).toMatchObject({ transcriptRestored: true });
    expect(windowChatMessages("a", 20).at(-1)?.msgId).toBe("discard-answer");
    expect(replies).toContainEqual(expect.objectContaining({ type: "DB_CHANGED", undoneEditId: "accepted" }));
  });

  it("undoes an edit before the queued prompt reaches the engine", async () => {
    seed("claude");
    const { resetId } = await request("turns.reset", { chatId: "a", turnId: "discard-user", edit: true, mode: "transcriptOnly" });
    expect(await request("turns.undoReset", { resetId })).toMatchObject({ transcriptRestored: true });
    expect(windowChatMessages("a", 20).map(row => row.msgId)).toEqual(["keep-user", "keep-answer", "discard-user", "discard-answer"]);
  });

  it.each(["claude", "codex"])("undoes just the pending edit and replays the restored transcript for %s", async provider => {
    seed(provider);
    const { resetId, replacementId } = await request("turns.reset", { chatId: "a", turnId: "discard-user", edit: true, mode: "transcriptOnly" }) as { resetId: string; replacementId: string };
    expect(replacementId).toBeTruthy();
    const resetNotice = replies.findIndex(message => message.type === "DB_CHANGED" && message.kinds.includes("conversationContext"));
    expect(resetNotice).toBeGreaterThanOrEqual(0);
    expect(resetNotice).toBeLessThan(replies.findIndex(message => message.type === "WORKSPACE_RESPONSE"));
    expect(getChat("a")?.providerBinding).toBeNull();
    const sessionId = route("a", provider, "replacing");
    const prompt = vi.spyOn(state.agents, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    const send = (id: string, execution: string) => state.handleMessage({ type: "AGENT_PROMPT", id, timestamp: 5, source: "browser", agentId: provider,
      sessionId: execution, userMessageId: id, prompt: [{ type: "text", text: id }] }, client);
    await send(replacementId, sessionId);
    expect(JSON.stringify(prompt.mock.calls[0][2])).not.toContain("discard");
    expect(await request("turns.undoReset", { resetId })).toMatchObject({ transcriptRestored: true });
    expect(windowChatMessages("a", 20).map(row => row.msgId)).toEqual(["keep-user", "keep-answer", "discard-user", "discard-answer"]);
    expect(getTurn("a", replacementId)).toBeNull();
    await send("next", route("a", provider, "restored"));
    expect(JSON.stringify(prompt.mock.calls[1][2])).toContain("a discard answer");
    expect(JSON.stringify(prompt.mock.calls[1][2])).not.toContain(replacementId);
  });

  it("edits an old prompt without a turn, forgetting its answer and later turns without saving undo", async () => {
    seed("claude");
    expect(await request("turns.reset", { chatId: "a", turnId: "keep-user", edit: true, mode: "transcriptOnly" }))
      .toMatchObject({ truncated: 4, resetId: "" });
    expect(windowChatMessages("a", 20)).toEqual([]);
    expect(getTurn("a", "discard-user")).toBeNull();
    expect(getConversationContext("a")?.replayPending).toBe(true);
  });

  it.each(["answer", "other"])("refuses an edit undo after %s without retiring the new session", async kind => {
    seed("codex");
    const { resetId, replacementId } = await request("turns.reset", { chatId: "a", turnId: "discard-user", edit: true }) as { resetId: string; replacementId: string };
    expect(replacementId).toBeTruthy();
    route("a", "codex", "fresh");
    upsertChatMessagesBulk("a", (kind === "answer" ? [replacementId, "answer"] : ["other"]).map(msgId => ({
      msgId, kind: "text", createdAt: 8, payload: JSON.stringify({ id: msgId, kind: "text", role: msgId === "answer" ? "agent" : "user", text: msgId }),
    })));
    expect(await request("turns.undoReset", { resetId })).toMatchObject({ transcriptRestored: false, restored: [] });
    expect(state.agents.endSession).toHaveBeenCalledTimes(1);
    expect(windowChatMessages("a", 20).at(-1)?.msgId).toBe(kind);
  });

  it("undo invalidates a replacement execution when it restores the old history", async () => {
    seed("codex");
    const { resetId } = await request("turns.reset", { chatId: "a", turnId: "discard-user" });
    updateChatProviderIdentity("a", "codex", providerBindingForResume("codex", "fresh-native"));
    route("a", "codex", "replacement");
    const result = await request("turns.undoReset", { resetId });
    expect(result.transcriptRestored).toBe(true);
    expect(state.agents.endSession).toHaveBeenCalledWith("codex", "replacement");
    expect(getChat("a")?.providerBinding).toBeNull();
    expect(windowChatMessages("a", 20)).toHaveLength(4);
    expect(getTurn("a", "discard-user")).not.toBeNull();
  });

  it("keeps the provider session when resetting files only", async () => {
    seed("claude");
    await request("turns.reset", { chatId: "a", turnId: "discard-user", mode: "filesOnly" });
    expect(state.agents.endSession).not.toHaveBeenCalled();
    expect(getChat("a")?.providerBinding?.resumeId).toBe("native-a");
    expect(getConversationContext("a")?.generation).toBe(0);
  });

  it("keeps a continued conversation's context when Undo can only restore files", async () => {
    seed("codex");
    const { resetId } = await request("turns.reset", { chatId: "a", turnId: "discard-user" });
    updateChatProviderIdentity("a", "codex", providerBindingForResume("codex", "replacement"));
    route("a", "codex", "replacement");
    vi.spyOn(state.agents, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    await state.handleMessage({ type: "AGENT_PROMPT", id: "continued", timestamp: 5, source: "browser", agentId: "codex",
      sessionId: "replacement", userMessageId: "continued-user", prompt: [{ type: "text", text: "Continue" }] }, client);
    const context = getConversationContext("a");
    const result = await request("turns.undoReset", { resetId });
    expect(result.transcriptRestored).toBe(false);
    expect(state.agents.endSession).toHaveBeenCalledTimes(1);
    expect(getChat("a")?.providerBinding?.resumeId).toBe("replacement");
    expect(getConversationContext("a")).toEqual(context);
    expect(windowChatMessages("a", 20).map(row => row.msgId)).toContain("continued-user");
    expect(windowChatMessages("a", 20).map(row => row.msgId)).not.toContain("discard-user");
  });

  it.each(["cancelled", "failed"])("retries retained context after a %s first prompt", async (outcome) => {
    seed("cursor");
    await request("turns.reset", { chatId: "a", turnId: "discard-user" });
    updateChatProviderIdentity("a", "cursor", providerBindingForResume("cursor", "replacement"));
    route("a", "cursor", "replacement");
    const prompt = vi.spyOn(state.agents, "prompt");
    if (outcome === "failed") prompt.mockRejectedValueOnce(new Error("provider temporarily unavailable"));
    else prompt.mockResolvedValueOnce({ stopReason: "cancelled" });
    prompt.mockResolvedValue({ stopReason: "end_turn" });
    const send = (id: string) => state.handleMessage({ type: "AGENT_PROMPT", id, timestamp: 5, source: "browser", agentId: "cursor",
      sessionId: "replacement", userMessageId: id, prompt: [{ type: "text", text: "Continue" }] }, client);
    await send("attempt");
    expect(getConversationContext("a")?.replayPending).toBe(true);
    await send("retry");
    expect(JSON.stringify(prompt.mock.calls[1][2])).toContain("a keep answer");
    expect(JSON.stringify(prompt.mock.calls[1][2])).not.toContain("a discard");
    expect(getConversationContext("a")?.replayPending).toBe(false);
  });

  it("acknowledges replay when Claude publishes its first native id during the prompt", async () => {
    seed("claude");
    await request("turns.reset", { chatId: "a", turnId: "discard-user" });
    route("a", "claude", "replacement");
    state.sessionLoadResponses.set("replacement", { resumedFresh: true });
    const prompt = vi.spyOn(state.agents, "prompt").mockImplementation(async () => {
      state.agents.events.onSessionUpdate("claude", { sessionId: "replacement", update: {
        sessionUpdate: "provider_binding_update", providerBinding: providerBindingForResume("claude", "new-native"),
      } });
      return { stopReason: "end_turn" };
    });
    for (const id of ["first", "second"]) await state.handleMessage({ type: "AGENT_PROMPT", id, timestamp: 5, source: "browser", agentId: "claude",
      sessionId: "replacement", userMessageId: id, prompt: [{ type: "text", text: "Continue" }] }, client);
    expect(JSON.stringify(prompt.mock.calls[0][2])).toContain("previous_conversation");
    expect(JSON.stringify(prompt.mock.calls[1][2])).not.toContain("previous_conversation");
    expect(getConversationContext("a")?.replayPending).toBe(false);
  });

  it("cancels a prompt still preparing its snapshot before capturing the reset", async () => {
    seed("codex");
    let entered!: () => void;
    const preparing = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const snapshot = new Promise<void>(resolve => { release = resolve; });
    const begin = state.beginTurn.bind(state);
    vi.spyOn(state, "beginTurn").mockImplementation(async (...args) => {
      entered();
      await snapshot;
      return begin(...args);
    });
    vi.mocked(state.agents.cancel).mockImplementation(async () => { release(); });
    const provider = vi.spyOn(state.agents, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    const turn = state.handleMessage({ type: "AGENT_PROMPT", id: "preparing", timestamp: 5, source: "browser", agentId: "codex",
      sessionId: "execution-a", userMessageId: "preparing-user", prompt: [{ type: "text", text: "Must not be dispatched" }] }, client);
    await preparing;
    await request("turns.reset", { chatId: "a", turnId: "discard-user" });
    await turn;
    expect(state.agents.cancel).toHaveBeenCalledExactlyOnceWith("codex", "execution-a");
    expect(provider).not.toHaveBeenCalled();
    expect(windowChatMessages("a", 20).map(row => row.msgId)).toEqual(["keep-user", "keep-answer"]);
    expect(getTurn("a", "preparing-user")).toBeNull();
    expect(state.sessionAgent.has("execution-b")).toBe(true);
  });

  it("disposes a provider load that finishes after reset instead of reattaching discarded history", async () => {
    seed("claude");
    state.sessionAgent.delete("execution-a");
    state.sessionChat.delete("execution-a");
    state.conversationExecution.delete("a");
    let entered!: () => void;
    const loading = new Promise<void>(resolve => { entered = resolve; });
    let resolveLoad!: (response: unknown) => void;
    vi.spyOn(state.agents, "loadSession").mockImplementation(async () => {
      entered();
      return new Promise(resolve => { resolveLoad = resolve; });
    });
    const load = state.handleMessage({ type: "AGENT_LOAD_SESSION", id: "loading", timestamp: 5, source: "browser", agentId: "claude",
      chatId: "a", cwd: root }, client);
    await loading;
    await request("turns.reset", { chatId: "a", turnId: "discard-user" });
    resolveLoad({ executionId: "late-execution", providerBinding: providerBindingForResume("claude", "native-a") });
    await load;
    expect(state.agents.endSession).toHaveBeenCalledWith("claude", "late-execution");
    expect(getChat("a")?.providerBinding).toBeNull();
    expect(state.sessionAgent.has("late-execution")).toBe(false);
    expect(state.conversationExecution.has("a")).toBe(false);
    expect(state.sessionAgent.has("execution-b")).toBe(true);
  });

  it("rejects an invalid reset before retiring any provider execution", async () => {
    seed("codex");
    await state.handleMessage({ type: "WORKSPACE_REQUEST", id: "invalid", timestamp: 1, source: "browser",
      op: "turns.reset", params: { chatId: "a", turnId: "missing" } }, client);
    expect(replies).toContainEqual(expect.objectContaining({ type: "WORKSPACE_ERROR", code: "VALIDATION_FAILED" }));
    expect(state.agents.endSession).not.toHaveBeenCalled();
    expect(state.agents.cancel).not.toHaveBeenCalled();
    expect(getChat("a")?.providerBinding?.resumeId).toBe("native-a");
  });

  it("replaces an older renderer's stale replay without losing the user's prompt or attachments", async () => {
    seed("codex");
    const staleReplay = synthesizeReplayPrompt(windowChatMessages("a", 20).map(row => JSON.parse(row.payload) as AgentMessage));
    await request("turns.reset", { chatId: "a", turnId: "discard-user" });
    route("a", "codex", "replacement");
    const prompt = vi.spyOn(state.agents, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    const attachment = { type: "image" as const, mimeType: "image/png", data: "fixture" };
    await state.handleMessage({ type: "AGENT_PROMPT", id: "legacy", timestamp: 5, source: "browser", agentId: "codex",
      sessionId: "replacement", userMessageId: "legacy-user", bubble: { displayText: "Continue" }, prompt: [
        { type: "text", text: staleReplay.text }, { type: "text", text: "Continue" }, attachment,
      ] }, client);
    const sent = prompt.mock.calls[0][2] as unknown[];
    expect(JSON.stringify(sent)).toContain("a keep answer");
    expect(JSON.stringify(sent)).not.toContain("discard");
    expect(sent.slice(1)).toEqual([{ type: "text", text: "Continue" }, attachment]);
    expect(JSON.stringify(windowChatMessages("a", 20))).not.toContain("previous_conversation");
  });

  it.each(["claude", "codex", "cursor"])("preserves legacy replay when a resumed %s execution has no chat id", async (provider) => {
    const execution = "legacy-execution";
    vi.spyOn(state.agents, "loadSession").mockResolvedValue({
      executionId: execution,
      providerBinding: providerBindingForResume(provider, "replacement-native"),
      resumedFresh: true,
    });
    await state.handleMessage({ type: "AGENT_LOAD_SESSION", id: "legacy-load", timestamp: 1, source: "browser",
      agentId: provider, sessionId: "legacy-native", cwd: root }, client);
    expect(replies).toContainEqual(expect.objectContaining({ type: "AGENT_SESSION_LOADED", executionId: execution }));
    expect(state.sessionChat.has(execution)).toBe(false);

    const replay = synthesizeReplayPrompt([
      { id: "previous-user", kind: "text", role: "user", text: "Keep the requested behavior", createdAt: 1 },
      { id: "previous-answer", kind: "text", role: "agent", text: "The retained implementation is ready", createdAt: 2 },
    ]);
    const prompt = [
      { type: "text" as const, text: replay.text },
      { type: "text" as const, text: "Continue" },
      { type: "image" as const, mimeType: "image/png", data: "fixture" },
    ];
    const send = vi.spyOn(state.agents, "prompt").mockResolvedValue({ stopReason: "end_turn" });
    await state.handleMessage({ type: "AGENT_PROMPT", id: "legacy-prompt", timestamp: 3, source: "browser",
      agentId: provider, sessionId: execution, userMessageId: "new-user", bubble: { displayText: "Continue" }, prompt }, client);
    expect(send).toHaveBeenCalledExactlyOnceWith(provider, execution, prompt, "new-user");
    expect(state.sessionLoadResponses.get(execution)?.resumedFresh).toBe(false);
  });

  it("keeps an undone interrupted turn cancelled when the retired provider finally returns", async () => {
    seed("codex");
    let entered!: () => void;
    const responding = new Promise<void>(resolve => { entered = resolve; });
    let finish!: (response: unknown) => void;
    vi.spyOn(state.agents, "prompt").mockImplementation(async () => {
      entered();
      return new Promise(resolve => { finish = resolve; });
    });
    const turn = state.handleMessage({ type: "AGENT_PROMPT", id: "interrupted", timestamp: 5, source: "browser", agentId: "codex",
      sessionId: "execution-a", userMessageId: "interrupted-user", prompt: [{ type: "text", text: "Interrupted work" }] }, client);
    await responding;
    vi.useFakeTimers();
    const reset = request("turns.reset", { chatId: "a", turnId: "discard-user" });
    await vi.waitFor(() => expect(state.agents.cancel).toHaveBeenCalled());
    // The provider deliberately ignores cancellation. Advance its bounded
    // settlement deadline while holding the response until after Undo.
    await vi.advanceTimersByTimeAsync(3100);
    const { resetId } = await reset;
    await request("turns.undoReset", { resetId });
    expect(getTurn("a", "interrupted-user")?.status).toBe("cancelled");
    const restored = windowChatMessages("a", 20);
    finish({ stopReason: "end_turn" });
    await turn;
    expect(getTurn("a", "interrupted-user")?.status).toBe("cancelled");
    expect(windowChatMessages("a", 20)).toEqual(restored);
    expect(getConversationContext("a")).toEqual({ generation: 2, replayPending: true });
  });
});

describe("what a chat had handed on when its turn is taken back", () => {
  const told = () => {
    const onTakenBack = vi.fn();
    (state as unknown as { localOrchestration: object }).localOrchestration = { service: { onTakenBack } };
    return onTakenBack;
  };

  it("is let go of from the start of that turn or message, and only once it's gone", async () => {
    seed("claude"); const onTakenBack = told();
    await request("turns.reset", { chatId: "a", turnId: "discard-user", mode: "filesOnly" });
    expect(onTakenBack).not.toHaveBeenCalled();
    const { resetId } = await request("turns.reset", { chatId: "a", turnId: "discard-user", mode: "transcriptOnly" });
    expect(onTakenBack.mock.calls).toEqual([["a", 3]]);
    // Undo brings the chat back, not the waiting.
    await request("turns.undoReset", { resetId });
    expect(onTakenBack).toHaveBeenCalledTimes(1);
    await request("messages.truncateFrom", { chatId: "a", fromMsgId: "discard-user" });
    await request("messages.truncateFrom", { chatId: "b", fromMsgId: "keep-answer" });
    await request("messages.clear", { chatId: "b" });
    expect(onTakenBack.mock.calls.slice(1)).toEqual([["a", 3], ["b", 2], ["b", 0]]);
  });

  it("stays as it is when nothing was taken back", async () => {
    seed("claude"); const onTakenBack = told();
    await state.handleMessage({ type: "WORKSPACE_REQUEST", source: "browser", id: "gone", timestamp: 1, op: "turns.reset", params: { chatId: "a", turnId: "keep-user" } }, client);
    expect(replies.at(-1)?.type).toBe("WORKSPACE_ERROR");
    await request("messages.window", { chatId: "a", limit: 5 });
    expect(onTakenBack).not.toHaveBeenCalled();
  });
});
