import { describe, expect, it } from "vitest";
import {
  fromBase64,
  generateEphemeralKeyPair,
  generateIdentityKeyPair,
  sign,
  toBase64,
} from "../../crypto/primitives";
import { acceptRelay, beginRelay } from "../../crypto/noise/relay-noise";
import {
  answerChallenge,
  introduce,
  RelayChallenge,
  type Access,
} from "../admission";
import {
  committedCode,
  issueCertificate,
  pairingInvitationId,
  randomToken,
  relayContext,
  signedBytes,
} from "../credentials";
import {
  comparisonCode,
  respondToOffer,
  signReply,
  verifyDecision,
  verifyReply,
} from "../replies";

const now = 1_800_000_000_000;
function signer() {
  const key = generateIdentityKeyPair();
  return {
    publicKey: toBase64(key.publicKey),
    sign: (bytes: Uint8Array) => toBase64(sign(bytes, key.secretKey)),
  };
}

type Kind = "old" | "offered" | "required";
/** One tunnel with both of its ends. Whoever stands in between holds an end of two of them. */
function tunnel(kind: Kind, silent = false) {
  const host = signer(), device = signer(), relay = generateEphemeralKeyPair();
  const room = { environment: "dev" as const, roomId: randomToken(16) };
  const pin = { hostKey: host.publicKey, hostId: crypto.randomUUID(), profileId: crypto.randomUUID() };
  const context = relayContext(issueCertificate(host, room, 1, toBase64(relay.publicKey), now));
  const start = beginRelay(context, relay.publicKey);
  const peer = acceptRelay(context, relay.secretKey, start.message);
  const client = start.finish(peer.message);
  const invitationId = kind === "old" ? randomToken(16) : pairingInvitationId(kind);
  const secret = randomToken(32), number = randomToken(32);
  const identity = { mode: "pair" as const, secret, invitationId, controllerName: "Mac", ...(!silent && { number }) };
  const access: Access = { device: () => undefined, invitation: id => id === invitationId ? secret : undefined };
  const server = new RelayChallenge(peer.session, room, 1, { ...pin, bootId: crypto.randomUUID() });
  return {
    host, device, pin, number,
    intro: () => introduce(client, device, identity),
    receive: (frame: unknown) => server.receive(frame, access, now),
    answer: (intro: ReturnType<typeof introduce>, challenge: unknown) =>
      answerChallenge(client, room, 1, pin, device, identity, intro, challenge),
    verify: (frame: unknown) => {
      const request = server.verify(frame, now);
      if (request.mode !== "pair") throw new Error("expected a pairing");
      return request;
    },
  };
}
/** Up to where the computer makes its offer. */
function introduced(kind: Kind) {
  const t = tunnel(kind), intro = t.intro();
  const { frame, transcript } = t.answer(intro, t.receive(intro));
  return { ...t, transcript, request: t.verify(frame) };
}
function offer(t: ReturnType<typeof introduced>, pairingId: string, number?: string) {
  return signReply(t.host, t.transcript, { type: "pair-offer", pairingId, expiresAt: now + 60_000, ...(number && { number }) });
}
const confirm = (t: ReturnType<typeof introduced>, frame: unknown) =>
  respondToOffer(t.pin, t.device, t.transcript, frame, "confirm", now, t.number);

// Half of the code: chance alone makes it agree once in 32,768 rounds.
const part = (code: string) => code.slice(0, 3);

describe("somebody between a Mac and a computer", () => {
  it("has to give the Mac its number before it can know what the Mac's code becomes", () => {
    const agreed = Array.from({ length: 40 }, () => {
      const computer = introduced("required"), theirs = { controller: computer.number, host: randomToken(32) };
      const wanted = part(comparisonCode(computer.transcript, crypto.randomUUID(), theirs));
      const mac = introduced("required"), pairingId = crypto.randomUUID();
      // Of the Mac's own number they have the digest only, and no code comes from that.
      expect(mac.request.commitment).toMatch(/^[\w-]{43}$/);
      expect(JSON.stringify([mac.request, mac.transcript])).not.toContain(mac.number);
      const host = randomToken(32);
      expect(() => comparisonCode(mac.transcript, pairingId, { controller: randomToken(32), host })).toThrow("wrong-number");
      expect(() => comparisonCode(mac.transcript, pairingId)).toThrow("wrong-number");
      const made = confirm(mac, offer(mac, pairingId, host));
      // The Mac has made its code from the number that it was given before.
      expect(made.code).toBe(comparisonCode(mac.transcript, pairingId, { controller: mac.number, host }));
      return part(made.code) === wanted;
    });
    expect(agreed.filter(Boolean).length).toBeLessThan(3);
  });

  it("has to promise the computer its number before it can know what the computer's code becomes", () => {
    const agreed = Array.from({ length: 40 }, () => {
      const mac = introduced("required");
      const wanted = part(confirm(mac, offer(mac, crypto.randomUUID(), randomToken(32))).code);
      const computer = introduced("required"), offered = { pairingId: crypto.randomUUID(), number: randomToken(32) };
      const made = confirm(computer, offer(computer, offered.pairingId, offered.number));
      // A number that would fit better isn't the one it promised.
      const { frame } = made, number = randomToken(32), body = { pairingId: offered.pairingId, number };
      expect(() => verifyDecision(computer.device.publicKey, computer.transcript, offered, { ...frame, number })).toThrow("invalid-decision");
      const signature = computer.device.sign(signedBytes("controller-pair-confirm", body, computer.transcript));
      expect(() => verifyDecision(computer.device.publicKey, computer.transcript, offered, { type: "confirm", ...body, signature })).toThrow("wrong-number");
      expect(() => respondToOffer(computer.pin, computer.device, computer.transcript,
        offer(computer, offered.pairingId, offered.number), "confirm", now, number)).toThrow("wrong-number");
      const decided = verifyDecision(computer.device.publicKey, computer.transcript, offered, frame);
      expect(decided).toEqual({ type: "confirm", code: made.code });
      return part(made.code) === wanted;
    });
    expect(agreed.filter(Boolean).length).toBeLessThan(3);
  });
});

describe("the two numbers of a code", () => {
  it("gives both the same code, another one for each offer", () => {
    const t = introduced("offered"), codes = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const offered = { pairingId: crypto.randomUUID(), number: randomToken(32) };
      const made = confirm(t, offer(t, offered.pairingId, offered.number));
      expect(made.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}$/);
      expect(verifyDecision(t.device.publicKey, t.transcript, offered, made.frame)).toEqual({ type: "confirm", code: made.code });
      codes.add(made.code);
    }
    expect(codes.size).toBe(20);
  });

  it("breaks both signatures when the promise is changed on the way", () => {
    const t = tunnel("offered"), intro = t.intro();
    const changed = { ...intro, commitment: randomToken(32) };
    const challenge = t.receive(changed);
    const real = t.answer(intro, challenge), theirs = t.answer(changed as typeof intro, challenge);
    expect(real.transcript).not.toBe(theirs.transcript);
    expect(() => t.verify(real.frame)).toThrow("bad-signature");
    const signed = signReply(t.host, theirs.transcript,
      { type: "pair-offer", pairingId: crypto.randomUUID(), expiresAt: now + 60_000, number: randomToken(32) });
    expect(() => verifyReply(t.pin, real.transcript, signed, now)).toThrow("bad-signature");
  });

  it("never leaves the Mac with an offer that isn't the computer's, nor with a cancel", () => {
    const t = introduced("offered"), pairingId = crypto.randomUUID(), number = randomToken(32);
    const stranger = signReply(signer(), t.transcript, { type: "pair-offer", pairingId, expiresAt: now + 60_000, number });
    expect(() => confirm(t, stranger)).toThrow("bad-signature");
    const cancel = respondToOffer(t.pin, t.device, t.transcript, offer(t, pairingId, number), "cancel", now, t.number);
    expect(cancel.frame).toEqual({ type: "cancel", pairingId, signature: expect.any(String) });
    expect(verifyDecision(t.device.publicKey, t.transcript, { pairingId, number }, cancel.frame)).toEqual({ type: "cancel" });
    expect(() => verifyDecision(t.device.publicKey, t.transcript, { pairingId, number }, { ...cancel.frame, number: t.number })).toThrow();
    const { number: _, ...silent } = confirm(t, offer(t, pairingId, number)).frame as { number?: string };
    expect(() => verifyDecision(t.device.publicKey, t.transcript, { pairingId, number }, silent)).toThrow("invalid-decision");
    const signature = t.device.sign(signedBytes("controller-pair-confirm", { pairingId }, t.transcript));
    expect(() => verifyDecision(t.device.publicKey, t.transcript, { pairingId, number }, { type: "confirm", pairingId, signature })).toThrow("wrong-number");
  });
});

describe("an app and a computer that both know this code", () => {
  it("takes an earlier app where the invitation allows it, and nobody without the promise where it doesn't", () => {
    // An older app reads both kinds of number as any other and sends no promise.
    const older = (kind: "offered" | "required") => {
      const t = tunnel(kind), { commitment, ...intro } = t.intro() as ReturnType<typeof introduce> & { commitment?: string };
      expect(commitment).toMatch(/^[\w-]{43}$/);
      const challenge = t.receive(intro);
      return challenge && { ...t, ...t.answer(intro as ReturnType<typeof introduce>, challenge) };
    };
    const line = older("offered")!;
    expect(line.verify(line.frame).commitment).toBeUndefined();
    expect(older("required")).toBeNull();
  });

  it("refuses an offer without a number once the Mac has promised its own", () => {
    for (const kind of ["offered", "required"] as const) {
      const t = introduced(kind);
      expect(() => confirm(t, offer(t, crypto.randomUUID()))).toThrow("invalid-offer");
    }
    const old = introduced("old");
    expect(() => confirm(old, offer(old, crypto.randomUUID(), randomToken(32)))).toThrow("invalid-offer");
  });

  it("reads in an invitation's number which codes its computer takes", () => {
    for (const kind of ["offered", "required"] as const) expect(committedCode(pairingInvitationId(kind))).toBe(kind);
    for (let i = 0; i < 100; i++) expect(committedCode(randomToken(16))).toBeUndefined();
    // Half of it could be there by chance in the ID of a computer that knows none of this.
    expect(committedCode(toBase64(Uint8Array.from([...fromBase64(pairingInvitationId()).subarray(0, 8), ...fromBase64(randomToken(16)).subarray(8)])))).toBeUndefined();
  });

  it("never falls back by itself: an app that knows this code can't introduce itself without its number", () => {
    const { intro } = tunnel("offered", true);
    expect(intro).toThrow();
  });
});
