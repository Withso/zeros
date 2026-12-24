import { randomBytes, randomUUID } from "node:crypto";
import {
  LOCAL_COMMAND_DEVICE_HEADERS, LOCAL_COMMAND_LIMITS, LOCAL_COMMANDS_FEATURE, LOCAL_COMMANDS_REASON_FEATURE, DEVICE_LIVENESS_FEATURE, DEVICE_MAY_HAVE_RUN_FEATURE, DEVICE_SYNC_HINTS_FEATURE,
  type LocalCommandApprovalStatement, type LocalCommandDevice, type LocalCommandMacResult, type LocalCommandNotice, type LocalCommandPendingNotice,
  type LocalCommandPresence,
} from "@zeros/protocol/local-commands";
import type { NotifyUserEvent } from "@zeros/protocol/notify-user";
import type { DeviceControl, DeviceEvent } from "./control";
import { DeviceControlError } from "./control";
import type { LocalCommandJournal } from "./journal";

import type { LocalCommandApprovalView, LocalCommandDecision } from "../../shared/local-commands";
export type { LocalCommandApprovalView, LocalCommandDecision };

export interface LocalCommandServiceDeps {
  control: Pick<DeviceControl, "register" | "unregister" | "heartbeat" | "received" | "claim" | "get" | "result" | "ack">;
  events(device: LocalCommandDevice, signal: AbortSignal): AsyncIterable<DeviceEvent>;
  journal(accountId: string): Promise<LocalCommandJournal>;
  run(input: { command: string; cwd?: string; timeoutMs: number }, signal: AbortSignal): Promise<LocalCommandMacResult>;
  identity: { deviceId(accountId: string): string; name(): Promise<string>; machineId?(accountId: string): Promise<string | null> };
  /** Per signed-in account: one person's consent never covers another's agents. */
  settings: { alwaysAllow(accountId: string): boolean; setAlwaysAllow(accountId: string, value: boolean): void };
  session(): Promise<{ accountId: string; sessionId: string } | null>;
  publish(approvals: LocalCommandApprovalView[]): void;
  notify(approval: LocalCommandApprovalView): void;
  /** notify-user-v1: a `notify` event from the same device channel. */
  notifyUser?(event: NotifyUserEvent): void;
  /** 12.z: a stream opened (ready) or the control plane forwarded a change (presence, or sync with
   * device-sync-hints-v1): what to sync may have changed. */
  syncHint?(): void;
  /** The commands of paired computers waiting for this app changed; `opened`, a stream opened, so an earlier change may have been missed. */
  machineApprovals?(opened: boolean): void;
  sleep?(ms: number): Promise<void>;
  /** One `[local-commands]` line per state change: closed codes and id prefixes only. */
  log?(line: string): void;
  /** The control plane's clock as this device estimates it (a paired machine's CLI login measures it); deadlines are
   * read on it. Absent: this computer's clock, as the Mac app has always used. */
  now?(): number;
  /** A paired machine's executor: a request recovered after a restart reports `mayHaveRun` (its journal said running)
   * with its interruption at once. A Mac waits for its stream to say whether the server takes it. */
  reportsMayHaveRun?: boolean;
  /** A paired machine's executor: each request it first sees gets 32 fresh random bytes, journaled with it and sent with
   * `received`, which an approver's statement must name. A Mac never makes one. */
  challenges?: boolean;
  /** A paired machine's executor: a decision taken here without the prompt, from a verified approver statement or this
   * device's Always allow. `held` is the notice this device holds and would run; `approval` the statement on the latest
   * notice; `challenge` the journaled one. Null leaves the prompt up. A Mac has none (its Always allow is `settings`). */
  decides?(held: LocalCommandPendingNotice, approval: LocalCommandApprovalStatement | undefined, challenge: string | undefined):
    Promise<{ decision: "approve" | "deny"; via: LocalCommandDecidedVia } | null>;
  /** With `challenges`: this device's Always allow covers the request, so nobody is asked unless `decides` finds it ended. */
  runsItself?(held: LocalCommandPendingNotice): boolean;
}
/** Who decided a paired machine's command, as its claim reports (display only). */
export type LocalCommandDecidedVia = "terminal" | "app" | "always";

/** A full device cap (429 local_commands_limited) frees only when a person signs out elsewhere: 1 min, doubling to 30 min, ±25%. */
const LIMITED_FIRST_MS = 60_000;
const LIMITED_MAX_MS = 30 * 60_000;
/** The server sends a heartbeat event every 25 s; this long without one is a dead stream. */
const STREAM_SILENCE_MS = 70_000;
const codeOf = (error: unknown) => error instanceof DeviceControlError ? (error.status === 401 ? "unauthorized" : error.code.replace(/[^a-z0-9_-]/gi, "").slice(0, 40) || "unavailable") : "network";
/** Zeros let go of every paired computer, or of this person's: what runs here ends too, though the pairing stays. */
const connectionsEnded = (error: unknown) => error instanceof DeviceControlError && (error.code === "remote-access-paused" || error.code === "remote_machines_not_available");
const authFailure = (code: string) => code === "unauthorized" || code === "session_revoked";
const idPrefix = (id: string) => id.slice(0, 8);

interface Pending { view: LocalCommandApprovalView; notice: LocalCommandPendingNotice; timer: ReturnType<typeof setTimeout> }

/** One Mac's side of local commands for the signed-in account: registration,
 * the account-level channel, and each request from notice to result. Nothing
 * runs without this Mac's own decision (or its Always allow for the chat's own
 * target), and a request runs at most once, across reconnects and restarts. */
/** How long a capability downgrade (an older control plane's 400) stands before a clean reopen offers the full set. */
const RENEGOTIATE_MS = 30 * 60_000;

export class LocalCommandService {
  private lifetime?: AbortController;
  private device?: LocalCommandDevice;
  private presence: LocalCommandPresence = { presenceRequired: false, reachableUntil: null };
  private journal?: LocalCommandJournal;
  private accountId?: string;
  private readonly pending = new Map<string, Pending>();
  private readonly running = new Map<string, AbortController>();
  private readonly chains = new Map<string, Promise<void>>();
  private heartbeat?: ReturnType<typeof setInterval>;
  private lastBeatAt = 0;
  /** The stream reopened after a clean end (token rollover): a beat still inside its interval needs no repeat. */
  private quietReopen = false;
  /** A stream is open and said ready: only then is this Mac deliverable, so only then does it beat. */
  private streamLive = false;
  /** device-socket-liveness-v1 on this stream: its socket proves the Mac live, so no heartbeat POST is sent. */
  private socketLiveness = false;
  /** device-sync-hints-v1: the latest ready announced it and no stream has ended uncleanly since. */
  private syncPushes = false;
  /** Registered, and what an earlier run left behind isn't reported yet. */
  private recovers = false;
  private loop?: Promise<void>;

  constructor(private readonly deps: LocalCommandServiceDeps) {}

  private now(): number { return this.deps.now ? this.deps.now() : Date.now(); }
  private expired(notice: LocalCommandPendingNotice): boolean { return this.now() >= Date.parse(notice.approvalDeadline); }
  private sleep(ms: number) { return this.deps.sleep ? this.deps.sleep(ms) : new Promise<void>(resolve => setTimeout(resolve, ms)); }
  private log(line: string): void { (this.deps.log ?? (text => console.info(`[local-commands] ${text}`)))(line); }

  /** Begin for the current session; resolves once registration started. */
  async start(): Promise<void> {
    if (this.lifetime) return;
    const session = await this.deps.session();
    if (!session) return;
    const lifetime = this.lifetime = new AbortController();
    this.accountId = session.accountId;
    this.journal = await this.deps.journal(session.accountId);
    this.loop = this.channel(session, lifetime.signal).catch(() => {});
  }

  /** Stop without unregistering (app quit): running commands end with their group. */
  async stop(): Promise<void> {
    const lifetime = this.lifetime, journal = this.journal;
    this.lifetime = undefined;
    lifetime?.abort();
    clearInterval(this.heartbeat); this.heartbeat = undefined;
    this.presence = { presenceRequired: false, reachableUntil: null }; this.lastBeatAt = 0; this.streamLive = false; this.syncPushes = false;
    this.endCommands();
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    this.pending.clear(); this.publish();
    this.device = undefined;
    this.accountId = undefined;
    await this.loop?.catch(() => {});
    await Promise.allSettled([...this.chains.values()]);
    await journal?.settled();
  }

  /** Sign-out: unregister first, which removes connections and cancels this Mac's outstanding work. */
  async beforeSignOut(): Promise<void> {
    const device = this.device;
    this.endCommands();
    if (device) await this.deps.control.unregister(device).catch(() => {});
    await this.stop();
  }

  deviceHeaders(): Record<string, string> | null {
    const device = this.device;
    return device ? { [LOCAL_COMMAND_DEVICE_HEADERS.deviceId]: device.deviceId, [LOCAL_COMMAND_DEVICE_HEADERS.registrationId]: device.registrationId,
      [LOCAL_COMMAND_DEVICE_HEADERS.instanceId]: device.instanceId } : null;
  }
  currentDevice(): LocalCommandDevice | undefined { return this.device; }
  /** device-sync-hints-v1 is live: each change of this Mac's connections arrives as a hint. */
  syncPushed(): boolean { return this.syncPushes; }
  approvals(): LocalCommandApprovalView[] { return [...this.pending.values()].map(pending => pending.view); }

  /** This Mac's person decided. Accepted once, only for a request this Mac
   * raised and only before its approval deadline. */
  async decide(requestId: string, decision: LocalCommandDecision, via?: LocalCommandDecidedVia): Promise<void> {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.withdraw(requestId);
    // The clock decides, not the timer: timers run late after the Mac sleeps.
    if (this.expired(pending.notice)) { this.log(`request decided id=${idPrefix(requestId)} decision=late`); return; }
    this.log(`request decided id=${idPrefix(requestId)} decision=${decision}`);
    if (decision === "always" && this.accountId) this.deps.settings.setAlwaysAllow(this.accountId, true);
    // Queued, not awaited: the command may run for minutes.
    void this.serial(requestId, () => this.execute(pending.notice, decision === "deny" ? "deny" : "approve", via));
  }

  private endCommands(): void { for (const controller of this.running.values()) controller.abort(); }
  private publish(): void { this.deps.publish(this.approvals()); }
  private withdraw(requestId: string): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer); this.pending.delete(requestId); this.publish();
  }
  private serial(requestId: string, task: () => Promise<void>): Promise<void> {
    const next = (this.chains.get(requestId) ?? Promise.resolve()).then(task, task).catch(() => {});
    this.chains.set(requestId, next);
    void next.then(() => { if (this.chains.get(requestId) === next) this.chains.delete(requestId); });
    return next;
  }

  /** Register, then stream until aborted. An expired token (401, session_revoked)
   * is not a sign-out: while the same session is signed in the channel backs off
   * and reconnects with a fresh token. It stops only when that session is gone
   * or changed (install.ts then starts it again for the new one). */
  private async channel(session: { accountId: string; sessionId: string }, signal: AbortSignal): Promise<void> {
    const { accountId } = session;
    // One request id is only ever sent with one exact body: the id and the capability set change together.
    const FULL = [LOCAL_COMMANDS_FEATURE, LOCAL_COMMANDS_REASON_FEATURE, DEVICE_LIVENESS_FEATURE] as readonly string[];
    let registration = { requestId: randomUUID(), capabilities: FULL }, attempt = 0, limitedAttempt = 0;
    // A 400 downgrade sticks to the registration; a later clean reopen offers the full set again (at most every 30 min).
    let downgradedAt: number | null = null;
    const stillSignedIn = async () => {
      const current = await this.deps.session().catch(() => null);
      return !!current && current.accountId === session.accountId && current.sessionId === session.sessionId;
    };
    const backoff = async (immediate = false) => {
      const delay = immediate ? 0 : Math.min(30_000, 1_000 * 2 ** Math.min(attempt++, 5));
      this.log(`reconnect scheduled attempt=${attempt} delay_ms=${delay}`);
      await this.sleep(delay);
    };
    while (!signal.aborted) {
      // Register (same request id on retry); a changed registration needs a new one.
      try {
        const reply = await this.deps.control.register(this.deps.identity.deviceId(accountId), { ...registration, name: await this.deps.identity.name() },
          await this.deps.identity.machineId?.(accountId));
        if (signal.aborted) return;
        this.device = reply.device; attempt = 0; limitedAttempt = 0;
        // A new registration fences this Mac's connections before its stream listens, so its ready must hint.
        this.syncPushes = false;
        // Closed diagnostics only: how many capabilities this registration carries (device-liveness-v1 is the 3rd).
        this.log(`registered capabilities=${registration.capabilities.length}`);
        this.setPresence(reply.presence);
      } catch (error) {
        if (signal.aborted) return;
        const code = codeOf(error);
        if (connectionsEnded(error)) this.endCommands();
        this.log(`register failed code=${code}`);
        if (authFailure(code) && !await stillSignedIn()) { this.log("channel stopped reason=signed_out"); return; }
        // An older control plane refuses a capability it does not know: drop the newest one and register again under a
        // new id (device-liveness-v1, then the v1.3 reason capability, leaving v1 alone).
        if (error instanceof DeviceControlError && error.status === 400 && registration.capabilities.length > 1) {
          registration = { requestId: randomUUID(), capabilities: registration.capabilities.slice(0, -1) }; downgradedAt = Date.now(); continue;
        }
        // That id was committed with another body: never loop on it.
        if (code === "device_registration_conflict") registration = { ...registration, requestId: randomUUID() };
        if (code === "local_commands_limited") {
          const delay = Math.round(Math.min(LIMITED_MAX_MS, LIMITED_FIRST_MS * 2 ** Math.min(limitedAttempt++, 5) * (0.75 + Math.random() * 0.5)));
          this.log(`reconnect scheduled reason=limited attempt=${limitedAttempt} delay_ms=${delay}`);
          await this.sleep(delay); continue;
        }
        await backoff(); continue;
      }
      if (this.deps.reportsMayHaveRun) await this.recover(true); else this.recovers = true;
      // Stream until it ends; reconnect without registering again.
      let cleanReopen = false;
      for (;;) {
        if (signal.aborted) return;
        const opened = Date.now(), stream = new AbortController();
        let reason = "ended", watchdog: ReturnType<typeof setTimeout> | undefined, first = true;
        // Why the server said it is ending the stream cleanly; only the log uses it.
        let stated: string | undefined;
        // A half-dead socket (sleep, network change) can hang a read forever: silence ends it.
        const pet = () => { clearTimeout(watchdog); watchdog = setTimeout(() => { reason = "stale"; stream.abort(); }, STREAM_SILENCE_MS); watchdog.unref?.(); };
        pet();
        this.log("channel open");
        try {
          for await (const event of this.deps.events(this.device!, AbortSignal.any([signal, stream.signal]))) {
            pet();
            if (event.event === "revoked") { reason = event.data.code; break; }
            if (event.event === "ending") { stated = event.data.reason; continue; }
            if (event.event === "ready") this.streamLive = true;
            this.onEvent(event);
            if (first) {
              first = false; attempt = 0;
              // A reconnect reports presence at once instead of 25 s later, unless the last beat is still inside its
              // interval (a token-rollover reopen a few seconds later).
              if (this.presence.presenceRequired && (!cleanReopen || Date.now() - this.lastBeatAt >= this.heartbeatMs)) void this.beat();
            }
          }
        } catch (error) {
          if (connectionsEnded(error)) this.endCommands();
          if (reason !== "stale") reason = codeOf(error);
        } finally {
          clearTimeout(watchdog);
          // A closed stream delivers nothing: stop claiming reachability until the next ready.
          this.streamLive = false; clearInterval(this.heartbeat); this.heartbeat = undefined;
          // Only a clean end after ready (a token rollover) keeps pushes live into the next stream.
          if (reason !== "ended" || first) this.syncPushes = false;
        }
        if (signal.aborted) return;
        this.log(`channel closed reason=${reason === "ended" && stated ? stated : reason} open_s=${Math.round((Date.now() - opened) / 1000)}`);
        if (reason === "device_registration_changed") { registration = { ...registration, requestId: randomUUID() }; break; }
        if (authFailure(reason) && !await stillSignedIn()) { this.log("channel stopped reason=signed_out"); return; }
        if (downgradedAt !== null && Date.now() - downgradedAt >= RENEGOTIATE_MS) {
          this.log("renegotiate capabilities"); registration = { requestId: randomUUID(), capabilities: FULL }; downgradedAt = null; break;
        }
        // The server ends a healthy stream cleanly just before its token expires (every few minutes):
        // reconnect at once, or a request sent in the gap misses its delivery deadline.
        cleanReopen = reason === "ended" && !first; this.quietReopen = cleanReopen;
        await backoff(reason === "ended" && !first && Date.now() - opened >= 5_000);
      }
    }
  }

  private setPresence(presence: LocalCommandPresence): void {
    const was = this.presence.presenceRequired;
    this.presence = presence;
    if (was !== presence.presenceRequired) this.log(`presence required ${presence.presenceRequired ? "on" : "off"}`);
    // A Mac connected nowhere, or without a live stream, sends no presence heartbeat.
    if (presence.presenceRequired && this.streamLive && !this.heartbeat) {
      this.heartbeat = setInterval(() => { void this.beat(); }, this.heartbeatMs);
      this.heartbeat.unref?.();
      // Becoming a command target is reported at once, not at the next tick (unless a beat is still current).
      if (!this.quietReopen || Date.now() - this.lastBeatAt >= this.heartbeatMs) void this.beat();
    } else if (!presence.presenceRequired && this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = undefined; }
  }
  private async beat(): Promise<void> {
    const device = this.device;
    if (!device || !this.presence.presenceRequired || !this.streamLive || this.socketLiveness) return;
    // One beat per second at most (a reconnect and a presence flip can coincide).
    if (Date.now() - this.lastBeatAt < 1_000) return;
    this.lastBeatAt = Date.now();
    try { this.setPresence(await this.deps.control.heartbeat(device)); }
    catch (error) { this.log(`heartbeat failed code=${codeOf(error)}`); /* The next beat or presence event repairs it. */ }
  }

  /** The interval the latest ready named (device-liveness-v1: 5 min, or 30 min while the server's lease holds the stream); an
   * older control plane always says 25 s. */
  private heartbeatMs = 25_000;
  private onEvent(event: DeviceEvent): void {
    // Closed diagnostics on every channel open: the interval and features the ready named (no ids or tokens).
    if (event.event === "ready") this.log(`ready heartbeat_interval_ms=${event.data.heartbeatIntervalMs} features=${(event.data as { features?: readonly string[] }).features?.join(",") || "none"}`);
    // Each stream's ready says it again: the next (the route's, an older server's) may not offer it.
    if (event.event === "ready") this.socketLiveness = event.socketLiveness === true;
    if (event.event === "ready" && this.recovers) {
      this.recovers = false;
      void this.recover(event.mayHaveRun === true || (event.data.features ?? []).includes(DEVICE_MAY_HAVE_RUN_FEATURE));
    }
    if (event.event === "ready" && event.data.heartbeatIntervalMs !== this.heartbeatMs) {
      this.heartbeatMs = event.data.heartbeatIntervalMs;
      if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = undefined; }
    }
    if (event.event === "ready") this.deps.machineApprovals?.(true);
    if (event.event === "ready" || event.event === "presence") {
      const was = this.presence.presenceRequired;
      this.setPresence(event.event === "ready" ? event.data.presence : event.data);
      let reopened = false;
      if (event.event === "ready") {
        const pushes = (event.data.features ?? []).includes(DEVICE_SYNC_HINTS_FEATURE);
        // Both streams of one registration pushed every change, and only a clean reopen's ~1 s gap lies between
        // them: the follower's pushed-mode poll covers a change committed in that gap.
        reopened = pushes && this.syncPushes;
        this.syncPushes = pushes;
      }
      // Idle is quiet: sync re-reads its connections after a (re)connect or when presence actually flips, never on a
      // presence frame that only extends reachableUntil.
      if (event.event === "ready" ? !reopened : this.presence.presenceRequired !== was) this.deps.syncHint?.();
    }
    else if (event.event === "sync") this.deps.syncHint?.();
    else if (event.event === "approvals") this.deps.machineApprovals?.(false);
    else if (event.event === "heartbeat") this.setPresence(event.data.presence);
    // notify-user-v1 shares this channel; it never touches the journal or approvals.
    else if (event.event === "notify") this.deps.notifyUser?.(event.data);
    else if (event.event === "request") {
      const notice = event.data;
      // A terminal notice acts at once: it must reach a command still running in its own chain.
      if (notice.state === "terminal") { this.withdraw(notice.requestId); this.running.get(notice.requestId)?.abort(); }
      void this.serial(notice.requestId, () => this.onNotice(notice));
    }
  }

  private async onNotice(notice: LocalCommandNotice): Promise<void> {
    const device = this.device, journal = this.journal, accountId = this.accountId;
    if (!device || !journal || !accountId) return;
    if (notice.state === "terminal") {
      this.log(`request finished id=${idPrefix(notice.requestId)} outcome=${notice.outcome}`);
      // Withdraw an approval, kill a running group, record the outcome, then acknowledge.
      this.withdraw(notice.requestId);
      this.running.get(notice.requestId)?.abort();
      if (journal.state(notice.requestId) !== undefined) await journal.finish(notice.requestId, notice.outcome);
      await this.deps.control.ack(device, notice.requestId).catch(() => {});
      return;
    }
    const known = journal.state(notice.requestId);
    if (notice.state === "claimed") return; // Only this Mac claims; a restart already reported it.
    const shown = this.pending.get(notice.requestId);
    if (shown) {
      // A paired machine: an approver's statement arrives on a later notice of a request already shown here. It is
      // checked against the notice held since then, which is the one that would run.
      if (this.deps.decides && notice.approval) await this.decideOutside(shown.notice, notice.approval);
      return;
    }
    if (known === undefined) {
      if (!await journal.begin(notice.requestId, this.deps.challenges ? randomBytes(32).toString("base64url") : undefined)) return;
    } else if (known !== "prompted") return;
    const challenge = journal.challenge(notice.requestId);
    // The challenge is what puts a request before the person in their apps: one that runs by itself goes without it.
    const asks = challenge !== undefined && (!!notice.approval || !this.deps.runsItself?.(notice));
    const ask = () => this.deps.control.received(device, notice.requestId, challenge!).catch(() => {});
    await (asks ? ask() : this.deps.control.received(device, notice.requestId).catch(() => {}));
    this.log(`request received id=${idPrefix(notice.requestId)} default_target=${notice.isDefaultTarget ? "yes" : "no"}`);
    // Past its deadline: never offered or run; the server's terminal notice settles the journal.
    if (this.expired(notice)) return;
    if (this.deps.settings.alwaysAllow(accountId) && notice.isDefaultTarget) {
      this.log(`request decided id=${idPrefix(notice.requestId)} decision=always_allow`);
      await this.execute(notice, "approve"); return;
    }
    const outside = this.deps.decides ? await this.deps.decides(notice, notice.approval, challenge).catch(() => null) : null;
    if (outside) {
      this.log(`request decided id=${idPrefix(notice.requestId)} decision=${outside.decision} via=${outside.via}`);
      await this.execute(notice, outside.decision, outside.via); return;
    }
    if (challenge !== undefined && !asks) await ask();
    const view = this.view(notice);
    const timer = setTimeout(() => this.withdraw(notice.requestId), Math.max(0, Date.parse(notice.approvalDeadline) - this.now()));
    timer.unref?.();
    this.pending.set(notice.requestId, { view, notice, timer });
    this.publish(); this.deps.notify(view);
  }

  private view(notice: LocalCommandPendingNotice): LocalCommandApprovalView {
    const input = notice.input;
    return { requestId: notice.requestId, workspaceId: notice.workspace.id, workspaceName: notice.workspace.name, workspaceTitle: notice.workspace.title,
      chatId: notice.chat.id, chatTitle: notice.chat.title, macName: notice.mac, command: input.command,
      ...(input.cwd ? { cwd: input.cwd } : {}), ...(input.description ? { description: input.description } : {}), ...(input.reason ? { reason: input.reason } : {}),
      timeoutMs: input.timeoutMs ?? LOCAL_COMMAND_LIMITS.defaultTimeoutMs, ...(input.extendedTimeoutReason ? { extendedTimeoutReason: input.extendedTimeoutReason } : {}),
      ...(!notice.isDefaultTarget ? { explicitFrom: notice.defaultMac ?? "another Mac" } : {}), approvalDeadline: notice.approvalDeadline };
  }

  /** A paired machine: an approver's statement on a request shown here. Whichever decides first, it or this device's
   * prompt, wins: each withdraws the prompt, and the journal's step from `prompted` is the commit point. */
  private async decideOutside(held: LocalCommandPendingNotice, approval: LocalCommandApprovalStatement): Promise<void> {
    const journal = this.journal;
    if (!journal || !this.deps.decides) return;
    const decided = await this.deps.decides(held, approval, journal.challenge(held.requestId)).catch(() => null);
    if (!decided || !this.pending.has(held.requestId)) return;
    this.withdraw(held.requestId);
    if (this.expired(held)) { this.log(`request decided id=${idPrefix(held.requestId)} decision=late`); return; }
    this.log(`request decided id=${idPrefix(held.requestId)} decision=${decided.decision} via=${decided.via}`);
    await this.execute(held, decided.decision, decided.via);
  }

  /** Journal before claiming, claim before spawning, report once. */
  private async execute(notice: LocalCommandPendingNotice, decision: "approve" | "deny", via?: LocalCommandDecidedVia): Promise<void> {
    const device = this.device, journal = this.journal;
    if (!device || !journal || journal.state(notice.requestId) !== "prompted") return;
    const claim = (choice: "approve" | "deny") => via === undefined ? this.deps.control.claim(device, notice.requestId, choice)
      : this.deps.control.claim(device, notice.requestId, choice, via);
    if (decision === "deny") {
      try { const reply = await claim("deny"); if (reply.state === "terminal") await journal.finish(notice.requestId, reply.outcome); }
      catch { await this.reconcile(device, notice.requestId); }
      return;
    }
    // Registered before the claim: a Stop that lands while the claim or the
    // journal write is in flight must still reach this command.
    const controller = new AbortController(), serving = this.lifetime?.signal;
    serving?.addEventListener("abort", () => controller.abort(), { once: true });
    this.running.set(notice.requestId, controller);
    let result: LocalCommandMacResult, started = Date.now(), began = false;
    try {
      await journal.mark(notice.requestId, "approved");
      let claimed: LocalCommandNotice;
      try { claimed = await claim("approve"); }
      catch { await this.reconcile(device, notice.requestId); return; }
      if (claimed.state !== "claimed") { if (claimed.state === "terminal") await journal.finish(notice.requestId, claimed.outcome); return; }
      this.log(`request claimed id=${idPrefix(notice.requestId)}`);
      await journal.mark(notice.requestId, "running");
      started = Date.now();
      const runFor = claimed.runDeadline ? Math.min(notice.input.timeoutMs ?? LOCAL_COMMAND_LIMITS.defaultTimeoutMs, Math.max(1, Date.parse(claimed.runDeadline) - this.now()))
        : notice.input.timeoutMs ?? LOCAL_COMMAND_LIMITS.defaultTimeoutMs;
      // Stopped before it began: the process is never started.
      if (controller.signal.aborted) result = { outcome: "cancelled" };
      else try { began = true; result = await this.deps.run({ command: notice.input.command, ...(notice.input.cwd ? { cwd: notice.input.cwd } : {}), timeoutMs: runFor }, controller.signal); }
      catch { result = { outcome: "failed", error: "spawn_failed" }; }
    } finally { this.running.delete(notice.requestId); }
    // Nobody cancelled it: this computer stopped serving.
    if (this.deps.reportsMayHaveRun && serving?.aborted && result.outcome === "cancelled") result = { ...result, outcome: "interrupted", mayHaveRun: began };
    this.log(`request ran id=${idPrefix(notice.requestId)} outcome=${result.outcome}${typeof result.code === "number" ? ` exit=${result.code}` : ""}${result.error ? ` error=${result.error}` : ""} duration_ms=${Date.now() - started}`);
    await this.report(device, notice.requestId, result);
    await journal.finish(notice.requestId, result.outcome);
  }

  /** Identical replays are inert; the first terminal result wins on the server. */
  private async report(device: LocalCommandDevice, requestId: string, result: LocalCommandMacResult): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      try { await this.deps.control.result(device, requestId, result); return; }
      catch (error) {
        // Another replica of the server may still be the older one.
        if (error instanceof DeviceControlError && error.status === 400 && result.mayHaveRun !== undefined) {
          const { mayHaveRun: _mayHaveRun, ...known } = result;
          result = known; continue;
        }
        if (error instanceof DeviceControlError && error.status >= 400 && error.status < 500 && error.status !== 429) return;
        await this.sleep(Math.min(10_000, 500 * 2 ** attempt));
      }
    }
  }

  /** A lost or refused claim: read the state; never execute because of it. */
  private async reconcile(device: LocalCommandDevice, requestId: string): Promise<void> {
    try {
      const current = await this.deps.control.get(device, requestId);
      if (current.state === "terminal") await this.journal?.finish(requestId, current.outcome);
    } catch { /* The terminal notice will settle it. */ }
  }

  /** After a restart: anything approved or started before it reports interrupted and never runs. */
  private async recover(saysMayHaveRun: boolean): Promise<void> {
    const device = this.device, journal = this.journal;
    if (!device || !journal) return;
    const left = journal.recover(), serving = this.lifetime?.signal;
    // Together: a waiting agent hears of the restart either way, and only for a moment waits for this word.
    await Promise.all(left.map(({ requestId, state }) =>
      this.report(device, requestId, { outcome: "interrupted", ...(saysMayHaveRun ? { mayHaveRun: state === "running" } : {}) })));
    // What isn't recorded is reported again after the next start, which changes nothing in Zeros.
    for (const { requestId } of left) {
      if (serving?.aborted) return;
      await journal.finish(requestId, "interrupted").catch((error: NodeJS.ErrnoException) => this.log(`journal write failed code=${error.code ?? "unknown"}`));
    }
  }
}
