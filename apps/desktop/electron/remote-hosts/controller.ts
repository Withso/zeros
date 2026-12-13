import { createHash, randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import {
  REMOTE_PROTOCOL,
  RemoteEventCursorSchema,
  canonicalRemoteOperationInput,
  type RemoteDestination,
  type RemoteEventCursor,
  type RemoteOperationRequest,
  type RemotePrincipal,
} from "@zeros/protocol/remote-host";
import {
  REMOTE_DEVICE_KEY_VERSIONS,
  REMOTE_PAIRING_TTL_MS,
  remoteComparisonCode,
  signRemoteAdmission,
  signRemotePairCancel,
  signRemotePairConfirm,
  signRemotePairRequest,
  verifyRemoteAccessEnded,
  verifyRemotePairOffer,
  verifyRemotePairVerdict,
  verifyRemoteWelcome,
  type RemoteDeviceSigner,
  type RemoteGrantSummary,
  type RemoteIntroduction,
  type RemotePinnedHost,
} from "@zeros/protocol/remote-pairing";
import { newRemoteNonce, nodeRemoteCrypto as crypto } from "../../src/engine/host/device-keys";
import { encodeRemoteFrame, RemoteFrameDecoder } from "../../src/engine/transport/remote-frames";
import { remoteHostStateOf, type RemoteHostStateReading } from "./connection-state";
import type { ControllerProfile } from "./controller-identity";
import type { PairedHost, PairedHostStore } from "./paired-hosts";
import {
  forgetSshHostPin, recordSshHostPin,
  type SshCarrierEvidence, type SshCarrierTarget, type SshHostPin,
} from "./ssh-carrier";

/**
 * The controller side of a paired remote host (gate 2, step 2.4; fixture
 * only until the native macOS checkpoint): pairing through the signed
 * device-key handshake, admission, reconnection and requests, over a carrier
 * that hands back a byte stream to the host's attach helper.
 *
 * Every state comes from evidence (connection-state.ts). Nothing the host
 * sends is persisted: the event cursor and any snapshot stay in memory, so a
 * restarted controller resyncs from the host.
 */

/** A byte stream to one host's attach helper, and what its end proves. */
export interface CarrierConnection {
  readonly stream: Duplex;
  readonly ended: Promise<SshCarrierEvidence>;
  close(): void;
  /** The SSH host key this run trusts. */
  readonly pin: SshHostPin;
}

export type OpenCarrier = (target: SshCarrierTarget) =>
  | { ok: true; connection: CarrierConnection }
  | { ok: false; evidence: SshCarrierEvidence };

export interface RemoteControllerDeps {
  profile: ControllerProfile;
  store: PairedHostStore;
  signer: RemoteDeviceSigner;
  open: OpenCarrier;
  now?: () => number;
  /** How long a handshake step or a request waits for the host. */
  timeoutMs?: number;
}

export interface PairInput {
  ssh: { user: string; host: string; port: number; identityFile: string };
  /** The SSH host key the owner verified independently of this connection. */
  sshPin: SshHostPin;
  controllerName: string;
  /**
   * Shows the comparison code. Resolves true only once the owner confirmed it
   * matches the code on the host; false cancels the pairing.
   */
  confirmCode(view: { code: string; hostId: string; expiresAt: number }): Promise<boolean>;
  /** "Waiting for approval on <host>": the host owner now chooses what to allow. */
  onWaiting?(view: { hostId: string; expiresAt: number }): void;
}

export type PairOutcome =
  | { ok: true; host: PairedHost }
  | { ok: false; reason: string; reading?: RemoteHostStateReading };

export type ConnectOutcome =
  | { ok: true; session: RemoteHostSession }
  | { ok: false; reading: RemoteHostStateReading };

export type RemoteCallResult = { ok: boolean; reason?: string; result?: unknown; replayed?: true };

/** A send whose result never arrived: the host may or may not have accepted it. */
interface UncertainSend {
  hostId: string;
  request: RemoteOperationRequest;
  params: unknown;
  /** The last status the host reported, if any. Only `unconfirmed` may be retried, and only under the same id. */
  status: string | null;
}

type Frame = Record<string, unknown> & { type?: unknown };

const DEFAULT_TIMEOUT_MS = 20_000;
/** Frames nobody waits for (such as a result after its request timed out) are dropped past this many. */
const UNCLAIMED_FRAME_LIMIT = 256;

const isFrame = (value: unknown): value is Frame => typeof value === "object" && value !== null && !Array.isArray(value);
const sha256 = (input: string) => createHash("sha256").update(input).digest("hex");

/** One carrier run, framed. Events and access-ended are claimed by the session; everything else waits in order. */
class FrameLink {
  private readonly frames: Frame[] = [];
  private readonly waiters = new Set<() => void>();
  private readonly decoder = new RemoteFrameDecoder();
  closed = false;
  readonly done: Promise<void>;
  claim: ((frame: Frame) => boolean) | null = null;

  constructor(readonly connection: CarrierConnection) {
    let finish!: () => void;
    this.done = new Promise(resolve => (finish = resolve));
    const end = () => {
      if (this.closed) return;
      this.closed = true;
      this.wake();
      finish();
    };
    const { stream } = connection;
    stream.on("data", (chunk: Buffer) => {
      let decoded: unknown[];
      try {
        decoded = this.decoder.push(chunk);
      } catch {
        this.close();
        return;
      }
      for (const frame of decoded) {
        if (this.closed) return;
        if (!isFrame(frame)) {
          this.close();
          return;
        }
        if (this.claim?.(frame)) continue;
        if (this.frames.length >= UNCLAIMED_FRAME_LIMIT) this.frames.shift();
        this.frames.push(frame);
      }
      this.wake();
    });
    stream.on("error", end);
    stream.on("end", end);
    stream.on("close", end);
    void connection.ended.then(end);
  }

  send(value: unknown): boolean {
    if (this.closed) return false;
    this.connection.stream.write(encodeRemoteFrame(value));
    return true;
  }

  /** The first matching frame, or null once the link closed or the wait ran out. */
  async next(match: (frame: Frame) => boolean, timeoutMs: number): Promise<Frame | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.frames.findIndex(match);
      if (index >= 0) return this.frames.splice(index, 1)[0]!;
      if (this.closed || Date.now() >= deadline) return null;
      await new Promise<void>(resolve => {
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.max(1, deadline - Date.now()));
        this.waiters.add(wake);
      });
    }
  }

  close(): void {
    this.connection.close();
    this.connection.stream.destroy();
  }

  private wake() {
    for (const waiter of [...this.waiters]) waiter();
  }
}

function targetOf(profile: ControllerProfile, host: PairedHost): SshCarrierTarget {
  return { ...host.ssh, pinDirectory: profile.pins };
}

const introduction = (mode: "pair" | "admit"): RemoteIntroduction =>
  ({ type: "introduce", protocol: REMOTE_PROTOCOL, mode, versions: [...REMOTE_DEVICE_KEY_VERSIONS], nonce: newRemoteNonce() });

export class RemoteHostController {
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly sessions = new Map<string, RemoteHostSession>();
  private readonly connecting = new Map<string, Promise<ConnectOutcome>>();
  private readonly readings = new Map<string, RemoteHostStateReading>();
  /** In memory only: a restarted controller has no cursor and resyncs from a snapshot. */
  private readonly cursors = new Map<string, RemoteEventCursor>();
  /** @internal */
  readonly uncertain = new Map<string, UncertainSend>();

  constructor(private readonly deps: RemoteControllerDeps) {
    this.now = deps.now ?? Date.now;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  get controllerKey(): string {
    return this.deps.signer.publicKey;
  }

  paired(): PairedHost[] {
    return this.deps.store.list();
  }

  /** The host's state as last read from evidence, or connected. */
  status(hostId: string): { paired: boolean; connected: boolean; reading: RemoteHostStateReading | null } {
    const paired = this.deps.store.get(hostId) !== undefined;
    const session = this.sessions.get(hostId);
    if (!paired) return { paired, connected: false, reading: { state: "not-set-up" } };
    return { paired, connected: !!session && !session.closed, reading: this.readings.get(hostId) ?? null };
  }

  /**
   * Pairs this controller with a host. The owner first confirmed the host's
   * SSH key independently; it is recorded under a fresh name before anything
   * runs, so the carrier trusts exactly that key. The host's identity comes
   * from its signed challenge, and the controller is admitted only by the
   * host owner's approval, which arrives as a verdict signed by that host.
   */
  async pair(input: PairInput): Promise<PairOutcome> {
    const alias = `zeros-${randomUUID()}`;
    if (recordSshHostPin(this.deps.profile.pins, alias, input.sshPin) !== "recorded") return { ok: false, reason: "ssh-pin-conflict" };
    let recorded = false;
    try {
      const opened = this.deps.open({ ...input.ssh, pinDirectory: this.deps.profile.pins, hostKeyAlias: alias });
      if (!opened.ok) return { ok: false, reason: "carrier", reading: remoteHostStateOf(opened.evidence, { paired: false }) };
      const link = new FrameLink(opened.connection);
      try {
        const outcome = await this.pairOver(link, alias, input);
        recorded = outcome.ok;
        return outcome;
      } finally {
        link.close();
        // Settles once ssh exited, so the run's private files are gone before the outcome is known.
        await link.connection.ended;
      }
    } finally {
      // A pin recorded for a pairing that did not complete belongs to nobody.
      if (!recorded) forgetSshHostPin(this.deps.profile.pins, alias);
    }
  }

  private async pairOver(link: FrameLink, alias: string, input: PairInput): Promise<PairOutcome> {
    const ended = async (reason: string): Promise<PairOutcome> => {
      link.close();
      return { ok: false, reason, reading: remoteHostStateOf(await link.connection.ended, { paired: false }) };
    };
    const intro = introduction("pair");
    link.send(intro);
    const challenge = await link.next(frame => frame.type === "challenge", this.timeoutMs);
    if (!challenge) return ended("no-challenge");
    const signed = signRemotePairRequest(crypto, this.deps.signer, intro, challenge, null, input.controllerName);
    if (!signed.ok) return { ok: false, reason: signed.reason };
    const hostId = signed.challenge.hostId;
    if (this.deps.store.get(hostId)) return { ok: false, reason: "already-paired" };
    link.send(signed.request);
    const offerFrame = await link.next(frame => frame.type === "pair-offer", this.timeoutMs);
    if (!offerFrame) return ended("no-offer");
    const offer = verifyRemotePairOffer(crypto, signed.challenge.hostKey, signed.transcript, offerFrame);
    if (!offer.ok) return { ok: false, reason: `offer-${offer.reason}` };
    const code = remoteComparisonCode(crypto, signed.transcript, offer.pairingId);
    if (!(await input.confirmCode({ code, hostId, expiresAt: offer.expiresAt }))) {
      link.send(signRemotePairCancel(crypto, this.deps.signer, signed.transcript, offer.pairingId));
      await link.next(frame => frame.type === "pair-verdict", this.timeoutMs);
      return { ok: false, reason: "cancelled" };
    }
    link.send(signRemotePairConfirm(crypto, this.deps.signer, signed.transcript, offer.pairingId));
    input.onWaiting?.({ hostId, expiresAt: offer.expiresAt });
    const verdictFrame = await link.next(frame => frame.type === "pair-verdict", Math.min(Math.max(0, offer.expiresAt - this.now()), REMOTE_PAIRING_TTL_MS) + this.timeoutMs);
    if (!verdictFrame) return ended("no-verdict");
    const verdict = verifyRemotePairVerdict(crypto, signed.challenge.hostKey, signed.transcript, offer.pairingId, verdictFrame);
    if (!verdict.ok) return { ok: false, reason: `verdict-${verdict.reason}` };
    if (verdict.verdict.kind !== "approved") return { ok: false, reason: verdict.verdict.kind };
    const now = this.now();
    const host: PairedHost = {
      hostId,
      profileId: signed.challenge.profileId,
      hostKey: signed.challenge.hostKey,
      controllerId: verdict.verdict.controllerId,
      ssh: { ...input.ssh, hostKeyAlias: alias },
      sshPin: { ...input.sshPin },
      grant: verdict.verdict.grant,
      pairedAt: now,
      lastSeen: now,
    };
    this.deps.store.add(host);
    this.readings.delete(hostId);
    return { ok: true, host };
  }

  /**
   * Forgets a host: its record and its SSH pin. The owner's explicit step
   * before pairing again after a key change; nothing else removes a pin.
   */
  forget(hostId: string): void {
    this.sessions.get(hostId)?.close();
    const removed = this.deps.store.forget(hostId);
    if (removed) forgetSshHostPin(this.deps.profile.pins, removed.ssh.hostKeyAlias);
    this.cursors.delete(hostId);
    this.readings.delete(hostId);
    for (const [operationId, send] of this.uncertain) if (send.hostId === hostId) this.uncertain.delete(operationId);
  }

  /**
   * Connects to a paired host and admits this controller with its device
   * key. With a cursor from this controller's run on the same host boot it
   * resumes and replays; otherwise (first connection, controller restart, a
   * new host boot or `snapshot-required`) it resyncs from the host's snapshot.
   */
  connect(hostId: string, options: { onEvent?: (event: unknown, cursor: RemoteEventCursor) => void } = {}): Promise<ConnectOutcome> {
    const live = this.sessions.get(hostId);
    if (live && !live.closed) return Promise.resolve({ ok: true, session: live });
    const pending = this.connecting.get(hostId);
    if (pending) return pending;
    const attempt = this.admit(hostId, options).finally(() => this.connecting.delete(hostId));
    this.connecting.set(hostId, attempt);
    return attempt;
  }

  private settle(hostId: string, reading: RemoteHostStateReading): ConnectOutcome {
    this.readings.set(hostId, reading);
    return { ok: false, reading };
  }

  private async admit(hostId: string, options: { onEvent?: (event: unknown, cursor: RemoteEventCursor) => void }): Promise<ConnectOutcome> {
    const host = this.deps.store.get(hostId);
    if (!host) return this.settle(hostId, { state: "not-set-up" });
    const opened = this.deps.open(targetOf(this.deps.profile, host));
    if (!opened.ok) return this.settle(hostId, remoteHostStateOf(opened.evidence, { paired: true }));
    const link = new FrameLink(opened.connection);
    const fail = async (reading?: RemoteHostStateReading): Promise<ConnectOutcome> => {
      link.close();
      return this.settle(hostId, reading ?? remoteHostStateOf(await link.connection.ended, { paired: true }));
    };
    // The run must trust exactly the key the owner confirmed at pairing, whatever the pin file holds now.
    if (opened.connection.pin.algorithm !== host.sshPin.algorithm || opened.connection.pin.key !== host.sshPin.key)
      return fail({ state: "verify-ssh-key", cause: "ssh-host-key-pin-mismatch" });

    const pinned: RemotePinnedHost = { hostId: host.hostId, profileId: host.profileId, hostKey: host.hostKey };
    const intro = introduction("admit");
    link.send(intro);
    const challenge = await link.next(frame => frame.type === "challenge", this.timeoutMs);
    if (!challenge) return fail();
    // Nothing is signed for a host whose identity differs from the pin.
    const signed = signRemoteAdmission(crypto, this.deps.signer, intro, challenge, pinned, host.controllerId);
    if (!signed.ok) {
      const changed = signed.reason === "device-key-changed" || signed.reason === "wrong-host" || signed.reason === "wrong-profile";
      return fail(changed ? { state: "device-key-changed", cause: signed.reason } : { state: "unreachable", cause: `handshake-${signed.reason}` });
    }
    link.send(signed.hello);
    const reply = await link.next(frame => frame.type === "welcome" || frame.type === "access-ended", this.timeoutMs);
    if (!reply) return fail();
    if (reply.type === "access-ended") {
      const ended = verifyRemoteAccessEnded(crypto, host.hostKey, signed.transcript, reply);
      // An access-ended the pinned host did not sign for this connection is no evidence of anything.
      return fail(ended.ok
        ? remoteHostStateOf({ kind: "access-ended", verified: true, reason: ended.reason }, { paired: true })
        : { state: "unreachable", cause: "access-ended-unverified" });
    }
    const welcome = verifyRemoteWelcome(crypto, pinned, signed.transcript, host.controllerId, reply);
    if (!welcome.ok) return fail({ state: "unreachable", cause: `welcome-${welcome.reason}` });
    this.deps.store.seen(hostId, { lastSeen: this.now(), grant: welcome.grant });

    const session = new RemoteHostSession(this, host, link, welcome.principal, welcome.grant, signed.transcript, {
      timeoutMs: this.timeoutMs,
      onEvent: options.onEvent,
      onCursor: cursor => this.cursors.set(hostId, cursor),
    });
    this.readings.delete(hostId);
    this.sessions.set(hostId, session);
    void session.ended.then(reading => {
      if (this.sessions.get(hostId) === session) this.sessions.delete(hostId);
      this.readings.set(hostId, reading);
    });
    const started = await session.start(this.cursors.get(hostId));
    if (!started.ok) {
      session.close();
      const reading = await session.ended;
      const settled = reading.state === "unreachable" && reading.cause === "disconnected" ? { state: "unreachable" as const, cause: started.reason } : reading;
      return this.settle(hostId, settled);
    }
    return { ok: true, session };
  }

  /** Sends that never got a result, for one host. */
  uncertainSends(hostId: string): Array<{ operationId: string; operation: string; status: string | null }> {
    return [...this.uncertain.values()].filter(send => send.hostId === hostId)
      .map(send => ({ operationId: send.request.operationId, operation: send.request.operation, status: send.status }));
  }
}

export interface RemoteHostSessionOptions {
  timeoutMs: number;
  onEvent?: (event: unknown, cursor: RemoteEventCursor) => void;
  onCursor: (cursor: RemoteEventCursor) => void;
}

/** One admitted connection to a host. */
export class RemoteHostSession {
  readonly ended: Promise<RemoteHostStateReading>;
  /** How this connection caught up: replayed missed events, or resynced from a snapshot. */
  mode: "replayed" | "resynced" | null = null;
  replayed = 0;
  /** The host's state at the snapshot's cursor; in memory only. */
  snapshot: unknown = null;
  private accessEnded: RemoteHostStateReading | null = null;
  private lastSequence: { bootId: string; sequence: number } | null = null;
  private ids = 0;

  constructor(
    private readonly controller: RemoteHostController,
    readonly host: PairedHost,
    private readonly link: FrameLink,
    readonly principal: RemotePrincipal,
    readonly grant: RemoteGrantSummary,
    private readonly transcript: string,
    private readonly options: RemoteHostSessionOptions,
  ) {
    link.claim = frame => this.claim(frame);
    this.ended = link.done.then(async () => this.accessEnded ?? remoteHostStateOf(await link.connection.ended, { paired: true }));
  }

  get closed(): boolean {
    return this.link.closed;
  }

  close(): void {
    this.link.close();
  }

  private claim(frame: Frame): boolean {
    if (frame.type === "event") {
      const cursor = RemoteEventCursorSchema.safeParse(frame.cursor);
      const { principal } = this;
      if (!cursor.success || cursor.data.hostId !== principal.hostId || cursor.data.profileId !== principal.profileId ||
        cursor.data.controllerId !== principal.controllerId || cursor.data.grantEpoch !== principal.grantEpoch) {
        this.link.close();
        return true;
      }
      this.advance(cursor.data);
      this.options.onEvent?.(frame.event, cursor.data);
      return true;
    }
    if (frame.type === "access-ended") {
      const verified = verifyRemoteAccessEnded(crypto, this.host.hostKey, this.transcript, frame);
      if (verified.ok) this.accessEnded = remoteHostStateOf({ kind: "access-ended", verified: true, reason: verified.reason }, { paired: true });
      this.link.close();
      return true;
    }
    return false;
  }

  private advance(cursor: RemoteEventCursor) {
    const last = this.lastSequence;
    if (last && last.bootId === cursor.bootId && last.sequence >= cursor.sequence) return;
    this.lastSequence = { bootId: cursor.bootId, sequence: cursor.sequence };
    this.options.onCursor(cursor);
  }

  /** @internal Catches up after admission. */
  async start(previous: RemoteEventCursor | undefined): Promise<{ ok: true } | { ok: false; reason: string }> {
    const { principal } = this;
    if (previous && previous.controllerId === principal.controllerId && previous.grantEpoch === principal.grantEpoch &&
      previous.hostId === principal.hostId && previous.profileId === principal.profileId) {
      const resumed = await this.call("resume", { bootId: previous.bootId, cursor: previous });
      if (!resumed) return { ok: false, reason: "no-answer" };
      if (resumed.ok) {
        const result = resumed.result as { cursor: unknown; replayed: number };
        const cursor = RemoteEventCursorSchema.safeParse(result.cursor);
        if (!cursor.success) return { ok: false, reason: "invalid-cursor" };
        this.mode = "replayed";
        this.replayed = result.replayed;
        this.advance(cursor.data);
        return { ok: true };
      }
      if (resumed.reason !== "snapshot-required") return { ok: false, reason: resumed.reason ?? "refused" };
    }
    const snapshot = await this.call("snapshot", {});
    if (!snapshot) return { ok: false, reason: "no-answer" };
    if (!snapshot.ok) return { ok: false, reason: snapshot.reason ?? "refused" };
    const cursor = RemoteEventCursorSchema.safeParse((snapshot.result as { cursor?: unknown }).cursor);
    if (!cursor.success) return { ok: false, reason: "invalid-cursor" };
    this.mode = "resynced";
    this.snapshot = snapshot.result;
    // A snapshot's cursor starts a new line of events: an older sequence from another boot never holds it back.
    this.lastSequence = null;
    this.advance(cursor.data);
    return { ok: true };
  }

  /** Null when no result arrived: the connection ended or the wait ran out. */
  private async call(type: string, body: Record<string, unknown>): Promise<RemoteCallResult | null> {
    const id = `c${++this.ids}`;
    if (!this.link.send({ type, id, ...body })) return null;
    const frame = await this.link.next(candidate => candidate.type === "result" && candidate.id === id, this.options.timeoutMs);
    if (!frame || !isFrame(frame.result) || typeof frame.result.ok !== "boolean") return null;
    return frame.result as RemoteCallResult;
  }

  /**
   * Execution needs this live, admitted connection. A host in a state that
   * needs the owner never has one: admission is refused in each of those
   * states, and a signed access-ended closes the session it arrives on.
   */
  private refusal(): RemoteCallResult | null {
    return this.closed ? { ok: false, reason: "not-connected" } : null;
  }

  /**
   * Sends an operation under a new operation id. When no result arrives, the
   * send is kept as uncertain: the host may have run it. Only its status is
   * asked for afterwards (see {@link statusOf}); it is never sent again
   * implicitly.
   */
  async operate(operation: string, destination: RemoteDestination, params: unknown = {}): Promise<RemoteCallResult & { operationId?: string }> {
    const refused = this.refusal();
    if (refused) return refused;
    const unsigned = { operationId: randomUUID(), principal: this.principal, destination, operation };
    const request: RemoteOperationRequest = { ...unsigned, payloadDigest: sha256(canonicalRemoteOperationInput(unsigned, params)) };
    // Recorded before the send, so a connection lost at any point leaves it known as uncertain.
    this.controller.uncertain.set(request.operationId, { hostId: this.host.hostId, request, params, status: null });
    return this.deliver(request, params);
  }

  private async deliver(request: RemoteOperationRequest, params: unknown): Promise<RemoteCallResult & { operationId: string }> {
    const result = await this.call("operate", { request, params });
    if (!result) return { ok: false, reason: "uncertain", operationId: request.operationId };
    this.controller.uncertain.delete(request.operationId);
    return { ...result, operationId: request.operationId };
  }

  /** Asks the host what it recorded for an uncertain send. Read-only: never claims or starts it. */
  async statusOf(operationId: string): Promise<RemoteCallResult> {
    const send = this.controller.uncertain.get(operationId);
    if (!send || send.hostId !== this.host.hostId) return { ok: false, reason: "unknown-operation" };
    if (this.closed) return { ok: false, reason: "not-connected" };
    const result = await this.call("status", { request: send.request, params: send.params });
    if (!result) return { ok: false, reason: "uncertain" };
    if (result.ok) {
      const state = (result.result as { state?: unknown } | undefined)?.state;
      send.status = typeof state === "string" ? state : null;
      if (state === "succeeded" || state === "failed") this.controller.uncertain.delete(operationId);
    }
    return result;
  }

  /**
   * Sends an uncertain operation again, under its original id, which the
   * host claims at most once. Allowed only after the host reported it
   * `unconfirmed` (no receipt): an `accepted` or `unknown` send may already
   * have run and is never resent.
   */
  async retry(operationId: string): Promise<RemoteCallResult> {
    const send = this.controller.uncertain.get(operationId);
    if (!send || send.hostId !== this.host.hostId) return { ok: false, reason: "unknown-operation" };
    if (send.status !== "unconfirmed") return { ok: false, reason: "not-unconfirmed" };
    const refused = this.refusal();
    if (refused) return refused;
    send.status = null;
    return this.deliver(send.request, send.params);
  }

  async read(operation: string, destination: RemoteDestination, params: Record<string, unknown> = {}): Promise<RemoteCallResult> {
    if (this.closed) return { ok: false, reason: "not-connected" };
    return (await this.call("read", { request: { principal: this.principal, operation, destination, params } })) ?? { ok: false, reason: "no-answer" };
  }

  async answer(answer: Record<string, unknown>, response: Record<string, unknown>): Promise<RemoteCallResult> {
    const refused = this.refusal();
    if (refused) return refused;
    return (await this.call("answer", { request: { principal: this.principal, answer, response } })) ?? { ok: false, reason: "uncertain" };
  }

  async pending(): Promise<RemoteCallResult> {
    if (this.closed) return { ok: false, reason: "not-connected" };
    return (await this.call("pending", {})) ?? { ok: false, reason: "no-answer" };
  }
}
