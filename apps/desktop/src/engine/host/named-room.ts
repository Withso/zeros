import { createHash } from "node:crypto";
import { canonicalRemoteJson } from "@zeros/protocol/remote-host";
import { REMOTE_MACHINE_CONTEXTS } from "@zeros/protocol/remote-machines";
import type { RemoteSignedText } from "@zeros/protocol/remote-directory";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import type { HostIdentity } from "./host-db";
import { RelayRetry } from "./relay-retry";

export const REMOVAL_NOTICE = "This computer was removed from your Zeros account.";
export const MACHINE_REMOVED = REMOVAL_NOTICE + " Run zeros host release --this-computer-only, then enroll it again.";
/** Its owner removed this computer, so only they may add it again. */
export class MachineRemovedError extends Error { constructor() { super(MACHINE_REMOVED); } }

/** A statement of this host's own, for Zeros. */
export function hostSigned(signer: RemoteDeviceSigner, context: string, value: object): RemoteSignedText {
  const payload = canonicalRemoteJson(value);
  return {
    payload, keyId: createHash("sha256").update(signer.publicKey).digest("base64url").slice(0, 16),
    signature: signer.sign(Buffer.from(`${context}\0${payload}`, "utf8")),
  };
}

/** `not-kept`: an older Zeros, or not a personal computer. */
export type RoomAnswer = "kept" | "removed" | "not-kept" | "unanswered";

export async function nameRoom({ origin, identity: { hostId, profileId }, signer, room, signal }: {
  origin: string; identity: HostIdentity; signer: RemoteDeviceSigner; room: { roomId: string; slot: string } | null; signal: AbortSignal;
}): Promise<RoomAnswer> {
  const body = hostSigned(signer, REMOTE_MACHINE_CONTEXTS.room, {
    hostId, profileId, room: room && { roomId: room.roomId, slot: room.slot }, at: Date.now(),
  });
  try {
    const reply = await fetch(origin + "/v1/remote-hosts/room", {
      method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    });
    if (reply.status === 204) return "kept";
    const said = await reply.json().catch(() => null) as { error?: { code?: unknown } } | null, code = said?.error?.code;
    // Zeros forgets a removed computer after 30 days and then no longer knows its key.
    if (reply.status === 410 && code === "machine_released" || reply.status === 403 && code === "machine_proof_invalid") return "removed";
    return reply.status === 404 || code === "not_personal" ? "not-kept" : "unanswered";
  } catch { return "unanswered"; }
}

/** Keeps Zeros told which Relay room is this computer's, and hears from it that its owner removed the computer. */
export class NamedRoom {
  /** This Zeros takes the computer's name with a reservation and a ticket. */
  kept = false;
  private asking?: Promise<RoomAnswer>;
  private timer?: NodeJS.Timeout;
  private retry = new RelayRetry();
  private reportAfter = 0;

  constructor(private readonly deps: { name(): Promise<RoomAnswer>; removed(): void; signal: AbortSignal }) {}

  /** An optional directory hint. Only another hint may retry it, never the access-check timer. */
  async requested(): Promise<void> {
    const now = performance.now();
    if (this.kept || this.asking || this.deps.signal.aborted || now < this.reportAfter) return;
    this.reportAfter = now + 10 * 60_000;
    if (await this.deps.name() === "kept") this.kept = true;
  }

  /** The next answer. Without one it asks again by itself. */
  tell(): Promise<RoomAnswer> {
    return this.asking ??= this.ask().finally(() => { this.asking = undefined; });
  }

  private async ask(): Promise<RoomAnswer> {
    clearTimeout(this.timer);
    const answer = await this.deps.name();
    if (this.deps.signal.aborted) return "unanswered";
    if (answer === "unanswered") {
      this.timer = setTimeout(() => { if (!this.deps.signal.aborted) void this.tell(); }, this.retry.next({ kind: "failed" }));
      this.timer.unref();
      return answer;
    }
    this.retry = new RelayRetry();
    if (answer === "kept") this.kept = true;
    else if (answer === "removed") this.deps.removed();
    return answer;
  }
}
