import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { CloneSnapshot } from "../../../shared/clone-progress";

const stages = {
  "Receiving objects": "receiving",
  "Resolving deltas": "unpacking",
  "Updating files": "writing",
  "Checking out files": "writing",
  "Filtering content": "writing",
} as const;

function bytes(amount: string, unit: string) {
  return Number(amount) * 1024 ** ["bytes", "KiB", "MiB", "GiB", "TiB"].indexOf(unit);
}

/** Only Git's own C-locale records supply figures. Remote output counts as
 * activity, but no text from the server is forwarded to the window. */
export class CloneProgress {
  readonly controller = new AbortController();
  current: CloneSnapshot = { stage: "connecting" };
  private last = Date.now();
  private sleeping = false;
  private local = false;
  private tail = "";
  private checking = false;
  private received = 0;
  checkout?: string;
  private timer = setInterval(() => {
    if (this.sleeping || this.local || this.controller.signal.aborted) return;
    const quiet = Math.floor((Date.now() - this.last) / 1000);
    if (this.checking || quiet < 5) return;
    if (this.checkout && (quiet >= 20 || quiet % 5 === 0)) void this.checkPack(this.checkout);
    else if (quiet >= 20) this.publish({ ...this.current, quiet });
  }, 1000).unref();

  constructor(private readonly send: (state: CloneSnapshot) => void) {}

  private publish(state: CloneSnapshot) {
    this.current = state;
    this.send(state);
  }

  // A large object can keep growing between Git's object-count reports.
  // Only consult the private checkout, and only when stderr has gone quiet.
  private async checkPack(checkout: string) {
    this.checking = true;
    try {
      const packs = path.join(checkout, ".git", "objects", "pack");
      const file = (await readdir(packs)).find(name => name.startsWith("tmp_pack_"));
      if (!file) return;
      const stat = await lstat(path.join(packs, file));
      if (!stat.isFile() || this.sleeping || this.local || !this.checkout || stat.size <= this.received) return;
      this.received = stat.size;
      this.last = Date.now();
      this.publish({ stage: "receiving", percent: this.current.percent, bytes: stat.size });
    } catch { /* The pack may not exist yet or Git may have renamed it. */ }
    finally {
      this.checking = false;
      const quiet = Math.floor((Date.now() - this.last) / 1000);
      if (quiet >= 20 && this.checkout && !this.sleeping && !this.local && !this.controller.signal.aborted) {
        this.publish({ ...this.current, quiet });
      }
    }
  }

  feed(chunk: string) {
    this.last = Date.now();
    const records = (this.tail + chunk).split(/[\r\n]/);
    this.tail = records.pop()!.slice(-512);
    let state: CloneSnapshot | undefined;
    for (const line of records) {
      const match = /^([A-Za-z ]+):\s*(\d{1,3})%/.exec(line);
      if (!match || !Object.hasOwn(stages, match[1])) continue;
      const stage = stages[match[1] as keyof typeof stages];
      const percent = Math.min(100, Number(match[2]));
      // Delta resolution and checkout can take minutes without any network I/O.
      this.local = stage !== "receiving" || (percent === 100 && line.includes("done."));
      state = { stage, percent };
      const size = /, ([\d.]+) (bytes|[KMGT]iB)(?: \| ([\d.]+) (bytes|[KMGT]iB)\/s)?/.exec(line);
      if (stage === "receiving" && size) {
        state.bytes = bytes(size[1], size[2]);
        this.received = Math.max(this.received, state.bytes);
        if (size[3]) state.speed = bytes(size[3], size[4]);
      }
    }
    if (state) this.publish(state);
    else if (this.current.quiet) this.publish({ ...this.current, quiet: undefined });
  }

  suspend() { this.sleeping = true; }
  resume() { this.sleeping = false; this.feed(""); }
  dispose() { this.checkout = undefined; clearInterval(this.timer); }
}
