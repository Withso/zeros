import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { LocalCommandMacResult } from "@zeros/protocol/local-commands";
import { WorkspaceCommandStartReplySchema, WorkspaceCommandStateSchema, type WorkspaceCommandRun } from "@zeros/protocol/workspace-commands";
import { equalJitter } from "../retry-jitter";
import { refusedCall, type LocalCommandCall } from "./client";

const CALL_TIMEOUT_MS = 10_000, WATCH_TIMEOUT_MS = 35_000, RESULT_TIMEOUT_MS = 60_000;

/** Runs the commands an agent in another workspace of the same person was allowed to run here (workspace-commands-v1).
 * The control plane holds the journal: starting one there comes first, so a crash after it is never followed by a second run. */
export class WorkspaceCommands {
  private readonly lifetime = new AbortController();
  private readonly tasks = new Set<Promise<void>>();
  private starting = false;
  private again = false;

  constructor(private readonly options: { call: LocalCommandCall; run(command: WorkspaceCommandRun, signal: AbortSignal): Promise<LocalCommandMacResult>;
    /** Holds a runtime replacement or archive off until released. */
    admit(): (() => void) | Promise<() => void>; changed(): void }) {}

  get busy(): boolean { return this.tasks.size > 0; }

  /** The control plane said that one waits. */
  hint(): void {
    if (this.lifetime.signal.aborted) return;
    if (this.starting) { this.again = true; return; }
    this.starting = true;
    this.track(this.startAll().finally(() => {
      this.starting = false;
      if (this.again) { this.again = false; this.hint(); }
    }));
  }
  async dispose(): Promise<void> { this.lifetime.abort(); await Promise.allSettled(this.tasks); }

  private track(work: Promise<void>): void {
    const task = work.catch(() => {}).finally(() => { this.tasks.delete(task); this.options.changed(); });
    this.tasks.add(task); this.options.changed();
  }
  /** Until it is answered; undefined once refused or this worker stops. */
  private async settled<T>(attempt: () => Promise<T>, signal: AbortSignal): Promise<T | undefined> {
    for (let tries = 0; !signal.aborted; tries++) {
      try { return await attempt(); }
      catch (error) {
        if (refusedCall(error)) return undefined;
        await delay(equalJitter(Math.min(5_000, 250 * 2 ** Math.min(tries, 5))), undefined, { signal }).catch(() => {});
      }
    }
    return undefined;
  }
  /** A committed runtime replacement never admits again, and Stop must not wait for it. */
  private async admitted(signal: AbortSignal): Promise<(() => void) | undefined> {
    const admission = Promise.resolve(this.options.admit()), stopped = new Promise<undefined>(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
    const leave = await Promise.race([admission, stopped]);
    if (!leave) void admission.then(late => late(), () => {});
    return leave;
  }
  private async startAll(): Promise<void> {
    const { signal } = this.lifetime;
    while (!signal.aborted) {
      const leave = await this.admitted(signal);
      if (!leave) return;
      let running = false;
      try {
        const startId = randomUUID();
        const reply = await this.settled(async () => WorkspaceCommandStartReplySchema.parse(await this.options.call("POST", "workspace-commands/start", { startId }, CALL_TIMEOUT_MS, signal)), signal);
        if (!reply?.command) return;
        running = true;
        this.track(this.execute(reply.command).finally(leave));
      } finally { if (!running) leave(); }
    }
  }
  private async execute(command: WorkspaceCommandRun): Promise<void> {
    const path = `workspace-commands/${command.workspaceId}/${command.requestId}`, done = new AbortController();
    const stop = new AbortController(), watching = AbortSignal.any([this.lifetime.signal, done.signal]);
    const watch = (async () => {
      while (!watching.aborted) {
        const state = await this.settled(async () => WorkspaceCommandStateSchema.parse(await this.options.call("GET", path, undefined, WATCH_TIMEOUT_MS, watching)), watching);
        if (!state?.running) { if (!done.signal.aborted) stop.abort(); return; }
      }
    })();
    try {
      const result = await this.options.run(command, AbortSignal.any([this.lifetime.signal, stop.signal]))
        .catch((): LocalCommandMacResult => ({ outcome: "failed", error: "spawn_failed" }));
      done.abort();
      await this.settled(() => this.options.call("POST", `${path}/result`, result, RESULT_TIMEOUT_MS, this.lifetime.signal), this.lifetime.signal);
    } finally { done.abort(); await watch; }
  }
}
