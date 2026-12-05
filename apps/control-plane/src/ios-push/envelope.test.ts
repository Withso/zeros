import { hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { openCredentialBytes } from "../agent-credentials/agent-credential-envelope.js";
import { sealIosPushRegistration, type PushBinding } from "./envelope.js";

it("seals recoverable material to its installation and separates equality across key versions and bindings", () => {
  const roots = [randomBytes(32), randomBytes(32)];
  const keys = { 1: roots[0]!.toString("base64url"), 2: roots[1]!.toString("base64url") };
  const source = Buffer.from("obviously fake test material"), token = source.toString("hex");
  const b: PushBinding = { userId: randomUUID(), installationId: randomUUID(), provider: "workos", sessionId: randomUUID(),
    bundleId: "build.zeros.ios.alpha", environment: "production", activityId: null };
  const old = sealIosPushRegistration(token, b, { keys, currentKeyVersion: 1 });
  const next = sealIosPushRegistration(token.toUpperCase(), b, { keys, currentKeyVersion: 2 });
  expect(next.matches.some(tag => tag.equals(old.mac))).toBe(true);
  expect(next.mac.equals(old.mac)).toBe(false);
  expect(JSON.stringify(next.box).includes(token)).toBe(false);
  const envelope = { nonce: Buffer.from(next.box.nonce, "base64url"), ciphertext: Buffer.from(next.box.ciphertext, "base64url"),
    authTag: Buffer.from(next.box.authTag, "base64url") };
  const key = Buffer.from(hkdfSync("sha256", roots[1]!, Buffer.alloc(0), "zeros-ios-push-encryption-v1", 32));
  const open = (binding: PushBinding) => openCredentialBytes(envelope, Buffer.from(JSON.stringify([
    "zeros-ios-push-v1", binding.userId, binding.installationId, binding.provider, binding.sessionId,
    binding.bundleId, binding.environment, binding.activityId, next.box.keyVersion,
  ])), key);
  expect(open(b).equals(source)).toBe(true);
  for (const moved of [{ ...b, userId: randomUUID() }, { ...b, installationId: randomUUID() },
    { ...b, sessionId: randomUUID() }, { ...b, environment: "sandbox" as const }, { ...b, activityId: "example" }]) {
    expect(() => open(moved)).toThrow();
    expect(sealIosPushRegistration(token, moved, { keys, currentKeyVersion: 2 }).mac.equals(next.mac)).toBe(false);
  }
});
