// Source harness only. The ordinary controller does not import this network path.
import { relayEndpoint, relayTarget } from "./relay-target";
import { introduce, answerChallenge, transcriptIdentity } from "@zeros/protocol/relay/admission";
import { randomToken } from "@zeros/protocol/relay/credentials";
import { requestRelay, verifyRelayOffer, verifyReply } from "@zeros/protocol/relay/replies";
import { decodeRelayFrame, requestLane } from "../../src/engine/transport/relay-wire";
import { remoteHostStateOf, type RemoteHostEvidence } from "./connection-state";
import type { AdmittedChannel, ControllerRelay } from "./controller";
import type { PairedHost } from "./paired-hosts";
import { latestRelayCertificate, openDevRelay, RelayOpenError, relaySend, type RelayConnection } from "./relay-carrier";
import { DevRelayInvitations, relayRecord, type Options } from "./controller-invitations";

type Admission = Parameters<ControllerRelay["admit"]>[0];
function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("relay-unavailable");
}

function failed(evidence: RemoteHostEvidence = { kind: "relay-unavailable" }) {
  return { ok: false as const, reading: remoteHostStateOf(evidence, { paired: true }) };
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
    const frame = decodeRelayFrame(bytes) as Record<string, unknown>;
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
    } else check(frame.type === "event" && lane === "bulk");
    this.output(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  };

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
      // At most one refresh. Re-entry obtains credentials but is never an
      // application channel and cannot carry a snapshot or a mutation.
      for (let attempt = 0; attempt < 3; attempt++) {
        const secrets = await store.relayCredentials(record, sealing, current);
        check("session" in secrets && current());
        const pass = !displaced && Date.now() < secrets.session.exp ? secrets.session : secrets.reentry;
        if (pass.exp <= Date.now()) return failed({ kind: "relay-notice", code: "pass-expired" });
        check(!refreshed || pass.scope === "session");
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
          if (attempt === 0 && pass.scope === "session" && error instanceof RelayOpenError &&
              error.evidence.kind === "relay-notice" && error.evidence.code === "pass-revoked") {
            displaced = true;
            continue;
          }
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
          if (pass.scope === "reentry") {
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
