import { expect, it, onTestFinished } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile, mkdtemp, rename, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { repositoryFixture } from "../../../cloud-worker/src/workspace/__tests__/repository-fixture";
import { commandRunner } from "../../../cloud-worker/src/workspace/commands";
import { SyncService } from "../../../cloud-worker/src/workspace/sync-service";
import { SyncEngine, type SyncSource } from "../workspace-sync/engine";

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
  const fixture = await repositoryFixture();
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
  const fixture = await repositoryFixture();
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
