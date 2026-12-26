import { z } from "zod";
import {
  REMOTE_ADDING_CONTEXTS, REMOTE_ADDING_LIMITS, remoteAddingDigest, RemoteAddingWishSchema, sealForWish, type RemoteAddingAnswerSchema, type RemoteAddingWish,
} from "@zeros/protocol/remote-adding";
import { RemoteSignedTextSchema, type RemoteSignedText } from "@zeros/protocol/remote-directory";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { newRemoteNonce, nodeRemoteCrypto } from "./device-keys";
import type { HostIdentity } from "./host-db";
import { hostSigned } from "./named-room";
import { RelayRetry } from "./relay-retry";

type Answer = z.infer<typeof RemoteAddingAnswerSchema>["answer"];
/** Both reject when Zeros can't be reached or says no. */
export interface AskAdding {
  listen(question: RemoteSignedText, signal: AbortSignal): Promise<unknown>;
  answer(statement: RemoteSignedText, signal: AbortSignal): Promise<void>;
}
const REPLY_BYTES = 16 * 1024;
/** Over HTTPS, or loopback HTTP for a test. Never follows a redirect, and reads an answer only to its limit. */
export function askAddingAt(origin: string, fetcher: typeof fetch = fetch): AskAdding {
  const post = async (path: string, body: RemoteSignedText, signal: AbortSignal) => {
    const url = new URL(origin + path);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) throw new Error("Only over HTTPS");
    const reply = await fetcher(url, { method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]), headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!reply.ok) throw new Error(`Zeros answered ${reply.status}`);
    return reply;
  };
  return {
    async listen(question, signal) {
      const parts: Uint8Array[] = [];
      let size = 0;
      for await (const part of ((await post("/v1/remote-hosts/adding", question, signal)).body ?? []) as unknown as AsyncIterable<Uint8Array>) {
        if ((size += part.byteLength) > REPLY_BYTES) throw new Error("The answer is too large");
        parts.push(part);
      }
      return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
    },
    async answer(statement, signal) { await (await post("/v1/remote-hosts/adding/answer", statement, signal)).body?.cancel(); },
  };
}

/** `asked`: a device has its invitation, and connects with it. */
export type AddingNow = { state: "listening" } | { state: "asked"; invitationId: string; name: string };

/** Setup asks twice a second. Without it nobody is at the terminal any more. */
const GONE_MS = 5_000;
/** An answer without a wish that came sooner didn't wait, so asking again at once would never stop. */
const SPACING_MS = 1_000;
const TIMEOUT_MS = 40_000;
const ReplySchema = z.strictObject({ wish: RemoteSignedTextSchema.nullable() });

const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
  signal.addEventListener("abort", done, { once: true });
});

/**
 * Adds a device of this computer's owner without a line to paste, only while setup keeps asking. What Zeros brings lets nobody
 * in: it leads to an invitation that takes no other code than the one that both people compare (relay/pairing.ts).
 */
export class HostAdding {
  private asked = -Infinity;
  private running: AbortController | null = null;
  private now: AddingNow = { state: "listening" };
  private readonly wishes: number[] = [];

  constructor(private readonly deps: {
    identity: HostIdentity; signer: RemoteDeviceSigner; server: AskAdding;
    /** Null: not enrolled as somebody's own computer. */
    machine(): { machineId: string; ownerId: string } | null;
    /** A device is being paired already, by a line. */
    busy(): boolean;
    /** One that takes no other code than the one that both people compare. */
    invite(): Promise<{ invitationId: string }>;
    clock?: () => number; random?: () => number;
  }) {}

  private clock() { return (this.deps.clock ?? Date.now)(); }

  /** Setup asks until a device has its invitation, which it hears once, and again for another one. Null: this computer can't be added this way. */
  listen(): AddingNow | null {
    if (!this.deps.machine()) return null;
    this.asked = performance.now();
    if (this.now.state === "asked") {
      const { now } = this;
      this.now = { state: "listening" };
      return now;
    }
    if (!this.running) {
      const running = this.running = new AbortController();
      const watch = setInterval(() => { if (performance.now() - this.asked > GONE_MS) running.abort(); }, 500);
      void this.run(running.signal).catch(() => {}).finally(() => { clearInterval(watch); if (this.running === running) this.running = null; });
    }
    return this.now;
  }

  stop(): void { this.running?.abort(); this.running = null; }

  private async run(signal: AbortSignal): Promise<void> {
    const { identity: { hostId, profileId }, signer, server, random } = this.deps, retry = new RelayRetry(random);
    const say = (context: string, value: object) => hostSigned(signer, context, { hostId, profileId, ...value }), listening = newRemoteNonce();
    while (!signal.aborted) {
      const from = performance.now();
      try {
        const { wish } = ReplySchema.parse(await server.listen(say(REMOTE_ADDING_CONTEXTS.listen, { listening }), signal));
        if (!wish) {
          await pause(Math.max(0, SPACING_MS - (performance.now() - from)), signal);
          continue;
        }
        const { answer, invited } = await this.consider(wish, listening);
        if (signal.aborted) return;
        // Before it is sent: it can arrive although this computer never hears so.
        if (invited) this.now = { state: "asked", ...invited };
        await server.answer(say(REMOTE_ADDING_CONTEXTS.answer, { wish: remoteAddingDigest(wish.payload), answer }), signal);
        if (invited) return;
      } catch {
        if (signal.aborted) return;
        await pause(retry.next({ kind: "failed" }), signal);
      }
    }
  }

  private async consider(said: RemoteSignedText, listening: string): Promise<{ answer: Answer; invited?: { invitationId: string; name: string } }> {
    const wish = this.wish(said, listening), now = this.clock();
    if (!wish) return { answer: { state: "refused" } };
    if (this.deps.busy()) return { answer: { state: "busy" } };
    while (this.wishes.length && now - this.wishes[0]! >= REMOTE_ADDING_LIMITS.lifeMs) this.wishes.shift();
    if (this.wishes.length >= REMOTE_ADDING_LIMITS.wishes) return { answer: { state: "too-many" } };
    this.wishes.push(now);
    const invitation = await this.deps.invite();
    return { answer: { state: "invited", sealed: sealForWish(JSON.stringify(invitation), said.payload) }, invited: { invitationId: invitation.invitationId, name: wish.deviceName } };
  }

  /** What Zeros checked as well, again: it isn't believed. */
  private wish({ payload, signature }: RemoteSignedText, listening: string): RemoteAddingWish | null {
    const machine = this.deps.machine(), { hostId, profileId } = this.deps.identity;
    const { data } = RemoteAddingWishSchema.safeParse((() => { try { return JSON.parse(payload) as unknown; } catch { return null; } })());
    if (!data || !machine || data.machineId !== machine.machineId || data.accountId !== machine.ownerId || data.hostId !== hostId || data.profileId !== profileId || data.listening !== listening) return null;
    return nodeRemoteCrypto.verify(data.deviceKey, new TextEncoder().encode(`${REMOTE_ADDING_CONTEXTS.wish}\0${payload}`), signature) ? data : null;
  }
}
