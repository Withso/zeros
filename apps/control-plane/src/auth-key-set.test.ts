import http from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { errors, exportJWK, generateKeyPair, jwtVerify, SignJWT, type CryptoKey, type JWK } from "jose";
import { createResilientJWKSet, KeySetUnavailable } from "./auth-key-set.js";

type Mode = "ok" | "error" | "hang" | "reset" | "rotated";
let mode: Mode = "ok";
let fetches = 0;
let server: http.Server;
let url: URL;
let current: { key: CryptoKey; jwk: JWK };
let next: { key: CryptoKey; jwk: JWK };
let imposter: CryptoKey;
const hung = new Set<http.ServerResponse>();

async function pair(kid: string) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  return { key: privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" } };
}

beforeAll(async () => {
  current = await pair("current");
  next = await pair("next");
  imposter = (await generateKeyPair("RS256")).privateKey;
  server = http.createServer((_req, res) => {
    fetches += 1;
    if (mode === "hang") return void hung.add(res);
    if (mode === "reset") return res.socket?.destroy();
    if (mode === "error") { res.statusCode = 503; return res.end(); }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: mode === "rotated" ? [current.jwk, next.jwk] : [current.jwk] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  url = new URL(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/jwks.json`);
});

afterAll(() => {
  for (const res of hung) res.destroy();
  return new Promise<void>(resolve => server.close(() => resolve()));
});

let clock = 0;
let logs: string[] = [];
beforeEach(() => {
  mode = "ok";
  clock = 1_000_000;
  logs = [];
});

const keySet = () => createResilientJWKSet(url, { label: "test", timeoutMs: 200, now: () => clock, log: line => logs.push(line) });
const sign = (signingKey = current.key, kid = "current") =>
  new SignJWT({}).setProtectedHeader({ alg: "RS256", kid }).setIssuedAt().setExpirationTime("1h").sign(signingKey);
const MINUTE = 60_000;

describe("a resilient signing key set", () => {
  it.each<Mode>(["error", "hang", "reset"])("verifies with the last keys while a refetch fails (%s), and fetches again after the cooldown", async failure => {
    const keys = keySet();
    const token = await sign();
    await jwtVerify(token, keys);
    expect(fetches).toBeGreaterThan(0);
    clock += 11 * MINUTE;
    mode = failure;
    let before = fetches;
    await jwtVerify(token, keys);
    await vi.waitFor(() => expect(logs).toHaveLength(1));
    expect(fetches).toBe(before + 1);
    // Within the cooldown, requests use the last keys without starting a fetch.
    clock += 20_000;
    before = fetches;
    await jwtVerify(token, keys);
    expect(fetches).toBe(before);
    clock += 11_000;
    mode = "ok";
    await jwtVerify(token, keys);
    await vi.waitFor(() => expect(logs).toHaveLength(2));
    expect(fetches).toBe(before + 1);
    expect(logs[0]).toMatch(/^\[test\] signing key fetch failed \[[A-Z_]+\]; verifying with the keys fetched before$/);
    expect(logs[1]).toBe("[test] signing key fetch recovered");
    expect(logs.join(" ")).not.toContain(token);
    expect(logs.join(" ")).not.toContain(String(current.jwk.n));
  });

  it("verifies with usable keys at once while their refetch hangs, and uses the new keys once it recovers", async () => {
    const keys = createResilientJWKSet(url, { label: "test", timeoutMs: 60_000, now: () => clock, log: line => logs.push(line) });
    await jwtVerify(await sign(), keys);
    clock += 11 * MINUTE;
    mode = "hang";
    const before = fetches;
    const started = performance.now();
    await jwtVerify(await sign(), keys);
    await jwtVerify(await sign(), keys);
    expect(performance.now() - started).toBeLessThan(1_000);
    await vi.waitFor(() => expect(fetches).toBe(before + 1));
    // The hung fetch ends; the next request refetches and verifies a key that only the new set holds.
    for (const res of hung) res.destroy();
    hung.clear();
    await vi.waitFor(() => expect(logs).toHaveLength(1));
    clock += 31_000;
    mode = "rotated";
    await jwtVerify(await sign(), keys);
    await vi.waitFor(() => expect(logs.at(-1)).toBe("[test] signing key fetch recovered"));
    await expect(jwtVerify(await sign(next.key, "next"), keys)).resolves.toBeDefined();
    expect(fetches).toBe(before + 2);
  });

  it("is unavailable, with a retry delay, when no keys were ever fetched, and fails fast during the cooldown", async () => {
    mode = "error";
    const keys = keySet();
    const token = await sign();
    const first = await jwtVerify(token, keys).catch(error => error);
    expect(first).toBeInstanceOf(KeySetUnavailable);
    expect(first.retryAfterSeconds).toBe(30);
    clock += 10_000;
    const before = fetches;
    const again = await jwtVerify(token, keys).catch(error => error);
    expect(again).toBeInstanceOf(KeySetUnavailable);
    expect(again.retryAfterSeconds).toBe(20);
    expect(fetches).toBe(before);
    expect(logs).toEqual(["[test] signing key fetch failed [ERR_JOSE_GENERIC]; no recent keys, refusing as unavailable"]);
  });

  it("stops using the last keys a day after their fetch", async () => {
    const keys = keySet();
    const token = await sign();
    await jwtVerify(token, keys);
    mode = "error";
    clock += 23 * 60 * MINUTE;
    await jwtVerify(token, keys);
    await vi.waitFor(() => expect(logs).toHaveLength(1));
    clock += 60 * MINUTE;
    await expect(jwtVerify(token, keys)).rejects.toBeInstanceOf(KeySetUnavailable);
    expect(logs).toHaveLength(2);
    expect(logs[1]).toContain("no recent keys");
  });

  it("refuses a bad signature as a signature failure, during an outage too", async () => {
    const keys = keySet();
    const forged = await sign(imposter);
    await expect(jwtVerify(forged, keys)).rejects.toBeInstanceOf(errors.JWSSignatureVerificationFailed);
    clock += 11 * MINUTE;
    mode = "error";
    await expect(jwtVerify(forged, keys)).rejects.toBeInstanceOf(errors.JWSSignatureVerificationFailed);
  });

  it("calls a key id unknown only after a successful refetch, and picks up a rotated key", async () => {
    const keys = keySet();
    await jwtVerify(await sign(), keys);
    const unknown = await sign(current.key, "gone");
    // Just fetched: no refetch for an unknown key id.
    let before = fetches;
    await expect(jwtVerify(unknown, keys)).rejects.toBeInstanceOf(errors.JWKSNoMatchingKey);
    expect(fetches).toBe(before);
    clock += MINUTE;
    before = fetches;
    await expect(jwtVerify(unknown, keys)).rejects.toBeInstanceOf(errors.JWKSNoMatchingKey);
    expect(fetches).toBe(before + 1);
    clock += MINUTE;
    mode = "rotated";
    await jwtVerify(await sign(next.key, "next"), keys);
    clock += MINUTE;
    mode = "error";
    await expect(jwtVerify(unknown, keys)).rejects.toBeInstanceOf(KeySetUnavailable);
    // The keys it holds still verify.
    await jwtVerify(await sign(next.key, "next"), keys);
  });
});
