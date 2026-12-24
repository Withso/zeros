import { utf8Encode } from "../crypto/primitives";
import { BODY } from "./records";
import { z } from "zod";
import type { RelaySession } from "../crypto/noise/relay-noise";
import {
  REMOTE_PAIRING_TTL_MS,
  RemoteGrantSummarySchema,
  type RemoteDeviceSigner,
  type RemoteGrantSummary,
  type RemotePinnedHost,
} from "../remote-pairing";
import {
  RelayChallenge,
  type VerifiedRequest,
  type RelayHost,
} from "./admission";
import {
  certificate,
  deviceKey,
  encoded,
  randomToken,
  uuid,
  verifyCertificate,
  type RelayCertificate,
  type Room,
} from "./credentials";
import { PassBook, passSchema, type Pass } from "./passes";
import {
  comparisonCode,
  signReply,
  verifyDecision,
  type SignedReply,
} from "./replies";
import { RELAY_ENVIRONMENTS } from "./environments";
export { verifyReply, respondToOffer } from "./replies";

const minute = 60_000;
const invitation = z.strictObject({
  version: z.literal(4),
  mode: z.enum(["pair", "reentry"]),
  environment: z.enum(RELAY_ENVIRONMENTS),
  roomId: encoded(16),
  hostId: uuid,
  profileId: uuid,
  hostKey: deviceKey,
  certificate,
  invitationId: encoded(16),
  secret: encoded(32),
  pass: passSchema,
});
export { invitation as RelayInvitationSchema };
type Invitation = z.infer<typeof invitation>;
export function openInvitation(
  input: unknown,
  room: Room,
  previous: RelayCertificate | undefined,
  now: number,
  pin?: RemotePinnedHost,
) {
  const inv = invitation.parse(input);
  if (
    inv.roomId !== room.roomId ||
    inv.environment !== room.environment ||
    inv.pass.roomId !== inv.roomId ||
    inv.pass.scope !== "pairing" ||
    !(now < inv.pass.exp) ||
    (pin &&
      (pin.hostId !== inv.hostId ||
        pin.profileId !== inv.profileId ||
        pin.hostKey !== inv.hostKey))
  )
    throw new Error("invalid-invitation");
  verifyCertificate(pin ?? inv, room, inv.certificate, now, previous);
  return inv;
}

type Attempt = {
  channel: RelaySession;
  pairingId: string;
  transcript: string;
  confirmed: boolean;
  name: string;
};
type Claim = {
  inv: Invitation;
  key?: string;
  deadline: number;
  attempt?: Attempt;
  approved: boolean;
};
type Registration = {
  id: string;
  grant: RemoteGrantSummary;
  revoked: boolean;
  passes: Map<string, number>;
};

// R1 models serial host transactions in memory. A claim survives its connection.
// No controller identity, invitation or registration is persisted by this harness.
export class Pairings {
  #used = new WeakSet<RelaySession>();
  #claims = new Map<string, Claim>();
  #registered = new Map<string, Registration>();
  constructor(
    private readonly host: RelayHost,
    private readonly signer: RemoteDeviceSigner,
    private readonly room: Room,
    private readonly passes: PassBook,
  ) {
    if (
      host.hostKey !== signer.publicKey ||
      host.hostKey === passes.publicKey ||
      room.roomId !== passes.roomId
    )
      throw new Error("invalid-host");
  }

  issue(
    cert: RelayCertificate,
    mode: Invitation["mode"],
    now: number,
  ): Invitation {
    verifyCertificate(this.host, this.room, cert, now);
    this.expire(now);
    const { hostId, profileId, hostKey } = this.host;
    const inv = invitation.parse({
      version: 4,
      mode,
      ...this.room,
      hostId,
      profileId,
      hostKey,
      certificate: cert,
      invitationId: randomToken(16),
      secret: randomToken(32),
      pass: this.passes.issue("pairing", now),
    });
    this.#claims.set(inv.invitationId, {
      inv,
      deadline: now + 10 * minute,
      approved: false,
    });
    return invitation.parse(inv);
  }

  private finish(c: Claim) {
    this.passes.revoke(c.inv.pass.passId);
    this.#claims.delete(c.inv.invitationId);
  }
  cancel(invitationId: string) {
    const c = this.#claims.get(invitationId);
    if (c) this.finish(c);
  }
  private expire(now: number) {
    for (const c of this.#claims.values()) {
      if (!(now < c.deadline) || !this.passes.live(c.inv.pass.passId, now))
        this.finish(c);
      else if (c.attempt && !c.attempt.channel.active) c.attempt = undefined;
    }
  }
  private eligible(pass: Pass, id: string, key: string, now: number) {
    this.expire(now);
    const claim = this.#claims.get(id);
    if (
      !claim ||
      claim.inv.pass.passId !== pass.passId ||
      key === this.host.hostKey ||
      key === this.passes.publicKey ||
      (claim.key && claim.key !== key) ||
      (claim.inv.mode === "reentry" && !this.#registered.has(key))
    )
      return;
    return claim;
  }

  open(channel: RelaySession, generation: number, input: unknown, now: number) {
    if (!channel.active || this.#used.has(channel)) throw new Error("closed");
    this.#used.add(channel);
    const { pass, release } = this.passes.acquire(input, now);
    const exchange = new RelayChallenge(
      channel,
      this.room,
      generation,
      this.host,
    );
    let closed = false;
    let current: Claim | undefined;
    let attempt: Attempt | undefined;
    const disconnect = () => {
      if (closed) return;
      closed = true;
      if (current && current.attempt === attempt) current.attempt = undefined;
      release();
      channel.close();
    };
    const live = (time: number) =>
      !closed && channel.active && this.passes.live(pass.passId, time);
    return {
      disconnect,
      challenge: (frame: unknown, time: number) => {
        if (!live(time)) return null;
        const result = exchange.receive(
          frame,
          {
            device: (key) =>
              pass.scope === "pairing"
                ? undefined
                : this.#registered.get(key)?.id,
            invitation: (id, key, t) =>
              this.eligible(pass, id, key, t)?.inv.secret,
          },
          time,
        );
        if (!result) disconnect();
        return result;
      },
      answer: (frame: unknown, time: number): SignedReply => {
        try {
          if (!live(time)) throw new Error("closed");
          const request = exchange.verify(frame, time);
          if (request.mode === "admit") return this.admit(request, pass, time);
          const c = this.eligible(
            pass,
            request.invitationId,
            request.controllerKey,
            time,
          );
          if (!c) throw new Error("invalid-invitation");
          current = c;
          const response = this.claim(c, request, time, channel);
          attempt = c.attempt;
          return response;
        } catch (error) {
          disconnect();
          throw error;
        }
      },
      decide: (frame: unknown, time: number) => {
        this.expire(time);
        if (
          !live(time) ||
          !current ||
          !attempt ||
          current.attempt !== attempt ||
          current.approved
        )
          throw new Error("stale-attempt");
        const kind = verifyDecision(
          current.key!,
          attempt.transcript,
          attempt.pairingId,
          frame,
        );
        if (kind === "confirm") {
          attempt.confirmed = true;
          return;
        }
        return this.refuse(current, "cancelled");
      },
    };
  }

  private admit(request: VerifiedRequest, pass: Pass, now: number) {
    const r = this.#registered.get(request.controllerKey);
    if (!r) throw new Error("unknown-controller");
    if (
      r.revoked ||
      (r.grant.expiresAt !== undefined && now >= r.grant.expiresAt)
    ) {
      return signReply(this.signer, request.transcript, {
        type: "access-ended",
        reason: r.revoked ? "revoked" : "expired",
      });
    }
    if (!r.passes.has(pass.passId)) throw new Error("wrong-pass");
    const result = this.credentials(r, request.transcript, now);
    if (pass.scope === "session") {
      for (const c of this.#claims.values())
        if (c.approved && c.key === request.controllerKey) this.finish(c);
    }
    return result;
  }

  private claim(
    c: Claim,
    req: Extract<VerifiedRequest, { mode: "pair" }>,
    now: number,
    channel: RelaySession,
  ) {
    const registered = this.#registered.get(req.controllerKey);
    if (!registered) {
      for (const other of this.#claims.values())
        if (other !== c && other.key && !other.approved)
          throw new Error("pairing-busy");
    }
    if (!c.key) {
      c.key = req.controllerKey;
      c.deadline = now + REMOTE_PAIRING_TTL_MS;
    }
    const pairingId = crypto.randomUUID();
    if (registered) {
      if (!c.approved) this.committed(c, now);
      return this.credentials(registered, req.transcript, now, pairingId);
    }
    if (c.attempt) throw new Error("already-connected");
    c.attempt = {
      channel,
      pairingId,
      transcript: req.transcript,
      confirmed: false,
      name: req.controllerName,
    };
    return signReply(this.signer, req.transcript, {
      type: "pair-offer",
      pairingId,
      expiresAt: c.deadline,
    });
  }

  private committed(c: Claim, now: number) {
    c.approved = true;
    c.deadline = Math.min(c.inv.pass.exp, now + 30 * minute);
    c.attempt = undefined;
  }

  private credentials(
    r: Registration,
    transcript: string,
    now: number,
    pairingId?: string,
  ) {
    if (r.revoked || !(now < (r.grant.expiresAt ?? Infinity)))
      return signReply(this.signer, transcript, {
        type: "access-ended",
        reason: r.revoked ? "revoked" : "expired",
      });
    for (const [id, expires] of r.passes)
      if (now >= expires) r.passes.delete(id);
    const session = this.passes.issue("session", now, r.grant.expiresAt);
    const reentry = this.passes.issue("reentry", now, r.grant.expiresAt);
    r.passes.set(session.passId, session.exp);
    r.passes.set(reentry.passId, reentry.exp);
    const body = { session, reentry, controllerId: r.id, grant: r.grant };
    return signReply(
      this.signer,
      transcript,
      pairingId
        ? { type: "pair-verdict", pairingId, ...body }
        : { type: "welcome", ...body },
    );
  }

  review(now: number) {
    this.expire(now);
    for (const c of this.#claims.values()) {
      if (c.key && !c.approved) {
        const a = c.attempt;
        return a
          ? {
              state: "connected" as const,
              name: a.name,
              pairingId: a.pairingId,
              confirmed: a.confirmed,
              deadline: c.deadline,
            }
          : { state: "suspended" as const, deadline: c.deadline };
      }
    }
    return null;
  }

  private find(id: string, now: number) {
    this.expire(now);
    for (const c of this.#claims.values())
      if (c.attempt?.pairingId === id) return c;
    throw new Error("stale-attempt");
  }
  approve(id: string, code: string, input: RemoteGrantSummary, now: number) {
    const c = this.find(id, now);
    const a = c.attempt!;
    if (
      !a.confirmed ||
      this.#registered.has(c.key!) ||
      code !== comparisonCode(a.transcript, id)
    )
      throw new Error("approval-refused");
    const grant = RemoteGrantSummarySchema.parse(input);
    if (grant.expiresAt === undefined) delete grant.expiresAt;
    // Reserve the signed envelope, two passes, principal and frame prefix before committing.
    if (utf8Encode(JSON.stringify(grant)).length > BODY.control - 2048)
      throw new Error("grant-too-large");
    if (
      !(now < (grant.expiresAt ?? Infinity)) ||
      Object.values(grant.repositories).some(
        (caps) => caps.includes("run-agent") && !caps.includes("read"),
      )
    )
      throw new Error("invalid-grant");
    const r = {
      id: crypto.randomUUID(),
      grant,
      revoked: false,
      passes: new Map<string, number>(),
    };
    this.#registered.set(c.key!, r);
    this.committed(c, now);
    return this.credentials(r, a.transcript, now, id);
  }
  deny(id: string, now: number) {
    return this.refuse(this.find(id, now), "refused");
  }
  private refuse(c: Claim, reason: "refused" | "cancelled") {
    const a = c.attempt!;
    this.finish(c);
    return signReply(this.signer, a.transcript, {
      type: "pair-ended",
      pairingId: a.pairingId,
      reason,
    });
  }
  revoke(key: string) {
    const r = this.#registered.get(key);
    if (!r) return;
    r.revoked = true;
    for (const id of r.passes.keys()) this.passes.revoke(id);
    for (const c of this.#claims.values()) if (c.key === key) this.finish(c);
  }
}
