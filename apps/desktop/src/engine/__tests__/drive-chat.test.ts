import { setDrivePlatform } from "./drive-platform";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { openZerosDb, setZerosDbPathForTesting } from "../db/database";
import { projectForRoot, upsertRepoByRoot } from "../db/projects";
import { openDriveStore } from "../drive/store";
import { handleDrive } from "../drive/window";
let root: string, drive: string;
const store = () => openDriveStore()!;
const path = "MEMORY.md";
const edit = async (text: string, chatId = "one") =>
  (
    await store().save(
      drive,
      path,
      Buffer.from(text),
      store().byPath(drive, path)?.id ?? null,
      { who: "agent", chatId },
      randomUUID(),
    )
  ).newest!;
const record = (chat: string, from: number, to: number) =>
  openZerosDb()
    .prepare(
      "INSERT OR REPLACE INTO drive_turns SELECT ?, 'turn',file_id,number,?,? FROM drive_versions WHERE chat_id=? AND change BETWEEN ? AND ?",
    )
    .run(chat, from + 1, to, chat, from + 1, to);
const changes = async (chatId = "one") => {
  if (chatId !== "right") record(chatId, 0, store().details(drive)!.counter);
  const answer = await handleDrive("drive.chatChanges", { chatId, turnId: "turn" }, true);
  if (!("changes" in answer)) throw Error("missing changes");
  return answer.changes;
};
const undo = (params: object) => handleDrive("drive.undoChange", { ...params }, true);
const read = async () => String(await store().read(store().byPath(drive, path)!.id));
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "drive-chat-"));
  vi.stubEnv("ZEROS_DATA_DIR", root);
  setDrivePlatform("darwin");
  setZerosDbPathForTesting(join(root, "zeros.db"));
  upsertRepoByRoot({ repoRoot: root });
  drive = await store().project(projectForRoot(root)!.canonicalId);
});
afterEach(() => {
  setZerosDbPathForTesting(null);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
it("attributes the whole answer once and keeps a later agent's line across undo and redo", async () => {
  const before = await edit("start\n", "other");
  await edit("start\na\n");
  const after = await edit("start\na\nb\n");
  await edit("start\na\nb\nlater\n", "two");
  const list = await changes();
  expect(list).toMatchObject([{ path, before: before.id, after: after.id, kind: "changed" }]);
  const result = await undo(list[0]);
  expect(await read()).toBe("start\nlater\n");
  if (!("change" in result)) throw Error("no redo");
  await undo(result.change);
  expect(await read()).toBe("start\na\nb\nlater\n");
});
it("skips interleaved editors and refuses a conflicting reversal without writing", async () => {
  await edit("a", "other");
  await edit("b");
  const [change] = await changes();
  await edit("c", "two");
  expect(await undo(change)).toMatchObject({ available: false, reason: "conflict" });
  expect(store().list(drive)).toHaveLength(1);
  expect(await read()).toBe("c");
  await edit("d");
  expect(await changes()).toEqual([]);
});
it("reverses a creation and its deletion", async () => {
  await edit("a");
  const [add] = await changes();
  expect(add).toMatchObject({ before: null, kind: "added" });
  const deleted = await undo(add);
  if (!("change" in deleted)) throw Error("no undo");
  expect(store().list(drive)).toHaveLength(0);
  await undo(deleted.change);
  expect(await read()).toBe("a");
});
it("does not assign a shared minute of additions to the last writer", async () => {
  for (const chatId of ["one", "two"])
    await store().add(drive, path, Buffer.from(chatId), { chatId, who: "agent" }, randomUUID());
  const [second] = await changes("two");
  expect(String(await store().read(second.before!))).toBe("one\n");
  expect(String(await store().read(second.after))).toBe("one\ntwo\n");
});

it("uses the second writer's own save as the endpoint of a merge", async () => {
  const original = await edit("heading\nbody\n", "seed");
  await edit("heading\nbody\nleft\n", "left");
  const result = await store().save(
    drive,
    path,
    Buffer.from("title\nbody\n"),
    original.id,
    { who: "agent", chatId: "right" },
    randomUUID(),
  );
  expect(result.result).toBe("merged");
  record("right", 2, 4);
  const list = await changes("right");
  expect(list).toMatchObject([{ before: original.id, after: result.saved!.id }]);
  await undo(list[0]);
  expect(await read()).toBe("heading\nbody\nleft\n");
});

it("looks up the chat's versions without scanning other writers", async () => {
  const { turnChangesQuery } = await import("../drive/chat");
  const plan = openZerosDb()
    .prepare("EXPLAIN QUERY PLAN " + turnChangesQuery)
    .all("none", null, null) as { detail: string }[];
  const steps = plan.map((row) => row.detail);
  expect(steps).toContainEqual(expect.stringMatching(/SEARCH t USING PRIMARY KEY .*chat_id=/));
  expect(steps).toContainEqual(expect.stringMatching(/SEARCH v USING INDEX .*file_id=.*number=/));
});

it("recognizes a repeated conditional restore before checking the new head", async () => {
  const old = await edit("first");
  const current = await edit("second");
  const key = randomUUID();
  const restore = () => store().restore(drive, old.id, { who: "person" }, key, current.id);
  const first = await restore();
  expect(first.result).toBe("saved");
  expect(await restore()).toMatchObject({ result: "saved", saved: { id: first.saved!.id } });
  expect(store().historyCount(old.file_id)).toBe(3);
});
