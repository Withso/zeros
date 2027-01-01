import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { untilRealDisk } from "./real-disk";

async function wait(disks: string[], limit = 60_000) {
  const log: string[] = [];
  let looks = 0;
  await untilRealDisk("/home", { signal: new AbortController().signal, log: line => log.push(line), every: 1, limit,
    look: async () => disks[Math.min(looks++, disks.length - 1)]! });
  return { looks, log };
}

it("goes on at once on a real disk", async () => {
  expect(await wait(["ext2/ext3"])).toEqual({ looks: 2, log: ["home disk real setup disk=ext2/ext3>ext2/ext3 waited=0s"] });
});
it("waits while the home folder is loading, and while neither folder is in place", async () => {
  expect(await wait(["fuseblk", "fuseblk", "overlayfs", "unread", "ext2/ext3"])).toEqual({ looks: 6, log: ["home disk real setup disk=fuseblk>ext2/ext3 waited=0s"] });
});
it("goes on at its limit, and says so", async () => {
  const { looks, log } = await wait(["fuseblk"], 20);
  expect(looks).toBeGreaterThan(1);
  expect(log).toEqual(["home disk loading setup disk=fuseblk>fuseblk waited=0s"]);
});
it("ends with the worker, without a line", async () => {
  const stop = new AbortController(), log: string[] = [];
  const waiting = untilRealDisk("/home", { signal: stop.signal, log: line => log.push(line), look: async () => "fuseblk" });
  stop.abort();
  await waiting;
  expect(log).toEqual([]);
});
it.skipIf(process.platform !== "linux")("names the disk of a real folder", async () => {
  const log: string[] = [];
  await untilRealDisk(tmpdir(), { signal: new AbortController().signal, log: line => log.push(line), every: 1 });
  expect(log[0]).toMatch(/^home disk real setup disk=([\w/]+)>\1 waited=0s$/);
});
