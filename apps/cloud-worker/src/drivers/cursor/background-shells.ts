import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BACKGROUND_WORK_POLL_MS } from "../driver";
import { openOwnedTranscript, ownedTranscriptPath } from "../shared/transcript-file";
import { cursorProjectSlug } from "./subagent-transcript";

const ownerKey = "ZEROS_CURSOR_SHELL_OWNER";

// null means the process is gone. An unreadable stat proves neither life nor exit.
async function processStart(pid: number): Promise<string | null | undefined> {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(error => error.code === "ENOENT" ? null : undefined);
  if (stat == null) return stat;
  // The command name can contain spaces and parentheses. Field 22 is start time.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (fields[0] === "Z" || fields[0] === "X") return null;
  return /^\d+$/.test(fields[19] ?? "") ? fields[19] : undefined;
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
  private retry?: NodeJS.Timeout;
  private retryMs = BACKGROUND_WORK_POLL_MS;
  private scan = Promise.resolve();
  private closed = false;
  get busy(): boolean { return this.shells.size > 0; }

  constructor(home: string, cwd: string, dataDir: string | undefined, private readonly changed: () => void) {
    const configured = dataDir?.trim() ? resolve(cwd, dataDir) : undefined;
    this.root = configured ?? home;
    this.folder = join(configured ?? join(home, ".cursor"), "projects", cursorProjectSlug(cwd), "terminals");
  }

  afterTurn(): Promise<void> {
    // A new turn can end while a retry is reading the previous turn's files.
    return this.scan = this.scan.then(() => this.look());
  }

  private async look(): Promise<void> {
    if (this.closed) return;
    clearTimeout(this.retry);
    const files = await ownedTranscriptPath(this.root, this.folder).then(folder => readdir(folder))
      .catch(error => error.code === "ENOENT" ? [] : undefined);
    let complete = files !== undefined;
    for (const file of files ?? []) {
      if (this.closed) return;
      if (/^\d{4,6}\.txt$/.test(file) && !await this.register(file)) complete = false;
    }
    if (this.closed) return;
    if (complete) this.retryMs = BACKGROUND_WORK_POLL_MS;
    else {
      this.retry = setTimeout(() => void this.afterTurn(), this.retryMs).unref();
      this.retryMs = Math.min(60_000, this.retryMs * 2);
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.retry);
    this.examined.clear();
    if (!this.busy) return;
    this.shells.clear();
    this.changed();
  }

  private async register(file: string): Promise<boolean> {
    const entry = await openOwnedTranscript(this.root, join(this.folder, file)).catch(() => undefined);
    if (!entry) return false;
    let pid: number;
    try {
      // PID is the first field. Shell output and command text are irrelevant.
      const header = Buffer.alloc(40);
      const { bytesRead } = await entry.handle.read(header, 0, header.length, 0);
      pid = Number(/^---\npid: ([1-9]\d*)\n/.exec(header.toString("utf8", 0, bytesRead))?.[1]);
    } catch { return false; }
    finally { await entry.handle.close().catch(() => {}); }
    if (this.closed || !Number.isSafeInteger(pid)) return false;
    const key = `${entry.stat.ino}:${pid}`;
    if (this.examined.get(file) === key) return true;
    const start = await processStart(pid);
    if (start === undefined || this.closed) return false;
    let owned = false;
    if (start !== null) {
      // A PID reused by another user has no readable environment for us.
      const environment = await readFile(`/proc/${pid}/environ`, "utf8").catch(error => error?.code === "EACCES" ? "" : undefined);
      if (environment === undefined || this.closed) return false;
      if (environment.split("\0").includes(`${ownerKey}=${this.environment[ownerKey]}`)) {
        const current = await processStart(pid);
        if (current === undefined || this.closed) return false;
        owned = current === start;
      }
    }
    this.examined.set(file, key);
    if (!owned || start === null) return true;
    const wasBusy = this.busy;
    this.shells.set(pid, start);
    if (!wasBusy) {
      this.schedule();
      this.changed();
    }
    return true;
  }

  private schedule(): void {
    this.timer = setTimeout(() => void this.poll(), BACKGROUND_WORK_POLL_MS).unref();
  }

  private async poll(): Promise<void> {
    for (const [pid, start] of this.shells) {
      const current = await processStart(pid);
      if (current !== undefined && current !== start && this.shells.get(pid) === start) this.shells.delete(pid);
    }
    if (this.closed) return;
    if (this.busy) this.schedule();
    else this.changed();
  }
}
