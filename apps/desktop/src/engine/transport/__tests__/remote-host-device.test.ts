import * as fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { REMOTE_PROTOCOL } from "@zeros/protocol/remote-host";
import {
  MAX_REMOTE_INTRODUCTION_BYTES,
  REMOTE_CHALLENGE_TTL_MS,
  remoteComparisonCode,
  signRemoteAdmission,
  signRemotePairCancel,
  signRemotePairConfirm,
  signRemotePairRequest,
  verifyRemoteAccessEnded,
  verifyRemotePairOffer,
  verifyRemotePairVerdict,
  verifyRemoteWelcome,
  type RemoteChallenge,
  type RemoteDeviceSigner,
  type RemoteIntroduction,
} from "@zeros/protocol/remote-pairing";
import { generateDeviceKey, newRemoteNonce, nodeRemoteCrypto as crypto } from "../../host/device-keys";
import { Client, FULL, HOST, PROFILE, helloFrame, operation, repoDestination, settle, startHarness, tempDir, type Frame, type Harness } from "./remote-host-fixtures";

const harnesses: Harness[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.transport.stop();
    h.db.close();
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function device(options: Parameters<typeof startHarness>[1] = {}) {
  const dir = tempDir();
  dirs.push(dir);
  const h = await startHarness(dir, { device: {}, ...options });
  harnesses.push(h);
  return h;
}

const pinOf = (h: Harness) => ({ hostId: HOST, profileId: PROFILE, hostKey: h.hostSigner!.publicKey });
const introduction = (mode: "admit" | "pair", versions = [2]): RemoteIntroduction =>
  ({ type: "introduce", protocol: REMOTE_PROTOCOL, mode, versions, nonce: newRemoteNonce() });

async function introduce(h: Harness, mode: "admit" | "pair") {
  const client = await Client.connect(h.socketPath);
  const intro = introduction(mode);
  client.send(intro);
  const challenge = await client.waitFor(frame => frame.type === "challenge") as unknown as RemoteChallenge;
  return { client, intro, challenge };
}

/** Pair request through the offer; confirms on the controller's screen unless told not to. */
async function requestPairing(h: Harness, key: RemoteDeviceSigner, options: { confirm?: boolean; name?: string } = {}) {
  const { client, intro, challenge } = await introduce(h, "pair");
  const signed = signRemotePairRequest(crypto, key, intro, challenge, null, options.name ?? "Studio Mac");
  if (!signed.ok) throw new Error(signed.reason);
  client.send(signed.request);
  const offerFrame = await client.waitFor(frame => frame.type === "pair-offer");
  const offer = verifyRemotePairOffer(crypto, challenge.hostKey, signed.transcript, offerFrame);
  if (!offer.ok) throw new Error(offer.reason);
  const code = remoteComparisonCode(crypto, signed.transcript, offer.pairingId);
  if (options.confirm !== false) client.send(signRemotePairConfirm(crypto, key, signed.transcript, offer.pairingId));
  return { client, transcript: signed.transcript, pairingId: offer.pairingId, code, hostKey: challenge.hostKey };
}

async function verdictOf(pairing: Awaited<ReturnType<typeof requestPairing>>) {
  const frame = await pairing.client.waitFor(candidate => candidate.type === "pair-verdict");
  const verdict = verifyRemotePairVerdict(crypto, pairing.hostKey, pairing.transcript, pairing.pairingId, frame);
  if (!verdict.ok) throw new Error(verdict.reason);
  await pairing.client.done;
  return verdict.verdict;
}

async function waitConfirmed(h: Harness, pairingId: string) {
  for (let i = 0; i < 100 && h.pairings!.state(pairingId) !== "confirmed"; i += 1) await settle(5);
  expect(h.pairings!.state(pairingId)).toBe("confirmed");
}

/** Pairs and approves a fresh key with the full grant. */
async function paired(h: Harness, key = generateDeviceKey().signer) {
  const pairing = await requestPairing(h, key);
  await waitConfirmed(h, pairing.pairingId);
  const approval = h.pairings!.approve(pairing.pairingId, { repositories: { web: FULL } });
  if (!approval.ok) throw new Error(approval.reason);
  const verdict = await verdictOf(pairing);
  if (verdict.kind !== "approved") throw new Error(verdict.kind);
  return { key, controllerId: verdict.controllerId, grant: verdict.grant };
}

async function admit(h: Harness, key: RemoteDeviceSigner, controllerId: string) {
  const { client, intro, challenge } = await introduce(h, "admit");
  const signed = signRemoteAdmission(crypto, key, intro, challenge, pinOf(h), controllerId);
  if (!signed.ok) throw new Error(signed.reason);
  const before = client.frames.length;
  client.send(signed.hello);
  await Promise.race([client.waitFor(frame => client.frames.indexOf(frame) >= before), client.done]);
  return { client, transcript: signed.transcript, reply: client.frames[before] as Frame | undefined };
}

describe("remote host transport: device-key pairing", () => {
  it("pairs only after the controller confirms, commits one registration, and admits the paired key", async () => {
    const h = await device();
    const key = generateDeviceKey().signer;
    const pairing = await requestPairing(h, key, { confirm: false });
    const [pending] = h.pairings!.pending();
    expect(pending).toMatchObject({ pairingId: pairing.pairingId, state: "offered", controllerName: "Studio Mac", comparisonCode: pairing.code });
    expect(h.pairings!.approve(pairing.pairingId, { repositories: { web: FULL } })).toEqual({ ok: false, reason: "not-confirmed" });
    expect(h.controllers.list()).toEqual([]);

    pairing.client.send(signRemotePairConfirm(crypto, key, pairing.transcript, pairing.pairingId));
    await waitConfirmed(h, pairing.pairingId);
    const approval = h.pairings!.approve(pairing.pairingId, { repositories: { web: ["read"] } });
    expect(approval.ok).toBe(true);
    const verdict = await verdictOf(pairing);
    expect(verdict).toMatchObject({ kind: "approved", grant: { grantEpoch: 1, repositories: { web: ["read"] } } });
    expect(h.controllers.list()).toHaveLength(1);
    expect(h.pairings!.approve(pairing.pairingId, { repositories: { web: FULL } })).toEqual({ ok: false, reason: "final" });

    const controllerId = (verdict as { controllerId: string }).controllerId;
    const admitted = await admit(h, key, controllerId);
    const principal = { hostId: HOST, profileId: PROFILE, controllerId, grantEpoch: 1 };
    expect(verifyRemoteWelcome(crypto, pinOf(h), admitted.transcript, controllerId, admitted.reply))
      .toEqual({ ok: true, principal, grant: { grantEpoch: 1, repositories: { web: ["read"] } } });
    expect(await admitted.client.call("pending", {})).toMatchObject({ ok: true });
    expect(h.transport.connected(controllerId)).toBe(1);
    await admitted.client.close();
  });

  it("ends a pairing on a signed cancel, a disconnect or the deadline, and registers nothing", async () => {
    const h = await device({ device: { pairingTtlMs: 60 } });
    const key = generateDeviceKey().signer;
    const cancelled = await requestPairing(h, key);
    cancelled.client.send(signRemotePairCancel(crypto, key, cancelled.transcript, cancelled.pairingId));
    expect(await verdictOf(cancelled)).toEqual({ kind: "cancelled" });
    expect(h.pairings!.approve(cancelled.pairingId, { repositories: { web: FULL } })).toEqual({ ok: false, reason: "final" });

    const dropped = await requestPairing(h, key);
    await waitConfirmed(h, dropped.pairingId);
    await dropped.client.close();
    await settle();
    expect(h.pairings!.state(dropped.pairingId)).toBe("cancelled");
    expect(h.pairings!.pending()).toEqual([]);

    // A cancel signed by another key, or for another pairing, closes the connection, which cancels.
    const forged = await requestPairing(h, key);
    forged.client.send(signRemotePairCancel(crypto, generateDeviceKey().signer, forged.transcript, forged.pairingId));
    await forged.client.done;
    expect(forged.client.frames.some(frame => frame.type === "pair-verdict")).toBe(false);
    expect(h.pairings!.state(forged.pairingId)).toBe("cancelled");

    const late = await requestPairing(h, key);
    await waitConfirmed(h, late.pairingId);
    h.clock.now += 60;
    expect(await verdictOf(late)).toEqual({ kind: "expired" });
    expect(h.pairings!.approve(late.pairingId, { repositories: { web: FULL } })).toEqual({ ok: false, reason: "expired" });
    expect(h.controllers.list()).toEqual([]);
  });

  it("refuses a second pairing while one is waiting, without touching the first", async () => {
    const h = await device();
    const first = await requestPairing(h, generateDeviceKey().signer);
    const second = await requestPairing(h, generateDeviceKey().signer, { confirm: false });
    expect(await verdictOf(second)).toEqual({ kind: "refused" });
    expect(h.pairings!.pending().map(view => view.pairingId)).toEqual([first.pairingId]);
    await first.client.close();
  });

  it("recovers a lost approval verdict for the same key, and refuses a revoked key until it is replaced", async () => {
    const h = await device();
    const { key, controllerId } = await paired(h);
    // The verdict was lost: the same key asks again and learns its registration, with no new approval.
    const again = await requestPairing(h, key, { confirm: false });
    expect(await verdictOf(again)).toEqual({ kind: "approved", controllerId, grant: { grantEpoch: 1, repositories: { web: FULL } } });
    expect(h.controllers.list()).toHaveLength(1);
    expect(h.pairings!.pending()).toEqual([]);

    h.controllers.revoke(controllerId);
    const revoked = await requestPairing(h, key, { confirm: false });
    expect(await verdictOf(revoked)).toEqual({ kind: "refused" });
    const fresh = await paired(h);
    expect(fresh.controllerId).not.toBe(controllerId);
  });
});

describe("remote host transport: device-key admission and revocation", () => {
  it("tells a controller revoked while offline, with a signed challenge-bound access-ended, and admits no session", async () => {
    const h = await device();
    const { key, controllerId } = await paired(h);
    h.controllers.revoke(controllerId);
    const attempt = await admit(h, key, controllerId);
    expect(verifyRemoteAccessEnded(crypto, h.hostSigner!.publicKey, attempt.transcript, attempt.reply)).toEqual({ ok: true, reason: "revoked" });
    await attempt.client.done;
    expect(h.transport.connected(controllerId)).toBe(0);
    // Bound to that connection: another handshake's transcript does not verify it.
    const other = await introduce(h, "admit");
    const elsewhere = signRemoteAdmission(crypto, key, other.intro, other.challenge, pinOf(h), controllerId);
    if (!elsewhere.ok) throw new Error(elsewhere.reason);
    expect(verifyRemoteAccessEnded(crypto, h.hostSigner!.publicKey, elsewhere.transcript, attempt.reply).ok).toBe(false);
    await other.client.close();
  });

  it("tells a controller whose grant lapsed that it expired", async () => {
    const h = await device();
    const key = generateDeviceKey().signer;
    const pairing = await requestPairing(h, key);
    await waitConfirmed(h, pairing.pairingId);
    h.pairings!.approve(pairing.pairingId, { repositories: { web: FULL }, expiresAt: h.clock.now + 1_000 });
    const verdict = await verdictOf(pairing);
    h.clock.now += 1_000;
    const attempt = await admit(h, key, (verdict as { controllerId: string }).controllerId);
    expect(verifyRemoteAccessEnded(crypto, h.hostSigner!.publicKey, attempt.transcript, attempt.reply)).toEqual({ ok: true, reason: "expired" });
  });

  it("answers an unknown controller, a mismatched key and a forged signature with nothing after the challenge", async () => {
    const h = await device();
    const { controllerId } = await paired(h);
    for (const [key, id] of [
      [generateDeviceKey().signer, "00000000-0000-4000-8000-0000000000ff"],
      [generateDeviceKey().signer, controllerId],
    ] as const) {
      const attempt = await admit(h, key, id);
      await attempt.client.done;
      expect(attempt.client.frames.map(frame => frame.type)).toEqual(["challenge"]);
    }
  });

  it("ends a live session with a signed access-ended on revocation and on a regrant", async () => {
    const h = await device();
    const a = await paired(h);
    const b = await paired(h);
    const first = await admit(h, a.key, a.controllerId);
    const second = await admit(h, b.key, b.controllerId);
    h.controllers.regrant(b.controllerId, { repositories: { web: ["read"] } });
    h.controllers.revoke(a.controllerId);
    await first.client.done;
    await second.client.done;
    const last = (client: Client) => client.frames[client.frames.length - 1];
    expect(verifyRemoteAccessEnded(crypto, h.hostSigner!.publicKey, first.transcript, last(first.client))).toEqual({ ok: true, reason: "revoked" });
    expect(verifyRemoteAccessEnded(crypto, h.hostSigner!.publicKey, second.transcript, last(second.client))).toEqual({ ok: true, reason: "grant-changed" });
    expect(h.transport.connected(a.controllerId) + h.transport.connected(b.controllerId)).toBe(0);
  });
});

describe("remote host transport: ending device sessions", () => {
  /** Holds the next workspace create until released, so a request is in flight when the session ends. */
  function suspendCreate(h: Harness) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const original = h.port.createWorkspace.bind(h.port);
    let started = false;
    h.port.createWorkspace = async input => {
      started = true;
      await gate;
      return original(input);
    };
    return { release, started: () => started };
  }

  const principalOf = (controllerId: string, grantEpoch = 1) => ({ hostId: HOST, profileId: PROFILE, controllerId, grantEpoch });

  it("revoked during suspended work with a half-open peer: the work settles, access-ended is the last frame, and stop releases at once", async () => {
    const h = await device();
    const { key, controllerId } = await paired(h);
    const session = await admit(h, key, controllerId);
    const suspended = suspendCreate(h);
    session.client.send({ type: "operate", id: "c1", ...operation(principalOf(controllerId), "workspace.create", repoDestination("web"), {}) });
    for (let i = 0; i < 100 && !suspended.started(); i += 1) await settle(5);
    expect(suspended.started()).toBe(true);
    // From here the controller neither reads nor closes: a half-open peer.
    session.client.socket.pause();
    h.controllers.revoke(controllerId);
    expect(h.transport.connected(controllerId)).toBe(0);
    // Frames sent after the end start nothing.
    session.client.send({ type: "pending", id: "p1", request: { principal: principalOf(controllerId) } });
    suspended.release();
    for (let i = 0; i < 100 && h.transport.outstandingRequests > 0; i += 1) await settle(5);
    expect(h.transport.outstandingRequests).toBe(0);
    expect(h.port.workspaces.size).toBe(1);

    const started = Date.now();
    await h.transport.stop();
    expect(Date.now() - started).toBeLessThan(1_000);
    session.client.socket.resume();
    await session.client.done;
    const after = session.client.frames.slice(session.client.frames.indexOf(session.reply!) + 1);
    expect(after).toHaveLength(1);
    expect(verifyRemoteAccessEnded(crypto, h.hostSigner!.publicKey, session.transcript, after[0])).toEqual({ ok: true, reason: "revoked" });
  });

  it("destroys an ended session's socket after a bounded flush when the peer never closes", async () => {
    const h = await device({ closeFlushMs: 50 });
    const { key, controllerId } = await paired(h);
    const session = await admit(h, key, controllerId);
    // The peer reads the host's end but never sends its own.
    (session.client.socket as { allowHalfOpen: boolean }).allowHalfOpen = true;
    h.controllers.revoke(controllerId);
    await session.client.waitFor(frame => frame.type === "access-ended");
    await settle(150);
    expect(session.client.closed).toBe(false);
    // Only a host that destroyed its end refuses this write, which closes the peer.
    session.client.raw(Buffer.from([0, 0, 0, 2, 123, 125]));
    const closed = await Promise.race([session.client.done.then(() => true), settle(1_000).then(() => false)]);
    expect(closed).toBe(true);
  });

  /**
   * A peer that reads the host's last frames but never finishes its own close.
   * A stray byte is no whole frame, so it starts nothing on the host; only a
   * host that destroyed its end refuses it, which closes the peer.
   */
  async function destroyedAfterFlush(client: Client) {
    await settle(150);
    expect(client.closed).toBe(false);
    client.raw(Buffer.from([0]));
    return Promise.race([client.done.then(() => true), settle(1_000).then(() => false)]);
  }

  it("destroys the socket after a bounded flush when a pairing verdict's peer never closes", async () => {
    const h = await device({ closeFlushMs: 50 });
    const pairing = await requestPairing(h, generateDeviceKey().signer);
    (pairing.client.socket as { allowHalfOpen: boolean }).allowHalfOpen = true;
    await waitConfirmed(h, pairing.pairingId);
    expect(h.pairings!.refuse(pairing.pairingId)).toBe(true);
    await pairing.client.waitFor(frame => frame.type === "pair-verdict");
    expect(await destroyedAfterFlush(pairing.client)).toBe(true);
  });

  it("destroys the socket after a bounded flush when a lost verdict's re-proof is answered and the peer never closes", async () => {
    const h = await device({ closeFlushMs: 50 });
    const { key } = await paired(h);
    const { client, intro, challenge } = await introduce(h, "pair");
    (client.socket as { allowHalfOpen: boolean }).allowHalfOpen = true;
    const signed = signRemotePairRequest(crypto, key, intro, challenge, null, "Studio Mac");
    if (!signed.ok) throw new Error(signed.reason);
    client.send(signed.request);
    await client.waitFor(frame => frame.type === "pair-verdict");
    expect(await destroyedAfterFlush(client)).toBe(true);
  });

  it("destroys the socket after a bounded flush when access ended before admission and the peer never closes", async () => {
    const h = await device({ closeFlushMs: 50 });
    const { key, controllerId } = await paired(h);
    h.controllers.revoke(controllerId);
    const { client, intro, challenge } = await introduce(h, "admit");
    (client.socket as { allowHalfOpen: boolean }).allowHalfOpen = true;
    const signed = signRemoteAdmission(crypto, key, intro, challenge, pinOf(h), controllerId);
    if (!signed.ok) throw new Error(signed.reason);
    client.send(signed.hello);
    const ended = await client.waitFor(frame => frame.type === "access-ended");
    expect(verifyRemoteAccessEnded(crypto, h.hostSigner!.publicKey, signed.transcript, ended)).toEqual({ ok: true, reason: "revoked" });
    expect(await destroyedAfterFlush(client)).toBe(true);
  });

  it("tells an idle session its grant expired at the expiry, without another request", async () => {
    const h = await device();
    const key = generateDeviceKey().signer;
    const pairing = await requestPairing(h, key);
    await waitConfirmed(h, pairing.pairingId);
    h.pairings!.approve(pairing.pairingId, { repositories: { web: FULL }, expiresAt: h.clock.now + 60 });
    const verdict = await verdictOf(pairing) as { controllerId: string };
    const session = await admit(h, key, verdict.controllerId);
    h.clock.now += 60;
    const ended = await Promise.race([session.client.done.then(() => true), settle(1_000).then(() => false)]);
    expect(ended).toBe(true);
    expect(verifyRemoteAccessEnded(crypto, h.hostSigner!.publicKey, session.transcript, session.client.frames.at(-1)!))
      .toEqual({ ok: true, reason: "expired" });
    expect(h.transport.connected(verdict.controllerId)).toBe(0);
  });
});

describe("remote host transport: introduction limits, downgrade and timeouts", () => {
  const header = (length: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(length, 0);
    return bytes;
  };
  const framed = (body: string) => Buffer.concat([header(Buffer.byteLength(body)), Buffer.from(body)]);

  it("closes on a header over 1 KiB before its body arrives, and on a whitespace-padded introduction over the limit", async () => {
    // A long introduction timeout, so only the header check can close this connection in time.
    const h = await device({ handshakeTimeoutMs: 10_000 });
    const oversized = await Client.connect(h.socketPath);
    const sent = Date.now();
    oversized.raw(header(MAX_REMOTE_INTRODUCTION_BYTES + 1));
    await oversized.done;
    expect(Date.now() - sent).toBeLessThan(2_000);
    expect(oversized.bytes).toBe(0);

    const body = JSON.stringify(introduction("pair"));
    const padded = await Client.connect(h.socketPath);
    padded.raw(framed(body.replace("{", `{${" ".repeat(MAX_REMOTE_INTRODUCTION_BYTES - body.length + 1)}`)));
    await padded.done;
    expect(padded.bytes).toBe(0);

    // Padding within the limit is still the same introduction.
    const within = await Client.connect(h.socketPath);
    within.raw(framed(body.replace("{", `{${" ".repeat(MAX_REMOTE_INTRODUCTION_BYTES - body.length - 8)}`)));
    expect((await within.waitFor(frame => frame.type === "challenge")).type).toBe("challenge");
    await within.close();
  });

  it("decodes an introduction sent a byte at a time, and coalesced frames after admission at their own limits", async () => {
    const h = await device();
    const { key, controllerId } = await paired(h);
    const client = await Client.connect(h.socketPath);
    const intro = introduction("admit");
    for (const byte of framed(JSON.stringify(intro))) {
      client.raw(Buffer.from([byte]));
      await settle(1);
    }
    const challenge = await client.waitFor(frame => frame.type === "challenge") as unknown as RemoteChallenge;
    const signed = signRemoteAdmission(crypto, key, intro, challenge, pinOf(h), controllerId);
    if (!signed.ok) throw new Error(signed.reason);
    // The hello and a frame larger than an introduction, in one write: the limit rises once admitted.
    const big = { type: "read", id: "big", request: { pad: "x".repeat(4 * MAX_REMOTE_INTRODUCTION_BYTES) } };
    client.raw(Buffer.concat([framed(JSON.stringify(signed.hello)), framed(JSON.stringify(big))]));
    await client.waitFor(frame => frame.type === "result" && frame.id === "big");
    expect(client.frames[1].type).toBe("welcome");
    expect(client.closed).toBe(false);
    await client.close();
  });

  it("refuses a fixture hello on a device host and an introduction on a fixture host, and never negotiates version 1", async () => {
    const h = await device();
    const legacy = await Client.connect(h.socketPath);
    legacy.send(helloFrame("00000000-0000-4000-8000-000000000004", "x".repeat(43)));
    await legacy.done;
    expect(legacy.bytes).toBe(0);
    const v1 = await Client.connect(h.socketPath);
    v1.send(introduction("admit", [1]));
    await v1.done;
    expect(v1.bytes).toBe(0);

    const dir = tempDir();
    dirs.push(dir);
    const fixture = await startHarness(dir);
    harnesses.push(fixture);
    const probe = await Client.connect(fixture.socketPath);
    probe.send(introduction("admit"));
    await probe.done;
    expect(probe.bytes).toBe(0);
  });

  it("keeps the introduction timeout apart from the challenge's lifetime and the pairing deadline", async () => {
    const h = await device({ handshakeTimeoutMs: 80 });
    const silent = await Client.connect(h.socketPath);
    await silent.done;
    expect(silent.bytes).toBe(0);

    const { key, controllerId } = await paired(h);
    const { client, intro, challenge } = await introduce(h, "admit");
    await settle(200);
    expect(client.closed).toBe(false);
    const signed = signRemoteAdmission(crypto, key, intro, challenge, pinOf(h), controllerId);
    if (!signed.ok) throw new Error(signed.reason);
    client.send(signed.hello);
    expect((await client.waitFor(frame => frame.type === "welcome")).type).toBe("welcome");
    await client.close();

    const waiting = await requestPairing(h, generateDeviceKey().signer);
    await settle(200);
    expect(waiting.client.closed).toBe(false);
    expect(h.pairings!.state(waiting.pairingId)).toBe("confirmed");
    await waiting.client.close();

    // Past the challenge's own lifetime, the answer gets nothing.
    const late = await introduce(h, "admit");
    h.clock.now += REMOTE_CHALLENGE_TTL_MS;
    const lateSigned = signRemoteAdmission(crypto, key, late.intro, late.challenge, pinOf(h), controllerId);
    if (!lateSigned.ok) throw new Error(lateSigned.reason);
    late.client.send(lateSigned.hello);
    await late.client.done;
    expect(late.client.frames.map(frame => frame.type)).toEqual(["challenge"]);
  });
});
