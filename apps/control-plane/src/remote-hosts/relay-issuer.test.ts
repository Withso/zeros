import { generateKeyPairSync, hkdfSync, randomBytes, randomUUID, sign } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { RELAY_ENVIRONMENTS, relayIssuer } from "./relay-issuer.js";

type Reservation = { owner: string; roomId: string; roomKey: string; slot: string; issuedAt: number };
let relay: {
  authenticate(headers: Headers, environment: string, keys: string[], now: number): Reservation | null;
  verify(key: string, signature: string, message: Uint8Array): boolean;
  issuerMessage(body: string): Uint8Array;
  registrationMessage(ticket: string): Uint8Array;
};
let createAccountIssuer: (service: unknown) => Promise<(roomId: string, roomKey: string) => Promise<unknown>>;
beforeAll(async () => {
  // The Relay Worker's own verifiers. No production import couples the two deployments.
  const root = new URL("../../../relay/src/", import.meta.url);
  relay = await import(new URL("ticket.ts", root).href);
  ({ createAccountIssuer } = await import(new URL("host-account.ts", root).href));
});

const id = (bytes: number) => randomBytes(bytes).toString("base64url");
function room() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, roomKey: publicKey.export({ format: "jwk" }).x! };
}

it("names the environments that a computer and an app serve", async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  expect(RELAY_ENVIRONMENTS).toEqual((await import(new URL("relay/environments.ts", root).href)).HOST_RELAY_ENVIRONMENTS);
});

it("derives stable, separate keys and opaque owners from one secret", () => {
  const secret = randomBytes(32);
  const staging = relayIssuer(secret, "staging"), again = relayIssuer(Buffer.from(secret), "staging");
  const other = relayIssuer(randomBytes(32), "staging"), dev = relayIssuer(secret, "dev");
  expect(again.publicKeys).toEqual(staging.publicKeys);
  expect(staging.publicKeys.request).not.toBe(staging.publicKeys.ticket);
  expect(other.publicKeys.request).not.toBe(staging.publicKeys.request);
  const account = randomUUID();
  expect(staging.owner(account)).toBe(again.owner(account));
  expect(staging.owner(account)).toMatch(/^[\w-]{43}$/);
  expect(staging.owner(account)).not.toContain(account);
  expect(new Set([staging.owner(account), staging.owner(randomUUID()), dev.owner(account), other.owner(account)]).size).toBe(4);
  expect(relayIssuer(secret, "alpha").owner(account)).not.toBe(staging.owner(account));
  expect(() => relayIssuer(randomBytes(31), "dev")).toThrow();
});

it("signs with the newest of several secrets, while each account keeps its rooms", () => {
  const [first, second, third] = [randomBytes(32), randomBytes(32), randomBytes(32)], account = randomUUID();
  const before = relayIssuer(first, "production"), after = relayIssuer([first, second, third], "production");
  expect(relayIssuer([first], "production").publicKeys).toEqual(before.publicKeys);
  expect(after.owner(account)).toBe(before.owner(account));
  expect(after.publicKeys).toEqual(relayIssuer(third, "production").publicKeys);
  const removal = after.request("remove", after.owner(account), id(16), id(16));
  expect([before, after].map(({ publicKeys }) => relay.verify(publicKeys.request, removal.proof, relay.issuerMessage(removal.body)))).toEqual([false, true]);
  expect(() => relayIssuer([], "production")).toThrow();
  expect(() => relayIssuer([first, randomBytes(31)], "production")).toThrow();
});

it("owns rooms exactly as the Relay's reference account adapter does", async () => {
  const secret = randomBytes(32), account = randomUUID();
  const owners: string[] = [];
  const reference = await createAccountIssuer({
    environment: "staging",
    secret: new Uint8Array(hkdfSync("sha256", secret, "zeros.relay.issuer.v1", "owner", 32)),
    current: () => ({ kind: "host", account, session: "session", enabled: true, expiresAt: Date.now() + 60_000 }),
    reserve: async (owner: string) => { owners.push(owner); return { status: "room-limit" }; },
    sign: () => new Uint8Array(64),
  });
  await reference(id(16), room().roomKey);
  expect(owners).toEqual([relayIssuer(secret, "staging").owner(account)]);
});

it("signs requests and tickets the Relay accepts, and nothing it should refuse", () => {
  let now = 1_800_000_000_000;
  const issuer = relayIssuer(randomBytes(32), "staging", () => now);
  const owner = issuer.owner(randomUUID()), roomId = id(16), { privateKey, roomKey } = room(), slot = id(16);
  const reserve = issuer.request("reserve", owner, roomId, roomKey);
  expect(JSON.parse(reserve.body)).toEqual({
    v: 1, action: "reserve", environment: "staging", at: now, nonce: expect.stringMatching(/^[\w-]{22}$/), owner, roomId, roomKey,
  });
  expect(relay.verify(issuer.publicKeys.request, reserve.proof, relay.issuerMessage(reserve.body))).toBe(true);
  expect(relay.verify(issuer.publicKeys.ticket, reserve.proof, relay.issuerMessage(reserve.body))).toBe(false);
  expect(relay.verify(issuer.publicKeys.request, reserve.proof, relay.issuerMessage(reserve.body + " "))).toBe(false);
  const remove = issuer.request("remove", owner, roomId, slot);
  expect(JSON.parse(remove.body)).toMatchObject({ action: "remove", owner, roomId, slot });
  expect(JSON.parse(remove.body).nonce).not.toBe(JSON.parse(reserve.body).nonce);
  expect(relay.verify(issuer.publicKeys.request, remove.proof, relay.issuerMessage(remove.body))).toBe(true);

  const reservation = { roomId, roomKey, slot, issuedAt: now };
  const ticket = issuer.ticket(owner, reservation);
  const headers = (value: string) => new Headers({
    Authorization: "Bearer " + value,
    "X-Zeros-Room-Proof": sign(null, Buffer.from(relay.registrationMessage(value)), privateKey).toString("base64url"),
  });
  now += 1000;
  expect(relay.authenticate(headers(ticket), "staging", [issuer.publicKeys.ticket], now)).toEqual({ owner, ...reservation });
  expect(relay.authenticate(headers(ticket), "dev", [issuer.publicKeys.ticket], now)).toBeNull();
  expect(relay.authenticate(headers(ticket), "staging", [issuer.publicKeys.request], now)).toBeNull();
  expect(relay.authenticate(headers(ticket), "staging", [issuer.publicKeys.ticket], now + 10 * 60_000)).toBeNull();
  const forged = ticket.replace(slot, id(16));
  expect(relay.authenticate(headers(forged), "staging", [issuer.publicKeys.ticket], now)).toBeNull();
});
