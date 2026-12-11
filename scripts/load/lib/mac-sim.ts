// A simulated signed-in desktop. It replays the desktop's control-plane calls
// at their source cadences (apps/desktop/electron auth-security-monitor.ts,
// cloud-account-stream/client.ts, local-commands/service.ts,
// renderer state/cloud-catalog-events.ts, cloud-prompt-coordinator.ts) and
// reacts to the account stream as the desktop does: a `messages` notice for
// the open chat reads `messages.since`, `expiring` reauthenticates. Busy users
// keep one workspace open with its relay socket and send one prompt per turn.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import type { Recorder } from "./metrics.ts";
import type { SeededUser } from "./seed.ts";

export type MacProfile = {
  catalogEveryMs: number; snapshotEveryMs: number; connectionsEveryMs: number; heartbeatEveryMs: number;
  readGrantEveryMs: number; promptSafetyMs: number; detailWhileStartingMs: number; detailWhileOpenMs: number;
  relayHoldMs: number;
};
export const MAC_PROFILE: MacProfile = {
  // catalog-events-v1 active: 15 min; topic mode snapshot reconcile: 30 min; sync hints pushed: 30 min; device lease: 30 min.
  catalogEveryMs: 15 * 60_000, snapshotEveryMs: 30 * 60_000, connectionsEveryMs: 30 * 60_000, heartbeatEveryMs: 30 * 60_000,
  // direct-grant-life: 270 s life renewed 60 s early; receipts pushed but not yet proven: 120 s; lifecycle waits: 3 s.
  readGrantEveryMs: 210_000, promptSafetyMs: 120_000, detailWhileStartingMs: 3_000,
  // Not traced to a cause: Run 11 measured 4.24 detail transactions a minute over 5 open, busy workspaces (0.85 each),
  // and a detail read here costs ~1.9 transactions.
  detailWhileOpenMs: 140_000,
  // Inferred from Run 11's busy hour: relay clients were admitted and released a few times an hour and never renewed
  // (the relay renews each client on its 30 s heartbeat), so reads went direct. Infinity holds the socket and redials.
  relayHoldMs: 20_000,
};

type Turn = { userMessageId: string; turnMs: number };

/** The desktop's dial (cloud-account-stream/install.ts): a refused upgrade is reported as `refused` with its HTTP status,
 * and its request is destroyed. `ws` emits no `close` for a refused upgrade it has handed to a listener. */
export function dialRefusable(url: string, protocols: string | string[], options: WebSocket.ClientOptions): WebSocket {
  const ws = new WebSocket(url, protocols, options);
  ws.on("unexpected-response", (request, response) => {
    ws.emit("refused", response.statusCode ?? 0);
    response.resume();
    request.destroy();
  });
  return ws;
}

export type StreamRetry = { attempt: number; revoked: number };
/** The desktop's reconnect (cloud-account-stream/client.ts `ended`/`retry`): a refused 400 waits for the next offer, a
 * refused token or ended session reconnects at once the first time, and anything else backs off 1 s doubling to 60 s.
 * `waitMs` is before jitter (±25%). */
export function nextStreamRetry(state: StreamRetry, code: number, refused: boolean): { action: "halt" } | { action: "now" | "later"; waitMs: number } {
  if (refused && code === 400) return { action: "halt" };
  if ((code === 4001 || code === 4002 || code === 4004 || refused && code === 401) && state.revoked++ === 0) return { action: "now", waitMs: 0 };
  const waitMs = Math.min(60_000, 1_000 * 2 ** state.attempt);
  state.attempt = Math.min(state.attempt + 1, 6);
  return { action: "later", waitMs };
}

export class MacSim {
  private readonly lifetime = new AbortController();
  private stream?: WebSocket;
  private relay?: WebSocket;
  private device?: { deviceId: string; registrationId: string; instanceId: string };
  private token = "";
  private tokenAt = 0;
  private open = false;
  private readonly revisions = new Map<string, number>();
  private readonly reading = new Map<string, Promise<void>>();
  private pending: { turn: Turn; done: () => void } | undefined;
  private requestId = 0;
  private readonly streamRetry: StreamRetry = { attempt: 0, revoked: 0 };
  readonly chatId = `chat-${randomUUID().slice(0, 8)}`;
  busy = false;
  wakes = 0;
  /** The busy chat is on screen, so the chat cache follows its `messages` notices (cloud-chat-cache/service.ts). */
  viewing = true;

  constructor(private readonly input: { user: SeededUser; api: string; realtime: string; toLoopback(url: string): string; recorder: Recorder; fetch: typeof fetch;
    mint(): Promise<string>; profile: MacProfile; onTurn(workspaceId: string, turn: Turn): void }) {}

  private async headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    // The desktop refreshes its access token before it expires (5 min here); a request never goes out with a lapsed one.
    if (!this.token || Date.now() - this.tokenAt > 240_000) { this.token = await this.input.mint(); this.tokenAt = Date.now(); }
    return { authorization: `Bearer ${this.token}`, ...extra };
  }
  private async call(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<Response> {
    const response = await this.input.fetch(`${this.input.api}${path}`, { method, headers: await this.headers({
      ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra }), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(30_000)]) });
    if (response.status === 401) { this.token = ""; }
    return response;
  }
  private async json<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
    const response = await this.call(method, path, body, extra);
    if (!response.ok) { await response.body?.cancel(); throw Object.assign(new Error("request failed"), { status: response.status }); }
    return await response.json() as T;
  }
  private every(ms: number, task: () => Promise<unknown>, where: string): void {
    void (async () => {
      // Spread first runs over the period, as independent Macs launched at different times are.
      await delay(Math.random() * ms, undefined, { signal: this.lifetime.signal }).catch(() => undefined);
      while (!this.lifetime.signal.aborted) {
        await task().catch(error => { if (!this.lifetime.signal.aborted) this.input.recorder.error(where, error); });
        await delay(ms, undefined, { signal: this.lifetime.signal }).catch(() => undefined);
      }
    })();
  }
  private get device_headers(): Record<string, string> {
    return this.device ? { "X-Zeros-Device-Id": this.device.deviceId, "X-Zeros-Device-Registration": this.device.registrationId,
      "X-Zeros-Device-Instance": this.device.instanceId } : {};
  }
  private get workspacePath(): string { return `/v1/cloud-v2/workspaces/${this.input.user.workspaceId}`; }

  /** Launch: snapshot, account, device, catalog, the account stream with its topics, then the idle timers. */
  async start(): Promise<void> {
    const { recorder, user, profile } = this.input;
    await this.json("GET", "/v1/auth/snapshot", undefined, { accept: "application/json" }).catch(error => recorder.error("mac:snapshot", error));
    await this.json("GET", "/v1/me").catch(error => recorder.error("mac:me", error));
    const deviceId = randomUUID();
    const registered = await this.json<{ device: { deviceId: string; registrationId: string; instanceId: string } }>("PUT", `/v1/cloud-v2/devices/${deviceId}`,
      { requestId: randomUUID(), name: `Load Mac ${user.index}`, capabilities: ["local-commands-v1", "local-commands-reason-v1", "device-liveness-v1"] },
      { "X-Zeros-Machine-Id": randomUUID() }).catch(error => { recorder.error("mac:device", error); return null; });
    if (registered) this.device = { deviceId: registered.device.deviceId, registrationId: registered.device.registrationId, instanceId: registered.device.instanceId };
    await this.catalog().catch(error => recorder.error("mac:catalog", error));
    await this.connections().catch(error => recorder.error("mac:connections", error));
    this.connectStream();
    this.every(profile.catalogEveryMs, () => this.catalog(), "mac:catalog");
    this.every(profile.snapshotEveryMs, () => this.json("GET", "/v1/auth/snapshot", undefined, { accept: "application/json" }), "mac:snapshot");
    this.every(profile.connectionsEveryMs, () => this.connections(), "mac:connections");
    if (this.device) this.every(profile.heartbeatEveryMs, () => this.json("POST", `/v1/cloud-v2/devices/${this.device!.deviceId}/heartbeat`, {}, this.device_headers),
      "mac:heartbeat");
  }
  private catalog() {
    return this.json("GET", `/v1/cloud-v2/workspaces?organizationId=${this.input.user.organizationId}&archived=include&limit=200`, undefined,
      { "X-Zeros-Team-Sharing": "1", "X-Zeros-Team-Ownership": "1", "X-Zeros-Client-Features": "workspace-title-code-points" });
  }
  private connections() {
    if (!this.device) return Promise.resolve();
    return this.json("GET", `/v1/cloud-v2/devices/${this.device.deviceId}/connections`, undefined,
      { ...this.device_headers, "X-Zeros-Sync": "1", "X-Zeros-Sync-Wanted": "1" });
  }

  private connectStream(): void {
    if (this.lifetime.signal.aborted) return;
    void (async () => {
      const token = await this.input.mint();
      this.token = token; this.tokenAt = Date.now();
      const started = performance.now();
      const ws = dialRefusable(`${this.input.realtime}/v2/cloud/account-stream`, "zeros.cloud.v2.account-stream.v1",
        { headers: { authorization: `Bearer ${token}` }, perMessageDeflate: false, handshakeTimeout: 15_000, followRedirects: false });
      this.stream = ws;
      // client.ts: the backoff resets only after 60 s live, so a server that accepts then closes never sees a tight loop.
      let stable: NodeJS.Timeout | undefined, ended = false;
      const end = (code: number, refused: boolean) => {
        if (ended) return;
        ended = true;
        clearTimeout(stable);
        this.input.recorder.event(`mac:stream-${refused ? "refused" : "close"}-${code}`);
        if (this.lifetime.signal.aborted) return;
        const next = nextStreamRetry(this.streamRetry, code, refused);
        if (next.action === "halt") return;
        if (next.action === "now") { this.connectStream(); return; }
        setTimeout(() => this.connectStream(), next.waitMs * (0.75 + Math.random() / 2)).unref();
      };
      ws.on("open", () => {
        this.input.recorder.request("WS /v2/cloud/account-stream", 101, performance.now() - started);
        stable = setTimeout(() => { this.streamRetry.attempt = 0; this.streamRetry.revoked = 0; }, 60_000); stable.unref();
      });
      ws.on("refused", (status: number) => {
        this.input.recorder.request("WS /v2/cloud/account-stream", status, performance.now() - started);
        end(status, true);
      });
      ws.on("message", data => { void this.streamFrame(ws, JSON.parse(String(data)) as Record<string, unknown>).catch(() => undefined); });
      ws.on("error", () => this.input.recorder.event("mac:stream-error"));
      ws.on("close", code => end(code, false));
    })().catch(error => this.input.recorder.error("mac:stream", error));
  }
  private send(ws: WebSocket, frame: Record<string, unknown>): void { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame)); }
  private async streamFrame(ws: WebSocket, frame: Record<string, unknown>): Promise<void> {
    const { recorder, user } = this.input;
    switch (frame.type) {
      case "ready": {
        recorder.event("mac:stream-ready");
        this.send(ws, { type: "subscribe", id: `s${++this.requestId}`, workspaces: [user.workspaceId], live: true });
        const features = (frame.features as string[] | undefined) ?? [];
        if (features.includes("topics-v1")) this.send(ws, { type: "topic.subscribe", id: `t${++this.requestId}`, topics: [
          { topic: "security" },
          ...(this.device ? [{ topic: "device", device: this.device, options: { syncWanted: true, syncHints: true, heldHeartbeat: true, notifyTurnKey: true } }] : []),
        ] });
        return;
      }
      case "expiring": {
        recorder.event("mac:stream-reauth");
        const token = await this.input.mint(); this.token = token; this.tokenAt = Date.now();
        this.send(ws, { type: "reauthenticate", id: `r${++this.requestId}`, token });
        return;
      }
      case "messages": {
        recorder.event("mac:notice-messages");
        if (!this.open || !this.viewing || frame.workspaceId !== user.workspaceId) return;
        void this.readSince(String(frame.chatId), Number(frame.revision));
        return;
      }
      case "live": {
        recorder.event("mac:notice-live");
        if (frame.workspaceId === user.workspaceId && frame.chatId === this.chatId && frame.state === "idle" && this.pending) this.pending.done();
        return;
      }
      case "topic.message": recorder.event(`mac:topic-${String(frame.topic)}-${String(frame.event)}`); return;
      case "topic.ended": recorder.event(`mac:topic-ended-${String(frame.topic)}-${String(frame.reason ?? "")}`); return;
      default: recorder.event(`mac:frame-${String(frame.type)}`);
    }
  }
  /** The chat cache: one `messages.since` per chat in flight, merged over 250 ms. */
  private readSince(chatId: string, revision: number): Promise<void> {
    if ((this.revisions.get(chatId) ?? -1) >= revision) return Promise.resolve();
    const running = this.reading.get(chatId);
    if (running) return running;
    const flight = (async () => {
      await delay(250);
      const known = this.revisions.get(chatId) ?? 0;
      const reply = await this.json<{ result?: { revision?: number } }>("POST", `${this.workspacePath}/history`,
        { op: "messages.since", params: { chatId, revision: known } }, { "X-Zeros-Team-Sharing": "1", accept: "application/json" });
      this.revisions.set(chatId, Math.max(known, Number(reply.result?.revision ?? revision)));
    })().catch(error => this.input.recorder.error("mac:history", error)).finally(() => this.reading.delete(chatId));
    this.reading.set(chatId, flight);
    return flight;
  }

  /** Open (and if needed wake) this user's workspace: connect, wait until running, relay socket, read grants. */
  async openWorkspace(wake: boolean): Promise<boolean> {
    const { recorder, profile } = this.input;
    const started = Date.now();
    const state = async () => (await this.json<{ workspace: { state: string } }>("GET", this.workspacePath, undefined,
      { "X-Zeros-Team-Sharing": "1", "X-Zeros-Team-Ownership": "1", "X-Zeros-Client-Features": "workspace-title-code-points" })).workspace.state;
    if (wake) this.wakes++;
    const ticket = await this.connect(wake);
    if (!ticket) return false;
    let current = await state().catch(() => "unknown");
    while (current !== "running" && Date.now() - started < 180_000 && !this.lifetime.signal.aborted) {
      await delay(profile.detailWhileStartingMs, undefined, { signal: this.lifetime.signal }).catch(() => undefined);
      current = await state().catch(() => "unknown");
    }
    if (current !== "running") { recorder.event("mac:open-timeout"); return false; }
    recorder.sample(wake ? "wake:running-ms" : "open:running-ms", Date.now() - started);
    this.open = true;
    await this.dialRelay();
    void this.readGrants();
    void this.readDetails();
    return true;
  }
  private async connect(wake: boolean): Promise<{ url: string; protocols: string[] } | null> {
    return this.json<{ url: string; protocols: string[] }>("POST", `${this.workspacePath}/connect?wakePolicy=explicit`, { wake },
      { "Idempotency-Key": randomUUID(), "X-Zeros-Client-Features": "workspace-repositories-v1,client-token-rollover-v1", "X-Zeros-Client-Instance": randomUUID() })
      .catch(error => { this.input.recorder.error("mac:connect", error); return null; });
  }
  private async dialRelay(): Promise<void> {
    const ticket = await this.connect(false);
    if (!ticket || this.lifetime.signal.aborted || !this.open) return;
    const started = performance.now();
    const ws = dialRefusable(this.input.toLoopback(ticket.url.replace(/^https:/, "wss:")), ticket.protocols, { perMessageDeflate: false, handshakeTimeout: 15_000 });
    this.relay = ws;
    ws.on("open", () => {
      this.input.recorder.request("WS relay", 101, performance.now() - started);
      const hold = this.input.profile.relayHoldMs;
      if (Number.isFinite(hold)) setTimeout(() => ws.close(1000), hold).unref();
    });
    let ended = false;
    const end = (event: string) => {
      if (ended) return;
      ended = true;
      this.input.recorder.event(event);
      if (this.open && !this.lifetime.signal.aborted && !Number.isFinite(this.input.profile.relayHoldMs)) setTimeout(() => void this.dialRelay(), 5_000 + Math.random() * 5_000).unref();
    };
    ws.on("refused", (status: number) => { this.input.recorder.request("WS relay", status, performance.now() - started); end(`mac:relay-refused-${status}`); });
    ws.on("message", () => this.input.recorder.event("mac:relay-frame"));
    ws.on("error", () => this.input.recorder.event("mac:relay-error"));
    ws.on("close", code => end(`mac:relay-close-${code}`));
  }
  private async readGrants(): Promise<void> {
    while (this.open && !this.lifetime.signal.aborted) {
      await this.json("POST", `${this.workspacePath}/read/grant`, {}, { ...this.device_headers, "x-zeros-grant-life": "v1" })
        .catch(error => this.input.recorder.error("mac:read-grant", error));
      await delay(this.input.profile.readGrantEveryMs, undefined, { signal: this.lifetime.signal }).catch(() => undefined);
    }
  }

  private async readDetails(): Promise<void> {
    const every = this.input.profile.detailWhileOpenMs;
    await delay(Math.random() * every, undefined, { signal: this.lifetime.signal }).catch(() => undefined);
    while (this.open && !this.lifetime.signal.aborted) {
      await this.json("GET", this.workspacePath).catch(error => this.input.recorder.error("mac:detail", error));
      await delay(every, undefined, { signal: this.lifetime.signal }).catch(() => undefined);
    }
  }

  /** One prompt; resolves when the chat's live state goes idle again (or the turn's time plus a margin passes). */
  async prompt(turnMs: number): Promise<void> {
    const { recorder } = this.input;
    const userMessageId = randomUUID();
    this.input.onTurn(this.input.user.workspaceId, { userMessageId, turnMs });
    const sent = performance.now();
    const done = new Promise<void>(resolve => { this.pending = { turn: { userMessageId, turnMs }, done: resolve }; });
    await this.json("POST", `${this.workspacePath}/prompts`, { chatId: this.chatId, userMessageId, agentId: "cursor", startedAt: Date.now(),
      prompt: [{ type: "text", text: "Load harness turn" }] }, { "Idempotency-Key": userMessageId, ...this.device_headers });
    recorder.sample("prompt:send-ms", performance.now() - sent);
    // cloud-prompt-coordinator.ts: a pending prompt with pushed receipts is read for safety every 120 s.
    const safety = (async () => {
      while (this.pending?.turn.userMessageId === userMessageId && !this.lifetime.signal.aborted) {
        await delay(this.input.profile.promptSafetyMs, undefined, { signal: this.lifetime.signal }).catch(() => undefined);
        if (this.pending?.turn.userMessageId !== userMessageId) break;
        await this.json("GET", `${this.workspacePath}/prompts?chatId=${this.chatId}&after=0&includePayload=false`, undefined,
          { "X-Zeros-Client-Features": "prompt-start-failed-v1" }).catch(error => recorder.error("mac:prompts", error));
      }
    })();
    const settled = new AbortController();
    const deadline = delay(turnMs + 90_000, undefined, { signal: AbortSignal.any([this.lifetime.signal, settled.signal]) })
      .then(() => recorder.event("mac:turn-timeout"), () => undefined);
    await Promise.race([done, deadline]);
    settled.abort();
    recorder.sample("turn:prompt-to-idle-ms", performance.now() - sent);
    this.pending = undefined;
    await safety.catch(() => undefined);
  }

  async stopWorkspace(): Promise<void> {
    this.open = false;
    this.relay?.close(1000);
    await this.json("POST", `${this.workspacePath}/stop`, {}, { "Idempotency-Key": randomUUID() }).catch(error => this.input.recorder.error("mac:stop", error));
  }

  async dispose(): Promise<void> {
    this.open = false;
    this.lifetime.abort();
    this.relay?.terminate(); this.stream?.terminate();
  }
}
