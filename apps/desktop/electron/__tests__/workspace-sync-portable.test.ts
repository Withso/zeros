import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, onTestFinished } from "vitest";
import { SyncEngine, type SyncSource } from "../workspace-sync/engine";
import { admitEntries } from "../workspace-sync/paths";

const entry = (path: string, text: string) => ({
  path, sha256: createHash("sha256").update(text).digest("hex"), size: Buffer.byteLength(text), mode: 0o644, mtimeMs: 1,
});

it("keeps Windows device names, alternate streams and ambiguous spellings out of a Windows destination", () => {
  const names = ["CON", "aux.txt", "dir/COM2.bin", "com¹", "nul .js", "a/LPT3", "report:stream", "x.", "x ", "a/b?.ts",
    "C:/checkout", "a\t", "git~1/config", "ZEROS-~1/root.json"];
  const result = admitEntries([...names, "notes.md"].map(name => entry(name, "ok")), "win32");
  expect(result.admitted.map(e => e.path)).toEqual(["notes.md"]);
  expect(result.problems).toHaveLength(names.length);
  expect(admitEntries([entry("report:stream", "ok")], "linux").problems).toEqual([]);
});

it("pulls a binary and a text file, restarts, applies a delta, then refuses a different account", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sync-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const identity = { workspaceId: randomUUID(), accountId: randomUUID(), deviceId: randomUUID() };
  const epoch = randomUUID();
  const content = new Map([["notes/one.md", "one"], ["data.bin", "\u0000\u0001"]]);
  const source: SyncSource = {
    snapshot: async request => "seq" in request ? {
      epoch, seq: 2, changes: [entry("data.bin", content.get("data.bin")!)], deletes: ["notes/one.md"],
    } : { epoch, seq: 1, full: [...content].map(([name, text]) => entry(name, text)) },
    read: async ({ path }) => {
      const data = Buffer.from(content.get(path)!);
      return { base64: data.toString("base64"), bytes: data.length };
    },
  };
  await mkdir(join(root, "unrelated"));
  await expect(SyncEngine.open(root, identity)).rejects.toThrow();
  await rm(join(root, "unrelated"), { recursive: true });
  const initial = await SyncEngine.open(root, identity);
  expect(await initial.pull(source)).toMatchObject({ state: "in_sync", stats: { files: 2 } });
  expect(await readFile(join(root, "notes", "one.md"), "utf8")).toBe("one");
  expect(await readFile(join(root, "data.bin"))).toEqual(Buffer.from([0, 1]));
  const next = await SyncEngine.open(root, identity);
  content.set("data.bin", "updated");
  expect(await next.pull(source)).toMatchObject({ state: "in_sync", stats: { files: 1, deletes: 1 } });
  expect(await readFile(join(root, "data.bin"), "utf8")).toBe("updated");
  expect(await readdir(root)).not.toContain("notes");
  await expect(SyncEngine.open(root, { ...identity, accountId: randomUUID() })).rejects.toThrow();
});
