import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { setZerosDbPathForTesting } from "../db/database";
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
const changes = async (chatId = "one") => {
  const answer = await handleDrive("drive.chatChanges", { chatId, from: 0, to: Date.now() }, true);
  if (!("changes" in answer)) throw Error("missing changes");
  return answer.changes;
};
const undo = (params: object) => handleDrive("drive.undoChange", { ...params }, true);
const read = async () => String(await store().read(store().byPath(drive, path)!.id));
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "drive-chat-"));
  vi.stubEnv("ZEROS_DATA_DIR", root);
  vi.stubEnv("ZEROS_DRIVE_ENABLED", "1");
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
  expect(await changes("two")).toEqual([]);
});
