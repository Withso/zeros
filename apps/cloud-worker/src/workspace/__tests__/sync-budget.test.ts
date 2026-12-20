import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SyncBudget } from "../sync-budget";
import { SyncTracker } from "../sync-tracker";

// sync-repositories-v1: one mirror's totals, shared by a workspace's repositories in position order.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function repositories(totals: { files: number; bytes: number }, count = 3) {
  const budget = new SyncBudget(totals), scans: Promise<boolean>[] = [];
  const repos = await Promise.all(Array.from({ length: count }, async (_, position) => {
    const root = await mkdtemp(join(tmpdir(), "sync-budget-")); cleanups.push(() => rm(root, { recursive: true, force: true }));
    let listed: string[] = [];
    const tracker: SyncTracker = new SyncTracker({ root, list: async () => listed,
      allowance: () => budget.allowance(position), onMeasured: () => budget.measured(position) });
    const repo = { rescans: 0 };
    budget.add(position, { usage: () => tracker.usage(), stoppedAllowance: () => tracker.stoppedAllowance(),
      changed: () => { repo.rescans++; scans.push(tracker.refresh()); } });
    const put = async (path: string, text: string) => { await writeFile(join(root, path), text); if (!listed.includes(path)) listed.push(path); };
    const remove = async (path: string) => { await unlink(join(root, path)); listed = listed.filter(item => item !== path); };
    return Object.assign(repo, { tracker, put, remove });
  }));
  /** Every rescan the budget started, until none is left. */
  const settle = async () => { while (scans.length) await Promise.all(scans.splice(0)); };
  return { budget, repos, settle };
}

it("stops the first repository that would cross a total, keeps the ones before it, and admits it again once they shrink", async () => {
  const { repos: [api, web, docs], settle } = await repositories({ files: 5, bytes: 10_000 });
  for (const name of ["a", "b", "c"]) await api!.put(name, "x");
  await web!.put("a", "x");
  await docs!.put("a", "x"); await docs!.put("b", "x");
  // Admission: each repository's first scan, in any order, settles to position order.
  expect((await docs!.tracker.snapshot({})).full).toHaveLength(2);
  expect((await web!.tracker.snapshot({})).full).toHaveLength(1);
  expect((await api!.tracker.snapshot({})).full).toHaveLength(3);
  await settle();
  expect((await api!.tracker.snapshot({})).stopped).toBeUndefined();
  expect((await web!.tracker.snapshot({})).stopped).toBeUndefined();
  expect(await docs!.tracker.snapshot({})).toMatchObject({ stopped: "too_many_files" });
  expect(docs!.tracker.usage()).toEqual({ files: 0, bytes: 0 });
  // After a deletion in an earlier repository, the later one is measured again and fits.
  await api!.remove("c");
  await api!.tracker.refresh(); await settle();
  const admitted = await docs!.tracker.snapshot({});
  expect(admitted.stopped).toBeUndefined();
  expect(admitted.full).toHaveLength(2);
  // Growth in an earlier repository stops the later one again; the earlier ones keep syncing.
  await web!.put("b", "x");
  await web!.tracker.refresh(); await settle();
  expect((await web!.tracker.snapshot({})).stopped).toBeUndefined();
  expect(await docs!.tracker.snapshot({})).toMatchObject({ stopped: "too_many_files" });
});

it("shares the byte total the same way, and lets a later repository that still fits keep syncing past a stopped one", async () => {
  const { repos: [api, web, docs], settle } = await repositories({ files: 100, bytes: 10 });
  await api!.put("a", "12345");
  await web!.put("a", "123456");
  await docs!.put("a", "1234");
  for (const repo of [api!, web!, docs!]) await repo.tracker.snapshot({});
  await settle();
  expect((await api!.tracker.snapshot({})).stopped).toBeUndefined();
  expect(await web!.tracker.snapshot({})).toMatchObject({ stopped: "too_many_bytes" });
  // A stopped repository counts nothing: 5 + 0 + 4 fits.
  expect((await docs!.tracker.snapshot({})).stopped).toBeUndefined();
});

it("records a batch when only another repository's change stops or admits one, so its client is told", async () => {
  const { repos: [api, web], settle } = await repositories({ files: 100, bytes: 10 }, 2);
  await api!.put("a", "12345");
  await web!.put("a", "1234");
  for (const repo of [api!, web!]) await repo.tracker.snapshot({});
  await settle();
  const admitted = await web!.tracker.snapshot({});
  expect(admitted.stopped).toBeUndefined();
  // api grows past what web's only file leaves: web's own files are unchanged, yet it stops, as a new batch.
  await api!.put("a", "1234567");
  expect(await api!.tracker.refresh()).toBe(true);
  await settle();
  const stopped = await web!.tracker.snapshot({});
  expect(stopped).toMatchObject({ stopped: "too_many_bytes" });
  expect(stopped.seq).toBeGreaterThan(admitted.seq);
  // api shrinks again: web is admitted again, as another batch, with nothing of its own changed.
  await api!.put("a", "1");
  await api!.tracker.refresh(); await settle();
  const again = await web!.tracker.snapshot({ epoch: admitted.epoch, seq: admitted.seq });
  expect(again.stopped).toBeUndefined();
  expect(again.seq).toBeGreaterThan(stopped.seq);
  expect(again).toMatchObject({ changes: [], deletes: [] });
});

it("rescans a later repository only when an earlier one's change can stop or admit it", async () => {
  const { repos: [api, web], settle } = await repositories({ files: 100, bytes: 100 }, 2);
  await api!.put("a", "12345");
  await web!.put("a", "1234");
  for (const repo of [api!, web!]) await repo.tracker.snapshot({});
  await settle();
  web!.rescans = 0;
  // Edits in api that leave web within its allowance rescan only api.
  for (const text of ["123456", "1234567890", "12"]) { await api!.put("a", text); await api!.tracker.refresh(); await settle(); }
  await api!.put("b", "x"); await api!.tracker.refresh(); await settle();
  expect(web!.rescans).toBe(0);
  expect((await web!.tracker.snapshot({})).stopped).toBeUndefined();
  // One that leaves web less than it holds rescans and stops it; a later edit that still leaves too little does not.
  await api!.put("a", "x".repeat(97)); await api!.tracker.refresh(); await settle();
  expect(web!.rescans).toBe(1);
  expect(await web!.tracker.snapshot({})).toMatchObject({ stopped: "too_many_bytes" });
  await api!.put("a", "x".repeat(98)); await api!.tracker.refresh(); await settle();
  expect(web!.rescans).toBe(1);
  // Room growing past the allowance it stopped at rescans it, and it is admitted again.
  await api!.put("a", "1"); await api!.tracker.refresh(); await settle();
  expect(web!.rescans).toBe(2);
  expect((await web!.tracker.snapshot({})).stopped).toBeUndefined();
});

it("leaves a single repository's tracker with its own limits", async () => {
  const root = await mkdtemp(join(tmpdir(), "sync-budget-")); cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "a"), "x"); await writeFile(join(root, "b"), "x");
  const tracker = new SyncTracker({ root, list: async () => ["a", "b"], limits: { totalFiles: 1 } });
  expect(await tracker.snapshot({})).toMatchObject({ stopped: "too_many_files" });
});
