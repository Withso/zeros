import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { expect, it } from "vitest";
import { WorkerTokenVerifier } from "../worker-auth";

const workspaceId = randomUUID(), bootId = randomUUID(), now = 1_800_000_000;
const current = generateKeyPairSync("ed25519"), previous = generateKeyPairSync("ed25519");
const publicKey = (key = current) => key.publicKey.export({ format: "pem", type: "spki" }).toString();
function token(patch: Record<string, unknown> = {}, key = current): string {
  const claims = { iss: "zeros-cp", aud: workspaceId, boot: bootId, iat: now, exp: now + 60, jti: randomUUID(), ...patch };
  const body = `v1.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
  return `${body}.${sign(null, Buffer.from(body), key.privateKey).toString("base64url")}`;
}
const verifier = (keys = [publicKey()], capacity = 4096) => new WorkerTokenVerifier({ workspaceId, bootId, publicKeys: keys, now: () => now * 1000, capacity });

it("accepts a correctly scoped token exactly once, including during the expiry skew", () => {
  const verify = verifier(), auth = token({ iat: now - 60, exp: now });
  expect(verify.accept(auth)).toBe(true);
  expect(verify.accept(auth)).toBe(false);
});

it.each([
  { iat: now - 92, exp: now - 31 }, { iat: now + 31, exp: now + 60 }, { iat: now, exp: now + 61 },
  { iat: now, exp: now }, { aud: randomUUID() }, { boot: randomUUID() }, { iss: "elsewhere" },
  { iat: "1800000000" }, { exp: null }, { jti: "" }, { extra: "unknown-claim" },
])("rejects invalid temporal or identity claims (%j)", patch => {
  expect(verifier().accept(token(patch))).toBe(false);
});

it("allows thirty seconds of clock skew and both rotation keys, but no untrusted key", () => {
  expect(verifier().accept(token({ iat: now + 30, exp: now + 60 }))).toBe(true);
  expect(verifier().accept(token({ iat: now - 89, exp: now - 29 }))).toBe(true);
  expect(verifier().accept(token({}, previous))).toBe(false);
  const verify = verifier([publicKey(), publicKey(previous)]);
  expect(verify.accept(token({}, current))).toBe(true);
  expect(verify.accept(token({}, previous))).toBe(true);
});

it("fails closed at the replay-cache bound instead of evicting a still-usable jti", () => {
  const verify = verifier([publicKey()], 2), first = token();
  expect(verify.accept(first)).toBe(true);
  expect(verify.accept(token())).toBe(true);
  expect(verify.accept(token())).toBe(false);
  expect(verify.accept(first)).toBe(false);
});

it("rejects malformed compact signatures and non-Ed25519 keys", () => {
  for (const auth of ["", "v2.a.b", "v1.%%%.%%%", `${token()}.extra`, token().slice(0, -4), "a".repeat(8193)])
    expect(verifier().accept(auth)).toBe(false);
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  expect(() => verifier([rsa.publicKey.export({ format: "pem", type: "spki" }).toString()])).toThrow();
});

it("keeps sync, terminal and control grants to their own paths, in both directions", () => {
  const person = { sub: "44444444-4444-4444-8444-444444444444", dev: "22222222-2222-4222-8222-222222222222" };
  const verify = verifier();
  expect(verify.acceptTerminal(token({ scope: "terminal", ...person }))).toEqual({ ...person, iat: now });
  expect(verify.acceptTerminal(token({ scope: "terminal", ...person, ctx: "66666666-6666-4666-8666-666666666666" })))
    .toEqual({ ...person, iat: now, ctx: "66666666-6666-4666-8666-666666666666" });
  expect(verify.acceptTerminal(token({ scope: "sync", ...person }))).toBeNull();
  expect(verify.acceptTerminal(token())).toBeNull();
  expect(verify.acceptSync(token({ scope: "terminal", ...person }))).toBeNull();
  expect(verify.accept(token({ scope: "terminal", ...person }))).toBe(false);
  expect(verify.acceptTerminal(token({ scope: "terminals", ...person }))).toBeNull();
  expect(verify.acceptTerminal(token({ scope: "terminal", sub: person.sub }))).toBeNull();
});

it("direct-grant-life-v1: accepts a life of 60 to 300 s on a terminal, read or Design grant only", () => {
  const verify = verifier(), person = { sub: "p1", dev: "22222222-2222-4222-8222-222222222222" };
  expect(verify.acceptDesign(token({ scope: "design", ...person, life: 300 }))).toEqual({ sub: "p1", dev: person.dev, iat: now, life: 300 });
  expect(verify.acceptRead(token({ scope: "read", ...person, life: 300 }))).toEqual({ sub: "p1", dev: person.dev, iat: now, life: 300 });
  expect(verify.acceptTerminal(token({ scope: "terminal", ...person, life: 60 }))).toEqual({ sub: "p1", dev: person.dev, iat: now, life: 60 });
  expect(verify.acceptTerminal(token({ scope: "terminal", ...person, ctx: "66666666-6666-4666-8666-666666666666", life: 300 })))
    .toMatchObject({ ctx: "66666666-6666-4666-8666-666666666666", life: 300 });
  // Without the claim, a grant is today's: no life.
  expect(verify.acceptRead(token({ scope: "read", ...person }))).toEqual({ sub: "p1", dev: person.dev, iat: now });
  for (const life of [59, 301, 120.5, "300", null, -1]) expect(verify.acceptRead(token({ scope: "read", ...person, life })), String(life)).toBeNull();
  expect(verify.acceptSync(token({ scope: "sync", ...person, life: 300 }))).toBeNull();
  expect(verify.accept(token({ life: 300 }))).toBe(false);
  // The acceptance window is unchanged: a life never lengthens exp.
  expect(verify.acceptRead(token({ scope: "read", ...person, life: 300, exp: now + 61 }))).toBeNull();
});

it("sync-repositories-v1: accepts one exact repo claim on a sync grant only", () => {
  const verify = verifier(), person = { sub: "p1", dev: "22222222-2222-4222-8222-222222222222" }, repo = { pos: 1, id: "43", folder: "api" };
  expect(verify.acceptSync(token({ scope: "sync", ...person, repo }))).toEqual({ sub: "p1", dev: person.dev, iat: now,
    repository: { position: 1, repositoryId: "43", folder: "api" } });
  expect(verify.acceptSync(token({ scope: "sync", ...person, ctx: "66666666-6666-4666-8666-666666666666", repo })))
    .toMatchObject({ ctx: "66666666-6666-4666-8666-666666666666", repository: { position: 1 } });
  // Without the claim, a grant is today's.
  expect(verify.acceptSync(token({ scope: "sync", ...person }))).toEqual({ sub: "p1", dev: person.dev, iat: now });
  for (const bad of [{ ...repo, pos: 10 }, { ...repo, pos: "1" }, { ...repo, id: "043" }, { ...repo, id: 43 }, { ...repo, folder: ".git" },
    { ...repo, folder: "a/b" }, { ...repo, folder: ".." }, { pos: 1, id: "43" }, { ...repo, extra: true }, [1, "43", "api"], null, "api"])
    expect(verify.acceptSync(token({ scope: "sync", ...person, repo: bad })), JSON.stringify(bad)).toBeNull();
  expect(verify.acceptTerminal(token({ scope: "terminal", ...person, repo }))).toBeNull();
  expect(verify.acceptRead(token({ scope: "read", ...person, repo }))).toBeNull();
  expect(verify.acceptDesign(token({ scope: "design", ...person, repo }))).toBeNull();
  expect(verify.accept(token({ repo }))).toBe(false);
});

it("accepts a file link grant only with exactly the paths its digest names, once, and refuses it on every other path", () => {
  const paths = ["docs/b.md", "a.md"], digest = createHash("sha256").update(JSON.stringify(["a.md", "docs/b.md"])).digest("hex");
  const userId = "44444444-4444-4444-8444-444444444444", link = "55555555-5555-4555-8555-555555555555";
  const claims = { scope: "link", sub: userId, link, role: "destination", epoch: "7", paths: digest };
  const verify = verifier(), grant = token(claims);
  // In any order: the digest covers the paths sorted by their bytes.
  expect(verify.acceptLink(grant, { paths })).toEqual({ userId, linkId: link, role: "destination", epoch: 7n });
  expect(verify.acceptLink(grant, { paths })).toBeNull();
  const repo = { pos: 1, id: "43", folder: "api" };
  expect(verify.acceptLink(token({ ...claims, repo }), { paths }))
    .toEqual({ userId, linkId: link, role: "destination", epoch: 7n, repository: { position: 1, repositoryId: "43", folder: "api" } });
  // Another path list, or one path more or less, is not this grant's.
  expect(verify.acceptLink(token(claims), { paths: ["a.md"] })).toBeNull();
  expect(verify.acceptLink(token(claims), { paths: [...paths, "c.md"] })).toBeNull();
  for (const patch of [{ role: "reader" }, { epoch: "07" }, { epoch: 7 }, { paths: digest.toUpperCase() }, { link: "not-a-uuid" }, { scope: "sync" },
    { life: 120 }, { dev: "22222222-2222-4222-8222-222222222222" }, { repo: { pos: 1, id: "43" } }, { boot: randomUUID() }, { aud: randomUUID() }])
    expect(verify.acceptLink(token({ ...claims, ...patch }), { paths })).toBeNull();
  const { sub: _sub, ...unnamed } = claims;
  expect(verify.acceptLink(token(unnamed), { paths })).toBeNull();
  // One for folders opens no files of the same names, nor the other way round.
  const folders = ["src", "docs"], listing = { ...claims, paths: createHash("sha256").update(JSON.stringify({ folders: ["docs", "src"] })).digest("hex") };
  expect(verify.acceptLink(token(listing), { folders })).toMatchObject({ linkId: link });
  expect(verify.acceptLink(token(listing), { paths: folders })).toBeNull();
  expect(verify.acceptLink(token(claims), { folders: paths })).toBeNull();
  // A link grant opens nothing else, and no other grant opens a link client.
  expect(verify.accept(token(claims))).toBe(false);
  expect(verify.acceptSync(token(claims))).toBeNull();
  expect(verify.acceptDesign(token(claims))).toBeNull();
  expect(verify.acceptLink(token({ scope: "design", sub: userId, dev: "22222222-2222-4222-8222-222222222222" }), { paths })).toBeNull();
  expect(verify.acceptLink(token(), { paths })).toBeNull();
  expect(verify.acceptLink(token({ scope: "sync", sub: userId, dev: "22222222-2222-4222-8222-222222222222" }), { paths })).toBeNull();
});
