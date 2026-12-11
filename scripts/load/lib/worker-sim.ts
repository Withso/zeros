// A simulated cloud worker: the REAL HybridTransport (hello, config, activity
// pulses, push-signal bridge, prompt long polls, history batches, GitHub token
// requests, turn events), driven by a light stand-in for CloudWorker. The
// stand-in replays CloudWorker's boot calls and the prompt inbox's request
// sequence (apps/cloud-worker/src/worker.ts configure(), prompt-inbox.ts) and
// fakes only the agent: a turn streams rows at the history cadence the
// control plane configures. No checkout, provider or terminal runs.
import { randomUUID, createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Recorder } from "./metrics.ts";

type Transport = {
  bootId: string;
  start(handlers: { open(): void | Promise<void>; frame(raw: unknown): Promise<void>; close(): void }): void;
  send(frame: Record<string, unknown>): Promise<boolean>;
  dispose(): Promise<void>;
  setPushSignals(on: boolean): void; setHistoryGzip(on: boolean): void; setTurnEvents(on: boolean): void; setLiveWaiting(on: boolean): void;
  promptRequest(operation: string, body: unknown, signal?: AbortSignal): Promise<unknown>;
  sendHistoryBatch(frames: Array<Record<string, unknown>>): Promise<boolean>;
  historyDigests(): Promise<unknown>;
  reportGithubCheckout(value: Record<string, unknown>): Promise<void>;
  reportEnvironment(value: Record<string, unknown>, signal?: AbortSignal): Promise<void>;
  environmentUpdates(known: readonly string[], waitMs: number, signal: AbortSignal): Promise<unknown>;
  reportSetup(value: Record<string, unknown>): Promise<void>;
  runtimeUpdate(value: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
};
type TransportModule = { HybridTransport: new (options: Record<string, unknown>) => Transport };
let transportModule: Promise<TransportModule> | undefined;
const loadTransport = () => transportModule ??= import(new URL("../../../apps/cloud-worker/src/hybrid-transport.ts", import.meta.url).href) as Promise<TransportModule>;

export type WorkerProfile = {
  /** Agent model: rows a running turn adds per history gather, and their size. */
  rowsPerGather: number; rowBytes: number;
  /** A busy workspace's background `git fetch` credential request (the worker's hold), and agent commits seen by the checkout poll. */
  githubTokenEveryMs: number; checkoutEveryMs: number;
};
export type WorkerConfigFrame = { t: "config"; loginRevision: string; pushSignals?: 1; historyBatch?: 1; historyGzip?: 1; turnEvents?: 1;
  liveWaiting?: 1; historyCadence?: string; environment?: { versionId: string }; environmentReload?: 1; runtimeUpdate?: 1;
  promptOutbox?: 1; historyDigest?: 1; historyReplacement?: 1; githubPullRequests?: 1; checkoutUpstream?: 1 };

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { const { port } = server.address() as net.AddressInfo; server.close(() => resolve(port)); });
  });
}
const sha = (value: string) => createHash("sha1").update(value).digest("hex");

export class WorkerSim {
  private transport?: Transport;
  private config?: WorkerConfigFrame;
  private readonly lifetime = new AbortController();
  private polling: AbortController | undefined;
  private hinted = true;
  private booted = false;
  private turns = 0;
  private checkoutSequence = 0;
  private readonly pendingGithub = new Map<string, () => void>();
  private chatSent = false;
  private history = Promise.resolve(true);
  readonly startedAt = Date.now();
  connectedAt: number | null = null;
  stopped = false;

  constructor(private readonly input: { workspaceId: string; apiUrl: string; runtimeSha256: string; token: string; directory: string;
    publicKeys: readonly string[]; profile: WorkerProfile; recorder: Recorder; fetch: typeof fetch; onPort(port: number): void;
    onStopped(): void }) {}

  async start(): Promise<void> {
    const { HybridTransport } = await loadTransport();
    mkdirSync(this.input.directory, { recursive: true, mode: 0o700 });
    const tokenFile = join(this.input.directory, "worker-token");
    writeFileSync(tokenFile, this.input.token, { mode: 0o600 });
    // The bridge listens where Boat's protected route points; the route proxy learns the port before hello.
    const port = await freePort();
    this.input.onPort(port);
    const transport = new HybridTransport({ apiUrl: this.input.apiUrl, workspaceId: this.input.workspaceId, runtimeSha256: this.input.runtimeSha256,
      tokenFile, publicKeys: this.input.publicKeys, port, fetch: this.input.fetch,
      onStatus: (status: string) => {
        this.input.recorder.event(`worker:${status}`);
        if (process.env.LOAD_DEBUG) process.stdout.write(`[worker ${this.input.workspaceId.slice(0, 8)}] status ${status}\n`);
        if (status === "connected" && this.connectedAt === null) { this.connectedAt = Date.now(); this.input.recorder.sample("wake:hello-ms", this.connectedAt - this.startedAt); }
        if (["unauthorized", "stopped", "protocol-error"].includes(status)) void this.stop();
      },
      log: (line: string) => { if (process.env.LOAD_DEBUG) process.stdout.write(`[worker ${this.input.workspaceId.slice(0, 8)}] ${line.slice(0, 300)}\n`); } });
    this.transport = transport;
    if (process.env.LOAD_DEBUG) {
      const target = transport as unknown as { failed(error: unknown): void };
      const failed = target.failed.bind(transport);
      target.failed = error => { process.stdout.write(`[worker ${this.input.workspaceId.slice(0, 8)}] failed: ${String((error as Error)?.stack ?? error).slice(0, 600)}\n`); failed(error); };
    }
    transport.start({
      open: () => {},
      frame: async raw => {
        try { await this.frame(raw as Record<string, unknown>); }
        catch (error) {
          this.input.recorder.error(`worker:frame-${String((raw as { t?: unknown })?.t)}`, error);
          if (process.env.LOAD_DEBUG) process.stdout.write(`[worker ${this.input.workspaceId.slice(0, 8)}] frame failed: ${String(error)}\n`);
          throw error;
        }
      },
      close: () => {},
    });
  }

  private async frame(message: Record<string, unknown>): Promise<void> {
    const transport = this.transport!;
    switch (message.t) {
      case "config": {
        const config = message as unknown as WorkerConfigFrame;
        transport.setLiveWaiting(config.liveWaiting === 1);
        transport.setHistoryGzip(config.historyBatch === 1 && config.historyGzip === 1);
        transport.setTurnEvents(config.historyBatch === 1 && config.turnEvents === 1);
        transport.setPushSignals(config.pushSignals === 1);
        this.config = config;
        if (!this.booted) { this.booted = true; void this.boot().catch(error => this.input.recorder.error("worker:boot", error)); }
        return;
      }
      case "prompts": this.hint(); return;
      case "reply": case "refusal": this.pendingGithub.get(String(message.id))?.(); this.pendingGithub.delete(String(message.id)); return;
      case "stop": await transport.send({ t: "stop-ack", id: message.id }); return;
      default: return;
    }
  }

  /** CloudWorker.configure's first application, in order, minus the checkout's own work. */
  private async boot(): Promise<void> {
    const transport = this.transport!, config = this.config!;
    await this.githubToken();
    if (config.githubPullRequests === 1) await this.reportCheckout();
    if (config.environment) await transport.reportEnvironment({ versionId: config.environment.versionId, sequence: 1, state: "ready" }, this.lifetime.signal);
    if (config.environmentReload === 1) await transport.environmentUpdates([], 0, this.lifetime.signal).catch(() => undefined);
    await transport.reportSetup({ state: "succeeded", startedAt: Date.now() - 1_000, finishedAt: Date.now(), exitCode: 0 }).catch(() => undefined);
    if (config.environmentReload === 1) void this.environmentLoop();
    if (config.historyDigest === 1 && config.historyReplacement === 1) await transport.historyDigests().catch(() => undefined);
    if (config.runtimeUpdate === 1) void this.runtimeLoop();
    if (config.promptOutbox === 1) void this.inbox();
    await transport.send({ t: "idle", idle: true });
    void this.githubLoop();
  }

  private githubToken(): Promise<void> {
    const id = randomUUID();
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => { this.pendingGithub.delete(id); resolve(); }, 60_000);
      this.pendingGithub.set(id, () => { clearTimeout(timer); resolve(); });
      void this.transport!.send({ t: "request", id, kind: "github-token", purpose: "git" }).then(sent => { if (!sent) { clearTimeout(timer); resolve(); } });
    });
  }
  private async reportCheckout(): Promise<void> {
    const sequence = ++this.checkoutSequence;
    await this.transport!.reportGithubCheckout({ sequence, branch: "load", baseBranch: "main", headSha: sha(`${this.input.workspaceId}:${sequence}`),
      ...(this.config?.checkoutUpstream === 1 ? { upstreamSha: null } : {}) }).catch(error => this.input.recorder.error("worker:github-checkout", error));
  }

  /** The background `git fetch` asks for a credential when the held one lapses; agent commits move HEAD. Busy workspaces only. */
  private async githubLoop(): Promise<void> {
    const { githubTokenEveryMs, checkoutEveryMs } = this.input.profile;
    let nextToken = Date.now() + githubTokenEveryMs * (0.5 + Math.random()), nextCheckout = Date.now() + checkoutEveryMs * (0.5 + Math.random());
    while (!this.lifetime.signal.aborted) {
      await delay(5_000, undefined, { signal: this.lifetime.signal }).catch(() => undefined);
      if (this.turns === 0) continue;
      if (Date.now() >= nextToken) { nextToken = Date.now() + githubTokenEveryMs; await this.githubToken(); }
      if (this.config?.githubPullRequests === 1 && Date.now() >= nextCheckout) { nextCheckout = Date.now() + checkoutEveryMs; await this.reportCheckout(); }
    }
  }

  private async environmentLoop(): Promise<void> {
    while (!this.lifetime.signal.aborted) {
      const started = Date.now();
      try { await this.transport!.environmentUpdates([], 60_000, this.lifetime.signal); }
      catch { await delay(5_000, undefined, { signal: this.lifetime.signal }).catch(() => undefined); }
      if (Date.now() - started < 1_000) await delay(1_000, undefined, { signal: this.lifetime.signal }).catch(() => undefined);
    }
  }
  private async runtimeLoop(): Promise<void> {
    while (!this.lifetime.signal.aborted) {
      await this.transport!.runtimeUpdate({ op: "status" }, this.lifetime.signal).catch(() => undefined);
      await delay(this.config?.pushSignals === 1 ? 900_000 : 60_000, undefined, { signal: this.lifetime.signal }).catch(() => undefined);
    }
  }

  private hint(): void { this.hinted = true; this.polling?.abort(); }

  /** prompt-inbox.ts run(): pull (long poll unless hinted), take each delivery, begin, run the turn, report outcomes. */
  private async inbox(): Promise<void> {
    const transport = this.transport!;
    let attempt = 0;
    while (!this.lifetime.signal.aborted) {
      const started = Date.now();
      try {
        const controller = new AbortController(); this.polling = controller;
        const waitMs = this.hinted ? 0 : this.config?.pushSignals === 1 ? 60_000 : 25_000; this.hinted = false;
        const batch = await transport.promptRequest("pull", { waitMs, held: [] }, AbortSignal.any([controller.signal, this.lifetime.signal])) as {
          prompts: Array<{ deliveryId: string; payload: { chatId: string; userMessageId: string } }>; beginAcks?: boolean; stops: unknown[] };
        this.polling = undefined;
        for (const item of batch.prompts) await this.take(item, batch.beginAcks === true);
        attempt = 0;
        if (!batch.prompts.length && Date.now() - started < 250) await delay(250, undefined, { signal: this.lifetime.signal });
      } catch (error) {
        this.polling = undefined;
        if (this.lifetime.signal.aborted) break;
        if ((error as { status?: number }).status === 401) { await this.stop(); break; }
        if (this.hinted) continue;
        await delay(Math.min(5_000, 250 * 2 ** Math.min(attempt++, 5)), undefined, { signal: this.lifetime.signal }).catch(() => undefined);
      }
    }
  }

  private async take(item: { deliveryId: string; payload: { chatId: string; userMessageId: string } }, beginAcks: boolean): Promise<void> {
    const transport = this.transport!, { userMessageId, chatId } = item.payload;
    if (!beginAcks) await transport.promptRequest("ack", { userMessageId, deliveryId: item.deliveryId });
    const dispatchId = randomUUID();
    const begun = Date.now();
    await transport.promptRequest("begin", { userMessageId, deliveryId: item.deliveryId, dispatchId });
    this.input.recorder.sample("turn:begin-ms", Date.now() - begun);
    void this.turn(chatId, { userMessageId, deliveryId: item.deliveryId, dispatchId }).catch(error => this.input.recorder.error("worker:turn", error));
  }

  /** A running turn: busy activity, accepted, rows gathered at the configured cadence, then the terminal outcome. */
  private async turn(chatId: string, receipt: { userMessageId: string; deliveryId: string; dispatchId: string }): Promise<void> {
    const transport = this.transport!, { rowsPerGather, rowBytes } = this.input.profile;
    this.turns++;
    try {
      await transport.send({ t: "idle", idle: false });
      void transport.promptRequest("outcome", { ...receipt, state: "accepted" }).catch(() => undefined);
      const gatherMs = this.config?.historyCadence === "turn-30s" ? 30_000 : 6_000;
      const rowsPer = Math.max(1, Math.round(rowsPerGather * gatherMs / 30_000));
      const turnMs = this.turnMs.get(receipt.userMessageId) ?? 60_000;
      const ends = Date.now() + turnMs;
      let row = 0;
      const answer = `${receipt.userMessageId}:answer`;
      const frame = (rows: number, final: boolean) => {
        const created = Date.now();
        const messages = Array.from({ length: rows }, () => {
          const id = `${receipt.userMessageId}:r${row++}`;
          return { msgId: id, kind: "tool_call", createdAt: created, payload: JSON.stringify({ id, kind: "tool_call", role: "agent", createdAt: created,
            title: "Run command", status: "completed", output: "x".repeat(Math.max(0, rowBytes - 120)) }) };
        });
        messages.push({ msgId: answer, kind: "text", createdAt: created, payload: JSON.stringify({ id: answer, kind: "text", role: "agent",
          createdAt: created, text: `${"y".repeat(Math.min(4_000, row * 40))}${final ? "." : ""}` }) });
        const frames: Array<Record<string, unknown>> = [];
        if (!this.chatSent) { this.chatSent = true; frames.push({ t: "history", chats: [{ id: chatId, title: "Load", updatedAt: created }] }); }
        frames.push({ t: "history", messages: { chatId, rows: messages } });
        return frames;
      };
      while (Date.now() < ends && !this.lifetime.signal.aborted) {
        await delay(Math.min(gatherMs, Math.max(0, ends - Date.now())), undefined, { signal: this.lifetime.signal }).catch(() => undefined);
        if (this.lifetime.signal.aborted) return;
        await this.sendHistory(frame(rowsPer, false));
      }
      await this.sendHistory(frame(1, true));
      await transport.promptRequest("outcome", { ...receipt, state: "completed" }).catch(error => this.input.recorder.error("worker:outcome", error));
      await transport.send({ t: "idle", idle: true });
    } finally { this.turns--; }
  }
  private sendHistory(frames: Array<Record<string, unknown>>): Promise<boolean> {
    this.history = this.history.catch(() => false).then(() => this.transport!.sendHistoryBatch(frames));
    return this.history;
  }

  /** The Mac sim tells the worker how long the next prompt's turn runs (the "agent"). */
  readonly turnMs = new Map<string, number>();

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.lifetime.abort(); this.polling?.abort();
    await this.transport?.dispose().catch(() => undefined);
    this.input.onStopped();
  }
}
