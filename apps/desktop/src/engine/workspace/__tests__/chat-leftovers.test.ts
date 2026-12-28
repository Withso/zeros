import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bulkUpsertChats, deleteChat, listChats, upsertChat, type ChatRow } from "../../db/chats";
import { openZerosDb, zerosDbFile } from "../../db/database";
import { searchMessages, upsertChatMessagesBulk } from "../../db/messages";
import { removeRepoByRoot, upsertRepoByRoot } from "../../db/projects";
import { deleteTurnsForChat, startTurn } from "../../db/turns";
import { closeState, setStateRootForTesting } from "../../git";
import { insertWorkspace, worktreesRoot } from "../../git/state";
import type { Workspace } from "../../git/types";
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
  deleteChatLeftovers({ signal: new AbortController().signal, idle: () => true, idleCheckMs: 1, ...over });
/** What deleting a chat did until now. */
const leave = (id: string, folder: string, ...messages: ReturnType<typeof say>[]) => {
  upsertChat(chat(id, folder));
  upsertChatMessagesBulk(id, messages.length ? messages : [say(`${id}-1`, "zebrafish")]);
  deleteTurnsForChat(id);
  deleteChat(id);
};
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
  leave("gone", path.join(worktreesRoot(), "repo", "removed"));
  upsertChat(chat("kept", repo));
  upsertChatMessagesBulk("kept", [say("kept-1", "zebrafish")]);
  upsertChatMessagesBulk("unsaved", [say("unsaved-1", "zebrafish")]);
  for (const id of ["gone", "kept", "unsaved", "other-app"]) copy(id);
  await pass();
  expect(texts()).toEqual(["kept", "unsaved"]);
  expect(copies()).toEqual(["kept", "other-app", "unsaved"]);
  expect(listChats().map(item => item.id)).toEqual(["kept"]);
});

it("looks for file copies in a removed repository too", async () => {
  leave("gone", repo);
  copy("gone");
  removeRepoByRoot(repo);
  await pass();
  expect(copies()).toEqual([]);
});

it("leaves the text of a chat whose workspace is still in Zeros, and counts it", async () => {
  const live = workspace("live");
  insertWorkspace(live);
  const removed = path.join(worktreesRoot(), "repo", "removed");
  leave("turn", live.path);
  startTurn({ chatId: "turn", turnId: "t", workspaceId: "live", folder: live.path, agentId: null, summary: null, startedAt: 1, preSnapshot: null });
  leave("tools", live.path, say("a", "zebrafish"), tool("b", path.join(live.path, "src", "a.ts")));
  leave("repository", repo, say("c", "zebrafish"), tool("d", path.join(repo, "a")));
  leave("removed", removed, say("e", "zebrafish"), tool("f", path.join(repo, "a")), tool("g", path.join(removed, "a.ts")));
  leave("unknown", live.path, say("h", "zebrafish"));
  copy("tools");
  copy("removed");
  await pass();
  expect(texts()).toEqual(["repository", "tools", "turn"]);
  expect(copies()).toEqual(["tools"]);
  expect(console.log).toHaveBeenCalledWith("[Zeros] leftovers of deleted chats: removed=2 kept-with-their-workspace=3");
});

it("goes on where it was interrupted, and runs only once", async () => {
  for (const id of ["a", "b", "c"]) leave(id, "/removed", ...Array.from({ length: 250 }, (_, i) => say(`${id}-${i}`, "zebrafish")));
  const controller = new AbortController();
  const running = pass({ signal: controller.signal });
  await vi.waitFor(() => expect(texts().length).toBeLessThan(3), { interval: 1 });
  controller.abort();
  await expect(running).rejects.toThrow();
  expect(texts().length).toBeGreaterThan(0);
  await pass();
  expect(texts()).toEqual([]);
  // A paired device deletes a chat later: that text stays, as before.
  leave("later", "/removed");
  await pass();
  expect(texts()).toEqual(["later"]);
});

it("does not take a chat that came back", async () => {
  leave("back", repo);
  bulkUpsertChats([chat("back", repo)]);
  await pass();
  expect(texts()).toEqual(["back"]);
});

it("makes the file smaller once, when that frees a lot and no agent works", async () => {
  const filler = "lorem ipsum ".repeat(20_000);
  for (let i = 0; i < 2; i++) leave(`big-${i}`, "/removed", ...Array.from({ length: 250 }, (_, n) => say(`${i}-${n}`, filler)));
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
  leave("small", "/removed");
  const exec = vi.spyOn(openZerosDb(), "exec");
  await pass();
  expect(exec).not.toHaveBeenCalledWith("VACUUM");
});
