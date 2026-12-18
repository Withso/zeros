import { expect, it, onTestFinished } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { repositoryFixture } from "../../../cloud-worker/src/workspace/__tests__/repository-fixture";
import { commandRunner } from "../../../cloud-worker/src/workspace/commands";
import { SyncService } from "../../../cloud-worker/src/workspace/sync-service";
import { SyncEngine, type SyncSource } from "../workspace-sync/engine";

it("mirrors real worker snapshots, Git bundles and follow-up batches when a device reopens the mirror", async () => {
  const fixture = await repositoryFixture();
  const folder = await mkdtemp(join(tmpdir(), "connected-"));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const worker = new SyncService(fixture.scope, commandRunner(fixture.root), () => {}, { bundleDirectory: fixture.state });
  onTestFinished(() => worker.dispose());
  const source: SyncSource = {
    snapshot: req => worker.handle("sync.snapshot", req) as ReturnType<SyncSource["snapshot"]>,
    read: req => worker.handle("sync.read", req) as ReturnType<SyncSource["read"]>,
    readBatch: req => worker.handle("sync.readBatch", req) as ReturnType<NonNullable<SyncSource["readBatch"]>>,
    batching: () => true,
    bootstrap: have => worker.handle("sync.bootstrap", have ? { have } : {}) as ReturnType<NonNullable<SyncSource["bootstrap"]>>,
    bundleRead: (id, offset, length) => worker.handle("sync.bundleRead", { id, offset, length }) as ReturnType<NonNullable<SyncSource["bundleRead"]>>,
  };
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
