// A turn that moves a file: its Changes view and its per-file diff present one
// rename, like the workspace Changes view does, while the stored turn keeps both
// paths so a reset still restores the old name and removes the new one.
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SessionStore } from "../../sessions/session-store";
import { ChatService } from "../chat-service";
import { TurnService } from "../turns";
import { repositoryFixture } from "./repository-fixture";

const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

async function setup() {
  const f = await repositoryFixture();
  await writeFile(join(f.root, "lines.txt"), lines);
  await f.git("add", "."); await f.git("commit", "-m", "lines");
  const store = await SessionStore.open(f.state, f.scope.key);
  const turns = new TurnService(store, f.scope);
  const chats = new ChatService(store, f.scope, async () => {}, turns);
  await store.upsert({ id: "chat", folder: f.root, agentId: "codex", createdAt: 1 });
  const turn = async (turnId: string, work: () => Promise<void>, authored: string[]) => {
    const { entry } = await store.enqueue("chat", { requestId: turnId, userMessageId: turnId, prompt: [{ type: "text", text: "Edit" }], startedAt: Date.now() });
    await store.claim("chat"); await turns.begin("chat", entry, "codex");
    await work();
    for (const path of authored) await store.fold("chat", { sessionId: "execution", update: { sessionUpdate: "tool_call",
      toolCallId: `${turnId}-${path}`, title: "Edit", kind: "edit", status: "completed", rawInput: { path } } });
    await store.finish("chat", turnId, { stopReason: "end_turn" });
    await turns.finish("chat", turnId, { status: "completed", stopReason: "end_turn" });
  };
  const view = (filePath?: string, oldFilePath?: string) => turns.historyDiff({ workspaceId: f.scope.key, history: { kind: "last-turn" },
    rawPatch: true, ...(filePath ? { filePath } : {}), ...(oldFilePath ? { oldFilePath } : {}) }) as Promise<{
    files: Array<{ path: string; oldPath?: string; status: string; additions: number; deletions: number }>; patch: string }>;
  const diff = async (turnId: string, path: string) => (await chats.handle("turns.diff", { chatId: "chat", turnId, path }) as { patch: string }).patch;
  return { ...f, store, turns, chats, turn, view, diff };
}

it("shows an edited rename as one renamed file with +1/−1 in the turn's Changes and diff", async () => {
  const f = await setup();
  await f.turn("edited", async () => {
    await rename(join(f.root, "lines.txt"), join(f.root, "moved.txt"));
    await writeFile(join(f.root, "moved.txt"), lines.replace("line 5\n", "line five\n"));
  }, ["lines.txt", "moved.txt"]);

  expect((await f.view()).files).toEqual([{ path: "moved.txt", oldPath: "lines.txt", status: "renamed", additions: 1, deletions: 1, binary: false }]);
  expect((await f.view("moved.txt", "lines.txt")).files).toMatchObject([{ path: "moved.txt", oldPath: "lines.txt", status: "renamed" }]);
  const patch = await f.diff("edited", "moved.txt");
  expect(patch).toContain("rename from lines.txt");
  expect(patch).toContain("rename to moved.txt");
  expect(patch).toContain("+line five");
  expect(patch).not.toContain("-line 1\n");

  // The stored turn keeps both names, so a reset restores the original file.
  expect(f.store.turnRecord("chat", "edited")?.files.map(file => file.path).sort()).toEqual(["lines.txt", "moved.txt"]);
  await f.chats.handle("turns.reset", { chatId: "chat", turnId: "edited", mode: "filesOnly" });
  await expect(readFile(join(f.root, "lines.txt"), "utf8")).resolves.toBe(lines);
  await expect(readFile(join(f.root, "moved.txt"), "utf8")).rejects.toThrow();
});

it("shows a pure rename with no churn, and the old path's diff as that rename", async () => {
  const f = await setup();
  await f.turn("pure", () => rename(join(f.root, "lines.txt"), join(f.root, "moved.txt")), ["lines.txt", "moved.txt"]);

  expect((await f.view()).files).toEqual([{ path: "moved.txt", oldPath: "lines.txt", status: "renamed", additions: 0, deletions: 0, binary: false }]);
  for (const path of ["moved.txt", "lines.txt"]) {
    const patch = await f.diff("pure", path);
    expect(patch).toContain("rename from lines.txt");
    expect(patch).not.toMatch(/^[+-]line/m);
  }
});

it("records no change for an identical rewrite, and keeps a real deletion and addition apart", async () => {
  const f = await setup();
  await f.turn("same", () => writeFile(join(f.root, "lines.txt"), lines), ["lines.txt"]);
  expect(f.store.turnRecord("chat", "same")?.files ?? []).toEqual([]);

  await f.turn("unrelated", async () => {
    await unlink(join(f.root, "readme.txt"));
    await writeFile(join(f.root, "notes.txt"), "something else entirely\n");
  }, ["readme.txt", "notes.txt"]);
  expect((await f.view()).files.map(({ path, status }) => ({ path, status })).sort((a, b) => a.path.localeCompare(b.path)))
    .toEqual([{ path: "notes.txt", status: "added" }, { path: "readme.txt", status: "deleted" }]);
  expect(await f.diff("unrelated", "notes.txt")).toContain("+something else entirely");
});
