import { rename, chmod, truncate, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as commands from "../commands";
import type { TurnInfo } from "@zeros/protocol/turns";
import type { ToolKind } from "@zeros/protocol/agent-events";
import { SessionStore } from "../../sessions/session-store";
import { HistoryMirror } from "../../sessions/history-mirror";
import { FakeRelay } from "../../__tests__/worker-fixtures";
import { TurnService } from "../turns";
import { ChatService } from "../chat-service";
import { GitService } from "../git";
import { repositoryFixture } from "./repository-fixture";

async function setup() {
  const fixture = await repositoryFixture();
  const store = await SessionStore.open(fixture.state, fixture.scope.key);
  const turns = new TurnService(store, fixture.scope);
  const chat = new ChatService(store, fixture.scope, async () => {}, turns);
  const gitService = new GitService(fixture.scope, { historyDiff: params => turns.historyDiff(params) });
  const begin = async (chatId = "chat", turnId = "opening", agentId = "codex", startedAt = 100) => {
    if (!store.metadata(chatId)) await store.upsert({ id: chatId, folder: fixture.root, agentId, createdAt: 1 });
    const { entry } = await store.enqueue(chatId, { requestId: turnId, userMessageId: turnId, prompt: [{ type: "text", text: "Change files" }], startedAt });
    await store.claim(chatId);
    await turns.begin(chatId, entry, agentId);
  };
  const tool = async (chatId: string, id: string, toolKind: ToolKind, rawInput: unknown, status: "completed" | "failed" = "completed") =>
    store.fold(chatId, { sessionId: "execution", update: { sessionUpdate: "tool_call", toolCallId: id, title: "Edit", kind: toolKind, status, rawInput } });
  const finish = async (chatId = "chat", turnId = "opening") => {
    await store.finish(chatId, turnId, { stopReason: "end_turn" });
    return turns.finish(chatId, turnId, { status: "completed", stopReason: "end_turn" });
  };
  return { ...fixture, store, turns, chat, gitService, begin, tool, finish };
}

describe("cloud recorded turn changes", () => {
  it("lists new files once alongside index flags and only clears flags actually set", async () => {
    const original = commands.commandRunner;
    const calls: string[][] = [];
    const spy = vi.spyOn(commands, "commandRunner").mockImplementation((...args) => {
      const run = original(...args);
      return (program, argv, options) => {
        if (program === "git") calls.push(argv);
        return run(program, argv, options);
      };
    });
    try {
      const { root, store, begin, git } = await setup();
      await git("update-index", "--assume-unchanged", "readme.txt");
      await writeFile(join(root, "readme.txt"), "still copied");
      await begin();
      const pre = store.turnRecord("chat", "opening")!.preSnapshot;
      expect(await git("show", pre + ":readme.txt")).toBe("still copied");
      expect(await git("ls-files", "-v", "readme.txt")).toBe("h readme.txt");
      expect(calls.filter(args => args.includes("--others"))).toHaveLength(1);
      expect(calls.filter(args => args.includes("rev-parse") && (args.includes("--show-toplevel") || args.includes("--git-path")))).toHaveLength(1);
      expect(calls.some(args => args.includes("--no-skip-worktree"))).toBe(false);
    } finally { spy.mockRestore(); }
  });

  it("captures a repository beside a non-UTF8 file and a literal replacement character", async () => {
    const { root, store, begin, git } = await setup();
    await writeFile(Buffer.concat([Buffer.from(root + "/"), Buffer.from([0xff])]), "odd");
    await writeFile(join(root, "�"), "literal");
    await begin();
    const pre = store.turnRecord("chat", "opening")?.preSnapshot;
    expect(pre).toBeTruthy();
    expect(await git("show", pre + ":�")).toBe("literal");
  });

  it("drops an oversized untracked list and still checks staged additions against the before-copy", async () => {
    const { root, store, begin, finish, tool, git } = await setup();
    for (let i = 0; i < 2_000; i += 50) {
      await Promise.all(Array.from({ length: 50 }, (_, j) => writeFile(join(root, `file-${i + j}`), "")));
    }
    await begin("chat", "limit");
    expect(store.storedTurn("chat", "limit")?.beforeUntracked).toHaveLength(2_000);
    await finish("chat", "limit");
    await writeFile(join(root, "one-more"), "");
    await begin();
    expect(store.storedTurn("chat", "opening")?.beforeUntracked?.length).toBeUndefined();
    await writeFile(join(root, "new.mov"), "");
    await truncate(join(root, "new.mov"), 50_000_001);
    await git("add", "new.mov");
    await tool("chat", "edit", "edit", { path: "new.mov" });
    await finish();
    expect(store.turnRecord("chat", "opening")!.files).toMatchObject([{ path: "new.mov", tooLarge: true }]);
  });

  it("skips a file that grows past the limit and is staged in the same turn", async () => {
    const { root, store, git, begin, tool, finish } = await setup();
    const movie = join(root, "clip.mov");
    await writeFile(movie, "small");
    await begin();
    await truncate(movie, 50_000_001);
    await git("add", "clip.mov");
    await tool("chat", "edit", "edit", { path: "clip.mov" });
    await finish();
    expect(store.turnRecord("chat", "opening")!.files).toMatchObject([{ path: "clip.mov", tooLarge: true }]);
    expect(store.turnRecord("chat", "opening", { resettableOnly: true })?.files).toEqual([]);
  });

  it("skips a file that grows past the limit and is committed before a restart", async () => {
    const { root, store, git, begin, tool, scope, state } = await setup();
    const movie = join(root, "clip.mov");
    await writeFile(movie, "small");
    await begin();
    await truncate(movie, 50_000_001);
    await git("add", "clip.mov");
    await git("commit", "-qm", "movie");
    vi.resetModules();
    await tool("chat", "edit", "edit", { path: "clip.mov" });
    await store.finish("chat", "opening", { stopReason: "end_turn" });
    const { TurnService } = await import("../turns");
    const reopened = await SessionStore.open(state, scope.key);
    await new TurnService(reopened, scope).finish("chat", "opening", { status: "completed", stopReason: "end_turn" });
    expect(reopened.turnRecord("chat", "opening")!.files).toMatchObject([{ path: "clip.mov", tooLarge: true }]);
    expect(reopened.turnRecord("chat", "opening", { resettableOnly: true })?.files).toEqual([]);
  });

  it("preserves a renamed and shrunk skipped file through Reset and Undo", async () => {
    const { root, store, scope, turns, begin, tool, finish } = await setup();
    const chat = new ChatService(store, scope, async () => {}, turns, { historyReplacement: () => true });
    const movie = join(root, "movie.mov"), clip = join(root, "clip.mov");
    await writeFile(movie, "");
    await truncate(movie, 51_000_000);
    await begin();
    await rename(movie, clip);
    await writeFile(clip, "small");
    await tool("chat", "edit", "edit", { path: "clip.mov" });
    await finish();
    const reset = await chat.handle("turns.reset", { chatId: "chat", turnId: "opening" }) as { resetId: string };
    expect(await readFile(clip, "utf8")).toBe("small");
    await chat.handle("turns.undoReset", { resetId: reset.resetId });
    expect(await readFile(clip, "utf8")).toBe("small");
  });

  it("leaves a new 51 MB file out of Git and protects it through shrink, reset and undo", async () => {
    const { root, git, store, scope, turns, begin, tool, finish } = await setup();
    const chat = new ChatService(store, scope, async () => {}, turns, { historyReplacement: () => true });
    const movie = join(root, "clip.mov");
    await writeFile(movie, "movie");
    await truncate(movie, 51_000_000);
    const blob = await git("hash-object", "clip.mov");
    await begin();
    await expect(git("cat-file", "-e", blob)).rejects.toThrow();
    await writeFile(movie, "smaller");
    await tool("chat", "edit", "edit", { path: "clip.mov" });
    await finish();
    expect(store.turnRecord("chat", "opening")!.files).toMatchObject([{ path: "clip.mov", status: "modified", tooLarge: true }]);
    expect(store.turnRecord("chat", "opening", { resettableOnly: true })!.files).toEqual([]);
    const reset = await chat.handle("turns.reset", { chatId: "chat", turnId: "opening" }) as { resetId: string };
    expect(await readFile(movie, "utf8")).toBe("smaller");
    await writeFile(movie, "mine");
    await chat.handle("turns.undoReset", { chatId: "chat", resetId: reset.resetId });
    expect(await readFile(movie, "utf8")).toBe("mine");
  });

  it("shows a growing file, a deletion and a new video without an invented patch or a recorder's file", async () => {
    const { root, store, state, scope, chat, begin, tool, finish } = await setup();
    await writeFile(join(root, "growing"), "small");
    await writeFile(join(root, "deleted"), "");
    await truncate(join(root, "deleted"), 50_000_001);
    await begin();
    await rm(join(root, "deleted"));
    for (const name of ["new", "recorder"]) await writeFile(join(root, name), "");
    for (const name of ["new", "recorder", "growing"]) await truncate(join(root, name), 50_000_001);
    for (const name of ["new", "deleted", "growing"]) await tool("chat", name, "edit", { path: name });
    await finish();
    const reopened = await SessionStore.open(state, scope.key);
    expect(reopened.turnRecord("chat", "opening")?.files).toMatchObject([
      { path: "deleted", status: "deleted", tooLarge: true },
      { path: "growing", status: "modified", tooLarge: true },
      { path: "new", status: "added", tooLarge: true },
    ]);
    expect(reopened.turnRecord("chat", "opening", { resettableOnly: true })?.files).toEqual([]);
    expect(await chat.handle("turns.diff", { chatId: "chat", turnId: "opening" })).toEqual({ patch: "" });
  });

  it("keeps tracked files and the exact limit, then protects a file that grows during background work", async () => {
    const { root, store, git, begin, tool, finish, turns } = await setup();
    const movie = join(root, "demo");
    await writeFile(movie, "original");
    await truncate(movie, 50_000_000);
    await truncate(join(root, "readme.txt"), 51_000_000);
    await begin();
    const before = store.turnRecord("chat", "opening")!.preSnapshot;
    expect(await git("cat-file", "-s", `${before}:demo`)).toBe("50000000");
    expect(await git("cat-file", "-s", `${before}:readme.txt`)).toBe("51000000");
    await writeFile(movie, "during");
    await tool("chat", "edit", "edit", { path: "demo" });
    await finish();
    expect(store.turnRecord("chat", "opening", { resettableOnly: true })?.files).toMatchObject([{ path: "demo" }]);
    await truncate(movie, 50_000_001);
    await turns.finish("chat", "opening", undefined, new Set(["demo"]));
    expect(store.turnRecord("chat", "opening")?.files).toMatchObject([{ path: "demo", status: "modified", tooLarge: true }]);
    expect(store.turnRecord("chat", "opening", { resettableOnly: true })?.files).toEqual([]);
    await expect(git("cat-file", "-e", await git("hash-object", "demo"))).rejects.toThrow();
  });

  it.each(["claude", "codex", "cursor"])("records %s native paths against real disk changes and preserves staging", async agentId => {
    const { root, git, store, chat, begin, tool, finish, gitService } = await setup();
    await writeFile(join(root, "readme.txt"), "already staged\n");
    await git("add", "readme.txt");
    const staged = await git("diff", "--cached");
    await begin("chat", "opening", agentId);
    await writeFile(join(root, "readme.txt"), "changed in turn\nsecond line\n");
    const input = agentId === "claude" ? { file_path: join(root, "readme.txt") }
      : agentId === "codex" ? { changes: [{ path: "readme.txt" }] } : { path: "readme.txt" };
    await tool("chat", "edit", "edit", input);
    await finish();
    const record = store.turnRecord("chat", "opening")!;
    expect(record.files).toEqual([{ path: "readme.txt", oldPath: undefined, status: "modified", additions: 2, deletions: 1 }]);
    expect(await git("diff", "--cached")).toBe(staged);
    expect(await git("branch", "--show-current")).toBe("workspace/fixture");
    await writeFile(join(root, "readme.txt"), "later unrelated work\n");
    const result = await chat.handle("turns.diff", { chatId: "chat", turnId: "opening", path: "readme.txt" }) as { patch: string };
    expect(result.patch).toContain("-already staged");
    expect(result.patch).toContain("+changed in turn");
    expect(result.patch).not.toContain("later unrelated");
    const identity = { chatId: "chat", turnId: "opening" };
    expect(await gitService.handle("git.diff", { history: { kind: "turn-range", from: identity, to: identity }, rawPatch: true })).toMatchObject({ patch: result.patch });
  });

  it("leaves a turn's whitespace-only edits out of its patch when asked", async () => {
    const { root, begin, tool, finish, gitService } = await setup();
    await begin();
    await writeFile(join(root, "readme.txt"), "  initial\n");
    await tool("chat", "edit", "edit", { changes: [{ path: "readme.txt" }] });
    await finish();
    const identity = { chatId: "chat", turnId: "opening" };
    const read = (extra: Record<string, unknown> = {}) =>
      gitService.handle("git.diff", { history: { kind: "turn-range", from: identity, to: identity }, filePath: "readme.txt", rawPatch: true, ...extra }) as Promise<{ patch: string }>;
    expect((await read()).patch).toContain("+  initial");
    expect((await read({ ignoreWhitespace: true })).patch).toBe("");
  });

  it("excludes denied, no-op, read-only and other-chat edits while retaining partial shell mutations", async () => {
    const { root, git, store, begin, tool, finish } = await setup();
    for (const name of ["denied.txt", "noop.txt", "read.txt", "removed.txt"]) await writeFile(join(root, name), "before\n");
    await git("add", "."); await git("commit", "-m", "fixtures");
    await begin();
    await begin("other", "other-turn");
    await writeFile(join(root, "denied.txt"), "other actor\n");
    await writeFile(join(root, "read.txt"), "other actor\n");
    await writeFile(join(root, "other.txt"), "other chat\n");
    await rm(join(root, "removed.txt"));
    await tool("chat", "denied", "edit", { path: "denied.txt" }, "failed");
    await tool("chat", "noop", "edit", { path: "noop.txt" });
    await tool("chat", "read", "read", { path: "read.txt" });
    await tool("chat", "shell", "execute", { command: "rm removed.txt && false" }, "failed");
    await tool("other", "edit", "edit", { path: "other.txt" });
    await finish(); await finish("other", "other-turn");
    expect(store.turnRecord("chat", "opening")!.files).toMatchObject([{ path: "removed.txt", additions: 0, deletions: 1 }]);
    expect(store.turnRecord("other", "other-turn")!.files.map(file => file.path)).toEqual(["other.txt"]);
  });

  it("records the commits a turn's own shell made and names that chat for each", async () => {
    const { root, git, store, chat, begin, finish } = await setup();
    await begin();
    await begin("other", "other-turn");
    await writeFile(join(root, "made.txt"), "made\n");
    await git("add", "made.txt"); await git("commit", "-m", "Made in the chat");
    const sha = await git("rev-parse", "HEAD");
    const shell = (chatId: string, id: string, rawOutput: string) => store.fold(chatId, { sessionId: "execution", update: {
      sessionUpdate: "tool_call", toolCallId: id, title: "git commit", kind: "execute", status: "completed",
      rawInput: { command: "git commit -m 'Made in the chat'" }, rawOutput } });
    await shell("chat", "commit", `[workspace/fixture ${sha.slice(0, 7)}] Made in the chat\n 1 file changed`);
    await shell("chat", "ghost", "[main 1234567] Never made here\n");
    await shell("other", "log", `[workspace/fixture ${sha.slice(0, 7)}] Made in the chat\n`);
    await finish();
    expect(store.turnRecord("chat", "opening")!.commits).toEqual([sha]);
    await finish("other", "other-turn");
    expect(await chat.handle("turns.commits", { shas: [sha, "f".repeat(40)] }))
      .toEqual({ commits: [{ sha, chatId: "chat", turnId: "opening" }] });
    await expect(chat.handle("turns.commits", { shas: [sha.slice(0, 7)] })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("mirrors summary metadata with the opening prompt and restores exact diffs after restart", async () => {
    const { root, state, scope, store, turns, begin, tool, finish } = await setup();
    const relay = new FakeRelay(); relay.connected = true;
    const mirror = new HistoryMirror(store, relay); mirror.connect();
    await begin();
    await writeFile(join(root, "literal ü [1].txt"), "new\n");
    await tool("chat", "write", "edit", { path: "literal ü [1].txt" });
    const prompt = await finish();
    await mirror.flush();
    expect(prompt!.turnSummary!.files[0].path).toBe("literal ü [1].txt");
    expect(prompt!.turnSummary).not.toHaveProperty("folder");
    expect(prompt!.turnSummary).not.toHaveProperty("preSnapshot");
    expect(relay.frames.some(frame => frame.t === "history" && frame.messages?.rows.some(row => row.msgId === "opening" && row.payload.includes('"turnSummary"')))).toBe(true);
    await mirror.dispose(); await store.flush();
    const reopened = await SessionStore.open(state, scope.key);
    const next = new TurnService(reopened, scope);
    expect(await next.handle("turns.list", {})).toEqual(await turns.handle("turns.list", {}));
    expect(await next.handle("turns.diff", { chatId: "chat", turnId: "opening" })).toEqual(await turns.handle("turns.diff", { chatId: "chat", turnId: "opening" }));
    await reopened.delete("chat");
    expect(await next.handle("turns.list", {})).toEqual({ turns: [] });
  });

  it("keeps binary/deleted rows and excludes ignored files and outside paths", async () => {
    const { root, git, store, begin, tool, finish, chat } = await setup();
    await writeFile(join(root, ".gitignore"), "ignored.txt\n");
    await git("add", "."); await git("commit", "-m", "ignore fixture");
    await begin();
    await writeFile(join(root, "binary.dat"), Buffer.from([0, 1, 2]));
    await writeFile(join(root, "ignored.txt"), "private\n");
    await rm(join(root, "readme.txt"));
    await tool("chat", "edit", "edit", { changes: [{ path: "binary.dat" }, { path: "ignored.txt" }, { path: "../outside.txt" }] });
    await tool("chat", "delete", "delete", { path: "readme.txt" });
    await finish();
    expect(store.turnRecord("chat", "opening")!.files.map(file => [file.path, file.additions, file.deletions])).toEqual([
      ["binary.dat", 0, 0], ["readme.txt", 0, 1],
    ]);
    await expect(chat.handle("turns.diff", { chatId: "chat", turnId: "opening", path: "../outside.txt" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(chat.handle("turns.list", { workspaceId: "another-workspace" })).rejects.toMatchObject({ code: "WORKSPACE_NOT_FOUND" });
    expect(await readFile(join(root, "ignored.txt"), "utf8")).toBe("private\n");
  });

  it("leaves untracked .context files out of turn changes and keeps tracked ones", async () => {
    const { root, git, store, begin, tool, finish } = await setup();
    await mkdir(join(root, ".context", "shared"), { recursive: true });
    await writeFile(join(root, ".context", "shared", "plan.md"), "v1\n");
    await git("add", ".context/shared/plan.md"); await git("commit", "-m", "share plan");
    await begin();
    await mkdir(join(root, ".context", "task"), { recursive: true });
    await writeFile(join(root, ".context", "task", "notes.md"), "notes\n");
    await writeFile(join(root, ".context", "shared", "plan.md"), "v2\n");
    await tool("chat", "edit", "edit", { changes: [{ path: ".context/task/notes.md" }, { path: ".context/shared/plan.md" }] });
    await finish();
    expect(store.turnRecord("chat", "opening")!.files.map(file => file.path)).toEqual([".context/shared/plan.md"]);
    const { preSnapshot, postSnapshot } = store.turnRecord("chat", "opening")!;
    for (const snapshot of [preSnapshot, postSnapshot]) expect(await git("ls-tree", "-r", "--name-only", snapshot!, "--", ".context")).toBe(".context/shared/plan.md");
  });

  it("sees a change of the same length in the moment Git last looked at the file", async () => {
    const { root, git, store, begin, tool, finish } = await setup();
    // At the very end of a second: a time that is rounded up instead of down belongs to the next one.
    const file = join(root, "plan.txt"), moment = Math.floor(Date.now() / 1_000) - 10 + 0.9997;
    // Only whole seconds and the length tell the two apart, as on a disk whose clock moves in steps.
    await git("config", "core.checkStat", "minimal"); await git("config", "core.trustctime", "false");
    await writeFile(file, "v1\n"); await utimes(file, moment, moment);
    await git("add", "plan.txt"); await git("commit", "-m", "plan");
    await utimes(join(root, ".git", "index"), moment, moment);
    await begin();
    await writeFile(file, "v2\n"); await utimes(file, moment, moment);
    await tool("chat", "edit", "edit", { changes: [{ path: "plan.txt" }] });
    await finish();
    expect(store.turnRecord("chat", "opening")!.files.map(({ path, additions, deletions }) => [path, additions, deletions])).toEqual([["plan.txt", 1, 1]]);
  });

  it("retains worker-owned summaries through stale imports and drops unrecorded claims", async () => {
    const { root, state, scope, store, begin, tool, finish } = await setup();
    await begin();
    const stale = structuredClone(store.history("chat").find(row => row.msgId === "opening")!);
    await writeFile(join(root, "readme.txt"), "recorded edit\n");
    await tool("chat", "edit", "edit", { path: "readme.txt" });
    const prompt = await finish();
    const turn = store.turnRecord("chat", "opening");
    await store.importMessages("chat", [stale, { ...stale, msgId: "unrecorded", payload: JSON.stringify({ ...prompt, id: "unrecorded" }) }]);
    const reopened = await SessionStore.open(state, scope.key);
    const messages = reopened.snapshot("chat")!.messages;
    expect(messages.find(message => message.id === "opening")).toMatchObject({ turnSummary: JSON.parse(JSON.stringify(prompt!.turnSummary)) });
    expect(messages.find(message => message.id === "unrecorded")).not.toHaveProperty("turnSummary");
    expect(reopened.turnRecord("chat", "opening")).toEqual(turn);
  });

  it("releases only the deleted chat's snapshot refs", async () => {
    const { root, git, chat, begin, tool, finish } = await setup();
    await begin(); await writeFile(join(root, "readme.txt"), "first\n");
    await tool("chat", "edit", "edit", { path: "readme.txt" }); await finish();
    await begin("other", "other-turn"); await writeFile(join(root, "other.txt"), "other\n");
    await tool("other", "edit", "edit", { path: "other.txt" }); await finish("other", "other-turn");
    const refs = () => git("for-each-ref", "--format=%(refname)", "refs/zeros/turns/");
    expect((await refs()).split("\n")).toHaveLength(4);
    await chat.handle("chats.delete", { id: "chat" });
    expect((await refs()).split("\n")).toHaveLength(2);
    expect(await chat.handle("turns.diff", { chatId: "other", turnId: "other-turn" })).toMatchObject({ patch: expect.stringContaining("+other") });
    await chat.handle("chats.delete", { id: "other" });
    expect(await refs()).toBe("");
  });

  it.each(["single", "aggregate"])("returns file metadata when a %s historical patch exceeds the byte limit", async shape => {
    const { root, begin, tool, finish, turns } = await setup();
    const count = shape === "single" ? 1 : 2;
    for (let index = 0; index < count; index++) {
      const turnId = `turn-${index}`, path = `generated-${index}.txt`;
      await begin("chat", turnId, "codex", index + 1);
      await writeFile(join(root, path), ("x".repeat(1024) + "\n").repeat((shape === "single" ? 7 : 4) * 1024));
      await tool("chat", `write-${index}`, "edit", { path }); await finish("chat", turnId);
    }
    const result = await turns.historyDiff({ history: { kind: "turns" }, rawPatch: true, summaryLimit: 100 }) as {
      hunks: unknown[]; summary?: boolean; files: { path: string }[];
    };
    expect(result.summary).toBe(true);
    expect(result.hunks).toEqual([]);
    expect(result.files.map(file => file.path)).toEqual(Array.from({ length: count }, (_, index) => `generated-${index}.txt`));
  });

  it("combines turn ranges per authored path and keeps explicit selections pinned", async () => {
    const { root, store, begin, tool, finish, turns } = await setup();
    await begin(); await writeFile(join(root, "readme.txt"), "first\n"); await tool("chat", "edit1", "edit", { path: "readme.txt" }); await finish();
    await begin("chat", "second", "codex", 200); await writeFile(join(root, "readme.txt"), "second\n"); await tool("chat", "edit2", "edit", { path: "readme.txt" }); await finish("chat", "second");
    const from = { chatId: "chat", turnId: "opening" }, to = { chatId: "chat", turnId: "second" };
    const range = await turns.historyDiff({ history: { kind: "turn-range", from, to }, rawPatch: true }) as { patch: string };
    expect(range.patch).toContain("-initial"); expect(range.patch).toContain("+second");
    expect(await turns.historyDiff({ history: { kind: "turn-range", from, to: from }, rawPatch: true })).toMatchObject({ patch: expect.stringContaining("+first") });
    await store.update("chat", draft => { draft.turns!.find(turn => turn.turnId === "opening")!.preSnapshot = null; });
    await expect(turns.historyDiff({ history: { kind: "turns" } })).rejects.toMatchObject({ code: "WORKSPACE_UNAVAILABLE" });
  });

  it("pages tied timestamps without skipping or duplicating turn identities", async () => {
    const { store, begin, turns, finish } = await setup();
    await begin(); await finish();
    const original = store.turnRecord("chat", "opening")!;
    await store.update("chat", draft => { draft.turns = ["a", "b", "c"].map(turnId => ({ ...original, turnId,
      files: [{ path: "readme.txt", status: "modified", additions: 1, deletions: 1 }] })); });
    const { turns: first } = await turns.handle("turns.list", { limit: 2 }) as { turns: TurnInfo[] };
    const { chatId, turnId, startedAt } = first.at(-1)!;
    const { turns: second } = await turns.handle("turns.list", { limit: 2, offset: 2, before: first[0].startedAt, after: { chatId, turnId, startedAt } }) as { turns: TurnInfo[] };
    expect([...first, ...second].map(turn => turn.turnId)).toEqual(["c", "b", "a"]);
  });
});

it("records changes beside a repository with no commit", async () => {
  const { root, git, begin, tool, finish, store } = await setup();
  await git("init", "-q", "my app");
  await writeFile(join(root, "my app/new"), "private");
  await begin();
  await writeFile(join(root, "readme.txt"), "changed");
  await tool("chat", "edit", "edit", { path: "readme.txt" });
  await finish();
  expect(store.turnRecord("chat", "opening")!.files.map(file => file.path)).toEqual(["readme.txt"]);
});


it.each(["it's here", "line\nbreak"])("records changes beside an unborn %s checkout", async name => {
  const { root, git, begin, tool, finish, store } = await setup();
  await git("init", "-q", name);
  await begin();
  await writeFile(join(root, "readme.txt"), "changed");
  await tool("chat", "edit", "edit", { path: "readme.txt" });
  await finish();
  expect(store.turnRecord("chat", "opening")?.files.map(file => file.path)).toEqual(["readme.txt"]);
});

it.for(["readme.txt", "new.txt"])("protects %s after a failed pre-image read", async (name, { skip }) => {
  const { root, begin, tool, finish, chat } = await setup();
  const file = join(root, name);
  await writeFile(file, "private changes");
  await chmod(file, 0);
  if (await readFile(file).then(() => true, () => false)) skip("This account can read mode 000 files");
  await begin();
  await chmod(file, 0o600);
  await writeFile(file, "edited");
  await tool("chat", "edit", "edit", { path: name });
  await finish();
  const reset = await chat.handle("turns.reset", { chatId: "chat", turnId: "opening", mode: "filesOnly" }) as { resetId: string };
  expect(await readFile(file, "utf8")).toBe("edited");
  await chat.handle("turns.undoReset", { resetId: reset.resetId });
  expect(await readFile(file, "utf8")).toBe("edited");
});
