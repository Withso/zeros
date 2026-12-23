import { createHash, createPublicKey, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { closeSync, fstatSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deviceApproverProofMessage, devicePairingCommitmentMessage, devicePairingComparisonCode } from "@zeros/protocol/device-commands";
import type { LocalCommandDevice } from "@zeros/protocol/local-commands";
import { sealedApproverKeys } from "../local-commands/approver-key";
import { DeviceControl, DeviceControlError } from "../local-commands/control";
import { AppDevicePairing, DevicePairingError, pairingAnswer } from "../local-commands/device-pairing";
import { fixtureSealing } from "../remote-hosts/__tests__/controller-fixtures";

const accountId = "31111111-1111-4111-8111-111111111111", workspaceId = "41111111-1111-4111-8111-111111111111";
const pairingId = "51111111-1111-4111-8111-111111111111", chatId = "chat-1";
const device: LocalCommandDevice = { deviceId: "61111111-1111-4111-8111-111111111111", registrationId: "71111111-1111-4111-8111-111111111111",
  instanceId: "81111111-1111-4111-8111-111111111111", name: "Studio", capabilities: ["local-commands-v1"] };
const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const keyOf = (raw: string) => createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(raw, "base64url")]), format: "der", type: "spki" });
const rawOf = () => createPublicKey(generateKeyPairSync("ed25519").privateKey).export({ format: "der", type: "spki" }).subarray(SPKI.length).toString("base64url");
const sha256 = (data: Uint8Array) => new Uint8Array(createHash("sha256").update(data).digest());

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

/** The control plane's pairing routes, checking the app's proofs as the real routes do. */
function setup() {
  const userData = mkdtempSync(path.join(tmpdir(), "approver-"));
  folders.push(userData);
  const sealing = fixtureSealing();
  const keys = sealedApproverKeys(userData, sealing);
  const server = { approverKey: "", commitment: "", machineKey: null as string | null, machineNonce: null as string | null,
    approverNonce: null as string | null, appSignature: null as string | null, cancelled: false, nextId: pairingId };
  const calls: string[] = [];
  const reveals: Array<{ machineKey: string; machineNonce: string }> = [];
  let afterReveal: (() => void) | undefined;
  /** Reveals whose reply is lost: the server may or may not have kept the nonce. */
  let failReveals = 0, keepLost = false, hideReveal = false;
  const view = () => ({ pairingId, state: server.cancelled ? "cancelled" : server.machineKey ? "redeemed" : "pending", chatId, expiresAt: new Date(Date.now() + 600_000).toISOString(),
    machine: server.machineKey && { key: server.machineKey, name: "build-box", platform: "linux", shell: "posix", hardwareHash: null },
    machineNonce: server.machineNonce, approverNonce: server.approverNonce, deviceConfirmed: false, appConfirmed: server.appSignature !== null, machineId: null });
  const fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
    const target = new URL(String(url)), method = init.method ?? "GET", body = init.body ? JSON.parse(String(init.body)) : undefined;
    const headers = new Headers(init.headers);
    calls.push(`${method} ${target.pathname}`);
    expect(headers.get("x-zeros-device-registration")).toBe(device.registrationId);
    const base = `/v1/cloud-v2/workspaces/${workspaceId}/device-pairings`;
    if (method === "POST" && target.pathname === base) {
      const ok = verify(null, deviceApproverProofMessage({ action: "issue", userId: accountId, sessionId: "session-1", deviceId: device.deviceId,
        workspaceId, chatId: body.chatId, approverKey: body.approverKey, approverCommitment: body.approverCommitment }), keyOf(body.approverKey),
      Buffer.from(body.signature, "base64url"));
      if (!ok) return Response.json({ error: { code: "approver_proof_invalid" } }, { status: 403 });
      server.approverKey = body.approverKey; server.commitment = body.approverCommitment;
      return Response.json({ pairingId: server.nextId, code: "zc-abcde-fghij-kmnpq-rstuv-wxyz23", expiresAt: new Date().toISOString() }, { status: 201 });
    }
    if (method === "GET" && target.pathname === `${base}/${pairingId}`) {
      if (!hideReveal) return Response.json(view());
      hideReveal = false;
      return Response.json({ ...view(), approverNonce: null });
    }
    if (method === "POST" && target.pathname === `${base}/${pairingId}/nonce`) {
      if (failReveals > 0) {
        failReveals--;
        if (keepLost) { server.approverNonce = body.nonce; reveals.push({ machineKey: server.machineKey!, machineNonce: server.machineNonce! }); }
        return new Response(null, { status: 502 });
      }
      if (!server.machineNonce || server.approverNonce) return Response.json({ error: { code: "pairing_nonce_set" } }, { status: 409 });
      if (createHash("sha256").update(devicePairingCommitmentMessage(server.approverKey, body.nonce)).digest("hex") !== server.commitment)
        return Response.json({ error: { code: "approver_commitment_invalid" } }, { status: 403 });
      server.approverNonce = body.nonce;
      reveals.push({ machineKey: server.machineKey!, machineNonce: server.machineNonce });
      // A relay that learns the nonce here may change what it shows next.
      afterReveal?.();
      return Response.json(view());
    }
    if (method === "POST" && target.pathname === `${base}/${pairingId}/confirm`) {
      const ok = verify(null, deviceApproverProofMessage({ action: "confirm", userId: accountId, pairingId, workspaceId, chatId,
        machineKey: server.machineKey!, approverNonce: server.approverNonce!, machineNonce: server.machineNonce! }), keyOf(server.approverKey),
      Buffer.from(body.signature, "base64url"));
      if (!ok) return Response.json({ error: { code: "approver_proof_invalid" } }, { status: 403 });
      server.appSignature = body.signature;
      return Response.json(view());
    }
    if (method === "DELETE" && target.pathname === `${base}/${pairingId}`) return new Response(null, { status: 204 });
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  const control = new DeviceControl({ fetch, baseUrl: () => "https://api.example.test", token: async () => "synthetic-desktop-bearer" });
  let session: { accountId: string; sessionId: string } | null = { accountId, sessionId: "session-1" };
  const opened = vi.fn(() => keys);
  const pairing = new AppDevicePairing({ control, keys: opened, session: () => session, device: () => device });
  return { userData, sealing, keys, opened, control, server, calls, reveals, pairing, signOut: () => { session = null; },
    onReveal: (change: () => void) => { afterReveal = change; },
    loseReveal: (kept: boolean) => { failReveals = 1; keepLost = kept; },
    /** The next read lags behind a reveal the server already took. */
    hideRevealOnce: () => { hideReveal = true; } };
}

describe("pairing a device from a Cloud chat, as its approver", () => {
  it("issues under a sealed approver key, reveals its nonce only after the device's, and signs what gave the code the person saw", async () => {
    const t = setup();
    // The key store is opened on first use, not when the app starts.
    expect(t.opened).not.toHaveBeenCalled();
    expect(await t.pairing.issue(workspaceId, chatId)).toMatchObject({ pairingId });
    // The same key is used for the next code; only its sealed form is on disk.
    const signer = await t.keys.load(accountId);
    expect(signer?.publicKey).toBe(t.server.approverKey);
    const files = readdirSync(t.userData, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith("approver-key.json"));
    expect(files).toHaveLength(1);
    const fd = openSync(path.join(t.userData, files[0]!), "r");
    try {
      expect(fstatSync(fd).mode & 0o077).toBe(0);
      expect(readFileSync(fd, "utf8")).not.toContain("PRIVATE KEY");
    } finally { closeSync(fd); }
    expect((await t.pairing.read(workspaceId, pairingId)).comparisonCode).toBeNull();
    // A device's key alone is not enough: the app reveals nothing and shows no code until the device's nonce is in.
    t.server.machineKey = rawOf();
    expect((await t.pairing.read(workspaceId, pairingId)).comparisonCode).toBeNull();
    expect(t.server.approverNonce).toBeNull();
    t.server.machineNonce = randomBytes(32).toString("base64url");
    const shown = await t.pairing.read(workspaceId, pairingId);
    expect(t.reveals).toEqual([{ machineKey: t.server.machineKey, machineNonce: t.server.machineNonce }]);
    expect(shown.comparisonCode).toBe(devicePairingComparisonCode({ sha256 }, { pairingId, approverKey: t.server.approverKey, machineKey: t.server.machineKey,
      approverNonce: t.server.approverNonce!, machineNonce: t.server.machineNonce }));
    expect(shown.machine).toEqual({ name: "build-box", platform: "linux", shell: "posix" });
    // Reading again never reveals again.
    await t.pairing.read(workspaceId, pairingId);
    expect(t.reveals).toHaveLength(1);
    expect(await t.pairing.confirm(workspaceId, pairingId, shown.comparisonCode!)).toMatchObject({ appConfirmed: true });
    expect(t.server.appSignature).not.toBeNull();
  });

  it("sends the same reveal again after its reply was lost, whether or not the server kept it", async () => {
    for (const kept of [false, true]) {
      const t = setup();
      await t.pairing.issue(workspaceId, chatId);
      t.server.machineKey = rawOf(); t.server.machineNonce = randomBytes(32).toString("base64url");
      t.loseReveal(kept);
      await expect(t.pairing.read(workspaceId, pairingId)).rejects.toThrow();
      const shown = await t.pairing.read(workspaceId, pairingId);
      expect(shown.comparisonCode).toBe(devicePairingComparisonCode({ sha256 }, { pairingId, approverKey: t.server.approverKey,
        machineKey: t.server.machineKey, approverNonce: t.server.approverNonce!, machineNonce: t.server.machineNonce }));
      expect(t.reveals).toHaveLength(1);
      expect(await t.pairing.confirm(workspaceId, pairingId, shown.comparisonCode!)).toMatchObject({ appConfirmed: true });
    }
    // The server took the first reveal, but this app saw it fail and reads before the server's view shows it: the resend
    // is refused as a second nonce, and the app continues with the value the server holds only because it is its own.
    const raced = setup();
    await raced.pairing.issue(workspaceId, chatId);
    raced.server.machineKey = rawOf(); raced.server.machineNonce = randomBytes(32).toString("base64url");
    raced.loseReveal(true);
    raced.hideRevealOnce();
    await expect(raced.pairing.read(workspaceId, pairingId)).rejects.toThrow();
    expect((await raced.pairing.read(workspaceId, pairingId)).comparisonCode).toMatch(/^[0-9A-Z]{6}$/);
    // A lost reveal never covers a change: other values afterwards are refused, and the nonce is not sent for them.
    const t = setup();
    await t.pairing.issue(workspaceId, chatId);
    t.server.machineKey = rawOf(); t.server.machineNonce = randomBytes(32).toString("base64url");
    t.loseReveal(false);
    await expect(t.pairing.read(workspaceId, pairingId)).rejects.toThrow();
    t.server.machineKey = rawOf();
    const before = t.calls.length;
    await expect(t.pairing.read(workspaceId, pairingId)).rejects.toMatchObject({ code: "changed" });
    expect(t.calls.slice(before).filter(call => call.endsWith("/nonce"))).toEqual([]);
    expect(t.server.approverNonce).toBeNull();
  });

  it("refuses what a relay changes after it learned the app's nonce", async () => {
    for (const field of ["machineKey", "machineNonce"] as const) {
      const t = setup();
      await t.pairing.issue(workspaceId, chatId);
      t.server.machineKey = rawOf(); t.server.machineNonce = randomBytes(32).toString("base64url");
      t.onReveal(() => { t.server[field] = field === "machineKey" ? rawOf() : randomBytes(32).toString("base64url"); });
      await expect(t.pairing.read(workspaceId, pairingId)).rejects.toMatchObject({ code: "changed" });
      await expect(t.pairing.confirm(workspaceId, pairingId, "ABCDEF")).rejects.toMatchObject({ code: "changed" });
      expect(t.server.appSignature).toBeNull();
    }
  });

  it("can't confirm a pairing whose nonce it no longer holds", async () => {
    const t = setup();
    await t.pairing.issue(workspaceId, chatId);
    const restarted = new AppDevicePairing({ control: t.control, keys: () => t.keys,
      session: () => ({ accountId, sessionId: "session-1" }), device: () => device });
    t.server.machineKey = rawOf(); t.server.machineNonce = randomBytes(32).toString("base64url");
    expect((await restarted.read(workspaceId, pairingId)).comparisonCode).toBeNull();
    expect(t.reveals).toEqual([]);
    await expect(restarted.confirm(workspaceId, pairingId, "ABCDEF")).rejects.toMatchObject({ code: "changed" });
  });

  it("refuses to sign when the code the person saw is not the one the recorded values give", async () => {
    const t = setup();
    await t.pairing.issue(workspaceId, chatId);
    t.server.machineKey = rawOf(); t.server.machineNonce = randomBytes(32).toString("base64url");
    const shown = await t.pairing.read(workspaceId, pairingId);
    const other = shown.comparisonCode === "ABCDEF" ? "ABCDEG" : "ABCDEF";
    await expect(t.pairing.confirm(workspaceId, pairingId, other)).rejects.toMatchObject({ code: "changed" });
    expect(t.calls).not.toContain(`POST /v1/cloud-v2/workspaces/${workspaceId}/device-pairings/${pairingId}/confirm`);
    expect(t.server.appSignature).toBeNull();
  });

  it("refuses without a sign-in, before a device entered the code, and without OS protection for the key", async () => {
    const t = setup();
    await expect(t.pairing.confirm(workspaceId, pairingId, "ABCDEF")).rejects.toBeInstanceOf(DevicePairingError);
    await t.pairing.issue(workspaceId, chatId);
    await expect(t.pairing.confirm(workspaceId, pairingId, "ABCDEF")).rejects.toMatchObject({ code: "not_redeemed" });
    await t.pairing.cancel(workspaceId, pairingId);
    expect(t.calls.at(-1)).toBe(`DELETE /v1/cloud-v2/workspaces/${workspaceId}/device-pairings/${pairingId}`);
    t.signOut();
    await expect(t.pairing.issue(workspaceId, chatId)).rejects.toMatchObject({ code: "signed_out" });
    const locked = setup();
    locked.sealing.setAvailable(false);
    await expect(locked.pairing.issue(workspaceId, chatId)).rejects.toMatchObject({ code: "encryption-unavailable" });
    expect(locked.calls).toEqual([]);
  });

  it("calls a code expired that a newer one of its chat replaced", async () => {
    const t = setup();
    await t.pairing.issue(workspaceId, chatId);
    t.server.cancelled = true;
    expect(await t.pairing.read(workspaceId, pairingId)).toMatchObject({ state: "cancelled" });
    t.server.nextId = "52111111-1111-4111-8111-111111111111";
    await t.pairing.issue(workspaceId, "another chat");
    expect(await t.pairing.read(workspaceId, pairingId)).toMatchObject({ state: "cancelled" });
    await t.pairing.issue(workspaceId, chatId);
    expect(await t.pairing.read(workspaceId, pairingId)).toMatchObject({ state: "expired" });
  });

  it.each([
    [new DeviceControlError(503, "unavailable"), true], [new DeviceControlError(429, "rate_limited"), true], [new TypeError("fetch failed"), true],
    [new DOMException("late", "TimeoutError"), true], [new DevicePairingError("not_ready", ""), true], [new DeviceControlError(409, "pairing_expired"), true],
    [new DeviceControlError(404, "not_found"), false], [new DeviceControlError(403, "approver_proof_invalid"), false],
    [new DevicePairingError("changed", ""), false], [new DevicePairingError("signed_out", ""), false], [new Error("encryption-unavailable"), false],
  ])("tells the window whether to ask again: %s", async (error, retry) => {
    expect(await pairingAnswer(Promise.reject(error))).toEqual({ ok: false, retry });
    expect(await pairingAnswer(Promise.resolve(1))).toEqual({ ok: true, value: 1 });
  });

  it("keeps one key per account and refuses a key that no longer unseals instead of replacing it", async () => {
    const t = setup();
    const first = await t.keys.loadOrCreate(accountId);
    expect((await t.keys.loadOrCreate(accountId)).publicKey).toBe(first.publicKey);
    expect((await t.keys.loadOrCreate("other-account")).publicKey).not.toBe(first.publicKey);
    const other = sealedApproverKeys(t.userData, fixtureSealing());
    await expect(other.loadOrCreate(accountId)).rejects.toMatchObject({ code: "sealed-key-rejected" });
    t.keys.forget(accountId);
    expect(await t.keys.load(accountId)).toBeNull();
  });
});
