import { z } from "zod";
import type { RelayInvitationSchema } from "@zeros/protocol/relay/pairing";
import { remoteUnavailableError } from "./remote-unavailable";

/**
 * The window's side of Add a Mac. Electron main runs every pairing step
 * (main decides who may pair, holds the keys and talks to the host); this
 * client only starts a pairing, answers the code, cancels, and keeps the
 * latest step main reported for each pairing this document started, so the
 * Devices screens can render them. It dispatches only while the internal
 * feature is active and main reports it on; once main reports it off or the
 * client closes, every pairing is dropped and no reply is handed back.
 * Main's reports are checked: anything not in the shapes below is ignored.
 */

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const time = z.number().nonnegative().finite();
const fingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/_-]{1,64}$/);
const GrantSchema = z.object({ repositories: z.record(z.string(), z.array(z.string())), expiresAt: time.optional() }).strict();
const sshFingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);
const label = z.string().min(1).max(256);
/** A paired host as main shows it: names and fingerprints only, never a key, path, alias or SSH user. */
const DirectHostSchema = z.object({
  hostId: uuid,
  name: label,
  hostKeyFingerprint: fingerprint,
  sshKeyFingerprint: sshFingerprint,
  lastSeen: time.nullable(),
  repositoryLabels: z.record(z.string(), label),
  connected: z.boolean(),
  savesHistory: z.literal(true).optional(),
  reconnects: z.literal(true).optional(),
  state: z.string().nullable(),
  retryAt: time.optional(),
  grant: GrantSchema,
  /** This pairing, opaque (a digest): never the alias itself. */
  pairing: z.string().regex(/^[0-9a-f]{32}$/),
}).strict();
const HostSchema = z.union([
  DirectHostSchema,
  DirectHostSchema.extend({ carrier: z.enum(["relay", "local"]), sshKeyFingerprint: z.null() }),
]);
const CodeSchema = z.object({
  code: z.string().min(1).max(32),
  hostId: uuid,
  hostKeyFingerprint: fingerprint,
  controllerKeyFingerprint: fingerprint,
  expiresAt: time,
  instruction: z.string(),
}).strict();
const ProgressSchema = z.discriminatedUnion("step", [
  z.object({ step: z.literal("connecting") }).strict(),
  z.object({ step: z.literal("confirm-code"), code: CodeSchema }).strict(),
  z.object({ step: z.literal("waiting"), code: CodeSchema }).strict(),
  z.object({ step: z.literal("approved"), host: HostSchema }).strict(),
  z.object({ step: z.literal("failed"), reason: z.string(), state: z.string().optional(), pending: z.string().optional() }).strict(),
]);
const PairingMessageSchema = z.object({ kind: z.literal("pairing"), pairingId: uuid, progress: ProgressSchema }).strict();
const SshKeySchema = z.object({ algorithm: z.string(), key: z.string(), fingerprint: z.string() }).strict();
const DirectPendingSchema = z.object({
  alias: z.string().regex(/^zeros-[0-9a-f-]{36}$/),
  hostId: uuid,
  name: label,
  hostKeyFingerprint: fingerprint,
  sshKeyFingerprint: sshFingerprint,
  startedAt: time,
  expiresAt: time,
}).strict();
const PendingPairingSchema = z.union([
  DirectPendingSchema,
  DirectPendingSchema.extend({ carrier: z.enum(["relay", "local"]), sshKeyFingerprint: z.null() }),
]);
const PairingStateSchema = z.object({
  active: z.array(z.object({ pairingId: uuid, progress: ProgressSchema }).strict()),
  pending: z.array(PendingPairingSchema),
}).strict();

export type RemotePairingCode = z.infer<typeof CodeSchema>;
export type RemotePairingProgress = z.infer<typeof ProgressSchema>;
export type RemoteSshKey = z.infer<typeof SshKeySchema>;
export type RemotePendingPairing = z.infer<typeof PendingPairingSchema>;

export type RemotePairRequest = { controllerName: string } & (
  | { carrier: "local"; profileId: string }
  | { carrier: "local"; discover: true }
  | { carrier: "relay"; resume: string }
  | {
    carrier: "relay"; source: "qr" | "copied-text"; label: string;
    invitation: z.input<typeof RelayInvitationSchema>; pendingAlias?: string;
  }
  | {
    ssh: { user: string; host: string; port: number; identityFile: string };
    sshPin: { algorithm: string; key: string };
  }
);

type CallResult = { ok: boolean; reason?: string; result?: unknown; pairingId?: string };

/** The main-process commands, by literal name (the preload allowlist reads these call sites). */
export interface RemotePairingCommands {
  sshIdentity(identityFile: string): Promise<CallResult>;
  scanSshHost(host: string, port: number): Promise<CallResult>;
  pair(request: RemotePairRequest): Promise<CallResult>;
  answer(pairingId: string, go: boolean): Promise<CallResult>;
  cancel(pairingId: string): Promise<CallResult>;
  pairings(): Promise<CallResult>;
  recover(alias: string, controllerId: string): Promise<CallResult>;
  abandon(alias: string): Promise<CallResult>;
  forget(hostId: string, pairing?: string): Promise<CallResult>;
}

/** Main refused, or could not do it. */
export class RemotePairingError extends Error {
  readonly code = "REMOTE_PAIRING_REFUSED";
  constructor(readonly reason: string) {
    super(`Add a Mac could not continue (${reason}).`);
  }
}

export interface RemotePairingSnapshot {
  /** This document's pairings, newest last, each at the latest step main reported. */
  pairings: ReadonlyArray<{ pairingId: string; progress: RemotePairingProgress }>;
  /** Pairings whose verdict was lost: each can be recovered or abandoned. */
  pending: readonly RemotePendingPairing[];
}

const EMPTY: RemotePairingSnapshot = Object.freeze({ pairings: Object.freeze([]), pending: Object.freeze([]) });

export class RemotePairingClient {
  private pairings = new Map<string, RemotePairingProgress>();
  private pending: readonly RemotePendingPairing[] = [];
  private snapshotValue: RemotePairingSnapshot = EMPTY;
  private readonly listeners = new Set<() => void>();
  private enabled = false;
  private closed = false;
  /** Moved on whenever main reports the feature off or the client closes: replies to older calls are dropped. */
  private epoch = 0;
  /** Moved on by every change this document saw to one pairing: a step from main, a start or a dismissal. */
  private revision = 0;
  /** The revision of each pairing's latest change, so a refresh read before it can't undo it. */
  private touched = new Map<string, number>();
  /** Refreshes in the order they were sent, and the newest one applied: an older reply never replaces a newer one. */
  private refreshes = 0;
  private appliedRefresh = 0;

  constructor(private readonly deps: { commands: RemotePairingCommands; active: () => boolean }) {}

  /** Applies a message from main: host reports turn the client on or off; pairing reports update one pairing. */
  apply(message: unknown): void {
    if (this.closed || typeof message !== "object" || message === null) return;
    const kind = (message as { kind?: unknown }).kind;
    if (kind === "hosts") {
      const enabled = (message as { enabled?: unknown }).enabled === true;
      if (!enabled) this.reset();
      this.enabled = enabled;
      return;
    }
    if (kind !== "pairing" || !this.enabled) return;
    const parsed = PairingMessageSchema.safeParse(message);
    if (!parsed.success) return;
    this.touch(parsed.data.pairingId);
    this.pairings.set(parsed.data.pairingId, parsed.data.progress);
    this.changed();
  }

  private touch(pairingId: string): void {
    this.revision += 1;
    this.touched.set(pairingId, this.revision);
  }

  /** Main confirmed the feature on for this document. */
  enable(): void {
    if (!this.closed) this.enabled = true;
  }

  close(): void {
    this.closed = true;
    this.reset();
    this.enabled = false;
  }

  private reset(): void {
    this.epoch += 1;
    this.touched = new Map();
    if (this.pairings.size === 0 && this.pending.length === 0) return;
    this.pairings = new Map();
    this.pending = [];
    this.changed();
  }

  private changed(): void {
    this.snapshotValue = { pairings: [...this.pairings].map(([pairingId, progress]) => ({ pairingId, progress })), pending: this.pending };
    for (const listener of [...this.listeners]) listener();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The same object until something changes. */
  snapshot(): RemotePairingSnapshot {
    return this.snapshotValue;
  }

  private live(): boolean {
    return !this.closed && this.enabled && this.deps.active();
  }

  /** Runs one main call; a refusal throws, and a reply that lands after the feature went off is dropped. */
  private async call(run: () => Promise<CallResult>): Promise<CallResult> {
    if (!this.live()) throw remoteUnavailableError();
    const epoch = this.epoch;
    const result = await run();
    if (epoch !== this.epoch || !this.live()) throw remoteUnavailableError();
    if (!result.ok) throw new RemotePairingError(result.reason ?? "refused");
    return result;
  }

  /** The public half of the owner's SSH identity, for the `authorized_keys` line. */
  async sshIdentity(identityFile: string): Promise<RemoteSshKey> {
    const result = await this.call(() => this.deps.commands.sshIdentity(identityFile));
    const parsed = SshKeySchema.safeParse(result.result);
    if (!parsed.success) throw new RemotePairingError("invalid-response");
    return parsed.data;
  }

  /** The host's SSH keys, for the owner to compare with what the host shows; none is trusted until the owner confirms one. */
  async scanSshHost(host: string, port: number): Promise<RemoteSshKey[]> {
    const result = await this.call(() => this.deps.commands.scanSshHost(host, port));
    const parsed = z.object({ keys: z.array(SshKeySchema) }).strict().safeParse(result.result);
    if (!parsed.success) throw new RemotePairingError("invalid-response");
    return parsed.data.keys;
  }

  /** Starts a pairing; its steps arrive from main. */
  async pair(request: RemotePairRequest): Promise<string> {
    const result = await this.call(() => this.deps.commands.pair(request));
    const pairingId = uuid.safeParse(result.pairingId);
    if (!pairingId.success) throw new RemotePairingError("invalid-response");
    if (!this.pairings.has(pairingId.data)) {
      this.touch(pairingId.data);
      this.pairings.set(pairingId.data, { step: "connecting" });
      this.changed();
    }
    return pairingId.data;
  }

  async answer(pairingId: string, go: boolean): Promise<void> {
    await this.call(() => this.deps.commands.answer(pairingId, go));
  }

  async cancel(pairingId: string): Promise<void> {
    await this.call(() => this.deps.commands.cancel(pairingId));
  }

  /**
   * Reads main's pairings for this document again, and the pending ones. A
   * reply older than one already applied is dropped, and a pairing that
   * changed after this read was sent keeps that change: main's events are
   * newer than a list read before them. An ended pairing's outcome stays
   * until {@link dismiss}.
   */
  async refresh(): Promise<void> {
    const sent = this.revision;
    const order = ++this.refreshes;
    const result = await this.call(() => this.deps.commands.pairings());
    const parsed = PairingStateSchema.safeParse(result.result);
    if (!parsed.success) throw new RemotePairingError("invalid-response");
    if (order < this.appliedRefresh) return;
    this.appliedRefresh = order;
    const next = new Map<string, RemotePairingProgress>();
    for (const entry of parsed.data.active) {
      if ((this.touched.get(entry.pairingId) ?? 0) <= sent) next.set(entry.pairingId, entry.progress);
    }
    for (const [pairingId, at] of this.touched) {
      if (at <= sent) {
        this.touched.delete(pairingId);
        continue;
      }
      const latest = this.pairings.get(pairingId);
      if (latest) next.set(pairingId, latest);
    }
    // An ended pairing's outcome stays until the owner dismisses it, though main no longer lists the run.
    for (const [pairingId, progress] of this.pairings) {
      if ((progress.step === "approved" || progress.step === "failed") && !next.has(pairingId)) next.set(pairingId, progress);
    }
    this.pairings = next;
    this.pending = parsed.data.pending;
    this.changed();
  }

  async recover(alias: string, controllerId: string): Promise<void> {
    await this.call(() => this.deps.commands.recover(alias, controllerId));
    await this.refresh();
  }

  async abandon(alias: string): Promise<void> {
    await this.call(() => this.deps.commands.abandon(alias));
    await this.refresh();
  }

  async forget(hostId: string, pairing?: string): Promise<void> {
    await this.call(() => this.deps.commands.forget(hostId, pairing));
  }

  /** Clears an ended pairing from the screens once the owner has seen its outcome. */
  dismiss(pairingId: string): void {
    const progress = this.pairings.get(pairingId);
    if (!progress || (progress.step !== "approved" && progress.step !== "failed")) return;
    this.touch(pairingId);
    this.pairings.delete(pairingId);
    this.changed();
  }
}

export const EMPTY_REMOTE_PAIRING_SNAPSHOT = EMPTY;
