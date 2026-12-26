// Local source harness only. No invitation field chooses a network endpoint.
import { relayEndpoint, relayTarget, type TestRelayTarget } from "./relay-target";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { RemoteDeviceNameSchema, type RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { introduce, answerChallenge } from "@zeros/protocol/relay/admission";
import { committedCode, randomToken, type RelayCertificate } from "@zeros/protocol/relay/credentials";
import { openInvitation } from "@zeros/protocol/relay/pairing";
import type { Pass } from "@zeros/protocol/relay/passes";
import { comparisonCode, verifyReply, respondToOffer } from "@zeros/protocol/relay/replies";
import { decodeRelayFrame } from "../../src/engine/transport/relay-wire";
import type { PairOutcome, RelayConfirmation, RelayPairInput } from "./controller";
import type { DeviceKeySealing, PairingKeys } from "./controller-identity";
import { PairedHostStoreError, type PairedHost, type PairedHostStore, type PendingPairing } from "./paired-hosts";
import { latestRelayCertificate, openDevRelay, relaySend, type RelayConnection } from "./relay-carrier";

export interface Options extends TestRelayTarget {
  enabled: boolean;
  keys: PairingKeys;
  store: PairedHostStore;
  sealing: DeviceKeySealing;
}

type Credentials = { session: Pass; reentry: Pass };
const reference = ({ passId, exp }: Pass) => ({ passId, exp });
export function relayRecord(host: PairedHost, certificate: RelayCertificate, { session, reentry }: Credentials): PairedHost {
  const { roomId, environment } = certificate;
  return { ...host, carriers: { ...host.carriers, relay: {
    environment, roomId, certificate, session: reference(session), reentry: reference(reentry),
  } } };
}

type Invitation = ReturnType<typeof openInvitation>;
type Pairing = PendingPairing | PairedHost;
type Run = { alias: string; stop: AbortController };
const failure = (reason: string, pending?: string): PairOutcome =>
  pending ? { ok: false, reason, pending } : { ok: false, reason };

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("pairing-interrupted");
}

// There is one expected control record at a time. While the person considers
// an offer, the host can still refuse or close the tunnel.
class PairReader {
  private next?: (value: unknown) => void;
  readonly receive = (bytes: Uint8Array, lane: "control" | "bulk") => {
    const take = this.next;
    check(take && lane === "control");
    this.next = undefined;
    take(decodeRelayFrame(bytes));
  };

  async wait(link: RelayConnection, timeout = 15_000) {
    check(!this.next && !link.closed);
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        new Promise<unknown>((resolve, reject) => {
          this.next = resolve;
          timer = setTimeout(() => reject(new Error("timeout")), timeout);
        }),
        link.ended.then(() => { throw new Error("disconnected"); }),
      ]);
    } finally {
      clearTimeout(timer);
      this.next = undefined;
    }
  }
}

export class DevRelayInvitations {
  private readonly running = new Map<string, Run>();

  private expiry?: NodeJS.Timeout;

  constructor(private readonly options: Options) {
    if (options.enabled) this.expire();
  }

  expire() {
    clearTimeout(this.expiry);
    const now = Date.now();
    let next = Infinity;
    for (const pending of this.options.store.pending()) {
      if (pending.carrier !== "relay") continue;
      if (pending.expiresAt > now) next = Math.min(next, pending.expiresAt);
      else {
        this.stop({ alias: pending.pairingAlias });
        this.discard(pending.pairingAlias);
      }
    }
    if (next !== Infinity) {
      const reap = () => {
        try { this.expire(); }
        catch { this.expiry = setTimeout(reap, 30_000).unref(); }
      };
      this.expiry = setTimeout(reap, Math.min(next - now, 2_147_483_647)).unref();
    }
  }

  stop(target?: { alias: string } | { hostId: string }) {
    if (!target) clearTimeout(this.expiry);
    for (const [hostId, run] of this.running) {
      if (!target || ("alias" in target ? target.alias === run.alias : target.hostId === hostId)) run.stop.abort();
    }
  }

  async start(given: RelayPairInput): Promise<PairOutcome> {
    try {
      const input = { ...given };
      if (!this.options.enabled) return failure("not-available");
      if (input.source !== "qr" && input.source !== "copied-text") return failure("invalid-invitation");
      const { hostId, roomId } = input.invitation as Invitation;
      this.expire();
      const { store } = this.options;
      let host = store.get(hostId);
      const pending = input.pendingAlias === undefined ? undefined : store.getPending(input.pendingAlias);
      if (input.pendingAlias !== undefined && (host || pending?.carrier !== "relay")) return failure("not-pending");
      const room = { roomId, environment: relayEndpoint(this.options).environment };
      if (host && (input.invitation as Invitation).mode === "pair") {
        const { profileId, hostKey } = openInvitation(input.invitation, room, undefined, Date.now());
        // Another key under a known id could put a stranger's computer behind a name the person trusts.
        if (profileId !== host.profileId || hostKey !== host.hostKey || !await input.replace?.(hostId) || store.get(hostId)) return failure("already-paired");
        host = undefined;
      }
      const previous = host ?? pending;
      const prior = previous?.carriers.relay;
      const invite = openInvitation(input.invitation, room, prior?.certificate, Date.now(), previous);
      if (invite.mode === "reentry") {
        if (!previous || prior?.roomId !== invite.roomId) return failure("not-paired");
        return await this.run(input, previous, invite);
      }
      if (store.pending().some(entry => entry.hostId === invite.hostId)) return failure("pairing-pending");
      return await this.run(input, undefined, invite, input.label);
    } catch {
      // Parser and OS errors can contain invitation material.
      return failure("invalid-invitation");
    }
  }

  async resume(alias: string, input: RelayConfirmation): Promise<PairOutcome> {
    try {
      if (!this.options.enabled) return failure("not-available");
      const record = this.options.store.getPending(alias);
      if (!record || record.carrier !== "relay") return failure("not-pending");
      if (Date.now() >= record.expiresAt) { this.expire(); return failure("expired"); }
      return await this.run({ ...input }, record);
    } catch {
      return failure("store-unavailable");
    }
  }

  private async run(input: RelayConfirmation, saved?: Pairing, invite?: Invitation, label?: string): Promise<PairOutcome> {
    const { store, keys, sealing } = this.options;
    const hostId = saved?.hostId ?? invite!.hostId;
    if (this.running.has(hostId)) return failure("pairing-busy");
    if (!RemoteDeviceNameSchema.safeParse(input.controllerName).success) return failure("invalid-name");
    const alias = saved?.pairingAlias ?? "zeros-" + randomUUID();
    const stop = new AbortController();
    this.running.set(hostId, { alias, stop });
    const current = () => !stop.signal.aborted && (input.mayAct?.() ?? true);
    const active = () => current() && !input.signal?.aborted;
    let created = false;
    let claimed = false;
    try {
      check(active());
      const signer = saved ? await keys.load(alias) : await keys.create(alias);
      created = !saved;
      check(active());
      let record = saved;
      if (!record) {
        const { environment, profileId, hostKey, certificate, roomId, invitationId, pass, secret } = invite!;
        record = {
          hostId, profileId, hostKey, controllerKey: signer.publicKey, carrier: "relay", label: label!,
          pairingAlias: alias, pairingId: randomUUID(), startedAt: Date.now(), expiresAt: pass.exp,
          carriers: { relay: { environment, roomId, certificate, invitationId, pairing: reference(pass) } },
        };
        // Persist the key and sealed proof before the host can bind a claim to it.
        await store.saveRelay(record, { pairing: pass, secret }, sealing, Date.now(), active);
        this.expire();
      }
      check(record.controllerKey === signer.publicKey && active());
      if (!invite) {
        check(!("controllerId" in record) && record.carriers.relay);
        const secrets = await store.relayCredentials(record, sealing, active);
        check("pairing" in secrets && active());
        const { environment, roomId, certificate, invitationId } = record.carriers.relay;
        invite = { version: 4, mode: "pair", hostId, profileId: record.profileId, hostKey: record.hostKey,
          environment, roomId, certificate, invitationId, pass: secrets.pairing, secret: secrets.secret };
      }
      return await this.exchange(record, signer, invite, input, stop.signal, current, () => { claimed = true; });
    } catch (error) {
      const paired = store.get(hostId);
      if (error instanceof PairedHostStoreError && error.committed && paired?.pairingAlias === alias && current())
        return { ok: true, host: paired };
      if (input.signal?.aborted && current() && !paired) {
        this.discard(alias);
        return failure("cancelled");
      }
      if (created && !claimed) this.discard(alias);
      if (store.getPending(alias)) return failure("approval-unknown", alias);
      return failure(active() ? "relay-unavailable" : "cancelled");
    } finally {
      this.running.delete(hostId);
    }
  }

  private async connectedThere(input: RelayConfirmation, until: number, over: AbortSignal): Promise<boolean> {
    const end = input.signal ? AbortSignal.any([over, input.signal]) : over;
    let stop!: () => void;
    const ended = new Promise<false>(resolve => { stop = () => resolve(false); });
    end.addEventListener("abort", stop, { once: true });
    try { return !end.aborted && await Promise.race([Promise.resolve(input.confirmConnected?.(until) ?? false), ended]); }
    finally { end.removeEventListener("abort", stop); }
  }

  private discard(alias: string) {
    this.options.store.removePending(alias);
    this.options.keys.forget(alias);
  }

  private async exchange(
    record: Pairing, signer: RemoteDeviceSigner, invite: Invitation, input: RelayConfirmation,
    signal: AbortSignal, current: () => boolean, claiming: () => void,
  ): Promise<PairOutcome> {
    const { enabled, store, sealing } = this.options;
    const { hostId, profileId, hostKey, controllerKey, label, pairingAlias } = record;
    const { roomId, pass, invitationId, secret } = invite;
    const pin = { hostId, profileId, hostKey };
    let cancelling = false;
    const opts = { enabled, ...relayTarget(this.options), roomId, certificate: invite.certificate, pin, pass, signal,
      mayAct: () => current() && (cancelling || !input.signal?.aborted) };
    opts.certificate = await latestRelayCertificate(opts);
    const reader = new PairReader();
    const link = await openDevRelay(opts, reader.receive);
    try {
      const number = randomToken(32);
      const identity = { mode: "pair" as const, secret, invitationId, controllerName: input.controllerName, number };
      check(opts.mayAct() && !link.closed);
      const intro = introduce(link.channel, signer, identity);
      relaySend(link, intro);
      const challenge = await reader.wait(link);
      check(opts.mayAct() && !link.closed);
      const { transcript, frame } = answerChallenge(link.channel, { roomId, environment: relayEndpoint(this.options).environment },
        opts.certificate.generation, pin, signer, identity, intro, challenge);
      claiming();
      relaySend(link, frame);
      const first = await reader.wait(link);
      check(current());
      let reply = verifyReply(pin, transcript, first, Date.now());
      if (reply.type === "pair-offer") {
        check(invite.mode === "pair");
        check(!("controllerId" in record) && !link.closed);
        const { pairingId, expiresAt, number: host } = reply;
        store.relayDeadline(pairingAlias, expiresAt);
        this.expire();
        const code = comparisonCode(transcript, pairingId, host === undefined ? undefined : { controller: number, host });
        const mayShow = committedCode(invitationId) !== "required" || store.countCode(hostId, Date.now());
        const view = Object.freeze({ code, hostId, hostKey, controllerKey, expiresAt,
          instruction: "Compare both device keys and type the code on the host." });
        const verdict = reader.wait(link, Math.min(305_000, expiresAt - Date.now() + 5000));
        const ended = verdict.then(value => ({ value }));
        let cancel!: () => void;
        const aborted = new Promise<false>(resolve => { cancel = () => resolve(false); });
        input.signal?.addEventListener("abort", cancel, { once: true });
        try {
          const choice = await Promise.race([ended, aborted, Promise.resolve().then(() =>
            mayShow && opts.mayAct() ? input.confirmCode(view) : false)]);
          if (typeof choice === "boolean") {
            check(current() && !link.closed);
            const yes = choice && !input.signal?.aborted;
            const decide = (action: "confirm" | "cancel") => {
              check(current() && !link.closed);
              // Explicit Cancel must still reach the host. Losing the owning window or account always ends the connection.
              cancelling = action === "cancel";
              relaySend(link, respondToOffer(pin, signer, transcript, first, action, Date.now(), number).frame);
            };
            decide(yes ? "confirm" : "cancel");
            if (yes) {
              try { input.onWaiting?.(view); } catch { /* delivery cannot undo confirmation */ }
              if (await Promise.race([ended, aborted]) === false) decide("cancel");
            }
            if (!yes || input.signal?.aborted) {
              // Let the signed cancel leave, but its acknowledgement is not required to forget the proof.
              this.discard(pairingAlias);
              await Promise.race([ended.catch(() => undefined), delay(500)]);
              return failure(mayShow ? "cancelled" : "too-many-codes");
            }
          }
          reply = verifyReply(pin, transcript, (await ended).value, Date.now());
          check("pairingId" in reply && reply.pairingId === pairingId);
        } finally {
          input.signal?.removeEventListener("abort", cancel);
        }
      }
      check(current());
      if (reply.type === "pair-ended") {
        check(!("controllerId" in record));
        this.discard(pairingAlias);
        return failure(reply.reason);
      }
      if (reply.type === "access-ended") {
        if (!("controllerId" in record)) this.discard(pairingAlias);
        return failure(reply.reason);
      }
      check(reply.type === "pair-verdict" && !input.signal?.aborted);
      if (!("controllerId" in record) && committedCode(invitationId) === "required") {
        const yes = await this.connectedThere(input, store.getPending(pairingAlias)?.expiresAt ?? 0, signal);
        check(current() && !input.signal?.aborted);
        if (!yes) {
          this.discard(pairingAlias);
          return failure("not-seen");
        }
      }
      const { controllerId, session, reentry, grant } = reply;
      check(!("controllerId" in record) || record.controllerId === controllerId);
      check(session.exp <= (grant.expiresAt ?? Infinity));
      const paired: PairedHost = "controllerId" in record ? record : {
        ...pin, controllerKey, controllerId, label, pairingAlias, carrier: "relay", carriers: {},
        grant, pairedAt: Date.now(), lastSeen: Date.now(),
      };
      const host = relayRecord(paired, opts.certificate, { session, reentry });
      await store.saveRelay(host, { session, reentry }, sealing, Date.now(),
        () => current() && !input.signal?.aborted && Date.now() < Math.min(session.exp, reentry.exp));
      return { ok: true, host };
    } finally {
      link.close();
    }
  }
}
