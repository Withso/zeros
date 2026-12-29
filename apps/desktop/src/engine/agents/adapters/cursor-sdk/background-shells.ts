import { readdir } from "node:fs/promises";
import path from "node:path";
import type { BackgroundTask } from "@zeros/protocol/agent-events";
import type { BackgroundTaskOutput } from "@zeros/protocol/messages";
import { endProcesses, readProcesses, type Processes } from "../shared/processes";
import { openOwnedTranscript, ownedTranscriptPath } from "../shared/transcript-file";
import { cursorProjectSlug } from "./subagent-transcript";

interface Shell { file: string; pid: number; start: string; task: BackgroundTask & { command: string } }

const POLL_MS = 5_000, HEADER_BYTES = 128 * 1024, OUTPUT_BYTES = 64 * 1024, KEPT = 20;
/** One field a line, a text in quotes. Some are only there sometimes, such as the title that the model gave the command. */
const HEADER = /^---\n((?:[a-z_]+: .*\n)+)---\n/;
const FOOTER = /\n---\nexit_code: [\s\S]{0,200}$/;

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
  private confirmed?: boolean;
  private retryMs = POLL_MS;

  get confirmedIdle(): boolean {
    return this.confirmed === true && !this.closed && !this.running.size && !this.stopping.size && !this.flight;
  }

  constructor(private readonly options: {
    onScanRecovered?(): void;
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
      try {
        while (this.again && !this.closed) {
          this.again = false;
          const recovering = this.confirmed === false;
          this.confirmed = false;
          const pid = this.options.cursor();
          const complete = await this.read();
          this.confirmed = complete && pid !== undefined && this.options.cursor() === pid;
          if (recovering && this.confirmed && !this.closed) this.options.onScanRecovered?.();
        }
      }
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
    if (this.closed) return;
    if (this.confirmed || this.running.size) this.retryMs = POLL_MS;
    // A known shell can outlive Cursor. Keep checking its own process even
    // when another terminal record cannot be read.
    if (this.running.size) {
      this.timer = setTimeout(() => void this.look(), this.options.pollMs ?? POLL_MS).unref();
      return;
    }
    if (this.confirmed || this.options.cursor() === undefined) return;
    this.timer = setTimeout(() => {
      if (this.options.cursor() !== undefined) void this.look();
    }, this.retryMs).unref();
    this.retryMs = Math.min(60_000, this.retryMs * 2);
  }

  private processes(): Promise<Processes> { return (this.options.processes ?? readProcesses)(); }

  private async read(): Promise<boolean> {
    const cursor = this.options.cursor();
    const files = cursor === undefined ? [] : await ownedTranscriptPath(this.root, this.folder).then(folder => readdir(folder)).catch(error => {
      if (error?.code === "ENOENT") return [];
      throw error;
    });
    let complete = true;
    const records = [];
    for (const file of files) if (/^\d{1,12}\.txt$/.test(file)) {
      const record = await this.record(file, true);
      // A partial header or failed read cannot prove that no shell is
      // running. Keep reconciling the other records for the task list.
      if (record === undefined) complete = false;
      if (record && !this.known(file, record.pid)) records.push({ file, ...record });
    }
    if (!records.length && !this.running.size) return complete;
    const processes = await this.processes();
    if (this.closed) return false;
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
    return complete;
  }

  private known(file: string, pid: number): boolean {
    return [...this.running.values(), ...this.ended.values()].some(shell => shell.file === file && shell.pid === pid);
  }

  /** null excludes a known old file. undefined leaves ownership unknown. */
  private async record(file: string, fresh = false) {
    const entry = await openOwnedTranscript(this.root, path.join(this.folder, file)).catch(() => undefined);
    if (!entry) return;
    try {
      if (fresh && entry.stat.mtimeMs < this.since) return null;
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

  private end({ pid, start }: Shell): Promise<void> {
    return endProcesses(async () => ({ processes: await this.processes(), found: [] }), new Map([[pid, start]]));
  }
}
