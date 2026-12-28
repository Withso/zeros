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
  start?: string;
  stopRequested?: boolean;
  file?: { path: string; dev: number; ino: number };
}

interface Options {
  pid: number;
  env: Record<string, string>;
  changed(update: BackgroundTasksUpdate): void;
  processes?(): Promise<Processes>;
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
  private timer?: NodeJS.Timeout;
  private flight?: Promise<void>;
  private again = false;
  private closed = false;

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
    const { shellID: taskId, pid } = metadata;
    if (this.live.has(taskId) || this.ended.has(taskId)) return;
    const now = Date.now();
    const shell: Shell = { pid, task: { taskId, name: command, command, taskType: "opencode_shell",
      startedAt: now, updatedAt: now, canOpen: false, canStop: false } };
    this.live.set(taskId, shell);
    void this.look();
    void this.verifyOutput(shell, update.content);
  }

  private publish(stoppedTaskIds?: string[]) {
    this.options.changed({ sessionUpdate: "background_tasks_update", waiting: false,
      tasks: [...this.live.values()].map(shell => shell.task), ...(stoppedTaskIds?.length ? { stoppedTaskIds } : {}) });
  }

  /** The path appears only in prose. Require the provider's directory,
   * opaque project key and exact structured shell ID before opening it. */
  private async verifyOutput(shell: Shell, content: unknown) {
    if (!this.root || !this.directory || !Array.isArray(content)) return;
    const text = part.safeParse(content[0]).data?.content.text;
    const path = text?.match(/^Output is streaming to: (.+)$/m)?.[1];
    const folder = path?.split("/").at(-2);
    if (!path || !folder || !/^[a-f0-9]{40}$/.test(folder) ||
        path !== join(this.directory, folder, shell.task.taskId + ".out")) return;
    try {
      const { handle, stat } = await openOwnedTranscript(this.root, path);
      await handle.close();
      if (this.closed || !this.live.has(shell.task.taskId)) return;
      shell.file = { path, dev: stat.dev, ino: stat.ino };
      shell.task = { ...shell.task, canOpen: true };
      if (shell.start) this.publish();
    } catch { /* An unavailable output file does not affect process ownership. */ }
  }

  async output(taskId: string): Promise<BackgroundTaskOutput> {
    const shell = this.live.get(taskId) ?? this.ended.get(taskId);
    const file = shell?.file;
    const unavailable = new Error("This task's output is no longer available.");
    if (!file || !this.root) throw unavailable;
    try {
      const { handle, stat } = await openOwnedTranscript(this.root, file.path);
      try {
        if (stat.dev !== file.dev || stat.ino !== file.ino) throw unavailable;
        const from = Math.max(0, stat.size - OUTPUT_BYTES);
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(stat.size - from), 0, stat.size - from, from);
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
        while (this.again && !this.closed) {
          this.again = false;
          const shells = [...this.live.entries()];
          const rows = await this.processes();
          if (this.closed) return;
          const stopped: string[] = [];
          let changed = false;
          for (const [id, shell] of shells) {
            const start = rows.get(shell.pid)?.start;
            if (!start || (shell.start && shell.start !== start)) {
              this.live.delete(id);
              this.ended.set(id, shell);
              if (this.ended.size > HISTORY) this.ended.delete(this.ended.keys().next().value!);
              if (shell.stopRequested) stopped.push(id);
              changed = true;
              continue;
            }
            const canStop = owned(rows, shell.pid, this.options.pid);
            if (!shell.start || shell.task.canStop !== canStop) {
              shell.start = start;
              shell.task = { ...shell.task, canStop };
              changed = true;
            }
          }
          if (changed) this.publish(stopped);
        }
      } catch {
        // A failed process read cannot prove an exit. Keep the row and retry.
        for (const shell of this.live.values()) {
          if (shell.task.canStop) shell.task = { ...shell.task, canStop: false };
        }
        if (!this.closed) this.publish();
      } finally {
        this.flight = undefined;
        clearTimeout(this.timer);
        if (this.hasWork && !this.closed) this.timer = setTimeout(() => void this.look(), POLL_MS).unref();
      }
    })();
  }

  async stop(id: string): Promise<void> {
    if (this.ended.has(id)) return;
    const shell = this.live.get(id);
    const failed = new Error("The command could not be stopped.");
    if (!shell?.start || !shell.task.canStop) throw failed;
    const start = shell.start;
    if (!this.stopping.has(id)) {
      const stop = endProcesses(async () => {
        const processes = await this.processes();
        if (this.closed) throw failed;
        if (processes.get(shell.pid)?.start === start) {
          if (!owned(processes, shell.pid, this.options.pid)) throw failed;
          shell.stopRequested = true;
        }
        return { processes, found: [] };
      }, new Map([[shell.pid, start]])).catch(() => {
        shell.stopRequested = false;
        throw failed;
      })
        .finally(async () => { await this.look(); this.stopping.delete(id); });
      this.stopping.set(id, stop);
    }
    await this.stopping.get(id);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    const stopped = [...this.live.keys()];
    this.live.clear();
    this.ended.clear();
    this.inputs.clear();
    if (stopped.length) this.publish(stopped);
  }
}
