// Source harness only. The ordinary controller does not import this network path.
import { relayEndpoint, relayTarget } from "./relay-target";
import { introduce, answerChallenge, transcriptIdentity } from "@zeros/protocol/relay/admission";
import { randomToken } from "@zeros/protocol/relay/credentials";
import { RelayRecoveryPassResultSchema, type Pass } from "@zeros/protocol/relay/passes";
import { requestRelay, verifyRelayOffer, verifyReply } from "@zeros/protocol/relay/replies";
import { decodeRelayFrame, requestLane } from "../../src/engine/transport/relay-wire";
import { remoteHostStateOf, type RemoteHostEvidence } from "./connection-state";
import type { AdmittedChannel, ControllerRelay } from "./controller";
import type { PairedHost } from "./paired-hosts";
import { latestRelayCertificate, openDevRelay, RelayOpenError, relaySend, type RelayConnection } from "./relay-carrier";
import { logHungUp } from "./connection-log";
import { isPushed } from "./pushed-frames";
import { DevRelayInvitations, relayRecord, type Options } from "./controller-invitations";

type Admission = Parameters<ControllerRelay["admit"]>[0];

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("relay-unavailable");
}

function failed(evidence?: RemoteHostEvidence) {
  const reading = evidence ? remoteHostStateOf(evidence, { paired: true }) : { state: "unreachable" as const, cause: "relay-unknown" };
  return { ok: false as const, reading };
}

/** A single reader owns the handshake until the signed welcome is verified.
 * In particular, a room notice can never enter the signed end-of-access path. */
class SessionReader {
  private waiting?: (value: unknown) => void;
  private output?: (bytes: Buffer) => void;
  private readonly urgent = new Set<string>();
  private transcript?: string;
  private terminal?: RemoteHostEvidence;
  private live = false;

  constructor(private readonly host: PairedHost) {}

  readonly receive = (bytes: Uint8Array, lane: "control" | "bulk") => {
    let frame: Record<string, unknown> | undefined;
    try {
      frame = decodeRelayFrame(bytes) as Record<string, unknown>;
      this.take(frame, bytes, lane);
    } catch (error) {
      // The carrier ends the connection for whatever is thrown here.
      logHungUp(this.host.hostId, this.terminal ? "access-ended" : frame ? "relay-frame" : "bad-frame", frame?.type);
      throw error;
    }
  };

  private take(frame: Record<string, unknown>, bytes: Uint8Array, lane: "control" | "bulk"): void {
    if (this.waiting) {
      check(lane === "control");
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve(frame);
      return;
    }
    check(!this.terminal && this.transcript);
    if (lane === "control" && frame.body) {
      const end = verifyReply(this.host, this.transcript, frame, Date.now());
      check(end.type === "access-ended");
      this.terminal = { kind: "access-ended", verified: true, reason: end.reason };
      // Stop consuming this connection immediately, including coalesced records.
      throw new Error("access-ended");
    }
    check(this.live && this.output);
    if (frame.type === "prompt-pending") {
      // No prompt content, authority or cursor. The ordered event follows.
      check(lane === "control" && Object.keys(frame).length === 1);
      return;
    }
    if (frame.type === "result") {
      check(typeof frame.id === "string" && this.urgent.delete(frame.id) === (lane === "control"));
    } else check(isPushed(frame.type) && lane === "bulk");
    this.output(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }

  async exchange(link: RelayConnection, frame: unknown, transcript?: string) {
    check(!link.closed && !this.waiting && !this.live);
    this.transcript = transcript;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        new Promise<unknown>((resolve, reject) => {
          this.waiting = resolve;
          timer = setTimeout(() => reject(new Error("relay-timeout")), 15_000);
          relaySend(link, frame);
        }),
        link.ended.then(evidence => { throw new RelayOpenError(evidence); }),
      ]);
    } finally {
      clearTimeout(timer);
      this.waiting = undefined;
    }
  }

  ended() { return this.terminal; }

  channel(link: RelayConnection): AdmittedChannel {
    check(!this.terminal && !link.closed && this.transcript);
    link.admit();
    this.live = true;
    return {
      listen: receive => { this.output = receive; },
      send: bytes => {
        const frame = decodeRelayFrame(bytes) as { id: string };
        if (requestLane(frame) === "control") {
          check(this.urgent.size < 256);
          this.urgent.add(frame.id);
        }
        link.send(bytes);
      },
      close: () => link.close(),
      get slow() { return link.slow; },
      get onTheWay() { return link.onTheWay; },
      ended: link.ended.then(evidence => this.terminal ?? evidence),
    };
  }
}

export class DevControllerRelay implements ControllerRelay {
  readonly invitations: DevRelayInvitations;

  constructor(private readonly options: Options) {
    this.invitations = new DevRelayInvitations(options);
  }

  async enable({ host, principal, transcript, current, exchange }: Parameters<ControllerRelay["enable"]>[0]) {
    const { enabled, store, keys, sealing } = this.options;
    try {
      if (enabled !== true || !current() || host.carrier !== "ssh") return false;
      const record = store.get(host.hostId);
      if (!record || record.carriers.relay || record.pairingAlias !== host.pairingAlias) return false;
      const signer = await keys.load(record.pairingAlias);
      const proof = { nonce: randomToken(16), controllerId: principal.controllerId, grantEpoch: principal.grantEpoch };
      check(signer.publicKey === record.controllerKey && current());
      const reply = await exchange(requestRelay(signer, transcript, proof));
      check(reply?.ok && current());
      const { certificate, session, reentry } = verifyRelayOffer(
        record, transcript, proof, reply.result, Date.now(), record.grant.expiresAt,
      );
      check(certificate.environment === relayEndpoint(this.options).environment);
      const updated = relayRecord(record, certificate, { session, reentry });
      await store.saveRelay(updated, { session, reentry }, sealing, Date.now(), current);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Keeps this pairing's recovery pass, on a session whose host accepted
   * `relay-recovery`: asks at every session start, naming the pass it holds.
   * The host answers `current` while that pass stays its live one, and a new
   * pass otherwise, as when an earlier answer was lost after the host had
   * already replaced the pass. Only a recovery pass of this room ending within
   * the grant is kept. Never fails the session.
   */
  async recover({ host, grant, read, current }: Parameters<NonNullable<ControllerRelay["recover"]>>[0]) {
    const { enabled, store, sealing } = this.options;
    try {
      if (enabled !== true || !current()) return false;
      // Read again: the admission may have replaced the pair since the session's record was read.
      const record = store.get(host.hostId);
      const route = record?.carriers.relay;
      if (!record || !route || record.pairingAlias !== host.pairingAlias || record.controllerId !== host.controllerId) return false;
      const held = await store.recoveryPass(record, sealing, Date.now(), current);
      check(current());
      const answer = await read(held?.passId);
      if (!answer?.ok || !current()) return false;
      const parsed = RelayRecoveryPassResultSchema.safeParse(answer.result);
      if (!parsed.success || !("pass" in parsed.data)) return false;
      const { pass } = parsed.data;
      if (pass.roomId !== route.roomId || pass.exp <= Date.now() || (grant.expiresAt !== undefined && pass.exp > grant.expiresAt)) return false;
      await store.saveRecovery(record, pass, sealing, Date.now(), current);
      return true;
    } catch {
      return false;
    }
  }

  async admit({ host, signer, mayAct, signal }: Admission) {
    const { enabled, store, sealing } = this.options;
    const current = () => !signal.aborted && mayAct();
    const route = host.carriers.relay;
    if (enabled !== true || !route || !current()) return failed();
    try {
      const { environment } = relayEndpoint(this.options);
      if (route.environment !== environment) return failed();
      let record = host;
      let displaced = false;
      let refreshed = false;
      // Tried at most once, after the pair was refused or ended: the room was registered again, or the device was away too long.
      let recovery: Pass | null | undefined;
      const recover = async () => {
        if (recovery !== undefined) return null;
        recovery = await store.recoveryPass(record, sealing, Date.now(), current);
        return recovery;
      };
      // At most one refresh. Re-entry and recovery obtain credentials but are
      // never an application channel and cannot carry a snapshot or a mutation.
      for (let attempt = 0; attempt < 4; attempt++) {
        const secrets = await store.relayCredentials(record, sealing, current);
        check("session" in secrets && current());
        let pass: Pass = !displaced && Date.now() < secrets.session.exp ? secrets.session : secrets.reentry;
        if (recovery && !refreshed) pass = recovery;
        else if (pass.exp <= Date.now()) {
          const held = refreshed ? null : await recover();
          if (!held) return failed({ kind: "relay-notice", code: "pass-expired" });
          pass = held;
        }
        check(current() && (!refreshed || pass.scope === "session"));
        const { roomId, certificate } = record.carriers.relay!;
        const opts = { enabled, ...relayTarget(this.options), roomId, certificate, pin: host, pass, mayAct: current, signal };
        const reader = new SessionReader(host);
        let link: RelayConnection;
        try {
          opts.certificate = await latestRelayCertificate(opts);
          link = await openDevRelay(opts, reader.receive);
        } catch (error) {
          // The room can disable a displaced pass, never the device grant.
          // Only a verified host response can replace the current pair.
          const refused = error instanceof RelayOpenError && error.evidence.kind === "relay-notice" && error.evidence.code === "pass-revoked";
          if (attempt === 0 && pass.scope === "session" && refused) {
            displaced = true;
            continue;
          }
          // Both passes of the pair refused: the room may have been registered again, which only a recovery pass outlives.
          if (pass.scope === "reentry" && refused && !refreshed && await recover()) continue;
          throw error;
        }
        let keep = false;
        try {
          const identity = { mode: "admit" as const, controllerId: host.controllerId };
          check(current() && !link.closed);
          const intro = introduce(link.channel, signer, identity);
          const challenge = await reader.exchange(link, intro);
          check(current() && !link.closed);
          const room = { roomId, environment };
          const { transcript, frame } = answerChallenge(
            link.channel, room, opts.certificate.generation, host, signer, identity, intro, challenge,
          );
          const response = await reader.exchange(link, frame, transcript);
          const reply = verifyReply(host, transcript, response, Date.now());
          if (reply.type === "access-ended") return failed({ kind: "access-ended", verified: true, reason: reply.reason });
          check(reply.type === "welcome" && current());
          const { session, reentry, grant } = reply;
          check(grant.expiresAt === undefined || session.exp <= grant.expiresAt);
          const updated = relayRecord(record, opts.certificate, { session, reentry });
          const canSave = () => current() && !reader.ended() && (grant.expiresAt === undefined || Date.now() < grant.expiresAt);
          await store.saveRelay(updated, { session, reentry }, sealing, Date.now(), canSave);
          check(canSave());
          record = updated;
          if (pass.scope !== "session") {
            displaced = false;
            refreshed = true;
            continue;
          }
          const { hostId, profileId, controllerId } = host;
          const principal = { hostId, profileId, controllerId, grantEpoch: grant.grantEpoch };
          const { bootId } = transcriptIdentity(transcript, host);
          const channel = reader.channel(link);
          keep = true;
          return { ok: true as const, channel, principal, bootId, transcript, grant };
        } catch (error) {
          const end = reader.ended();
          if (end) return failed(end);
          throw error;
        } finally {
          if (!keep) link.close();
        }
      }
    } catch (error) {
      return failed(error instanceof RelayOpenError ? error.evidence : undefined);
    }
    return failed();
  }
}
