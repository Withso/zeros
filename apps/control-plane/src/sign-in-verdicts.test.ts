import { describe, expect, it } from "vitest";
import { ExecutionAuthorizationCache } from "./cloud/execution/authorization-cache.js";
import { signInHint, signInVerdictKey } from "./sign-in-verdicts.js";

describe("sign-in verdict hints", () => {
  it("drops one person for a person payload and everything for anything else", () => {
    const id = "0b5f8d0e-8a43-4c1e-9d2f-3a1b2c3d4e5f";
    expect(signInHint(`u:${id}`)).toEqual({ userId: id });
    for (const payload of ["", undefined, id, `w:${id}`, `u:${id} `, `u:${id.toUpperCase()}`]) expect(signInHint(payload)).toBe("flush");
  });

  it("keys a verdict by a hash that does not contain the token", () => {
    const token = "header.payload.signature";
    expect(signInVerdictKey(token)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(signInVerdictKey(token)).not.toContain("payload");
    expect(signInVerdictKey(token)).not.toBe(signInVerdictKey(`${token}x`));
  });

  it("drops a person's verdicts without a workspace or organization scope", async () => {
    const cache = new ExecutionAuthorizationCache<string>({ mode: "on", healthy: () => true, maxAgeMs: 300_000 });
    const load = (value: string, userId: string) => async () => ({ value, scopes: { userIds: [userId] }, expiresAt: Date.now() + 60_000 });
    await cache.get("a", load("a", "one")); await cache.get("b", load("b", "two"));
    expect(cache.size).toBe(2);
    cache.invalidate({ userId: "one" });
    expect(cache.size).toBe(1);
    expect(await cache.get("b", load("stale", "two"))).toBe("b");
  });
});
