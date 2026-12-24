import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { BackgroundTask } from "@zeros/protocol/agent-events";
import type { BackgroundTaskOutput } from "@zeros/protocol/messages";
import { openOwnedTranscript, ownedTranscriptPath } from "../shared/transcript-file";
import { cursorProjectSlug } from "./subagent-transcript";

export interface ProcessRow { parent: number; group: number; start: string }
type Processes = ReadonlyMap<number, ProcessRow>;
interface Shell { file: string; pid: number; start: string; task: BackgroundTask & { command: string } }

const POLL_MS = 5_000, HEADER_BYTES = 128 * 1024, OUTPUT_BYTES = 64 * 1024, KEPT = 20;
/** How long a command may take to end by itself, and how long to wait for the last of it. */
const FORCE_MS = 2_000, GIVE_UP_MS = 7_000;
/** One field a line, a text in quotes. Some are only there sometimes, such as the title that the model gave the command. */
const HEADER = /^---\n((?:[a-z_]+: .*\n)+)---\n/;
const FOOTER = /\n---\nexit_code: [\s\S]{0,200}$/;

/** Each by itself: on a Mac everything behind the first "=" is that column's heading. */
const COLUMNS = ["-A", ...["pid=", "ppid=", "pgid=", "stat=", "lstart="].flatMap(column => ["-o", column])];

export async function readProcesses(): Promise<Processes> {
  const { stdout } = await promisify(execFile)("/bin/ps", COLUMNS, { env: { LC_ALL: "C" }, timeout: 5_000, maxBuffer: 16 * 1024 * 1024 });
  const rows = new Map<number, ProcessRow>();
  for (const line of stdout.split("\n")) {
    const [pid, parent, group, state, ...start] = line.trim().split(/\s+/);
    if (state && !state.startsWith("Z")) rows.set(Number(pid), { parent: Number(parent), group: Number(group), start: start.join(" ") });
  }
  return rows;
}

function below(processes: Processes, pid: number, ancestor: number): boolean {
  const seen = new Set<number>();
  for (let at = processes.get(pid)?.parent; at && !seen.has(at); at = processes.get(at)?.parent) {
    if (at === ancestor) return true;
    seen.add(at);
  }
  return false;
}

/**
 * The commands one chat's Cursor keeps running in the background. The SDK names neither their process nor their end, but
 * writes a record of each, with its output, into the project's folder, which every chat there shares. A record outlives
 * its command and still says "running" then, so what counts is its process, below this chat's own Cursor.
 */
export class CursorBackgroundShells {
  private readonly running = new Map<string, Shell>();
  private readonly ended = new Map<string, Shell>();
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly root: string;
  private readonly folder: string;
  /** A file's time can be a moment behind the clock. */
  private readonly since = Date.now() - 1_000;
  private flight?: Promise<void>;
  private again = false;
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(private readonly options: {
    home: string; cwd: string; dataDir?: string; cursor(): number | undefined; changed(): void; processes?: () => Promise<Processes>; pollMs?: number;
  }) {
    const configured = options.dataDir?.trim() ? path.resolve(options.cwd, options.dataDir) : undefined;
    this.root = configured ?? options.home;
    this.folder = path.join(configured ?? path.join(options.home, ".cursor"), "projects", cursorProjectSlug(options.cwd), "terminals");
  }

  get tasks(): BackgroundTask[] { return [...this.running.values()].map(shell => shell.task); }

  /** Looks for new commands, and for those that ended. */
  look(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.again = true;
    return this.flight ??= (async () => {
      try { while (this.again && !this.closed) { this.again = false; await this.read(); } }
      catch { /* Without a list of processes nothing is known to have begun or ended. */ }
      finally { this.flight = undefined; this.schedule(); }
    })();
  }

  /** Ends the command and everything it started. */
  async stop(taskId: string): Promise<void> {
    const shell = this.running.get(taskId);
    if (!shell) {
      if (this.ended.has(taskId)) return;
      throw new Error("This command is no longer running.");
    }
    let stopping = this.stopping.get(taskId);
    if (!stopping) this.stopping.set(taskId, stopping = this.end(shell).finally(() => { this.stopping.delete(taskId); }));
    await stopping;
    await this.look();
  }

  async output(taskId: string): Promise<BackgroundTaskOutput> {
    const shell = this.running.get(taskId) ?? this.ended.get(taskId), record = shell && await this.record(shell.file);
    if (!shell || record?.pid !== shell.pid) throw new Error("This task's output is no longer available.");
    return { taskId, ...record.output };
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    const had = this.running.size > 0;
    this.running.clear();
    this.ended.clear();
    if (had) this.options.changed();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (this.running.size && !this.closed) this.timer = setTimeout(() => void this.look(), this.options.pollMs ?? POLL_MS).unref();
  }

  private processes(): Promise<Processes> { return (this.options.processes ?? readProcesses)(); }

  private async read(): Promise<void> {
    const cursor = this.options.cursor();
    const files = cursor === undefined ? [] : await ownedTranscriptPath(this.root, this.folder).then(folder => readdir(folder)).catch(() => []);
    const records = [];
    for (const file of files) if (/^\d{1,12}\.txt$/.test(file)) {
      const record = await this.record(file, true);
      if (record && !this.known(file, record.pid)) records.push({ file, ...record });
    }
    if (!records.length && !this.running.size) return;
    const processes = await this.processes();
    if (this.closed) return;
    let changed = false;
    for (const [taskId, shell] of this.running) if (processes.get(shell.pid)?.start !== shell.start) {
      this.running.delete(taskId);
      this.ended.set(taskId, shell);
      if (this.ended.size > KEPT) this.ended.delete(this.ended.keys().next().value!);
      changed = true;
    }
    for (const { file, pid, command, startedAt } of records) {
      const start = processes.get(pid)?.start;
      if (!start || !below(processes, pid, cursor!)) continue;
      const taskId = `cursor-shell-${file.slice(0, -4)}-${pid}`;
      this.running.set(taskId, { file, pid, start, task: { taskId, name: command, taskType: "cursor_shell", command, startedAt, updatedAt: Date.now() } });
      changed = true;
    }
    if (changed) this.options.changed();
  }

  private known(file: string, pid: number): boolean {
    return [...this.running.values(), ...this.ended.values()].some(shell => shell.file === file && shell.pid === pid);
  }

  /** `fresh`: nothing for one from before this chat's Cursor started. */
  private async record(file: string, fresh = false) {
    const entry = await openOwnedTranscript(this.root, path.join(this.folder, file)).catch(() => undefined);
    if (!entry) return;
    try {
      if (fresh && entry.stat.mtimeMs < this.since) return;
      const { size } = entry.stat, read = async (from: number, length: number) => {
        const bytes = Buffer.alloc(length);
        return bytes.subarray(0, (await entry.handle.read(bytes, 0, length, from)).bytesRead);
      };
      const head = (await read(0, Math.min(size, HEADER_BYTES))).toString("utf8"), found = HEADER.exec(head);
      if (!found) return;
      const [header, lines] = found as unknown as [string, string];
      const fields = new Map(lines.trimEnd().split("\n").map(line => [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2).trim()]));
      const pid = fields.get("pid") ?? "";
      let command = fields.get("command");
      if (!/^[1-9]\d{0,9}$/.test(pid) || command === undefined) return;
      try { command = String(JSON.parse(command)); } catch { /* As it is written. */ }
      const begins = Buffer.byteLength(header), from = Math.max(begins, size - OUTPUT_BYTES);
      let tail = fresh ? Buffer.alloc(0) : await read(from, size - from);
      // Not from the middle of a character.
      if (from > begins) while (tail.length && (tail[0]! & 0xc0) === 0x80) tail = tail.subarray(1);
      return { pid: Number(pid), command: command.trim() || "Background command", startedAt: Date.parse(fields.get("started_at") ?? "") || Date.now(),
        output: { output: tail.toString("utf8").replace(FOOTER, ""), totalBytes: size - begins, truncated: from > begins } };
    } catch { return; }
    finally { await entry.handle.close().catch(() => {}); }
  }

  private async end({ pid, start }: Shell): Promise<void> {
    const mine = new Map([[pid, start]]), told = new Set<number>(), began = Date.now();
    for (;;) {
      const processes = await this.processes(), alive = (id: number) => mine.has(id) && processes.get(id)?.start === mine.get(id);
      // What its programs start meanwhile is its own too, also in the group of one that ended: a number isn't given out again while its group lives.
      const group = (id: number) => mine.has(id) && (alive(id) || !processes.has(id));
      for (let grew = true; grew;) {
        grew = false;
        for (const [id, row] of processes)
          if (!mine.has(id) && (alive(row.parent) || row.group !== id && group(row.group))) { mine.set(id, row.start); grew = true; }
      }
      const left = [...mine.keys()].filter(alive), waited = Date.now() - began;
      if (!left.length) return;
      if (waited > GIVE_UP_MS) throw new Error("The command could not be stopped.");
      for (const id of left) if (waited > FORCE_MS || !told.has(id)) {
        told.add(id);
        try { process.kill(id, waited > FORCE_MS ? "SIGKILL" : "SIGTERM"); } catch { /* It ended. */ }
      }
      await delay(150);
    }
  }
}
