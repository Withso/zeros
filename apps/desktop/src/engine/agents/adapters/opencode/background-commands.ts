import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { BackgroundTask, BackgroundTasksUpdate } from "@zeros/protocol/agent-events";
import type { BackgroundTaskOutput } from "@zeros/protocol/messages";
import { endProcesses, readProcesses, type Processes } from "../shared/processes";
import { openOwnedTranscript } from "../shared/transcript-file";

const POLL_MS = 5_000, OUTPUT_BYTES = 64 * 1024, HISTORY = 20;
const input = z.object({ command: z.string().trim().min(1) });
const result = z.object({ metadata: z.object({
  status: z.literal("running"), shellID: z.string().regex(/^sh_[A-Za-z0-9]{1,100}$/), pid: z.number().int().gt(1).max(0x7fffffff),
}) });
const part = z.object({ type: z.literal("content"), content: z.object({ type: z.literal("text"), text: z.string() }) });

interface Shell {
  task: BackgroundTask;
  pid: number;
  shellId: string;
  start?: string;
  stopRequested?: boolean;
  outputPath?: string;
  file?: { path: string; dev: number; ino: number };
}

interface Options {
  pid: number;
  env: Record<string, string>;
  changed(update: BackgroundTasksUpdate): void;
  processes?(): Promise<Processes>;
}

// Share observations started together, never a cached snapshot for signalling.
const observations = new Map<() => Promise<Processes>, Promise<Processes>>();
function observeProcesses(read: () => Promise<Processes>) {
  const pending = observations.get(read);
  if (pending) return pending;
  const rows = read();
  observations.set(read, rows);
  queueMicrotask(() => observations.delete(read));
  return rows;
}

function owned(rows: Processes, pid: number, root: number): boolean {
  const seen = new Set<number>();
  for (let at = rows.get(pid)?.parent; at && !seen.has(at); at = rows.get(at)?.parent) {
    if (at === root) return rows.has(root);
    seen.add(at);
  }
  return false;
}

/** OpenCode reports the command in progress, then completes the tool while
 * the shell is still running. ACP doesn't send a matching shell exit. */
export class OpenCodeBackgroundCommands {
  private readonly inputs = new Map<string, string>();
  private readonly live = new Map<string, Shell>();
  private readonly ended = new Map<string, Shell>();
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly root: string | undefined;
  private readonly directory: string | undefined;
  private readonly processes: () => Promise<Processes>;
  private static readonly watching = new Set<OpenCodeBackgroundCommands>();
  private static timer?: NodeJS.Timeout;
  private flight?: Promise<void>;
  private again = false;
  private closed = false;
  private closing?: Promise<void>;

  /** One clock for all chats that have live shells. */
  private watch(enabled: boolean) {
    const group = OpenCodeBackgroundCommands;
    if (enabled) group.watching.add(this);
    else group.watching.delete(this);
    if (!group.watching.size) {
      clearInterval(group.timer);
      group.timer = undefined;
    } else if (!group.timer) {
      group.timer = setInterval(() => {
        for (const chat of group.watching) if (!chat.flight) void chat.look();
      }, POLL_MS).unref();
    }
  }

  constructor(private readonly options: Options) {
    const { HOME, XDG_DATA_HOME } = options.env;
    this.root = XDG_DATA_HOME || HOME;
    const data = XDG_DATA_HOME || (HOME && join(HOME, ".local", "share"));
    this.directory = data && join(data, "opencode", "shell");
    this.processes = options.processes ?? readProcesses;
  }

  get hasWork() { return this.live.size > 0; }

  observe(id: string, update: Record<string, unknown>) {
    if (this.closed || update.name !== "shell") return;
    const command = input.safeParse(update.rawInput).data?.command ?? this.inputs.get(id);
    if (update.status !== "completed" && update.status !== "failed") {
      if (command) this.inputs.set(id, command);
      return;
    }
    this.inputs.delete(id);
    if (!command || update.status !== "completed") return;
    const metadata = result.safeParse(update.rawOutput).data?.metadata;
    if (!metadata) return;
    const { shellID: shellId, pid } = metadata;
    // A provider shell id names the output path. A row addresses one run
    // only, so a delayed Stop from an old row cannot reach its replacement.
    const taskId = randomUUID(), now = Date.now();
    const shell: Shell = { pid, shellId, task: { taskId, name: command, command, taskType: "opencode_shell",
      startedAt: now, updatedAt: now, canOpen: false, canStop: false } };
    const text = Array.isArray(update.content) && part.safeParse(update.content[0]).data?.content.text;
    shell.outputPath = text ? text.match(/^Output is streaming to: (.+)$/m)?.[1] : undefined;
    this.live.set(taskId, shell);
    void this.look();
  }

  private publish(stoppedTaskIds?: string[]) {
    this.options.changed({ sessionUpdate: "background_tasks_update", waiting: false,
      tasks: [...this.live.values()].filter(shell => shell.start).map(shell => shell.task), ...(stoppedTaskIds?.length ? { stoppedTaskIds } : {}) });
  }

  /** The path appears only in prose. Require the provider's directory,
   * opaque project key and exact structured shell ID before opening it. */
  private async verifyOutput(shell: Shell) {
    if (!this.root || !this.directory) return;
    const path = shell.outputPath;
    const folder = path?.split("/").at(-2);
    if (!path || !folder || !/^[a-f0-9]{40}$/.test(folder) ||
        path !== join(this.directory, folder, shell.shellId + ".out")) return;
    try {
      const { handle, stat } = await openOwnedTranscript(this.root, path);
      await handle.close();
      if (this.closed || shell.outputPath !== path || !this.live.has(shell.task.taskId)) return;
      shell.file = { path, dev: stat.dev, ino: stat.ino };
      shell.task = { ...shell.task, canOpen: true };
      this.publish();
    } catch { /* An unavailable output file does not affect process ownership. */ }
  }

  async output(taskId: string): Promise<BackgroundTaskOutput> {
    const shell = this.live.get(taskId) ?? this.ended.get(taskId);
    const file = shell?.file;
    const unavailable = new Error("This task's output is no longer available.");
    if (!shell?.start || !file || !this.root) throw unavailable;
    try {
      const { handle, stat } = await openOwnedTranscript(this.root, file.path);
      try {
        if (stat.dev !== file.dev || stat.ino !== file.ino) throw unavailable;
        const from = Math.max(0, stat.size - OUTPUT_BYTES);
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(stat.size - from), 0, stat.size - from, from);
        if (shell.file !== file) throw unavailable;
        return { taskId, output: buffer.toString("utf8", 0, bytesRead), totalBytes: stat.size, truncated: from > 0 };
      } finally { await handle.close(); }
    } catch {
      if (this.live.get(taskId) === shell && shell.file === file) {
        shell.file = undefined;
        shell.task = { ...shell.task, canOpen: false };
        this.publish();
      }
      throw unavailable;
    }
  }

  look(): Promise<void> {
    if (this.closed || !this.hasWork) return Promise.resolve();
    this.again = true;
    return this.flight ??= (async () => {
      try {
        while (this.again) {
          this.again = false;
          const shells = [...this.live.entries()];
          const rows = await observeProcesses(this.processes);
          const stopped: string[] = [];
          let changed = false;
          for (const [id, shell] of shells) {
            if (this.stopping.has(id)) continue;
            const start = rows.get(shell.pid)?.start;
            const canStop = !!start && owned(rows, shell.pid, this.options.pid);
            if (!shell.start) {
              const previous = [...this.live.values(), ...this.ended.values()].filter(other =>
                other.start && other.shellId === shell.shellId);
              if (!canStop || previous.some(other => other.pid === shell.pid && other.start === start)) {
                this.live.delete(id);
                changed = true; // Re-arm idle cleanup if no confirmed command remains.
                continue;
              }
              // OpenCode can reuse the same file in place for another run.
              for (const old of previous) {
                old.outputPath = old.file = undefined;
                old.task = { ...old.task, canOpen: false };
              }
              if (!this.closed) void this.verifyOutput(shell);
            }
            if (!start || (shell.start && shell.start !== start)) {
              this.live.delete(id);
              this.ended.set(id, shell);
              if (this.ended.size > HISTORY) this.ended.delete(this.ended.keys().next().value!);
              if (shell.stopRequested) stopped.push(id);
              changed = true;
              continue;
            }
            if (!shell.start || shell.task.canStop !== canStop) {
              shell.start = start;
              shell.task = { ...shell.task, canStop };
              changed = true;
            }
          }
          if (changed && !this.closed) this.publish(stopped);
        }
      } catch {
        // A failed process read cannot prove an exit. Keep the row and retry.
        for (const shell of this.live.values()) {
          if (shell.task.canStop) shell.task = { ...shell.task, canStop: false };
        }
        if (!this.closed) this.publish();
      } finally {
        this.flight = undefined;
        this.watch(this.hasWork && !this.closed);
      }
    })();
  }

  async stop(id: string): Promise<void> {
    if (this.ended.has(id)) return;
    const shell = this.live.get(id);
    const failed = new Error("The command could not be stopped.");
    if (!shell?.start || (!this.closed && !shell.task.canStop)) throw failed;
    const start = shell.start;
    if (!this.stopping.has(id)) {
      const stop = endProcesses(async () => {
        const processes = await this.processes();
        if (processes.get(shell.pid)?.start !== start) return { processes, found: [] };
        // After a provider crash the verified shell can already be reparented.
        // Its original start time is still required, including during teardown.
        if ((!this.closed || processes.has(this.options.pid)) && !owned(processes, shell.pid, this.options.pid)) throw failed;
        shell.stopRequested = true;
        return { processes, found: [shell.pid] };
      }).catch(() => {
        shell.stopRequested = false;
        throw failed;
      }).finally(async () => {
        this.stopping.delete(id);
        await this.look();
      });
      this.stopping.set(id, stop);
    }
    await this.stopping.get(id);
  }

  async stopAll(): Promise<void> {
    await this.flight;
    const results = await Promise.allSettled([...this.live].filter(([, shell]) => shell.start).map(([id]) => this.stop(id)));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  close(): Promise<void> {
    this.closed = true;
    this.watch(false);
    return this.closing ??= this.stopAll().then(() => {
      const hadWork = this.hasWork;
      const stopped = [...this.live].filter(([, shell]) => shell.stopRequested).map(([id]) => id);
      this.live.clear();
      this.ended.clear();
      this.inputs.clear();
      if (hadWork) this.publish(stopped);
    }).catch(error => {
      this.closing = undefined;
      throw error;
    });
  }
}
