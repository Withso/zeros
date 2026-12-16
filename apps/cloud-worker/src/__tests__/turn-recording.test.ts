import { readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { Agents } from "../agents";
import { recordUser, SessionStore } from "../sessions/session-store";
import { ChatService } from "../workspace/chat-service";
import { TurnService } from "../workspace/turns";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { FakeDriver, browserFrame, config } from "./worker-fixtures";

async function setup(agentId: "claude" | "codex" | "cursor") {
  const fixture = await repositoryFixture();
  const store = await SessionStore.open(fixture.state, fixture.scope.key);
  const driver = new FakeDriver();
  const otherDriver = new FakeDriver();
  let firstDriver = true;
  const frames: BridgeMessage[] = [];
  const client = { id: "fixture", send: async (frame: BridgeMessage) => { frames.push(frame); } };
  const agents = new Agents(store, fixture.scope, { [agentId]: () => {
    if (!firstDriver) return otherDriver;
    firstDriver = false;
    return driver;
  } }, {
    ...config, workspace: fixture.scope.workspace,
    agents: { ...config.agents, claude: { apiKey: "fixture-key" }, cursor: { apiKey: "fixture-key" } },
  }, client.send, () => {});
  await agents.handle(client, browserFrame("AGENT_NEW_SESSION", { agentId, chatId: "chat", cwd: fixture.root, workspaceId: fixture.scope.workspace.id }) as BridgeMessage);
  const created = frames.find(frame => frame.type === "AGENT_SESSION_CREATED") as Extract<BridgeMessage, { type: "AGENT_SESSION_CREATED" }>;
  expect(created).toBeDefined();
  const sessionId = created.session.sessionId;
  const prompt = browserFrame("AGENT_PROMPT", { agentId, sessionId, userMessageId: "opening", prompt: [{ type: "text", text: "Change files" }] });
  const send = () => agents.handle(client, prompt as BridgeMessage);
  const completed = () => frames.some(frame => frame.type === "AGENT_PROMPT_COMPLETE" && frame.requestId === prompt.id);
  const close = async () => { await agents.closeChat("chat", true); await agents.closeChat("other-chat", true); await store.flush(); };
  return { ...fixture, store, driver, otherDriver, agents, client, frames, sessionId, send, completed, close };
}

it.each(["claude", "codex", "cursor"] as const)("records %s before native dispatch and publishes the summary before completion", async agentId => {
  const { root, scope, store, driver, send, completed, frames, close } = await setup(agentId);
  try {
    await send(); await expect.poll(() => driver.prompts.length).toBe(1);
    expect(store.turnRecord("chat", "opening")?.preSnapshot).toMatch(/^[a-f0-9]{40,64}$/);
    await writeFile(join(root, "readme.txt"), "native edit\n");
    driver.emit({ sessionUpdate: "tool_call", toolCallId: "edit", title: "Edit", kind: "edit", status: "completed", rawInput: { path: "readme.txt" } });
    driver.complete(); await expect.poll(completed).toBe(true);
    expect(store.turnRecord("chat", "opening")?.files).toMatchObject([{ path: "readme.txt", additions: 1, deletions: 1 }]);
    const summary = frames.findIndex(frame => frame.type === "AGENT_SESSION_UPDATE" && frame.notification.update.sessionUpdate === "user_message_recorded" && !!frame.notification.update.message.turnSummary?.files.length);
    expect(summary).toBeGreaterThan(-1);
    expect(summary).toBeLessThan(frames.findIndex(frame => frame.type === "AGENT_PROMPT_COMPLETE"));
    expect(frames.slice(summary + 1)).toContainEqual(expect.objectContaining({
      type: "DB_CHANGED", kinds: ["workspaces"], workspaceIds: [scope.workspace.id],
    }));
  } finally { await close(); }
});

it.each(["claude", "codex", "cursor"] as const)("mirrors %s's turn usage on the opening prompt row", async agentId => {
  const { store, driver, send, completed, frames, close } = await setup(agentId);
  const usage = { accountingVersion: 1 as const, costKind: "reported" as const, inputTokens: 1200, outputTokens: 80, cacheReadTokens: 900, totalCostUsd: 0.0123,
    perModel: [{ model: "fixture-model", inputTokens: 1200, outputTokens: 80, costUsd: 0.0123 }] };
  const opening = () => store.history("chat").map(row => JSON.parse(row.payload)).find(message => message.id === "opening");
  try {
    await send(); await expect.poll(() => driver.prompts.length).toBe(1);
    driver.complete({ stopReason: "end_turn", usage }); await expect.poll(completed).toBe(true);
    await expect.poll(() => opening()?.turnSummary?.usage).toEqual(usage);
    expect(store.turnRecord("chat", "opening")?.usage).toEqual(usage);
    const recorded = frames.filter(frame => frame.type === "AGENT_SESSION_UPDATE" && frame.notification.update.sessionUpdate === "user_message_recorded");
    expect(recorded.at(-1)).toMatchObject({ notification: { update: { message: { turnSummary: { usage } } } } });
  } finally { await close(); }
});

it("records the model it ran, the chat's effort and Claude's API time on the turn and its mirrored summary", async () => {
  const { store, driver, send, completed, close } = await setup("claude");
  const opening = () => store.history("chat").map(row => JSON.parse(row.payload)).find(message => message.id === "opening");
  try {
    await send(); await expect.poll(() => driver.prompts.length).toBe(1);
    driver.complete({ stopReason: "end_turn", effectiveModel: "claude-opus-5-5", apiDurationMs: 4200 });
    await expect.poll(completed).toBe(true);
    await expect.poll(() => store.turnRecord("chat", "opening")?.run).toEqual({ model: "claude-opus-5-5", apiDurationMs: 4200 });
    await expect.poll(() => opening()?.turnSummary?.run).toEqual({ model: "claude-opus-5-5", apiDurationMs: 4200 });
  } finally { await close(); }
});

it("mirrors no usage for a turn whose driver reported none", async () => {
  const { store, driver, send, completed, close } = await setup("codex");
  try {
    await send(); await expect.poll(() => driver.prompts.length).toBe(1);
    driver.complete(); await expect.poll(completed).toBe(true);
    await expect.poll(() => store.turnRecord("chat", "opening")?.status).toBe("completed");
    const row = store.history("chat").map(entry => JSON.parse(entry.payload)).find(message => message.id === "opening");
    expect(row.turnSummary).toBeDefined();
    expect(row.turnSummary.usage ?? null).toBeNull();
  } finally { await close(); }
});

it("captures background edits that settle while the first post-snapshot is being finalized", async () => {
  const { root, store, driver, agents, send, completed, close } = await setup("claude");
  const snapshots = agents.turns as unknown as { snapshot(chatId: string, turnId: string, phase: "pre" | "post"): Promise<string | null> };
  const capture = snapshots.snapshot.bind(snapshots);
  let release!: () => void, captured!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { captured = resolve; });
  let firstPost = true;
  vi.spyOn(snapshots, "snapshot").mockImplementation(async (...args) => {
    const tree = await capture(...args);
    if (args[2] === "post" && firstPost) { firstPost = false; captured(); await held; }
    return tree;
  });
  const finish = vi.spyOn(agents.turns, "finish");
  try {
    await send(); await expect.poll(() => driver.prompts.length).toBe(1);
    driver.emit({ sessionUpdate: "background_tasks_update", tasks: [], waiting: false, activity: { state: "running", startedAt: 1 } });
    driver.complete(); await ready;
    await writeFile(join(root, "background.txt"), "late background edit\n");
    driver.emit({ sessionUpdate: "tool_call", toolCallId: "late-edit", title: "Edit", kind: "edit", status: "completed", rawInput: { path: "background.txt" } });
    driver.emit({ sessionUpdate: "background_tasks_update", tasks: [], waiting: false, activity: null });
    // The background completion must request its own serialized refresh while
    // the first capture remains held; it cannot be skipped because active exists.
    await expect.poll(() => finish.mock.calls.length).toBe(2);
    release();
    await expect.poll(completed).toBe(true);
    await expect.poll(() => store.turnRecord("chat", "opening")?.files.map(file => file.path)).toEqual(["background.txt"]);
    expect(store.turnRecord("chat", "opening")?.status).toBe("completed");
  } finally { release(); await close(); }
});

it("refreshes the same turn after background edits without attributing the next turn", async () => {
  const { root, store, driver, send, completed, close } = await setup("claude");
  try {
    await send(); await expect.poll(() => driver.prompts.length).toBe(1);
    driver.emit({ sessionUpdate: "background_tasks_update", tasks: [], waiting: false, activity: { state: "running", startedAt: 1 } });
    driver.complete(); await expect.poll(completed).toBe(true);
    await writeFile(join(root, "background.txt"), "background edit\n");
    driver.emit({ sessionUpdate: "tool_call", toolCallId: "child-edit", title: "Edit", parentToolId: "child", kind: "edit", status: "completed", rawInput: { path: "background.txt" } });
    driver.emit({ sessionUpdate: "background_tasks_update", tasks: [], waiting: false, activity: null });
    await expect.poll(() => store.turnRecord("chat", "opening")?.files.map(file => file.path)).toEqual(["background.txt"]);
    const recorded = store.turnRecord("chat", "opening")!;
    await writeFile(join(root, "background.txt"), "later unrelated edit\n");
    driver.emit({ sessionUpdate: "background_tasks_update", tasks: [], waiting: false, activity: null });
    // An event after the duplicate proves the event queue drained.
    driver.emit({ sessionUpdate: "agent_message_chunk", messageId: "after-idle", content: { type: "text", text: "Done" } });
    await expect.poll(() => store.history("chat").some(row => JSON.parse(row.payload).messageId === "after-idle")).toBe(true);
    expect(store.turnRecord("chat", "opening")).toEqual(recorded);
  } finally { await close(); }
});

it.each(["before", "during checkpoint capture for", "alongside another writer during checkpoint capture for", "during", "with a metadata-only command during", "after", "alongside another chat's edit", "after another chat has finished editing alongside", "after another chat has settled during", "with opaque output and a sibling settled during", "with opaque output and a sibling settled after"] as const)("records dev-server edits that arrive %s the follow-up turn", async timing => {
  const { root, scope, state, git, store, driver, otherDriver, agents, client, sessionId, frames, send, completed, close } = await setup("claude");
  const concurrentCheckpoint = timing === "alongside another writer during checkpoint capture for";
  const takingCheckpoint = concurrentCheckpoint || timing === "during checkpoint capture for";
  const belongsToOpening = timing === "before" || takingCheckpoint;
  const opaqueOverlap = timing.startsWith("with opaque output");
  const siblingSettlesDuringFollowUp = timing === "after another chat has settled during" || timing === "with opaque output and a sibling settled during";
  const siblingSettlesAfterFollowUp = timing === "after another chat has finished editing alongside" || timing === "with opaque output and a sibling settled after";
  const metadataOnly = timing === "with a metadata-only command during";
  const finishesDuring = timing === "during" || siblingSettlesDuringFollowUp || metadataOnly;
  const afterFollowUp = !belongsToOpening && !finishesDuring;
  const original = "before agent\nkeep one\nkeep two\nbefore manual\n";
  const agentEdit = original.replace("before agent", "after agent");
  const paths = (turnId: string) => store.turnRecord("chat", turnId)?.files.map(file => file.path);
  const startOtherWriter = async () => {
    await agents.handle(client, browserFrame("AGENT_NEW_SESSION", {
      agentId: "claude", chatId: "other-chat", cwd: root, workspaceId: scope.workspace.id,
    }) as BridgeMessage);
    const created = frames.filter(frame => frame.type === "AGENT_SESSION_CREATED").at(-1)!;
    await agents.handle(client, browserFrame("AGENT_PROMPT", {
      agentId: "claude", sessionId: created.session.sessionId, userMessageId: "other",
      prompt: [{ type: "text", text: "Edit a separate file" }],
    }) as BridgeMessage);
    await expect.poll(() => otherDriver.prompts.length).toBe(1);
    await writeFile(join(root, "other.txt"), "separate chat edit\n");
    if (siblingSettlesDuringFollowUp || siblingSettlesAfterFollowUp) {
      await writeFile(join(root, "other-unrecorded.txt"), "unattributed sibling edit\n");
    }
    otherDriver.emit({ sessionUpdate: "tool_call", toolCallId: "other-edit", title: "Edit", kind: "edit",
      status: "completed", rawInput: { path: "other.txt" } });
  };
  const finishBackground = async () => {
    await writeFile(join(root, "generated.txt"), "server output after the reply\n");
    if (timing === "after") await writeFile(join(root, "manual-at-completion.txt"), "manual edit while the task was live\n");
    if (metadataOnly) {
      const manual = join(root, "readme.txt");
      await writeFile(manual, "manual change to tracked file\n");
      await utimes(manual, 1, 1);
    }
    driver.emit({ sessionUpdate: "background_tasks_update",
      tasks: timing === "before" ? [] : [{ taskId: "other-server", taskType: "local_bash", name: "Still running", startedAt: 1, updatedAt: 1 }],
      waiting: timing !== "before", activity: timing === "before" ? null : { state: "idle", startedAt: 1 } });
    driver.emit({ sessionUpdate: "agent_message_chunk", messageId: "after-server", content: { type: "text", text: "Done" } });
    await expect.poll(() => store.history("chat").some(row => JSON.parse(row.payload).messageId === "after-server")).toBe(true);
  };
  try {
    if (timing === "after") await writeFile(join(root, "follow-up.txt"), original);
    await send(); await expect.poll(() => driver.prompts.length).toBe(1);
    driver.emit({ sessionUpdate: "background_tasks_update", tasks: [
      { taskId: "server", taskType: "local_bash", name: "Dev server",
        command: metadataOnly ? "touch -m readme.txt; printf output > generated.txt"
          : (siblingSettlesDuringFollowUp || siblingSettlesAfterFollowUp) && !opaqueOverlap ? "printf output > generated.txt" : "npm run dev",
        startedAt: 1, updatedAt: 1 },
      ...(timing === "before" ? [] : [{ taskId: "other-server", taskType: "local_bash" as const, name: "Still running", startedAt: 1, updatedAt: 1 }]),
    ], waiting: true, activity: { state: "idle", startedAt: 1 } });
    driver.complete(); await expect.poll(completed).toBe(true);
    expect(paths("opening")).toEqual([]);
    const opening = store.turnRecord("chat", "opening");
    if (timing === "before") await finishBackground();
    if (concurrentCheckpoint) await startOtherWriter();
    if (!takingCheckpoint) await writeFile(join(root, "manual.txt"), "manual edit before the follow-up checkpoint\n");

    const next = browserFrame("AGENT_PROMPT", { agentId: "claude", sessionId, userMessageId: "next",
      prompt: [{ type: "text", text: "Change a different file" }] });
    let ready!: () => void;
    const capturing = new Promise<void>(resolve => { ready = resolve; });
    let release!: () => void;
    const heldSnapshot = new Promise<void>(resolve => { release = resolve; });
    const snapshots = agents.turns as unknown as { snapshot(chatId: string, turnId: string, phase: "pre" | "post"): Promise<string | null> };
    const capture = snapshots.snapshot.bind(snapshots);
    let held = false;
    const spy = vi.spyOn(snapshots, "snapshot").mockImplementation(async (chatId, turnId, phase) => {
      if (takingCheckpoint && !held && turnId === "next" && phase === "pre") {
        held = true;
        ready();
        await heldSnapshot;
      }
      return capture(chatId, turnId, phase);
    });
    await agents.handle(client, next as BridgeMessage);
    if (takingCheckpoint) {
      try {
        await capturing;
        await writeFile(join(root, "generated.txt"), "server output during the pre-snapshot\n");
        if (concurrentCheckpoint) driver.emit({ sessionUpdate: "tool_call", toolCallId: "background-edit", title: "Edit",
          kind: "edit", status: "completed", rawInput: { path: "generated.txt" } });
        driver.emit({ sessionUpdate: "background_tasks_update",
          tasks: [{ taskId: "other-server", name: "Still running", startedAt: 1, updatedAt: 1 }],
          waiting: true, activity: { state: "idle", startedAt: 1 } });
      } finally { release(); }
    }
    await expect.poll(() => driver.prompts.length).toBe(2);
    spy.mockRestore();
    await writeFile(join(root, "follow-up.txt"), timing === "after" ? agentEdit : "follow-up edit\n");
    if (afterFollowUp) await writeFile(join(root, "manual-late.txt"), "manual edit before the terminal checkpoint\n");
    driver.emit({ sessionUpdate: "tool_call", toolCallId: "follow-up-edit", title: "Edit", kind: "edit",
      status: "completed", rawInput: { path: "follow-up.txt" } });
    if (siblingSettlesDuringFollowUp) {
      await startOtherWriter();
      otherDriver.complete();
      await expect.poll(() => store.turnRecord("other-chat", "other")?.endedAt).toEqual(expect.any(Number));
    }
    if (finishesDuring) await finishBackground();
    driver.complete();
    await expect.poll(() => frames.some(frame => frame.type === "AGENT_PROMPT_COMPLETE" && frame.requestId === next.id)).toBe(true);
    const recordedNext = store.turnRecord("chat", "next");
    if (siblingSettlesAfterFollowUp) {
      await startOtherWriter();
      otherDriver.complete();
      await expect.poll(() => store.turnRecord("other-chat", "other")?.files.map(file => file.path)).toEqual(["other.txt"]);
    }
    if (timing === "alongside another chat's edit") {
      await startOtherWriter();
      driver.emit({ sessionUpdate: "tool_call", toolCallId: "background-edit", title: "Edit", kind: "edit",
        status: "completed", rawInput: { path: "generated.txt" } });
    }
    if (timing === "after") {
      await writeFile(join(root, "follow-up.txt"), agentEdit.replace("before manual", "after manual"));
    }
    if (afterFollowUp) await finishBackground();
    if (opaqueOverlap && siblingSettlesAfterFollowUp) {
      await expect.poll(() => store.turnRecord("chat", "next")?.postSnapshot).not.toBe(recordedNext?.postSnapshot);
      expect(paths("next")).toEqual(["follow-up.txt"]);
      await writeFile(join(root, "later-generated.txt"), "uncontested background output\n");
      driver.emit({ sessionUpdate: "background_tasks_update", tasks: [], waiting: false, activity: null });
      await expect.poll(() => paths("next")?.sort()).toEqual(["follow-up.txt", "later-generated.txt"]);
    }

    expect(paths("next")?.sort()).toEqual(
      opaqueOverlap ? ["follow-up.txt", ...(siblingSettlesAfterFollowUp ? ["later-generated.txt"] : [])]
        : belongsToOpening ? ["follow-up.txt"] : ["follow-up.txt", "generated.txt",
        ...(timing === "after" ? ["manual-at-completion.txt"] : []),
        ...(metadataOnly ? ["readme.txt"] : [])],
    );
    if (metadataOnly) {
      expect(store.turnRecord("chat", "next", { resettableOnly: true })?.files.map(file => file.path).sort())
        .toEqual(["follow-up.txt", "generated.txt"]);
    }
    if (afterFollowUp) {
      expect(recordedNext?.files.map(file => file.path)).toEqual(["follow-up.txt"]);
      expect(store.turnRecord("chat", "next")).toMatchObject({
        endedAt: recordedNext?.endedAt, status: recordedNext?.status, stopReason: recordedNext?.stopReason,
      });
    } else {
      expect(store.turnRecord("chat", "next")).toEqual(recordedNext);
    }
    expect(paths("opening")).toEqual(belongsToOpening ? ["generated.txt"] : []);
    if (!belongsToOpening) expect(store.turnRecord("chat", "opening")).toEqual(opening);
    if (timing === "after") {
      await store.flush();
      const reopened = await SessionStore.open(state, scope.key);
      const turns = new TurnService(reopened, scope);
      const chats = new ChatService(reopened, scope, async () => {}, turns, { historyReplacement: () => true });
      const visible = await chats.handle("turns.get", { chatId: "chat", turnId: "next" }) as { turn: object };
      expect(visible.turn).toEqual(store.turnRecord("chat", "next"));
      expect(visible.turn).not.toHaveProperty("observation");
      const replay = reopened.snapshot("chat")!;
      // A previous worker reads these two fields directly when it resets a turn.
      expect(replay.turns?.find(turn => turn.turnId === "next")).toMatchObject({
        postSnapshot: recordedNext?.postSnapshot, files: [{ path: "follow-up.txt" }],
      });
      recordUser(replay, replay.inbox.find(entry => entry.userMessageId === "next")!);
      expect(replay.messages.find(message => message.id === "next"))
        .toMatchObject({ turnSummary: { files: reopened.turnRecord("chat", "next")?.files } });
      expect(reopened.turnRecord("chat", "next", { resettableOnly: true })?.postSnapshot).toBe(recordedNext?.postSnapshot);
      expect(reopened.turnRecord("chat", "next")?.postSnapshot).not.toBe(recordedNext?.postSnapshot);
      const reset = await chats.handle("turns.reset", { chatId: "chat", turnId: "next", mode: "filesOnly" });
      expect(reset).toMatchObject({ resetPaths: ["follow-up.txt"] });
      // The worker's checked file operations use Linux /proc descriptors.
      const linux = process.platform === "linux";
      if (linux) expect(reset).toMatchObject({ applied: [{ path: "follow-up.txt", result: "merged" }] });
      await expect(readFile(join(root, "follow-up.txt"), "utf8")).resolves
        .toBe((linux ? original : agentEdit).replace("before manual", "after manual"));
      await expect(readFile(join(root, "manual-at-completion.txt"), "utf8")).resolves.toBe("manual edit while the task was live\n");
      await expect(readFile(join(root, "generated.txt"), "utf8")).resolves.toBe("server output after the reply\n");
      const cut = await chats.handle("turns.reset", { chatId: "chat", turnId: "next", mode: "transcriptOnly" }) as { resetId: string };
      await git("gc", "--prune=now");
      expect(await chats.handle("turns.undoReset", { resetId: cut.resetId })).toMatchObject({ transcriptRestored: true });
      expect(reopened.turnRecord("chat", "next")).toEqual(store.turnRecord("chat", "next"));
      expect(reopened.turnRecord("chat", "next", { resettableOnly: true })?.postSnapshot).toBe(recordedNext?.postSnapshot);
      const refs = (await git("for-each-ref", "--format=%(objectname) %(refname)", "refs/zeros/turns")).split("\n").filter(Boolean);
      for (const snapshot of [recordedNext?.postSnapshot, reopened.turnRecord("chat", "next")?.postSnapshot]) {
        // The deployed checkpoint archive only accepts this ref shape.
        expect(refs.find(ref => ref.startsWith(snapshot + " "))).toMatch(/ refs\/zeros\/turns\/[a-f0-9]{64}\/[a-f0-9]{64}\/(pre|post)$/);
      }
      expect(await chats.handle("turns.diff", { chatId: "chat", turnId: "next", path: "generated.txt" }))
        .toMatchObject({ patch: expect.stringContaining("+server output after the reply") });
    }
    if (concurrentCheckpoint || timing === "alongside another chat's edit") {
      otherDriver.complete();
      await expect.poll(() => store.turnRecord("other-chat", "other")?.files.map(file => file.path)).toEqual(["other.txt"]);
    }
  } finally { await close(); }
});
