import { statfs } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const NAMES = new Map([[0x65735546, "fuseblk"], [0xef53, "ext2/ext3"], [0x58465342, "xfs"], [0x9123683e, "btrfs"], [0x794c7630, "overlayfs"]]);
/** The kind of file system a path is on, as `stat -f` names it. */
const diskOf = (path: string): Promise<string> => statfs(path)
  .then(({ type }) => NAMES.get(type >>> 0) ?? `0x${(type >>> 0).toString(16)}`, () => "unread");

/** Waits until the home folder is the real one, as a build does before its setups (the control plane's boat-disk.ts). A
 * started machine first shows it through a file system that loads it, then puts the real folder in its place. Seen twice,
 * because for a moment neither is there. After `limit` the work goes on all the same. */
export async function untilRealDisk(path: string, options: { signal: AbortSignal; log(line: string): void;
  look?: (path: string) => Promise<string>; every?: number; limit?: number }): Promise<void> {
  const { signal, log, look = diskOf, every = 1000, limit = 10 * 60_000 } = options, began = performance.now();
  for (let first: string | undefined, last: string | undefined; !signal.aborted;) {
    const disk = await look(path), waited = performance.now() - began;
    first ??= disk;
    const real = disk !== "fuseblk" && disk !== "unread" && disk === last;
    if (real || waited >= limit) {
      log(`home disk ${real ? "real" : "loading"} setup disk=${first}>${disk} waited=${Math.floor(waited / 1000)}s`);
      return;
    }
    last = disk;
    await delay(every, undefined, { signal }).catch(() => {});
  }
}
