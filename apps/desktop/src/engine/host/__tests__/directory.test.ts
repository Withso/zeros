import { randomBytes, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { directorySigner } from "../../../../../control-plane/src/remote-hosts/directory-signer";
import { REMOTE_DIRECTORY_CONTEXTS, REMOTE_DIRECTORY_MAX_BYTES, type RemoteDirectory } from "@zeros/protocol/remote-directory";
import { acceptDirectory, followKeys, type DirectoryTrust } from "../directory-trust";
import { generateDeviceKey } from "../device-keys";

const HOST = randomUUID(), PROFILE = randomUUID(), ORG = randomUUID(), PRIYA = randomUUID(), WEB = randomUUID();
const hostKey = generateDeviceKey().signer.publicKey, device = generateDeviceKey().signer.publicKey;
const audience = { hostId: HOST, profileId: PROFILE, hostKey };
const nonce = () => randomBytes(32).toString("base64url");
const document = (change: Partial<RemoteDirectory> = {}): RemoteDirectory => ({
  format: 1, audience, revision: 5, nonce: nonce(), issuedAt: 1_800_000_000_000, maxAgeMs: 86_400_000,
  machine: { machineId: randomUUID(), kind: "organization", ownerId: ORG, trustedPeople: true, offlineHistory: "prohibited" },
  projects: [{ projectId: WEB, name: "Web" }],
  members: [{ accountId: PRIYA, name: "Priya", role: "member", trusted: false, fullTerminal: false,
    git: { githubUserId: "12", name: "Priya", email: "12+priya@users.noreply.github.com" }, devices: [device],
    projects: [{ projectId: WEB, revision: 1, capabilities: ["read", "edit"], otherWorkspaces: true, workspaceLimit: 4 }] }],
  ...change,
});
const secret = (sequence: number) => ({ sequence, secret: randomBytes(32) });
const first = secret(1), second = secret(2), third = secret(3);
const issuer = directorySigner([first]);
const trust: DirectoryTrust = { sequence: 1, key: issuer.publicKey };
const accept = (value: RemoteDirectory, held: RemoteDirectory | null = null, by = issuer, trusted = trust) =>
  acceptDirectory({ held, trust: trusted, audience, nonce: value.nonce, signed: by.sign(value) });

describe("a signed directory", () => {
  let held: RemoteDirectory;
  beforeEach(() => {
    const result = accept(document());
    if (!result.ok) throw new Error(result.reason);
    held = result.directory;
  });

  it("is taken from its issuer for this host, with the answer to this host's own question", () => {
    expect(held).toMatchObject({ revision: 5, members: [{ accountId: PRIYA }] });
    const value = document({ revision: 6 });
    expect(accept(value, held)).toMatchObject({ ok: true, changed: true });
    const answer = acceptDirectory({ held, trust, audience, nonce: nonce(), signed: issuer.sign(value) });
    expect(answer).toEqual({ ok: false, reason: "not-fresh" });
  });

  it("is refused when anything in it, its key or its signature changed", () => {
    const value = document(), signed = issuer.sign(value);
    const check = (change: Partial<typeof signed>) => acceptDirectory({ held: null, trust, audience, nonce: value.nonce, signed: { ...signed, ...change } });
    expect(check({ payload: signed.payload.replace('"trusted":false', '"trusted":true') })).toEqual({ ok: false, reason: "unsigned" });
    expect(check({ payload: signed.payload + " " })).toEqual({ ok: false, reason: "unsigned" });
    expect(check({ signature: Buffer.alloc(64).toString("base64url") })).toEqual({ ok: false, reason: "unsigned" });
    expect(accept(value, null, directorySigner([second]))).toEqual({ ok: false, reason: "unsigned" });
    for (const signed of [null, {}, "x", { payload: 1 }]) expect(acceptDirectory({ held: null, trust, audience, nonce: value.nonce, signed })).toEqual({ ok: false, reason: "invalid" });
  });

  it("is refused for another host, profile or host key", () => {
    for (const change of [{ hostId: randomUUID() }, { profileId: randomUUID() }, { hostKey: device }])
      expect(accept(document({ audience: { ...audience, ...change } }))).toEqual({ ok: false, reason: "wrong-host" });
  });

  it("never goes back, and one revision never means two things", () => {
    expect(accept(document({ revision: 4 }), held)).toEqual({ ok: false, reason: "older" });
    const same = { ...held, nonce: nonce(), issuedAt: held.issuedAt + 60_000 };
    expect(accept(same, held)).toMatchObject({ ok: true, changed: false });
    expect(accept({ ...same, nonce: nonce(), members: [] }, held)).toEqual({ ok: false, reason: "conflict" });
    expect(accept({ ...same, nonce: nonce(), maxAgeMs: 3_600_000 }, held)).toEqual({ ok: false, reason: "conflict" });
  });

  it("says when it is newer than this host can read, instead of reading what it understands", () => {
    const value = document({ revision: 9 });
    const signed = issuer.signText(JSON.stringify({ ...value, format: 4, extra: "restriction" }));
    expect(acceptDirectory({ held, trust, audience, nonce: value.nonce, signed })).toEqual({ ok: false, reason: "unreadable-format" });
    const unknown = issuer.signText(JSON.stringify({ ...value, extra: "restriction" }));
    expect(acceptDirectory({ held, trust, audience, nonce: value.nonce, signed: unknown })).toEqual({ ok: false, reason: "invalid" });
  });

  it("is refused when it says something a directory never may, and is never signed", () => {
    const value = document({ maxAgeMs: null });
    expect(() => issuer.sign(value)).toThrow();
    expect(acceptDirectory({ held: null, trust, audience, nonce: value.nonce, signed: issuer.signText(JSON.stringify(value)) })).toEqual({ ok: false, reason: "invalid" });
  });

  it("is refused before it is read when it is too large", () => {
    const signed = issuer.signText(" ".repeat(REMOTE_DIRECTORY_MAX_BYTES + 1));
    expect(acceptDirectory({ held: null, trust, audience, nonce: nonce(), signed })).toEqual({ ok: false, reason: "too-large" });
  });
});

describe("the key a host trusts", () => {
  const later = directorySigner([third, second, first]);

  it("moves on only through each key's own word for the next, even after missing several", () => {
    const links = later.links(1)!;
    const moved = followKeys(trust, links);
    expect(moved).toEqual({ sequence: 3, key: later.publicKey });
    const value = document();
    expect(accept(value, null, later, moved)).toMatchObject({ ok: true });
    expect(accept(value, null, issuer, moved)).toEqual({ ok: false, reason: "unsigned" });
    expect(followKeys(moved, links)).toEqual(moved);
    expect(later.links(3)).toEqual([]);
    expect(directorySigner([third, second]).links(1)).toBeNull();
    expect(later.links(4)).toBeNull();
  });

  it("is never handed past the next number, or back, by the key it trusts", () => {
    const { signer } = generateDeviceKey();
    const says = (sequence: number) => {
      const payload = JSON.stringify({ format: 1, sequence, key: later.publicKey });
      return { payload, keyId: "k".repeat(16), signature: signer.sign(Buffer.from(`${REMOTE_DIRECTORY_CONTEXTS.key}\0${payload}`)) };
    };
    const trusted = { sequence: 4, key: signer.publicKey };
    for (const sequence of [3, 4, 6]) expect(followKeys(trusted, [says(sequence)])).toEqual(trusted);
    expect(followKeys(trusted, [says(5)])).toEqual({ sequence: 5, key: later.publicKey });
  });

  it("stays where it is when a link is missing, forged, reordered or signed for something else", () => {
    const links = later.links(1)!, stranger = directorySigner([secret(2), secret(1)]);
    expect(followKeys(trust, [links[1]!])).toEqual(trust);
    expect(followKeys(trust, [links[1]!, links[0]!])).toEqual({ sequence: 2, key: directorySigner([second]).publicKey });
    expect(followKeys(trust, stranger.links(1)!)).toEqual(trust);
    expect(followKeys(trust, [issuer.sign(document()), { ...links[0]!, payload: links[1]!.payload }, null, {}])).toEqual(trust);
    const value = document();
    expect(acceptDirectory({ held: null, trust, audience, nonce: value.nonce, signed: links[0] })).toEqual({ ok: false, reason: "unsigned" });
  });
});
