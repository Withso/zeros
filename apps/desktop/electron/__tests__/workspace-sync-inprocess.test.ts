import { expect, it, onTestFinished, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { lstat, open, readFile, mkdtemp, rename, writeFile, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { repositoryFixture } from "../../../cloud-worker/src/workspace/__tests__/repository-fixture";
import { CheckedFiles } from "../../../cloud-worker/src/workspace/checked-files";
import { commandRunner } from "../../../cloud-worker/src/workspace/commands";
import { SyncService } from "../../../cloud-worker/src/workspace/sync-service";
import { SyncEngine, type SyncSource } from "../workspace-sync/engine";

// The Linux worker checks /proc/self/fd before and after each read. For the
// in-process Mac fixture, require the same open file as one of the two
// regular, single-link files that this test creates directly in the checkout.
async function checkFixtureFile(root: string, file: FileHandle) {
  const held = await file.stat({ bigint: true });
  if (held.isFile() && held.nlink === 1n) {
    for (const name of ["readme.txt", "new.txt"]) {
      const entry = await lstat(join(root, name), { bigint: true }).catch(() => null);
      if (entry?.isFile() && entry.dev === held.dev && entry.ino === held.ino) return;
    }
  }
  throw new Error("The fixture file is no longer in this checkout.");
}

async function mirrorFixture() {
  const fixture = await repositoryFixture();
  if (process.platform === "darwin") {
    const guard = vi.spyOn(CheckedFiles.prototype, "assertDescriptor").mockImplementation(file => checkFixtureFile(fixture.root, file));
    onTestFinished(() => { guard.mockRestore(); });
  }
  return fixture;
}

it("rejects a held Mac fixture file after it moves out of the checkout", async () => {
  const fixture = await repositoryFixture();
  const replacement = await mkdtemp(join(fixture.directory, "replacement-"));
  await writeFile(join(replacement, "readme.txt"), "initial\n", { flag: "wx" });
  const file = await open(join(fixture.root, "readme.txt"), "r");
  try {
    await checkFixtureFile(fixture.root, file);
    await rename(fixture.root, join(fixture.directory, "offline"));
    await rename(replacement, fixture.root);
    await expect(checkFixtureFile(fixture.root, file)).rejects.toThrow("no longer in this checkout");
  } finally { await file.close(); }
});

function workerSource(worker: SyncService): SyncSource {
  return {
    snapshot: req => worker.handle("sync.snapshot", req) as ReturnType<SyncSource["snapshot"]>,
    read: req => worker.handle("sync.read", req) as ReturnType<SyncSource["read"]>,
    readBatch: req => worker.handle("sync.readBatch", req) as ReturnType<NonNullable<SyncSource["readBatch"]>>,
    batching: () => true,
    bootstrap: have => worker.handle("sync.bootstrap", have ? { have } : {}) as ReturnType<NonNullable<SyncSource["bootstrap"]>>,
    bundleRead: (id, offset, length) => worker.handle("sync.bundleRead", { id, offset, length }) as ReturnType<NonNullable<SyncSource["bundleRead"]>>,
  };
}

it("mirrors real worker snapshots, Git bundles and follow-up batches when a device reopens the mirror", async () => {
  const fixture = await mirrorFixture();
  const folder = await mkdtemp(join(tmpdir(), "connected-"));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const worker = new SyncService(fixture.scope, commandRunner(fixture.root), () => {}, { bundleDirectory: fixture.state });
  onTestFinished(() => worker.dispose());
  const source = workerSource(worker);
  const identity = { workspaceId: randomUUID(), accountId: randomUUID(), deviceId: randomUUID() };
  const open = () => SyncEngine.open(folder, identity);
  const original = await open();
  expect(await original.pull(source)).toMatchObject({ state: "in_sync", git: "ok", problems: [] });
  expect(await readFile(join(folder, "readme.txt"), "utf8")).toBe("initial\n");
  await writeFile(join(fixture.root, "readme.txt"), "edited\n");
  await fixture.git("commit", "-am", "second");
  worker.changed();
  const resumed = await open();
  await expect.poll(async () => {
    await resumed.pull(source);
    return readFile(join(folder, "readme.txt"), "utf8");
  }, { timeout: 10_000 }).toBe("edited\n");
  expect(await resumed.pull(source)).toMatchObject({ state: "in_sync", git: "ok", problems: [] });
}, 30_000);

it.each(["watch loss", "worker restart"])("resumes from the remounted checkout after 13 hours and a %s", async event => {
  const fixture = await mirrorFixture();
  const folder = await mkdtemp(join(tmpdir(), "connected-"));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  let now = Date.now();
  const identity = { workspaceId: randomUUID(), accountId: randomUUID(), deviceId: randomUUID() };
  const open = () => SyncEngine.open(folder, identity, { now: () => now });
  const start = () => new SyncService(fixture.scope, commandRunner(fixture.root), () => {}, { bundleDirectory: fixture.state, now: () => now });
  let worker = start();
  onTestFinished(() => worker.dispose());
  const original = await open();
  expect(await original.pull(workerSource(worker))).toMatchObject({ state: "in_sync", problems: [] });
  const before = original.position;
  const parked = join(fixture.directory, "offline");
  await rename(fixture.root, parked);
  now += 13 * 60 * 60_000;
  const resumed = await open();
  if (event === "worker restart") {
    worker.dispose();
    worker = start();
    // A new worker cannot list a missing checkout. This is not a deletion of every mirrored file.
    await expect(resumed.pull(workerSource(worker))).rejects.toMatchObject({ code: "SYNC_CHANGED" });
    expect(resumed.position).toEqual(before);
    expect(await readFile(join(folder, "readme.txt"), "utf8")).toBe("initial\n");
  } else {
    worker.lossy();
  }
  await writeFile(join(parked, "readme.txt"), "edited offline\n");
  await writeFile(join(parked, "new.txt"), "untracked\n");
  await rename(parked, fixture.root);
  const source = workerSource(worker);
  expect(await resumed.pull(source)).toMatchObject({ state: "in_sync", problems: [], stats: { kind: "full" } });
  expect(resumed.position.epoch).not.toBe(before.epoch);
  expect(await readFile(join(folder, "readme.txt"), "utf8")).toBe("edited offline\n");
  expect(await readFile(join(folder, "new.txt"), "utf8")).toBe("untracked\n");
  expect(await resumed.pull(source)).toMatchObject({ state: "in_sync", stats: { kind: "delta", files: 0, deletes: 0 } });
}, 30_000);
