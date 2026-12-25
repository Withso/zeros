import { alwaysAllowCovers } from "../../../cli-device-approvals";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, verify, type KeyObject } from "node:crypto";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  DevicePairingRedeemRequestSchema, deviceApproverProofMessage, deviceMachineProofMessage, devicePairingCommitmentMessage, devicePairingComparisonCode,
  normalizeDevicePairingCode,
} from "@zeros/protocol/device-commands";
import { runMachineCli, type MachineAccount } from "../../../cli-device";
import { alwaysAllowFile } from "../../../cli-device-approvals";
import { openMachineStore } from "../../../cli-machine-store";

const preview = "zd-1234abcd/12345678abcd", lease = "zd-1234abcd-12345678abcd";
const code = "zc-abcde-fghij-kmnpq-rstuv-wxyz23";
const onWindows = process.platform === "win32";
// The real Windows vault checks its ACL in PowerShell. Only key sealing is simulated.
if (onWindows) vi.setConfig({ testTimeout: 120_000 });
const machineStore = onWindows
  ? { platform: "win32" as const, dpapi: (_method: "Protect" | "Unprotect", data: Buffer) => Buffer.from(data.map(byte => byte ^ 0x5a)) }
  : { platform: "linux" as const, exists: () => false };
const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const raw = (key: KeyObject) => key.export({ format: "der", type: "spki" }).subarray(SPKI.length).toString("base64url");
const keyOf = (value: string) => createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(value, "base64url")]), format: "der", type: "spki" });
const sha256 = (data: Uint8Array) => new Uint8Array(createHash("sha256").update(data).digest());

/** The last line of `zeros connect` once it served. */
const SERVING = "Stopped serving commands.";
type Options = {
  swapMachineKey?: boolean; appNeverConfirms?: boolean; redeemCode?: string; status?: number;
  /** The server reveals a nonce the app never committed to. */
  badReveal?: boolean;
  /** A relay in the middle: its own approver key and pairing id for the device, its own machine key for the app, and it
   * grinds within its budget at the one point it can, before the app's nonce is revealed. */
  mitm?: { budget: number };
  /** The person answers yes only when the two screens show the same code. */
  personCompares?: boolean;
  /** Which account used the code. An older server doesn't say. */
  about?: { account: string; organization: string };
};
const nonce = () => randomBytes(32).toString("base64url");
const commit = (key: string, value: string) => createHash("sha256").update(devicePairingCommitmentMessage(key, value)).digest("hex");

/** A control plane for one account that checks every proof the way the real one does, and an app that reveals its
 * nonce once the device's is in, shows its code and confirms. */
function setup(options: Options = {}) {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "cli-device-"));
  onTestFinished(() => rmSync(home, { force: true, recursive: true }));
  const lines: string[] = [];
  const userId = randomUUID(), chatId = "chat-1";
  let workspaceId: string = randomUUID();
  let app = generateKeyPairSync("ed25519"), approverKey = raw(app.publicKey);
  const relay = generateKeyPairSync("ed25519"), relayKey = raw(relay.publicKey);
  const machines = new Map<string, { key: string; session: string }>();
  type Pairing = { id: string; state: "pending" | "redeemed" | "confirmed" | "cancelled"; machineKey?: string; machineRef: string | null;
    deviceConfirmed: boolean; appSignature: string | null; session?: string;
    /** What the app committed to and later reveals. */
    appNonce: string;
    /** What the device is told: the real pairing, or the relay's. */
    told: { id: string; approverKey: string; nonce: string; commitment: string };
    machineNonce: string | null; revealed: boolean };
  let pairing: Pairing | null = null;
  const issue = () => {
    const appNonce = nonce(), id = randomUUID();
    const toldNonce = options.mitm ? nonce() : appNonce, toldKey = options.mitm ? relayKey : approverKey;
    pairing = { id, state: "pending", machineRef: null, deviceConfirmed: false, appSignature: null, appNonce, machineNonce: null, revealed: false,
      told: { id: options.mitm ? randomUUID() : id, approverKey: toldKey, nonce: toldNonce, commitment: commit(toldKey, toldNonce) } };
  };
  issue();
  /** The codes the app showed. */
  const shown: string[] = [];
  /** What the device printed. */
  const printed = () => /Comparison code: (\S+)/.exec(lines.join("\n"))?.[1];
  const view = () => ({ pairingId: pairing!.told.id, state: pairing!.state, workspace: { id: workspaceId, name: "Payments\u001b[31m\u202e" }, chatId,
    approverKey: pairing!.told.approverKey, approverCommitment: pairing!.told.commitment, machineNonce: pairing!.machineNonce,
    approverNonce: pairing!.revealed ? (options.badReveal ? nonce() : pairing!.told.nonce) : null,
    expiresAt: new Date(Date.now() + 600_000).toISOString(), deviceConfirmed: pairing!.deviceConfirmed,
    appSignature: pairing!.state === "confirmed" ? pairing!.appSignature : null, machineId: pairing!.state === "confirmed" ? pairing!.machineRef : null });
  /** The app reads the pairing once the device's nonce is in: records the machine key and nonce it is shown, reveals its
   * nonce, and shows its code over exactly those. */
  const appReads = () => {
    const p = pairing!;
    let seenKey = options.swapMachineKey ? raw(generateKeyPairSync("ed25519").publicKey) : p.machineKey!, seenNonce = p.machineNonce!;
    if (options.mitm) {
      // The device's code is already fixed. The relay can only pick what the app sees before the app's nonce exists;
      // it grinds its choice against guesses of that nonce.
      const target = devicePairingComparisonCode({ sha256 }, { pairingId: p.told.id, approverKey: relayKey, machineKey: p.machineKey!,
        approverNonce: p.told.nonce, machineNonce: p.machineNonce! });
      seenKey = relayKey;
      for (let attempt = 0; attempt < options.mitm.budget; attempt++) {
        const candidate = nonce();
        if (devicePairingComparisonCode({ sha256 }, { pairingId: p.id, approverKey, machineKey: seenKey, approverNonce: nonce(), machineNonce: candidate })
          === target) { seenNonce = candidate; break; }
        seenNonce = candidate;
      }
    }
    p.revealed = true;
    shown.push(devicePairingComparisonCode({ sha256 }, { pairingId: p.id, approverKey, machineKey: seenKey, approverNonce: p.appNonce, machineNonce: seenNonce }));
    if (options.appNeverConfirms) return;
    if (options.mitm) {
      // What the device verifies comes from the relay's key, over what the device holds.
      p.appSignature = sign(null, deviceApproverProofMessage({ action: "confirm", userId, pairingId: p.told.id, workspaceId, chatId,
        machineKey: p.machineKey!, approverNonce: p.told.nonce, machineNonce: p.machineNonce! }), relay.privateKey).toString("base64url");
    } else p.appSignature = sign(null, deviceApproverProofMessage({ action: "confirm", userId, pairingId: p.id, workspaceId, chatId,
      machineKey: seenKey, approverNonce: p.appNonce, machineNonce: seenNonce }), app.privateKey).toString("base64url");
  };
  const calls: string[] = [];
  const login: MachineAccount = {
    accountId: userId, sessionId: "session-1", deviceEvents: async () => { throw new Error("No stream here"); },
    deviceRequest: vi.fn(async (method, path, body?: unknown) => {
      calls.push(`${method} ${path}`);
      const input = body as Record<string, string>;
      if (options.status) return { status: options.status, data: null, ...(options.status === 429 && { code: "rate_limited", retryAfter: 60_000 }) };
      if (method === "POST" && path === "/v1/cloud-v2/device-pairings/redeem") {
        const parsed = DevicePairingRedeemRequestSchema.parse(body);
        if (normalizeDevicePairingCode(parsed.code) !== normalizeDevicePairingCode(options.redeemCode ?? code) || pairing!.state === "cancelled")
          return { status: 404, data: null, code: "not_found" };
        if (pairing!.state !== "pending") return { status: 409, data: null, code: "pairing_used" };
        const ok = verify(null, deviceMachineProofMessage({ action: "redeem", userId, sessionId: login.sessionId,
          code: normalizeDevicePairingCode(parsed.code)!, requestId: parsed.requestId, machineKey: parsed.machineKey, name: parsed.name,
          platform: parsed.platform, shell: parsed.shell, hardwareHash: parsed.hardwareHash, machineId: parsed.machineId }),
        keyOf(parsed.machineKey), Buffer.from(parsed.signature, "base64url"));
        if (!ok) return { status: 403, data: null, code: "machine_proof_invalid" };
        if (parsed.machineId) {
          const machine = machines.get(parsed.machineId);
          if (!machine) return { status: 404, data: null, code: "not_found" };
          if (machine.session !== login.sessionId) return { status: 409, data: null, code: "machine_session_changed" };
        }
        Object.assign(pairing!, { state: "redeemed", machineKey: parsed.machineKey, machineRef: parsed.machineId, session: login.sessionId });
        return { status: 200, data: view() };
      }
      const id = pairing!.told.id;
      if (method === "POST" && path === `/v1/cloud-v2/device-pairings/${id}/nonce`) {
        if (pairing!.state !== "redeemed" || pairing!.machineNonce !== null) return { status: 409, data: null, code: "pairing_nonce_set" };
        pairing!.machineNonce = input.nonce!;
        appReads();
        return { status: 200, data: view() };
      }
      if (method === "POST" && path === `/v1/cloud-v2/device-pairings/${id}/confirm`) {
        if (!pairing!.revealed) return { status: 409, data: null, code: "pairing_nonce_early" };
        const ok = verify(null, deviceMachineProofMessage({ action: "confirm", userId, pairingId: id, sessionId: login.sessionId,
          approverKey: pairing!.told.approverKey, approverNonce: pairing!.told.nonce, machineNonce: pairing!.machineNonce! }),
        keyOf(pairing!.machineKey!), Buffer.from(input.signature!, "base64url"));
        if (!ok) return { status: 403, data: null, code: "machine_proof_invalid" };
        pairing!.deviceConfirmed = true;
        if (pairing!.appSignature) {
          pairing!.state = "confirmed";
          pairing!.machineRef ??= randomUUID();
          machines.set(pairing!.machineRef, { key: pairing!.machineKey!, session: pairing!.session! });
        }
        return { status: 200, data: view() };
      }
      if (method === "GET" && path === `/v1/cloud-v2/device-pairings/${id}/about`)
        return options.about ? { status: 200, data: options.about } : { status: 404, data: null };
      if (method === "GET" && path === `/v1/cloud-v2/device-pairings/${id}`) return { status: 200, data: view() };
      if (method === "DELETE" && path === `/v1/cloud-v2/device-pairings/${id}`) { pairing!.state = "cancelled"; return { status: 204, data: null }; }
      if (method === "GET" && path === "/v1/cloud-v2/machines")
        return { status: 200, data: { machines: [...machines.keys()].map(machineId => ({ machineId, name: "Build box", platform: "linux", shell: "posix",
          hardwareHash: null, current: true, sessionExpiresAt: null, createdAt: new Date().toISOString(), lastSeenAt: null })) } };
      const session = /^\/v1\/cloud-v2\/machines\/([0-9a-f-]{36})\/session$/.exec(path);
      if (method === "POST" && session) {
        const machine = machines.get(session[1]!);
        if (!machine) return { status: 404, data: null, code: "not_found" };
        const ok = verify(null, deviceMachineProofMessage({ action: "session", userId, machineId: session[1]!, from: input.from!,
          sessionId: login.sessionId, requestId: input.requestId! }), keyOf(machine.key), Buffer.from(input.signature!, "base64url"));
        if (!ok || input.from !== machine.session) return { status: 403, data: null, code: "machine_proof_invalid" };
        machine.session = login.sessionId;
        return { status: 200, data: { machine: {} } };
      }
      const revoke = /^\/v1\/cloud-v2\/machines\/([0-9a-f-]{36})$/.exec(path);
      if (method === "DELETE" && revoke) return machines.delete(revoke[1]!) ? { status: 204, data: null } : { status: 404, data: null };
      return { status: 500, data: null };
    }),
  };
  const answers: string[] = [];
  const prompt = vi.fn(async (question: string) => {
    lines.push(question);
    if (options.personCompares) return printed() !== undefined && printed() === shown.at(-1) ? "yes" : "no";
    return answers.shift() ?? "";
  });
  const deps = { home, out: (line: string) => lines.push(line), prompt, machineStore, platform: onWindows ? "win32" as const : "linux" as const, computerName: () => "build-box",
    wait: async () => undefined, pollMs: 1, serve: { stopped: Promise.resolve(), terminal: null }, account: async (value: string, step: (account: MachineAccount) => Promise<number>) => {
      expect(value).toBe(preview);
      return step(login);
    } };
  const run = (...args: string[]) => runMachineCli(args, deps);
  const record = async () => {
    const store = openMachineStore(home, lease, machineStore);
    try { return await store.read(); } finally { store.release(); }
  };
  return { home, lines, login, calls, run, answers, prompt, shown, printed, record, issue, approverKey, machines, deps,
    pairing: () => pairing!, workspaceId,
    /** The next code comes from another Cloud workspace of the same person, in the same app. */
    another: () => { workspaceId = randomUUID(); issue(); return workspaceId; },
    anotherApp: () => { app = generateKeyPairSync("ed25519"); approverKey = raw(app.publicKey); }, approverKeyNow: () => approverKey };
}

it("pairs only after the person compares codes, and pins the app's key after verifying its signature over this machine", async () => {
  const t = setup();
  t.answers.push("yes");
  expect(await t.run("connect", code, "--preview", preview)).toBe(0);
  const read = await t.record();
  if (read.kind !== "ready") throw new Error(read.kind);
  // The code this computer printed is the one the app showed for the same keys.
  expect(t.lines.join("\n")).toContain(`Comparison code: ${t.shown[0]}`);
  // Server-supplied names are shown, never interpreted by the terminal, and cannot reorder the line.
  expect(t.lines.join("\n")).not.toContain("\u001b");
  expect(t.lines.join("\n")).not.toContain("\u202e");
  expect(t.lines.join("\n")).toContain("Payments\\u001b[31m\\u202e");
  // The device's nonce went out only after the redeem that gave it the commitment, and before it showed a code.
  expect(t.calls.slice(0, 2)).toEqual(["POST /v1/cloud-v2/device-pairings/redeem", `POST /v1/cloud-v2/device-pairings/${t.pairing().id}/nonce`]);
  expect(read.record).toMatchObject({ machineId: t.pairing().machineRef, boundSessionId: "session-1",
    approvers: [{ publicKey: t.approverKey, pairingId: t.pairing().id, workspaceId: t.workspaceId }] });
  expect(read.signer.publicKey).toBe(t.pairing().machineKey);
  // The machine key never reaches the record file or the output.
  const files = readdirSync(join(t.home, ".zeros-cli-dev")).sort();
  expect(files).toEqual(expect.arrayContaining([`${lease}.machine-key`, `${lease}.machine.json`]));
});

it("shows the Windows shell signed during pairing", async () => {
  const t = setup();
  t.answers.push("yes");
  // Serving afterwards needs Windows' own journal folder.
  await runMachineCli(["connect", code, "--preview", preview], { ...t.deps, platform: "win32" });
  expect(t.lines.join("\n")).toContain("Paired with");
  expect(t.login.deviceRequest).toHaveBeenCalledWith("POST", "/v1/cloud-v2/device-pairings/redeem",
    expect.objectContaining({ platform: "win32", shell: "powershell" }));
  expect(t.lines.join("\n")).toContain("Windows (PowerShell)");
});

it("pins nothing when the app confirmed a different machine key than this one", async () => {
  const t = setup({ swapMachineKey: true });
  t.answers.push("yes");
  expect(await t.run("connect", code, "--preview", preview)).toBe(1);
  expect(t.lines.join("\n")).toContain("didn't verify");
  const read = await t.record();
  if (read.kind !== "ready") throw new Error(read.kind);
  expect(read.record).toMatchObject({ machineId: null, boundSessionId: null, approvers: [] });
});

// Each case creates a private home and verifies its ACLs in PowerShell on Windows.
// Give each independent vault its own test lifetime and teardown.
it.each(Array.from({ length: 8 }, (_, i) => i + 1))("refuses a substituted pairing in a fresh vault (case %i)", async () => {
  const t = setup({ mitm: { budget: 4096 }, personCompares: true });
  expect(await t.run("connect", code, "--preview", preview)).toBe(1);
  // Both screens showed a code; they differ, so the person refused, and nothing was pinned.
  expect(t.printed()).toMatch(/^[0-9A-Z]{6}$/);
  expect(t.shown).toHaveLength(1);
  expect(t.printed()).not.toBe(t.shown[0]);
  expect(t.pairing().state).toBe("cancelled");
  const read = await t.record();
  if (read.kind !== "ready") throw new Error(read.kind);
  expect(read.record.approvers).toEqual([]);
});

it("pairs when both screens show the same code", async () => {
  const honest = setup({ personCompares: true });
  expect(await honest.run("connect", code, "--preview", preview)).toBe(0);
  expect(honest.printed()).toBe(honest.shown[0]);
});

it("refuses a revealed nonce the app didn't commit to, before showing any code", async () => {
  const t = setup({ badReveal: true });
  t.answers.push("yes");
  expect(await t.run("connect", code, "--preview", preview)).toBe(1);
  expect(t.lines.join("\n")).toContain("doesn't match what it committed to");
  expect(t.printed()).toBeUndefined();
  expect(t.prompt).not.toHaveBeenCalled();
  expect(t.pairing().state).toBe("cancelled");
  expect(t.calls).not.toContain(`POST /v1/cloud-v2/device-pairings/${t.pairing().id}/confirm`);
});

it("cancels the pairing unless the person types yes, and refuses without a terminal", async () => {
  const t = setup();
  t.answers.push("y");
  expect(await t.run("connect", code, "--preview", preview)).toBe(1);
  expect(t.pairing().state).toBe("cancelled");
  expect(t.calls).not.toContain(`POST /v1/cloud-v2/device-pairings/${t.pairing().id}/confirm`);
  const headless = setup();
  expect(await runMachineCli(["connect", code, "--preview", preview], { ...headless.deps, prompt: undefined })).toBe(2);
  expect(headless.calls).toEqual([]);
});

it("explains refusals without pairing", async () => {
  const used = setup({ redeemCode: "zc-22222-22222-22222-22222-222222" });
  expect(await used.run("connect", code, "--preview", preview)).toBe(1);
  expect(used.lines.join("\n")).toContain("isn't valid for this account");
  const limited = setup({ status: 429 });
  expect(await limited.run("connect", code, "--preview", preview)).toBe(1);
  expect(limited.lines.join("\n")).toContain("Too many pairing attempts");
  const malformed = setup();
  expect(await malformed.run("connect", "zc-not-a-code", "--preview", preview)).toBe(2);
  expect(await malformed.run("connect", code, "--preview", "zd-1/nope")).toBe(2);
  expect(malformed.calls).toEqual([]);
});

it("moves a paired machine to a new login with a proof naming the old one, then adds the workspace under the same machine", async () => {
  const t = setup();
  t.answers.push("yes", "yes");
  expect(await t.run("connect", code, "--preview", preview)).toBe(0);
  const first = await t.record();
  if (first.kind !== "ready") throw new Error(first.kind);
  (t.login as { sessionId: string }).sessionId = "session-2";
  t.issue();
  expect(await t.run("connect", code, "--preview", preview)).toBe(0);
  const second = await t.record();
  if (second.kind !== "ready") throw new Error(second.kind);
  expect(t.calls).toContain(`POST /v1/cloud-v2/machines/${first.record.machineId}/session`);
  expect(second.record).toMatchObject({ machineId: first.record.machineId, boundSessionId: "session-2", publicKey: first.record.publicKey });
  expect(second.record.approvers).toHaveLength(1);
});

it("pairs as a new machine when its earlier pairing was removed in Zeros", async () => {
  const t = setup();
  t.answers.push("yes", "yes");
  expect(await t.run("connect", code, "--preview", preview)).toBe(0);
  const first = await t.record();
  if (first.kind !== "ready") throw new Error(first.kind);
  t.machines.clear();
  t.issue();
  expect(await t.run("connect", code, "--preview", preview)).toBe(0);
  const second = await t.record();
  if (second.kind !== "ready") throw new Error(second.kind);
  expect(second.record.machineId).not.toBe(first.record.machineId);
  expect(second.record.publicKey).not.toBe(first.record.publicKey);
});

it("forgets by revoking in Zeros first, and keeps everything when Zeros doesn't confirm", async () => {
  const t = setup();
  t.answers.push("yes");
  expect(await t.run("connect", code, "--preview", preview)).toBe(0);
  const read = await t.record();
  if (read.kind !== "ready") throw new Error(read.kind);
  expect(await t.run("machine", "status", "--preview", preview)).toBe(0);
  expect(t.lines.join("\n")).toContain(`Paired machine ${read.record.machineId}`);
  const failing = t.login.deviceRequest;
  t.login.deviceRequest = async () => ({ status: 503, data: null });
  expect(await t.run("machine", "forget", "--preview", preview)).toBe(1);
  expect((await t.record()).kind).toBe("ready");
  t.login.deviceRequest = failing;
  expect(await t.run("machine", "forget", "--preview", preview)).toBe(0);
  expect(t.calls.at(-1)).toBe(`DELETE /v1/cloud-v2/machines/${read.record.machineId}`);
  expect(t.machines.size).toBe(0);
  expect((await t.record()).kind).toBe("none");
  expect(readdirSync(join(t.home, ".zeros-cli-dev")).filter(name => name.includes(".machine") && !name.endsWith(".lock"))).toEqual([]);
});

it("forgets locally without a login when asked, or when the computer was never paired", async () => {
  const t = setup();
  t.answers.push("yes");
  expect(await t.run("connect", code, "--preview", preview)).toBe(0);
  const account = vi.fn(async () => 1);
  expect(await runMachineCli(["machine", "forget", "--preview", preview, "--local-only"], { ...t.deps, account })).toBe(0);
  expect(account).not.toHaveBeenCalled();
  expect((await t.record()).kind).toBe("none");
  expect(await runMachineCli(["machine", "forget", "--preview", preview], { ...t.deps, account })).toBe(0);
  expect(account).not.toHaveBeenCalled();
});

it("keeps the machine identity through logout and a new login", async () => {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "cli-device-"));
  onTestFinished(() => rmSync(home, { force: true, recursive: true }));
  const session = { providerSubject: "fixture", email: "tester@example.invalid", sessionId: "synthetic", accessToken: randomUUID(),
    refreshToken: randomUUID(), expiresAt: 300000, name: null, clientKind: "desktop" as const, authenticationMethod: null };
  const grant = () => Response.json({ device_code: randomUUID(), user_code: "ABCD-EFGH", verification_uri: "https://example.authkit.app/device",
    interval: 5, expires_in: 300 });
  const queue: Response[] = [];
  const said: string[] = [];
  const deps = { home, out: (line: string) => { said.push(line); }, secret: async () => "synthetic phrase for tests", wait: async () => undefined, now: () => 100,
    send: async (url: string) => url.endsWith("/v1/me") ? Response.json({ user: { id: randomUUID() } })
      : url.endsWith("/v1/auth/sessions/end-current") ? new Response(null, { status: 204 }) : queue.shift()!,
    client: { verifyIssuedSession: async () => session, refresh: async () => ({ status: "active" as const, session }) } };
  const { runCliAccount } = await import("../../../cli-account");
  queue.push(grant(), Response.json({ fixture: true }));
  expect(await runCliAccount(["login", "--preview", preview], deps), said.join("\n")).toBe(0);
  const store = openMachineStore(home, lease, machineStore);
  const created = await store.create();
  store.release();
  expect(await runCliAccount(["logout", "--preview", preview], deps)).toBe(0);
  queue.push(grant(), Response.json({ fixture: true }));
  expect(await runCliAccount(["login", "--preview", preview], deps), said.join("\n")).toBe(0);
  const again = openMachineStore(home, lease, machineStore);
  try {
    const read = await again.read();
    expect(read.kind === "ready" && read.signer.publicKey).toBe(created.signer.publicKey);
  } finally { again.release(); }
});

it.skipIf(onWindows)("leaves Always allow where a person said it, when the same app pairs this computer with a second workspace", async () => {
  const t = setup();
  t.answers.push("yes", "yes", "yes");
  expect(await t.run("connect", code, "--preview", preview)).toBe(0);
  const first = await t.record();
  if (first.kind !== "ready") throw new Error(first.kind);
  const file = alwaysAllowFile(join(t.home, ".zeros-cli-dev"), lease), { workspaceId } = t, machineId = first.record.machineId!;
  file.enable({ machineId, enabledAt: new Date().toISOString(), via: "terminal", approverKeyId: null, workspaces: [{ workspaceId, approverKeyId: null }] });
  const second = t.another();
  t.lines.length = 0;
  expect(await t.run("connect", code, "--preview", preview)).toBe(0);
  expect(t.lines.join("\n")).toContain("You approve each one.");
  const read = await t.record();
  if (read.kind !== "ready") throw new Error(read.kind);
  const covered = (id: string) => alwaysAllowCovers(file.read(machineId), read.record, { workspace: { id } } as never);
  expect({ first: covered(workspaceId), second: covered(second) }).toEqual({ first: true, second: false });
});

it("keeps every app that may answer, however many workspaces one of them pairs", async () => {
  const t = setup();
  t.answers.push(...Array.from({ length: 34 }, () => "yes"));
  expect(await t.run("connect", code, "--preview", preview)).toBe(0);
  const other = t.approverKey;
  t.anotherApp();
  for (let n = 0; n < 33; n += 1) { t.another(); expect(await t.run("connect", code, "--preview", preview)).toBe(0); }
  const read = await t.record();
  if (read.kind !== "ready") throw new Error(read.kind);
  expect(read.record.approvers.map(pin => pin.publicKey)).toEqual([other, t.approverKeyNow()]);
});

it("says before the question which account, organization and workspace the code belongs to", async () => {
  const t = setup({ about: { account: "ada@example.test\u202e", organization: "Example" } });
  t.answers.push("no");
  expect(await t.run("connect", code, "--preview", preview)).toBe(1);
  const said = t.lines.join("\n");
  expect(said).toContain("Account:       ada@example.test\\u202e\nOrganization:  Example\nWorkspace:     Payments");
  expect(said.indexOf("You approve each one.")).toBeGreaterThan(said.indexOf("Workspace:"));
  expect(said.indexOf("Type yes")).toBeGreaterThan(said.indexOf("You approve each one."));
  // An older server: only the workspace, and pairing still works.
  const older = setup();
  older.answers.push("yes");
  expect(await older.run("connect", code, "--preview", preview)).toBe(0);
  expect(older.lines.join("\n")).not.toContain("Account:");
  expect(older.lines.join("\n")).toContain("Workspace:     Payments");
});

it.skipIf(onWindows)("doesn't promise a question for each command to a workspace that has Always allow", async () => {
  const t = setup();
  t.answers.push("yes", "yes");
  expect(await t.run("connect", code, "--preview", preview)).toBe(0);
  const first = await t.record();
  if (first.kind !== "ready") throw new Error(first.kind);
  alwaysAllowFile(join(t.home, ".zeros-cli-dev"), lease).enable({ machineId: first.record.machineId!, enabledAt: new Date().toISOString(), via: "terminal", approverKeyId: null,
    workspaces: [{ workspaceId: t.workspaceId, approverKeyId: null }] });
  t.issue();
  t.lines.length = 0;
  expect(await t.run("connect", code, "--preview", preview)).toBe(0);
  expect(t.lines.join("\n")).toContain("Always allow is on for it, so they run without asking.");
  expect(t.lines.join("\n")).not.toContain("You approve each one.");
});

it("asks an unpaired computer for the code, pairs it and goes on to serve", async () => {
  const t = setup();
  t.answers.push(` ${code} `, "yes");
  expect(await t.run("connect", "--preview", preview)).toBe(0);
  expect(t.lines[0]).toBe("Paste the code from your Cloud chat: ");
  expect(t.lines.join("\n")).toContain('Paired with "Payments');
  expect(t.lines.join("\n")).toContain(SERVING);
  // Paired now, it isn't asked again.
  t.prompt.mockClear();
  await t.run("connect", "--preview", preview);
  expect(t.prompt).not.toHaveBeenCalled();
});

it("goes on to serve after pairing with a code from the dialog, and never without both confirmations", async () => {
  const t = setup();
  t.answers.push("no");
  expect(await t.run("connect", code, "--preview", preview)).toBe(1);
  expect(t.lines.join("\n")).not.toContain(SERVING);
  t.issue();
  t.answers.push("yes");
  expect(await t.run("connect", code, "--preview", preview)).toBe(0);
  expect(t.lines.join("\n")).toMatch(new RegExp(`Paired with[^]*${SERVING}`));
});

it("says how to free the computer while zeros connect serves on it", async () => {
  const t = setup(), serving = openMachineStore(t.home, lease, t.deps.machineStore);
  try {
    expect(await t.run("connect", code, "--preview", preview)).toBe(1);
    expect(t.lines.at(-1)).toBe("Another zeros command is using this computer. If zeros connect is running, stop it there with Ctrl-C, then run this again.");
  } finally { serving.release(); }
});

it("pairs nothing for an empty or wrong answer to the question for the code", async () => {
  const t = setup();
  t.answers.push("", "zc-nope");
  expect(await t.run("connect", "--preview", preview)).toBe(1);
  expect(await t.run("connect", "--preview", preview)).toBe(1);
  expect(t.calls).toEqual([]);
  // Without a person there is nobody to ask.
  expect(await runMachineCli(["connect", "--preview", preview], { ...t.deps, prompt: undefined })).toBe(1);
  expect(t.lines.at(-1)).toContain("isn't paired in this preview");
});

it("explains connect, and says what to do without any preview", async () => {
  const t = setup();
  expect(await t.run("connect", "--help")).toBe(0);
  expect(t.lines.join("\n")).toContain("zeros connect zc-<code>");
  expect(await t.run("connect")).toBe(2);
  expect(t.lines.join("\n")).toContain("No preview yet. Run zeros login --preview zd-<id>/<lease> first.");
  expect(t.calls).toEqual([]);
});

it("asks for the CLI unlock phrase once when it pairs and goes on to serve", async () => {
  for (const args of [[code], []]) {
    const t = setup(), account = vi.fn(t.deps.account);
    if (!args.length) t.answers.push(code);
    t.answers.push("yes");
    expect(await runMachineCli(["connect", ...args, "--preview", preview], { ...t.deps, account } as never)).toBe(0);
    expect(t.lines.join("\n")).toContain(SERVING);
    expect(account).toHaveBeenCalledTimes(1);
  }
});
