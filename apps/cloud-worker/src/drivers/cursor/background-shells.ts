import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BACKGROUND_WORK_POLL_MS } from "../driver";
import { openOwnedTranscript, ownedTranscriptPath } from "../shared/transcript-file";
import { cursorProjectSlug } from "./subagent-transcript";

const ownerKey = "ZEROS_CURSOR_SHELL_OWNER";

async function processStart(pid: number): Promise<string | undefined> {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined);
  // The command name can contain spaces and parentheses. Field 22 is start time.
  const fields = stat?.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (fields && fields[0] !== "Z" && fields[0] !== "X") return fields[19];
}

/** One inventory per workspace/session host. Cursor 1.2 writes its native
 * background-shell PID to a project terminal record before returning the
 * spawn result. The public SDK event drops the PID. The host's unique
 * inherited marker separates our shells from other sessions and old records. */
export class CursorBackgroundShells {
  readonly environment = { [ownerKey]: randomUUID() };
  private readonly root: string;
  private readonly folder: string;
  private readonly shells = new Map<number, string>();
  private readonly examined = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private closed = false;
  get busy(): boolean { return this.shells.size > 0; }

  constructor(home: string, cwd: string, dataDir: string | undefined, private readonly changed: () => void) {
    const configured = dataDir?.trim() ? resolve(cwd, dataDir) : undefined;
    this.root = configured ?? home;
    this.folder = join(configured ?? join(home, ".cursor"), "projects", cursorProjectSlug(cwd), "terminals");
  }

  async afterTurn(): Promise<void> {
    if (this.closed) return;
    const files = await ownedTranscriptPath(this.root, this.folder).then(folder => readdir(folder)).catch(() => []);
    for (const file of files) {
      if (this.closed) return;
      if (/^\d{4,6}\.txt$/.test(file)) await this.register(file);
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.examined.clear();
    if (!this.busy) return;
    this.shells.clear();
    this.changed();
  }

  private async register(file: string): Promise<void> {
    const entry = await openOwnedTranscript(this.root, join(this.folder, file)).catch(() => undefined);
    if (!entry) return;
    let pid: number;
    try {
      // PID is the first field. Shell output and command text are irrelevant.
      const header = Buffer.alloc(40);
      const { bytesRead } = await entry.handle.read(header, 0, header.length, 0);
      pid = Number(/^---\npid: ([1-9]\d*)\n/.exec(header.toString("utf8", 0, bytesRead))?.[1]);
    } catch { return; }
    finally { await entry.handle.close().catch(() => {}); }
    if (this.closed || !Number.isSafeInteger(pid)) return;
    const key = `${entry.stat.ino}:${pid}`;
    if (this.examined.get(file) === key) return;
    this.examined.set(file, key);
    const start = await processStart(pid);
    if (!start) return;
    const environment = await readFile(`/proc/${pid}/environ`, "utf8").catch(() => undefined);
    if (!environment?.split("\0").includes(`${ownerKey}=${this.environment[ownerKey]}`) ||
        await processStart(pid) !== start || this.closed) return;
    const wasBusy = this.busy;
    this.shells.set(pid, start);
    if (!wasBusy) {
      this.schedule();
      this.changed();
    }
  }

  private schedule(): void {
    this.timer = setTimeout(() => void this.poll(), BACKGROUND_WORK_POLL_MS).unref();
  }

  private async poll(): Promise<void> {
    for (const [pid, start] of this.shells) {
      if (await processStart(pid) !== start && this.shells.get(pid) === start) this.shells.delete(pid);
    }
    if (this.closed) return;
    if (this.busy) this.schedule();
    else this.changed();
  }
}
