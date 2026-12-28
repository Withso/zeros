// Chat rewind in a workspace of several repositories: each turn records every
// repository's tree, and a reset or its undo touches exactly the files the
// turn authored, in the repository that holds each one.
import { execFile } from "node:child_process";
import { rename, truncate, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { config } from "../../__tests__/worker-fixtures";
import { workerChildEnvironment } from "../../drivers/shared/agent-environment";
import { SessionStore } from "../../sessions/session-store";
import { ChatService } from "../chat-service";
import { WorkspaceScope } from "../scope";
import { TurnService } from "../turns";

const exec = promisify(execFile);
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "worker-turn-repositories-")); roots.push(directory);
  const root = join(directory, "zeros-app"), state = join(directory, "state");
  await mkdir(state);
  const git = (name: string) => async (...args: string[]) => (await exec("git", args, { cwd: join(root, name), env: workerChildEnvironment(), timeout: 10_000 })).stdout;
  for (const name of ["api", "web"]) {
    await mkdir(join(root, name), { recursive: true });
    await git(name)("init", "--initial-branch=main");
    await git(name)("config", "user.name", "Fixture"); await git(name)("config", "user.email", "fixture@example.invalid");
    await writeFile(join(root, name, "readme.txt"), `${name} initial\n`);
    await git(name)("add", "."); await git(name)("commit", "-m", "initial");
    await git(name)("switch", "-c", "zeros/app");
  }
  const repository = (name: string) => ({ repository: `withso/${name}`, checkoutPath: join(root, name), branch: "zeros/app", baseBranch: "main" });
  // Agents and chats work in the project folder's scope.
  const scope = new WorkspaceScope({ ...config.workspace, repository: "withso/api", checkoutPath: join(root, "api"), branch: "zeros/app", baseBranch: "main",
    root, repositories: [repository("api"), repository("web")] }).atRoot();
  const store = await SessionStore.open(state, scope.key);
  const turns = new TurnService(store, scope);
  const chats = new ChatService(store, scope, async () => {}, turns);
  await store.upsert({ id: "chat", folder: root, agentId: "codex", createdAt: 1 });
  const edit = async (turnId: string, files: Record<string, string>) => {
    const { entry } = await store.enqueue("chat", { requestId: turnId, userMessageId: turnId, prompt: [{ type: "text", text: "Edit" }], startedAt: Date.now() });
    await store.claim("chat"); await turns.begin("chat", entry, "codex");
    for (const [path, contents] of Object.entries(files)) {
      await writeFile(join(root, path), contents);
      await store.fold("chat", { sessionId: "execution", update: { sessionUpdate: "tool_call", toolCallId: `${turnId}-${path}`, title: "Edit", kind: "edit",
        status: "completed", rawInput: { path } } });
    }
    await store.finish("chat", turnId, { stopReason: "end_turn" });
    await turns.finish("chat", turnId, { status: "completed", stopReason: "end_turn" });
  };
  const read = (path: string) => readFile(join(root, path), "utf8");
  const state_ = async (name: string) => ({ status: await git(name)("status", "--porcelain=v1", "-uall"), staged: await git(name)("diff", "--cached"),
    worktree: await git(name)("diff"), readme: await read(`${name}/readme.txt`) });
  return { root, scope, store, turns, chats, edit, read, git, state: state_ };
}

it.each(["Reset", "Undo"])("leaves a later ignored file alone during %s", async phase => {
  const f = await setup();
  const file = join(f.root, "web/notes");
  await writeFile(file, "old\nsecond\nthird\n");
  await f.edit("one", { "web/notes": "new\nsecond\nthird\n" });
  await writeFile(file, "new\nsecond\nmine\n");
  if (phase === "Reset") await f.edit("two", { "web/.gitignore": "notes\n" });
  const reset = await f.chats.handle("turns.reset", { chatId: "chat", turnId: "one", mode: "filesOnly" }) as { resetId: string; skipped: unknown[] };
  if (phase === "Undo") await writeFile(join(f.root, "web/.gitignore"), "notes\n");
  const undo = await f.chats.handle("turns.undoReset", { resetId: reset.resetId }) as { restored: unknown[] };
  expect(await f.read("web/notes")).toBe((phase === "Reset" ? "new" : "old") + "\nsecond\nmine\n");
  expect(phase === "Reset" ? reset.skipped : undo.restored).toContainEqual(expect.objectContaining({ path: "web/notes", result: "skipped" }));
});

it("does not delete a file behind a gitlink in the safety copy", async () => {
  const f = await setup();
  await mkdir(join(f.root, "web/inner"));
  await f.edit("one", { "web/inner/notes": "new" });
  const git = f.git("web/inner");
  await git("init", "-q");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "initial");
  const reset = await f.chats.handle("turns.reset", { chatId: "chat", turnId: "one", mode: "filesOnly" });
  expect(await f.read("web/inner/notes")).toBe("new");
  expect(reset).toMatchObject({ skipped: [{ path: "web/inner/notes" }] });
});

it.each(["during a turn", "during reset"])("protects the repository without a safety copy %s", async when => {
  const f = await setup();
  await f.edit("one", { "web/demo": "mine", "api/demo": "other" });
  const target = f.turns as unknown as { captureRepository(...args: unknown[]): Promise<string | null> };
  const real = target.captureRepository.bind(target);
  const capture = vi.spyOn(target, "captureRepository").mockImplementation(async (...args) => {
    if ((args[0] as { folder: string }).folder === "web") return null;
    return real(...args);
  });
  if (when === "during a turn") {
    await f.edit("two", { "api/other": "more" });
    capture.mockRestore();
  }
  try {
    await f.chats.handle("turns.reset", { chatId: "chat", turnId: "one", mode: "filesOnly" });
    expect(await f.read("web/demo")).toBe("mine");
    await expect(f.read("api/demo")).rejects.toMatchObject({ code: "ENOENT" });
  } finally { capture.mockRestore(); }
});

it("does not let Undo touch a path omitted from the post-reset copy", async () => {
  const f = await setup();
  await f.edit("one", { "web/demo": "new" });
  const target = f.turns as unknown as { captureRepository(...args: unknown[]): Promise<string | null> };
  const real = target.captureRepository.bind(target);
  const capture = vi.spyOn(target, "captureRepository").mockImplementation(async (...args) => {
    if (String(args[3]).endsWith("/post")) (args[1] as { path: string }[]).push({ path: "demo" });
    return real(...args);
  });
  const reset = await f.chats.handle("turns.reset", { chatId: "chat", turnId: "one", mode: "filesOnly" }) as { resetId: string };
  capture.mockRestore();
  await f.chats.handle("turns.undoReset", { resetId: reset.resetId });
  await expect(f.read("web/demo")).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["Reset", "Undo"])("protects the skipped inode renamed after the turn, before %s", async when => {
  const f = await setup();
  const movie = join(f.root, "web/movie");
  await writeFile(movie, "large");
  await truncate(movie, 51_000_000);
  await f.edit("one", { "web/readme.txt": "edited" });
  const reset = () => f.chats.handle("turns.reset", { chatId: "chat", turnId: "one", mode: "filesOnly" }) as Promise<{ resetId: string }>;
  const id = when === "Undo" ? (await reset()).resetId : undefined;
  const value = await f.read("web/readme.txt");
  await rename(movie, join(f.root, "web/readme.txt"));
  await writeFile(join(f.root, "web/readme.txt"), value);
  if (id) await f.chats.handle("turns.undoReset", { resetId: id });
  else await reset();
  expect(await f.read("web/readme.txt")).toBe(value);
});

it("counts the reset span without a path silently skipped in a later turn", async () => {
  const f = await setup();
  const scope = () => f.chats.handle("turns.get", { chatId: "chat", turnId: "one", resetScope: true });
  await f.edit("one", { "web/demo": "small", "api/demo": "small" });
  expect(await scope()).toMatchObject({ resetCount: 2 });
  await truncate(join(f.root, "web/demo"), 51_000_000);
  await f.edit("two", { "api/demo": "other" });
  expect(await scope()).toMatchObject({ resetCount: 1 });
  expect(await f.chats.handle("turns.reset", { chatId: "chat", turnId: "one", mode: "filesOnly" }))
    .toMatchObject({ resetPaths: ["api/demo"] });
});

it("protects the skipped path across the span, without protecting its namesake in another repository", async () => {
  const f = await setup();
  await f.edit("one", { "web/demo": "small", "api/demo": "small" });
  await truncate(join(f.root, "web/demo"), 51_000_000);
  await f.edit("two", { "web/demo": "tiny" });
  expect(f.store.turnRecord("chat", "two")?.files).toMatchObject([{ path: "web/demo", tooLarge: true }]);
  const result = await f.chats.handle("turns.reset", { chatId: "chat", turnId: "one", mode: "filesOnly" }) as { resetId: string };
  expect(result).toMatchObject({ resetPaths: ["api/demo"] });
  expect(await f.read("web/demo")).toBe("tiny");
  await expect(f.read("api/demo")).rejects.toMatchObject({ code: "ENOENT" });
  await f.chats.handle("turns.undoReset", { resetId: result.resetId });
  expect(await f.read("api/demo")).toBe("small");
  expect(await f.read("web/demo")).toBe("tiny");
});

it("records a turn across two repositories with project-folder paths, and resets both", async () => {
  const f = await setup();
  await f.edit("both", { "api/readme.txt": "api by the turn\n", "web/readme.txt": "web by the turn\n", "web/new.txt": "new\n" });
  const turn = f.store.turnRecord("chat", "both")!;
  expect(turn.files.map(file => file.path).sort()).toEqual(["api/readme.txt", "web/new.txt", "web/readme.txt"]);
  expect(turn.preSnapshot).toMatch(/^zeros-repositories-1:api=[0-9a-f]{40},web=[0-9a-f]{40}$/);
  // Its diff names each file in the project folder.
  const { patch } = await f.chats.handle("turns.diff", { workspaceId: f.scope.key, chatId: "chat", turnId: "both", path: "web/readme.txt" }) as { patch: string };
  expect(patch).toContain("--- a/web/readme.txt");
  expect(patch).toContain("+web by the turn");
  expect(patch).not.toContain("api");
  const result = await f.chats.handle("turns.reset", { workspaceId: f.scope.key, chatId: "chat", turnId: "both", mode: "filesOnly" });
  expect(result).toMatchObject({ conflicts: [], skipped: [] });
  expect([await f.read("api/readme.txt"), await f.read("web/readme.txt")]).toEqual(["api initial\n", "web initial\n"]);
  await expect(f.read("web/new.txt")).rejects.toMatchObject({ code: "ENOENT" });
  // Undo brings both back.
  const undo = await f.chats.handle("turns.undoReset", { workspaceId: f.scope.key, resetId: (result as { resetId: string }).resetId });
  expect((undo as { restored: { path: string; result: string }[] }).restored.map(entry => [entry.path, entry.result]).sort())
    .toEqual([["api/readme.txt", "restored"], ["web/new.txt", "restored"], ["web/readme.txt", "restored"]]);
  expect([await f.read("api/readme.txt"), await f.read("web/new.txt")]).toEqual(["api by the turn\n", "new\n"]);
});

it("resets a turn that touched one repository and leaves the other exactly as it was, uncommitted work included", async () => {
  const f = await setup();
  await f.edit("web-only", { "web/readme.txt": "web by the turn\n" });
  // Work in api the turn never touched: a modified file, a staged change and an untracked file.
  await writeFile(join(f.root, "api", "readme.txt"), "api edited by hand\n");
  await writeFile(join(f.root, "api", "staged.txt"), "staged\n"); await f.git("api")("add", "staged.txt");
  await writeFile(join(f.root, "api", "untracked.txt"), "untracked\n");
  const before = await f.state("api");
  const result = await f.chats.handle("turns.reset", { workspaceId: f.scope.key, chatId: "chat", turnId: "web-only", mode: "filesOnly" });
  expect(result).toMatchObject({ applied: [{ path: "web/readme.txt", result: "restored" }], conflicts: [], skipped: [] });
  expect(await f.read("web/readme.txt")).toBe("web initial\n");
  expect(await f.state("api")).toEqual(before);
  expect(await f.read("api/untracked.txt")).toBe("untracked\n");
});

it("refuses a path outside the repositories' folders, and keeps each repository's own snapshot refs", async () => {
  const f = await setup();
  await f.edit("both", { "api/readme.txt": "a\n", "web/readme.txt": "w\n" });
  await expect(f.chats.handle("turns.diff", { workspaceId: f.scope.key, chatId: "chat", turnId: "both", path: "readme.txt" })).resolves.toEqual({ patch: "" });
  for (const name of ["api", "web"])
    expect((await f.git(name)("for-each-ref", "--format=%(refname)", "refs/zeros/turns/")).trim().split("\n").map(line => line.split("/").pop())).toEqual(["post", "pre"]);
  await f.chats.handle("chats.delete", { workspaceId: f.scope.key, id: "chat" });
  for (const name of ["api", "web"]) expect(await f.git(name)("for-each-ref", "refs/zeros/")).toBe("");
});

it("gives one repository's own view only its own turn changes, relative to it", async () => {
  const f = await setup();
  await f.edit("both", { "api/readme.txt": "api by the turn\n", "web/readme.txt": "web by the turn\n" });
  const web = await f.turns.historyDiff({ workspaceId: f.scope.key, history: { kind: "last-turn" }, rawPatch: true }, "web") as { files: { path: string }[]; patch: string };
  expect(web.files.map(file => file.path)).toEqual(["readme.txt"]);
  expect(web.patch).toContain("--- a/readme.txt");
  expect(web.patch).not.toContain("api");
  const project = await f.turns.historyDiff({ workspaceId: f.scope.key, history: { kind: "last-turn" } }) as { files: { path: string }[] };
  expect(project.files.map(file => file.path).sort()).toEqual(["api/readme.txt", "web/readme.txt"]);
  await expect(f.turns.historyDiff({ workspaceId: f.scope.key, history: { kind: "last-turn" } }, "docs")).rejects.toThrow(/one of the workspace's repositories/);
});

it("shares a single retry deadline across the workspace", async () => {
  const { git, edit, store } = await setup();
  for (const name of ["api", "web"]) await git(name)("init", "unborn");
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now += 3_001);
  try {
    await edit("one", { "api/readme.txt": "edit", "web/readme.txt": "edit" });
    expect(store.storedTurn("chat", "one")?.files.map(file => file.path)).toEqual(["api/readme.txt"]);
  } finally { clock.mockRestore(); }
});
