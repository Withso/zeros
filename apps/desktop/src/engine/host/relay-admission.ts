// Development only. An invitation and a pass can open an encrypted exchange.
// Only HostControllers can commit a registration or authorize a session.
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { REMOTE_RELAY_RECOVERY_RENEW_MS } from "@zeros/protocol/remote-agents";
import { remoteGrantStanding, type RemoteGrant } from "@zeros/protocol/remote-host";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { RelayChallenge, type RelayHost, type VerifiedRequest } from "@zeros/protocol/relay/admission";
import { encoded, randomToken, type CommittedCode, type RelayCertificate } from "@zeros/protocol/relay/credentials";
import type { RelaySession } from "@zeros/protocol/relay/noise";
import { openInvitation } from "@zeros/protocol/relay/pairing";
import type { Pass } from "@zeros/protocol/relay/passes";
import { BODY } from "@zeros/protocol/relay/records";
import { signReply, verifyDecision, type SignedReply } from "@zeros/protocol/relay/replies";
import type { EngineStream } from "../transport/relay-sockets";
import { type HostRelayEnvironment } from "@zeros/protocol/relay/environments";
import { type DeviceApproval, HostControllers, principalOf } from "./controllers";
import { PAIRING_OFFERS, RECOVERY_ISSUE_INTERVAL_MS, RECOVERY_PASS_MS, RelayRoutes, type RelayBroker } from "./relay-routes";

interface Options {
  environment?: HostRelayEnvironment;
  enabled: boolean;
  db: Database.Database;
  controllers: HostControllers;
  host: RelayHost;
  signer: RemoteDeviceSigner;
  roomId: string;
  invitationKey: Uint8Array;
  broker: RelayBroker;
  removed?(controllerId: string): void;
  now?: () => number;
}
interface Attempt {
  pairingId: string;
  invitationId: string;
  passId: string;
  request: Extract<VerifiedRequest, { mode: "pair" }>;
  live(): boolean;
  code?: string;
  finish(result: RemoteGrant | "refused" | "expired" | "cancelled" | "disconnected"): void;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("relay-admission-refused");
}
function summary(grant: RemoteGrant) {
  const result = { grantEpoch: grant.epoch, repositories: grant.repositories, expiresAt: grant.expiresAt };
  if (result.expiresAt === undefined) delete result.expiresAt;
  check(Buffer.byteLength(JSON.stringify(result)) <= BODY.control - 2048);
  return result;
}

export class HostRelayAdmission {
  private readonly routes: RelayRoutes;
  private readonly now: () => number;
  private readonly room;
  private readonly active = new Map<RelaySession, string>();
  private readonly seen = new WeakSet<RelaySession>();
  /** When each controller was last issued a recovery pass by this run. */
  private readonly recoveryIssued = new Map<string, number>();
  private attempt?: Attempt;

  constructor(private readonly options: Options) {
    check(options.enabled === true && options.signer.publicKey === options.host.hostKey);
    this.now = options.now ?? Date.now;
    this.room = { environment: options.environment ?? "dev", roomId: encoded(16).parse(options.roomId) };
    this.routes = new RelayRoutes(options.db, this.room.roomId, options.invitationKey, options.broker, this.now, this.room.environment);
  }

  /** Local owner only. Never written into the authority database. */
  async invite(certificate: RelayCertificate, mode: "pair" | "reentry" = "pair", code?: CommittedCode) {
    const { hostId, profileId, hostKey } = this.options.host;
    const invitation = await this.routes.invite(mode, code);
    try {
      return openInvitation({ version: 4, ...this.room, hostId, profileId, hostKey, certificate, ...invitation }, this.room, undefined, this.now());
    } catch (error) {
      this.routes.cancel(invitation.invitationId);
      throw error;
    }
  }

  inviting(id: string) { return this.routes.inviting(id); }
  /** An invitation is open, or a device is being paired with one. */
  adding() { return this.routes.adding(); }

  review() {
    const row = this.routes.pending();
    if (!row) return;
    const a = this.attempt;
    const common = { invitationId: row.invitation_id!, deadline: row.deadline! };
    if (!a || !a.live() || a.passId !== row.pass_id) return { ...common, state: "suspended" as const };
    return {
      ...common, state: "connected" as const, name: a.request.controllerName,
      pairingId: a.pairingId, controllerKey: a.request.controllerKey, confirmed: a.code !== undefined,
    };
  }

  approve(pairingId: string, code: string, input: DeviceApproval) {
    const a = this.attempt;
    check(a && a.live() && a.pairingId === pairingId && a.code !== undefined && a.code === code);
    const { controllerName, controllerKey, emptyGrant } = a.request;
    const grant = this.options.controllers.register({
      ...input, displayName: controllerName, deviceKey: controllerKey, takesEmptyGrant: emptyGrant,
    }, registered => {
      check(this.attempt === a && a.live());
      this.assertGrant(registered);
      summary(registered);
      this.routes.commit(a.passId, controllerKey, registered.controllerId);
    });
    this.attempt = undefined;
    a.finish(grant);
    return { controllerId: grant.controllerId, grantEpoch: grant.epoch };
  }

  cancel(invitationId: string, reason: "refused" | "cancelled" = "refused") {
    this.routes.cancel(invitationId);
    if (this.attempt?.invitationId === invitationId) {
      this.attempt.finish(reason);
      this.attempt = undefined;
    }
  }

  removeCarrier(controllerId: string) {
    this.routes.retire(controllerId);
    this.options.removed?.(controllerId);
  }

  /** See RelayRoutes.restore: this room's recovery passes, brought into the registration `epoch`. */
  restore(epoch: number, options: Parameters<RelayRoutes["restore"]>[1]) {
    return this.routes.restore(epoch, options);
  }

  flush() {
    const a = this.attempt;
    if (a && !this.routes.find(a.passId)) {
      this.attempt = undefined;
      a.finish("expired");
    }
    return this.routes.flush();
  }

  private assertGrant(grant: RemoteGrant) {
    const { host, controllers } = this.options;
    check(grant.hostId === host.hostId && grant.profileId === host.profileId &&
      remoteGrantStanding(controllers.grant(grant.controllerId), principalOf(grant), this.now()).ok);
  }

  /** Adding the carrier to an already authenticated SSH session uses
   * this same issuer and device binding. No second grant is created. */
  async issueFor(grant: RemoteGrant, live: () => boolean, currentSession?: string) {
    const validate = () => {
      check(live() && this.options.controllers.deviceKey(grant.controllerId));
      this.assertGrant(grant);
    };
    validate();
    const current = this.options.controllers.grant(grant.controllerId);
    check(current);
    const passes = await this.routes.issue(current.controllerId, current.expiresAt, validate, currentSession);
    validate();
    return passes;
  }

  /**
   * The controller's recovery pass, for a session that negotiated
   * `relay-recovery`: it lasts a year, never past the grant, and replaces the
   * controller's previous one. It only lets the controller ask this host for
   * a new pair after the room was registered again; admission still proves
   * the device key and the grant. While `held` is the controller's live pass
   * and lasts beyond REMOTE_RELAY_RECOVERY_RENEW_MS, or as long as the grant,
   * the answer is `current`: nothing is issued or written, and the limit is
   * not used. A new pass is refused within RECOVERY_ISSUE_INTERVAL_MS of the
   * controller's last one, counted from the attempt.
   */
  async recoveryFor(grant: RemoteGrant, live: () => boolean, held?: string): Promise<{ pass: Pass } | { current: true }> {
    const validate = () => {
      check(live() && this.options.controllers.deviceKey(grant.controllerId));
      this.assertGrant(grant);
    };
    validate();
    const current = this.options.controllers.grant(grant.controllerId);
    check(current);
    const kept = held === undefined ? undefined : this.routes.recoveryExpiry(current.controllerId, held);
    if (kept !== undefined && (kept - this.now() > REMOTE_RELAY_RECOVERY_RENEW_MS || (current.expiresAt !== undefined && current.expiresAt <= kept)))
      return { current: true };
    const last = this.recoveryIssued.get(current.controllerId);
    check(last === undefined || this.now() - last >= RECOVERY_ISSUE_INTERVAL_MS);
    this.recoveryIssued.set(current.controllerId, this.now());
    const year = this.now() + RECOVERY_PASS_MS;
    const pass = await this.routes.recovery(current.controllerId, Math.min(year, current.expiresAt ?? year), validate);
    validate();
    return { pass };
  }

  /** Each exchange belongs to exactly one Noise handshake. Transport calls
   * close on every terminal path, including an interrupted approval wait. */
  open(channel: RelaySession, generation: number, peer: EngineStream) {
    check(channel.active && !this.seen.has(channel));
    this.seen.add(channel);
    const { host, controllers, signer } = this.options;
    const { passId, scope } = peer.info;
    const challenge = new RelayChallenge(channel, this.room, generation, host);
    let closed = false;
    let used = false;
    let offered: Attempt | undefined;
    const live = () => !closed && channel.active && !peer.closed;
    const route = () => {
      const row = this.routes.find(passId);
      return live() && row?.scope === scope ? row : undefined;
    };
    const access = {
      device: (key: string) => {
        const row = route();
        if (!row?.controller_id || scope === "pairing") return;
        if (controllers.deviceKey(row.controller_id) === key) return row.controller_id;
      },
      invitation: (id: string, key: string) => {
        const row = route();
        if (row?.invitation_id !== id || (row.claimed_key && row.claimed_key !== key)) return;
        if (row.mode === "reentry" && !controllers.byDeviceKey(key)) return;
        return this.routes.secret(id);
      },
    };
    const authenticate = async (frame: unknown) => {
      check(!used && route());
      used = true;
      const request = challenge.verify(frame, this.now());
      const { controllerKey, transcript } = request;
      const pairingId = randomUUID();
      const sign = (body: SignedReply["body"]) => signReply(signer, transcript, body);
      const valid = (grant: RemoteGrant) => {
        check(route()?.controller_id === grant.controllerId && controllers.deviceKey(grant.controllerId) === controllerKey);
        this.assertGrant(grant);
      };
      const credentials = async (grant: RemoteGrant) => {
        check(live());
        if (grant.revokedAt !== undefined || (grant.expiresAt !== undefined && grant.expiresAt <= this.now())) {
          const reply = sign({ type: "access-ended", reason: grant.revokedAt !== undefined ? "revoked" : "expired" });
          return { reply, current: () => check(live()) };
        }
        valid(grant);
        if (scope === "session") {
          await peer.promote("admitted");
          valid(grant);
          this.routes.retire(grant.controllerId, true);
        }
        if (scope !== "pairing") {
          this.active.set(channel, passId);
          this.routes.acknowledged(grant.controllerId, passId, this.active.values());
        }
        const passes = await this.issueFor(grant, () => route()?.controller_id === grant.controllerId, scope === "session" ? passId : undefined);
        valid(grant);
        // A directory edit can change visible repositories without changing the epoch.
        const details = summary(controllers.grant(grant.controllerId)!);
        const body = { controllerId: grant.controllerId, grant: details, ...passes };
        const reply = sign(request.mode === "pair" ? { type: "pair-verdict", pairingId, ...body } : { type: "welcome", ...body });
        return {
          reply, current: () => {
            valid(grant);
            check(isDeepStrictEqual(controllers.grant(grant.controllerId)?.repositories, details.repositories));
          },
          session: scope === "session" ? { principal: principalOf(grant), transcript } : undefined,
        };
      };
      const known = controllers.byDeviceKey(controllerKey);
      if (request.mode === "admit") {
        check(known && known.controllerId === request.controllerId);
        return { kind: "final" as const, ...await credentials(known) };
      }
      check(scope === "pairing" && route()?.invitation_id === request.invitationId);
      const row = this.routes.claim(passId, controllerKey, !!known);
      const livePasses = await peer.promote("pairing-verified");
      check(route()?.claimed_key === controllerKey);
      // Up to five live passes per device. Keep 500 places for devices returning together.
      if (!known && livePasses !== undefined && (livePasses >= 3500 || controllers.activeControllerIds("device").length >= 700)) {
        this.cancel(request.invitationId);
        return { kind: "final" as const, reply: sign({ type: "pair-ended", pairingId, reason: "device-limit" }),
          current: () => check(live()) };
      }
      if (known) {
        if (!row.controller_id) this.routes.commit(passId, controllerKey, known.controllerId);
        return { kind: "final" as const, ...await credentials(known) };
      }
      check(!controllers.byDeviceKey(controllerKey) && !row.controller_id && row.deadline);
      if (this.attempt) {
        check(!this.attempt.live() || !this.routes.find(this.attempt.passId));
        this.attempt.finish("disconnected");
      }
      if (request.commitment && !this.routes.offer(passId)) {
        this.cancel(request.invitationId);
        check(false);
      }
      const number = request.commitment && randomToken(32);
      let resolve!: Attempt["finish"];
      const promise = new Promise<Parameters<Attempt["finish"]>[0]>(done => { resolve = done; });
      let waiting = false;
      const a: Attempt = { request, passId, live, pairingId, invitationId: request.invitationId, finish: resolve };
      this.attempt = offered = a;
      return {
        kind: "offer" as const,
        reply: sign({ type: "pair-offer", pairingId, expiresAt: row.deadline, ...(number && { number }) }),
        current: () => check(this.attempt === a && route()),
        decide: (input: unknown) => {
          check(this.attempt === a && route());
          const decision = verifyDecision(controllerKey, transcript, { pairingId, number }, input);
          if (decision.type === "cancel") this.cancel(a.invitationId, "cancelled");
          else {
            check(a.code === undefined);
            a.code = decision.code;
          }
        },
        verdict: async () => {
          check(!waiting);
          waiting = true;
          const outcome = await promise;
          check(live() && outcome !== "disconnected");
          if (typeof outcome === "string")
            return { reply: sign({ type: "pair-ended", pairingId, reason: outcome }), current: () => check(live()) };
          return credentials(outcome);
        },
      };
    };
    return {
      introduce: (frame: unknown) => challenge.receive(frame, access, this.now()),
      authenticate,
      close: () => {
        closed = true;
        this.active.delete(channel);
        const waited = !!offered && this.attempt === offered;
        if (offered && this.attempt === offered) {
          this.attempt = undefined;
          offered.finish("disconnected");
        }
        // The room counts opens across disconnects. A fourth interrupted
        // stream has no remaining chance to reattach this invitation, nor has
        // the last code it gives.
        if (scope === "pairing" && (peer.info.generation >= 4 || waited)) {
          try {
            const row = this.routes.find(passId);
            if (row?.invitation_id && !row.controller_id && (peer.info.generation >= 4 || row.offers >= PAIRING_OFFERS))
              this.cancel(row.invitation_id);
          } catch { /* This computer is stopping and its database closed. The count is saved, so the next try ends it. */ }
        }
      },
    };
  }
}
