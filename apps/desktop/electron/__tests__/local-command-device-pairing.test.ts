import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deviceApproverProofMessage, devicePairingComparisonCode } from "@zeros/protocol/device-commands";
import type { LocalCommandDevice } from "@zeros/protocol/local-commands";
import { sealedApproverKeys } from "../local-commands/approver-key";
import { DeviceControl } from "../local-commands/control";
import { AppDevicePairing, DevicePairingError } from "../local-commands/device-pairing";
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
  const server = { approverKey: "", machineKey: null as string | null, appSignature: null as string | null };
  const calls: string[] = [];
  const view = () => ({ pairingId, state: server.machineKey ? "redeemed" : "pending", chatId, expiresAt: new Date(Date.now() + 600_000).toISOString(),
    machine: server.machineKey && { key: server.machineKey, name: "build-box", platform: "linux", shell: "posix", hardwareHash: null },
    deviceConfirmed: false, appConfirmed: server.appSignature !== null, machineId: null });
  const fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
    const target = new URL(String(url)), method = init.method ?? "GET", body = init.body ? JSON.parse(String(init.body)) : undefined;
    const headers = new Headers(init.headers);
    calls.push(`${method} ${target.pathname}`);
    expect(headers.get("x-zeros-device-registration")).toBe(device.registrationId);
    const base = `/v1/cloud-v2/workspaces/${workspaceId}/device-pairings`;
    if (method === "POST" && target.pathname === base) {
      const ok = verify(null, deviceApproverProofMessage({ action: "issue", userId: accountId, sessionId: "session-1", deviceId: device.deviceId,
        workspaceId, chatId: body.chatId, approverKey: body.approverKey }), keyOf(body.approverKey), Buffer.from(body.signature, "base64url"));
      if (!ok) return Response.json({ error: { code: "approver_proof_invalid" } }, { status: 403 });
      server.approverKey = body.approverKey;
      return Response.json({ pairingId, code: "zc-abcde-fghij-kmnpq-rstuv-wxyz23", expiresAt: new Date().toISOString() }, { status: 201 });
    }
    if (method === "GET" && target.pathname === `${base}/${pairingId}`) return Response.json(view());
    if (method === "POST" && target.pathname === `${base}/${pairingId}/confirm`) {
      const ok = verify(null, deviceApproverProofMessage({ action: "confirm", userId: accountId, pairingId, workspaceId, chatId,
        machineKey: server.machineKey! }), keyOf(server.approverKey), Buffer.from(body.signature, "base64url"));
      if (!ok) return Response.json({ error: { code: "approver_proof_invalid" } }, { status: 403 });
      server.appSignature = body.signature;
      return Response.json(view());
    }
    if (method === "DELETE" && target.pathname === `${base}/${pairingId}`) return new Response(null, { status: 204 });
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  const control = new DeviceControl({ fetch, baseUrl: () => "https://api.example.test", token: async () => "synthetic-desktop-bearer" });
  let session: { accountId: string; sessionId: string } | null = { accountId, sessionId: "session-1" };
  const pairing = new AppDevicePairing({ control, keys, session: () => session, device: () => device });
  return { userData, sealing, keys, server, calls, pairing, signOut: () => { session = null; } };
}

describe("pairing a device from a Cloud chat, as its approver", () => {
  it("issues under a sealed approver key, shows a locally computed code, and signs the machine key the person compared", async () => {
    const t = setup();
    expect(await t.pairing.issue(workspaceId, chatId)).toMatchObject({ pairingId });
    // The same key is used for the next code; only its sealed form is on disk.
    const signer = await t.keys.load(accountId);
    expect(signer?.publicKey).toBe(t.server.approverKey);
    const files = readdirSync(t.userData, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith("approver-key.json"));
    expect(files).toHaveLength(1);
    const file = path.join(t.userData, files[0]!);
    expect(statSync(file).mode & 0o077).toBe(0);
    expect(readFileSync(file, "utf8")).not.toContain("PRIVATE KEY");
    expect((await t.pairing.read(workspaceId, pairingId)).comparisonCode).toBeNull();

    t.server.machineKey = rawOf();
    const shown = await t.pairing.read(workspaceId, pairingId);
    expect(shown.comparisonCode).toBe(devicePairingComparisonCode({ sha256 }, pairingId, t.server.approverKey, t.server.machineKey));
    expect(shown.machine).toEqual({ name: "build-box", platform: "linux", shell: "posix" });
    expect(await t.pairing.confirm(workspaceId, pairingId, shown.comparisonCode!)).toMatchObject({ appConfirmed: true });
    expect(t.server.appSignature).not.toBeNull();
  });

  it("refuses to sign when the machine key changed after the person saw the code", async () => {
    const t = setup();
    await t.pairing.issue(workspaceId, chatId);
    t.server.machineKey = rawOf();
    const shown = await t.pairing.read(workspaceId, pairingId);
    t.server.machineKey = rawOf();
    await expect(t.pairing.confirm(workspaceId, pairingId, shown.comparisonCode!)).rejects.toMatchObject({ code: "changed" });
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
