import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bulkUpsertChats, deleteChat, listChats, upsertChat, type ChatRow } from "../../db/chats";
import { openZerosDb, zerosDbFile } from "../../db/database";
import { searchMessages, upsertChatMessagesBulk } from "../../db/messages";
import { moveRepoRoot, removeRepoByRoot, upsertRepoByRoot } from "../../db/projects";
import { saveResetUndo } from "../../db/reset-undo";
import { startTurn } from "../../db/turns";
import { closeState, setStateRootForTesting } from "../../git";
import { insertWorkspace, worktreesRoot } from "../../git/state";
import type { Workspace } from "../../git/types";
import { ChatErasures } from "../chat-erasure";
import { deleteChatLeftovers } from "../chat-leftovers";

const chat = (id: string, folder: string): ChatRow => ({
  id, folder, agentId: "claude", agentName: "Claude", model: null, effort: "", permissionMode: "default", lastModeId: null,
  prePlanModeId: null, fast: false, additionalDirectories: [], title: id, createdAt: 1, updatedAt: 1, sessionId: null,
  pinned: false, archived: false, sourceChatId: null, kind: "chat",
});
const say = (id: string, text: string) => ({
  msgId: id, kind: "text", createdAt: 1, payload: JSON.stringify({ id, kind: "text", role: "user", text, createdAt: 1 }),
});
const tool = (id: string, file: string) => ({
  msgId: id, kind: "tool", createdAt: 1, payload: JSON.stringify({ id, kind: "tool", title: "Read", rawInput: { file_path: file } }),
});

let base: string, repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const copies = () => git("for-each-ref", "--format=%(refname)").split("\n").filter(ref => ref.startsWith("refs/zeros/")).map(ref => ref.split("/")[3]).sort();
const copy = (id: string) => git("update-ref", `refs/zeros/turns/${id}/t__pre`, "HEAD");
const texts = () => [...new Set(searchMessages("zebrafish", 1000).map(hit => hit.chatId))].sort();
const pass = (over: Partial<Parameters<typeof deleteChatLeftovers>[0]> = {}) =>
  deleteChatLeftovers({ signal: new AbortController().signal, finishErasures: () => new ChatErasures().start(), idle: () => true, idleCheckMs: 1, ...over });
type Origin = { workspaceId?: string; folder?: string };
/** What deleting a chat did until now. `turn` and `undo` are what it can still say about where it belonged. */
const leave = (id: string, { folder, turn, undo, messages = [say(`${id}-1`, "zebrafish")] }: { folder?: string; turn?: Origin; undo?: string; messages?: ReturnType<typeof say>[] } = {}) => {
  upsertChat(chat(id, folder ?? turn?.folder ?? undo ?? "/somewhere"));
  upsertChatMessagesBulk(id, messages);
  if (turn) startTurn({ chatId: id, turnId: "t", workspaceId: turn.workspaceId ?? null, folder: turn.folder ?? null, agentId: null, summary: null, startedAt: 1, preSnapshot: null });
  if (undo) saveResetUndo({ resetId: `${id}-undo`, chatId: id, folder: undo, snapshot: null, postSnapshot: null, resetPaths: [], cutOrd: null, messages: [], turns: [], createdAt: 1 });
  deleteChat(id);
};
/** The record of a chat whose workspace was deleted. */
const removed = (name = "removed"): Origin => ({ workspaceId: `ws-${name}`, folder: path.join(worktreesRoot(), "repo", name) });
const workspace = (id: string): Workspace => ({
  id, path: path.join(worktreesRoot(), "repo", id), repoRoot: repo, repoSlug: "repo", branch: id, baseBranch: "main", status: "in-progress",
  createdAt: 1, archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: null,
} as Workspace);

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-leftovers-")));
  repo = path.join(base, "repo");
  mkdirSync(repo);
  git("init", "-q");
  writeFileSync(path.join(repo, "a"), "a");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  setStateRootForTesting(path.join(base, "state"));
  upsertRepoByRoot({ repoRoot: repo });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  closeState();
  setStateRootForTesting(null);
  rmSync(base, { recursive: true, force: true });
});

it("removes what earlier deletions left behind, and only that", async () => {
  leave("gone", { turn: removed() });
  upsertChat(chat("kept", repo));
  upsertChatMessagesBulk("kept", [say("kept-1", "zebrafish")]);
  upsertChatMessagesBulk("unsaved", [say("unsaved-1", "zebrafish")]);
  for (const id of ["gone", "kept", "unsaved", "other-app"]) copy(id);
  await pass();
  expect(texts()).toEqual(["kept", "unsaved"]);
  expect(copies()).toEqual(["kept", "other-app", "unsaved"]);
  expect(listChats().map(item => item.id)).toEqual(["kept"]);
});

it("removes the chats of a repository that is no longer in Zeros, and their file copies", async () => {
  leave("turn", { turn: { workspaceId: "local-main", folder: repo } });
  leave("newer", { turn: { workspaceId: repo, folder: path.join(repo, "docs") } });
  leave("turn-and-undo", { turn: { workspaceId: "local-main", folder: repo }, undo: repo });
  for (const id of ["turn", "newer", "turn-and-undo"]) copy(id);
  removeRepoByRoot(repo);
  await pass();
  expect(texts()).toEqual([]);
  expect(copies()).toEqual([]);
});

it("keeps every chat whose own record does not prove that its workspace is gone, and counts it", async () => {
  const live = workspace("live"), elsewhere = path.join(worktreesRoot(), "repo", "earlier-folder");
  insertWorkspace(live);
  // An older app can have marked these after a list that was not complete.
  leave("only-text");
  leave("tools", { messages: [say("a", "zebrafish"), tool("b", path.join(worktreesRoot(), "repo", "removed", "a.ts"))] });
  leave("live", { turn: { workspaceId: "live", folder: live.path } });
  leave("live-moved", { turn: { workspaceId: "live", folder: elsewhere } });
  leave("live-folder", { turn: { folder: path.join(live.path, "src") } });
  leave("unknown-folder", { turn: { folder: elsewhere } });
  leave("no-folder", { turn: {} });
  leave("repository", { turn: { workspaceId: "local-main", folder: repo } });
  leave("new-id", { turn: { workspaceId: "ws-old", folder: live.path } });
  leave("two-records", { turn: removed(), undo: live.path });
  leave("gone", { turn: removed() });
  copy("only-text");
  copy("gone");
  await pass();
  expect(texts()).toEqual(["live", "live-folder", "live-moved", "new-id", "no-folder", "only-text", "repository", "tools", "two-records", "unknown-folder"]);
  expect(copies()).toEqual(["only-text"]);
  expect(console.log).toHaveBeenCalledWith("[Zeros] leftovers of deleted chats: removed=1 kept=10");
});

it("keeps the chat of a workspace that is still in a removed repository", async () => {
  const live = workspace("live");
  insertWorkspace(live);
  leave("live", { turn: { workspaceId: "live", folder: live.path } });
  leave("own-folder", { turn: { workspaceId: "local-main", folder: repo } });
  removeRepoByRoot(repo);
  await pass();
  expect(texts()).toEqual(["live"]);
});

it("keeps the chat of a repository in a subfolder when the one around it is removed", async () => {
  const app = path.join(repo, "packages", "app");
  mkdirSync(app, { recursive: true });
  upsertRepoByRoot({ repoRoot: app });
  // Records name the Git root, which is the outer repository. The first turn of this chat was reset, so only Undo knows it.
  leave("reset", { folder: app, undo: repo });
  leave("turn", { folder: app, turn: { workspaceId: "local-main", folder: repo } });
  for (const id of ["reset", "turn"]) copy(id);
  removeRepoByRoot(repo);
  await pass();
  expect(texts()).toEqual(["reset", "turn"]);
  expect(copies()).toEqual(["reset", "turn"]);
  expect(console.log).toHaveBeenCalledWith("[Zeros] leftovers of deleted chats: removed=0 kept=2");
});

it("keeps a chat that only Undo knows, also without another repository in the folder", async () => {
  leave("undo", { undo: repo });
  removeRepoByRoot(repo);
  await pass();
  expect(texts()).toEqual(["undo"]);
});

it("keeps the chat of a removed repository that has a workspace inside", async () => {
  insertWorkspace({ ...workspace("inside"), path: path.join(repo, "worktrees", "inside") });
  leave("outer", { turn: { workspaceId: "local-main", folder: repo } });
  removeRepoByRoot(repo);
  await pass();
  expect(texts()).toEqual(["outer"]);
});

it.each([["is new in Zeros", false], ["was added before", true]])("keeps the chat of a repository that only moved, until it is removed (its folder %s)", async (_name, added) => {
  const moved = path.join(base, "moved");
  leave("turn", { turn: { workspaceId: "local-main", folder: repo } });
  leave("newer", { turn: { workspaceId: repo, folder: path.join(repo, "docs") } });
  renameSync(repo, moved);
  if (added) upsertRepoByRoot({ repoRoot: moved });
  openZerosDb().transaction(() => moveRepoRoot(repo, moved, "repo"))();
  await pass();
  expect(texts()).toEqual(["newer", "turn"]);
  openZerosDb().prepare("DELETE FROM janitor_state WHERE key = 'chat-leftovers'").run();
  removeRepoByRoot(moved);
  await pass();
  expect(texts()).toEqual([]);
});

it("goes on where it was interrupted, and runs only once", async () => {
  for (const id of ["a", "b", "c"]) leave(id, { turn: removed(), messages: Array.from({ length: 250 }, (_, i) => say(`${id}-${i}`, "zebrafish")) });
  const controller = new AbortController();
  const running = pass({ signal: controller.signal });
  await vi.waitFor(() => expect(texts().length).toBeLessThan(3), { interval: 1 });
  controller.abort();
  await expect(running).rejects.toThrow();
  expect(texts().length).toBeGreaterThan(0);
  await pass();
  expect(texts()).toEqual([]);
  // A paired device deletes a chat later: that text stays, as before.
  leave("later", { turn: removed() });
  await pass();
  expect(texts()).toEqual(["later"]);
});

it("never leaves a chat in the list without its messages when it comes back in the middle", async () => {
  for (const id of ["a", "b"]) leave(id, { turn: removed(), messages: Array.from({ length: 250 }, (_, i) => say(`${id}-${i}`, "zebrafish")) });
  const count = (id: string) => (openZerosDb().prepare("SELECT count(*) n FROM chat_messages WHERE chat_id = ?").get(id) as { n: number }).n;
  const running = pass();
  await vi.waitFor(() => expect(count("a")).toBeLessThan(250), { interval: 1 });
  bulkUpsertChats([chat("a", repo), chat("b", repo)]);
  const back = listChats().map(item => item.id);
  expect(back).toContain("b");
  await running;
  expect(listChats().map(item => item.id)).toEqual(back);
  for (const id of back) expect([id, count(id)]).toEqual([id, 250]);
});

it("does not take a chat that came back", async () => {
  leave("back", { turn: removed() });
  bulkUpsertChats([chat("back", repo)]);
  await pass();
  expect(texts()).toEqual(["back"]);
});

it("makes the file smaller once, when that frees a lot and no agent works", async () => {
  const filler = "lorem ipsum ".repeat(20_000);
  for (let i = 0; i < 2; i++) leave(`big-${i}`, { turn: removed(), messages: Array.from({ length: 250 }, (_, n) => say(`${i}-${n}`, filler)) });
  upsertChat(chat("kept", repo));
  upsertChatMessagesBulk("kept", [say("kept-1", "zebrafish")]);
  const size = () => { openZerosDb().pragma("wal_checkpoint(TRUNCATE)"); return statSync(zerosDbFile()).size; };
  const before = size();
  expect(before).toBeGreaterThan(110 * 1024 ** 2);
  let working = true, asked = 0;
  const running = pass({ idle: () => { asked++; return !working; } });
  await vi.waitFor(() => expect(asked).toBeGreaterThan(3), { timeout: 20_000 });
  expect(size()).toBe(before);
  working = false;
  await running;
  expect(size()).toBeLessThan(before / 4);
  expect(texts()).toEqual(["kept"]);
  openZerosDb().prepare("INSERT INTO chat_messages_fts(chat_messages_fts, rank) VALUES('integrity-check', 1)").run();
}, 40_000);

it("leaves the file as it is when little would be won", async () => {
  leave("small", { turn: removed() });
  const exec = vi.spyOn(openZerosDb(), "exec");
  await pass();
  expect(exec).not.toHaveBeenCalledWith("VACUUM");
});
