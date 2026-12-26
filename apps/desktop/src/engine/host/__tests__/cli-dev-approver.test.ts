import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { devicePairingCommitmentMessage, type DeviceApprovalStatement } from "@zeros/protocol/device-commands";
import type { LocalCommandPendingNotice } from "@zeros/protocol/local-commands";
import type { DeviceBinding } from "../../../cli-account";
import { runMachineCli, type MachineAccount } from "../../../cli-device";
import { verifiedApproval } from "../../../cli-device-approvals";
import { devPreviewBase } from "../../../cli-dev-approver";
import { openMachineStore } from "../../../cli-machine-store";

const preview = "zd-1234abcd/12345678abcd", lease = "zd-1234abcd-12345678abcd";
const base = "https://dev-api.zeros.build/p/zd-1234abcd/12345678abcd";
const onWindows = process.platform === "win32", platform = onWindows ? "win32" as const : "linux" as const;
// The real Windows vault checks its ACL in PowerShell. Only key sealing is simulated.
if (onWindows) vi.setConfig({ testTimeout: 120_000 });
const store = onWindows ? { platform, dpapi: (_method: "Protect" | "Unprotect", data: Buffer) => Buffer.from(data.map(byte => byte ^ 0x5a)) } : { platform, exists: () => false };
const code = "zc-abcde-fghij-kmnpq-rstuv-wxyz23";
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 1));
type Method = "GET" | "PUT" | "POST" | "DELETE";
type Reply = { status: number; data: unknown; code?: string };

/** One control plane for one account, relaying between a computer (deviceRequest) and the Dev approver
 * (approverRequest) as the real one does. It checks nothing either side can check itself: each side verifies the other. */
function setup(options: { base?: string | undefined } = {}) {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "cli-dev-approver-"));
  onTestFinished(() => rmSync(home, { force: true, recursive: true }));
  const lines: string[] = [], userId = randomUUID(), workspaceId = randomUUID(), chatId = "chat-1";
  const calls: string[] = [], registrations: { name: string; capabilities: string[] }[] = [];
  let device: (DeviceBinding & { name: string }) | null = null, staleOnce = false, offline = false;
  type Pairing = { id: string; approverKey: string; approverCommitment: string; approverNonce: string | null; machineKey: string | null;
    machineNonce: string | null; name: string | null; state: "pending" | "redeemed" | "confirmed" | "cancelled"; deviceConfirmed: boolean;
    appSignature: string | null; machineId: string | null };
  const pairings = new Map<string, Pairing>();
  const approvals = new Map<string, unknown>(), statements = new Map<string, DeviceApprovalStatement>();
  const revoked: string[] = [];
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  const appView = (p: Pairing) => ({ pairingId: p.id, state: p.state, chatId, expiresAt,
    machine: p.machineKey ? { key: p.machineKey, name: p.name!, platform: "linux", shell: "posix", hardwareHash: null } : null,
    machineNonce: p.machineNonce, approverNonce: p.approverNonce, deviceConfirmed: p.deviceConfirmed, appConfirmed: p.appSignature !== null,
    machineId: p.state === "confirmed" ? p.machineId : null });
  const deviceView = (p: Pairing) => ({ pairingId: p.id, state: p.state, workspace: { id: workspaceId, name: "Payments" }, chatId,
    approverKey: p.approverKey, approverCommitment: p.approverCommitment, machineNonce: p.machineNonce, approverNonce: p.approverNonce, expiresAt,
    deviceConfirmed: p.deviceConfirmed, appSignature: p.state === "confirmed" ? p.appSignature : null, machineId: p.state === "confirmed" ? p.machineId : null });
  const settle = (p: Pairing) => { if (p.deviceConfirmed && p.appSignature) { p.state = "confirmed"; p.machineId ??= randomUUID(); } };
  const bound = (binding: DeviceBinding | undefined) => !!device && !!binding && binding.deviceId === device.deviceId
    && binding.registrationId === device.registrationId && binding.instanceId === device.instanceId;

  const approverRequest = async (method: Method, path: string, body?: unknown, binding?: DeviceBinding): Promise<Reply> => {
    calls.push(`approver ${method} ${path}`);
    const input = (body ?? {}) as Record<string, string>;
    const put = /^\/v1\/cloud-v2\/devices\/([0-9a-f-]{36})$/.exec(path);
    if (method === "PUT" && put) {
      const { name, capabilities } = body as { name: string; capabilities: string[] };
      registrations.push({ name, capabilities });
      device = { deviceId: put[1]!, registrationId: randomUUID(), instanceId: randomUUID(), name };
      return { status: 200, data: { device: { deviceId: device.deviceId, registrationId: device.registrationId, instanceId: device.instanceId, name, capabilities },
        presence: { presenceRequired: false, reachableUntil: null }, heartbeatIntervalMs: 25_000 } };
    }
    if (staleOnce) { staleOnce = false; device = { ...device!, registrationId: randomUUID() }; }
    if (!bound(binding)) return { status: 409, data: null, code: "device_registration_changed" };
    const pairingsPath = `/v1/cloud-v2/workspaces/${workspaceId}/device-pairings`;
    if (method === "POST" && path === pairingsPath) {
      const id = randomUUID();
      pairings.set(id, { id, approverKey: input.approverKey!, approverCommitment: input.approverCommitment!, approverNonce: null, machineKey: null,
        machineNonce: null, name: null, state: "pending", deviceConfirmed: false, appSignature: null, machineId: null });
      return { status: 201, data: { pairingId: id, code, expiresAt } };
    }
    const one = new RegExp(`^${pairingsPath}/([0-9a-f-]{36})(?:/(nonce|confirm))?$`).exec(path);
    const p = one ? pairings.get(one[1]!) : undefined;
    if (p && method === "GET" && !one![2]) return { status: 200, data: appView(p) };
    if (p && method === "POST" && one![2] === "nonce") {
      if (p.approverNonce !== null) return { status: 409, data: null, code: "pairing_nonce_set" };
      p.approverNonce = input.nonce!;
      return { status: 200, data: appView(p) };
    }
    if (p && method === "POST" && one![2] === "confirm") { p.appSignature = input.signature!; settle(p); return { status: 200, data: appView(p) }; }
    if (p && method === "DELETE") { p.state = "cancelled"; return { status: 204, data: null }; }
    if (method === "GET" && path === "/v1/cloud-v2/device-approvals") return { status: 200, data: { approvals: [...approvals.values()] } };
    const decide = new RegExp(`^/v1/cloud-v2/workspaces/${workspaceId}/device-approvals/([0-9a-f-]{36})$`).exec(path);
    if (method === "POST" && decide) {
      statements.set(decide[1]!, body as DeviceApprovalStatement);
      return { status: 200, data: { requestId: decide[1]!, decision: (body as DeviceApprovalStatement).decision } };
    }
    const revoke = /^\/v1\/cloud-v2\/device-approvers\/([0-9a-f]{64})$/.exec(path);
    if (method === "DELETE" && revoke) {
      if (offline) throw new TypeError("fetch failed");
      revoked.push(revoke[1]!); return { status: 204, data: null };
    }
    if (method === "DELETE" && path === `/v1/cloud-v2/devices/${device!.deviceId}`) { device = null; return { status: 204, data: null }; }
    return { status: 500, data: null };
  };

  const deviceRequest = async (method: Method, path: string, body?: unknown): Promise<Reply> => {
    calls.push(`device ${method} ${path}`);
    const input = (body ?? {}) as Record<string, string>;
    if (method === "POST" && path === "/v1/cloud-v2/device-pairings/redeem") {
      const p = [...pairings.values()].find(entry => entry.state === "pending");
      if (!p) return { status: 404, data: null, code: "not_found" };
      Object.assign(p, { state: "redeemed", machineKey: input.machineKey, name: input.name });
      return { status: 200, data: deviceView(p) };
    }
    const one = /^\/v1\/cloud-v2\/device-pairings\/([0-9a-f-]{36})(?:\/(nonce|confirm))?$/.exec(path);
    const p = one ? pairings.get(one[1]!) : undefined;
    if (p && method === "POST" && one![2] === "nonce") { p.machineNonce = input.nonce!; return { status: 200, data: deviceView(p) }; }
    if (p && method === "POST" && one![2] === "confirm") { p.deviceConfirmed = true; settle(p); return { status: 200, data: deviceView(p) }; }
    if (p && method === "GET") return { status: 200, data: deviceView(p) };
    if (p && method === "DELETE") { p.state = "cancelled"; return { status: 204, data: null }; }
    return { status: 500, data: null };
  };

  const login: MachineAccount = { accountId: userId, sessionId: "session-1", ...("base" in options ? options.base !== undefined && { base: options.base } : { base }),
    deviceRequest, approverRequest, deviceEvents: async () => { throw new Error("No stream here"); } };
  /** What each terminal answers: the computer and the approver say yes only when both show the same code. */
  const codes = { computer: undefined as string | undefined, approver: undefined as string | undefined };
  const answers: string[] = [];
  const prompt = () => async (question: string) => {
    lines.push(question);
    if (/comparison code|codes match/i.test(question)) {
      for (let i = 0; i < 500 && (!codes.computer || !codes.approver); i++) await tick();
      return codes.computer && codes.computer === codes.approver ? "yes" : "no";
    }
    return answers.shift() ?? "";
  };
  const deps = (side: "computer" | "approver") => ({ home, machineStore: store, approverStore: store, platform,
    computerName: () => side === "computer" ? "build-box" : "lead-laptop", pollMs: 1, wait: tick, prompt: prompt(), serve: { stopped: Promise.resolve(), terminal: null },
    out: (line: string) => {
      lines.push(line);
      const shown = /^Comparison code: (\S+)/.exec(line)?.[1];
      if (shown) codes[side] = shown;
    },
    account: async (value: string, step: (account: MachineAccount) => Promise<number>) => { expect(value).toBe(preview); return step(login); } });
  const approver = (...args: string[]) => runMachineCli(["machine", "approver", ...args, "--preview", preview], deps("approver"));
  const computer = (...args: string[]) => runMachineCli([...args, "--preview", preview], deps("computer"));
  const record = async () => {
    const opened = openMachineStore(home, lease, store);
    try { const state = await opened.read(); if (state.kind !== "ready") throw new Error(state.kind); return state.record; } finally { opened.release(); }
  };
  return { home, lines, calls, registrations, approver, computer, record, answers, approvals, statements, revoked, pairings, userId, workspaceId,
    chatId, stale: () => { staleOnce = true; }, offline: () => { offline = true; } };
}

async function paired(s: ReturnType<typeof setup>) {
  const [approverExit, computerExit] = await Promise.all([s.approver("pair", "--workspace", s.workspaceId, "--chat", s.chatId), (async () => {
    // The person enters the code on the computer once the approver printed it.
    for (let i = 0; i < 500 && !s.lines.some(line => line.includes(`zeros connect ${code}`)); i++) await tick();
    return s.computer("connect", code);
  })()]);
  return { approverExit, computerExit };
}

it("works only against a Zeros Dev preview, and refuses any other origin before it sends or stores anything", async () => {
  expect(devPreviewBase(base)).toBe(true);
  for (const other of ["https://api.zeros.build", "https://dev-api.zeros.build", `${base}/`, "https://dev-api.zeros.build.evil.example/p/zd-1234abcd/12345678abcd",
    "http://dev-api.zeros.build/p/zd-1234abcd/12345678abcd", undefined]) {
    expect(devPreviewBase(other)).toBe(false);
    const s = setup({ base: other });
    expect(await s.approver("list")).toBe(1);
    expect(s.lines).toEqual(["The Dev approver works only against a Zeros Dev preview."]);
    expect(s.calls).toEqual([]);
    expect(readdirSync(s.home).filter(name => name.includes("approver"))).toEqual([]);
  }
});

it("pairs a computer with the same comparison code as the app, and the computer pins the approver's key", async () => {
  const s = setup();
  expect(await paired(s)).toEqual({ approverExit: 0, computerExit: 0 });
  // Registered once, as an app install named for this computer, before any pairing call.
  expect(s.registrations).toEqual([{ name: "lead-laptop (Dev approver)", capabilities: ["local-commands-v1"] }]);
  expect(s.calls[0]).toMatch(/^approver PUT \/v1\/cloud-v2\/devices\//);
  const pairing = [...s.pairings.values()][0]!;
  expect(pairing.state).toBe("confirmed");
  // The approver revealed the nonce it committed to, and the computer pinned the key it compared.
  expect(createHash("sha256").update(devicePairingCommitmentMessage(pairing.approverKey, pairing.approverNonce!)).digest("hex")).toBe(pairing.approverCommitment);
  const record = await s.record();
  expect(record.approvers.map(entry => entry.publicKey)).toEqual([pairing.approverKey]);
  expect(s.lines).toContain(`Paired. The computer trusts this Dev approver for commands in workspace ${s.workspaceId}.`);
  // Its key and record are private files beside the CLI login.
  const files = readdirSync(join(s.home, ".zeros-cli-dev")).filter(name => name.startsWith(`${lease}.approver`));
  expect(files.filter(name => !name.endsWith(".lock")).sort()).toEqual([`${lease}.approver-key`, `${lease}.approver.json`]);
  if (!onWindows) for (const name of files.filter(name => !name.endsWith(".lock"))) expect(statSync(join(s.home, ".zeros-cli-dev", name)).mode & 0o777).toBe(0o600);
});

it("cancels the pairing unless the codes match and the person types yes, and refuses without a terminal", async () => {
  const s = setup();
  const exit = await Promise.all([s.approver("pair", "--workspace", s.workspaceId, "--chat", s.chatId), (async () => {
    for (let i = 0; i < 500 && !s.lines.some(line => line.includes("zeros connect")); i++) await tick();
    // The relay changed the approver's key before the computer read it: the two codes differ.
    [...s.pairings.values()][0]!.approverKey = (await import("node:crypto")).generateKeyPairSync("ed25519").publicKey
      .export({ format: "der", type: "spki" }).subarray(12).toString("base64url");
    return s.computer("connect", code);
  })()]);
  expect(exit).toEqual([1, 1]);
  expect([...s.pairings.values()][0]!.state).toBe("cancelled");
  expect((await s.record()).approvers).toEqual([]);
  const none = setup();
  expect(await runMachineCli(["machine", "approver", "pair", "--workspace", none.workspaceId, "--chat", "c", "--preview", preview],
    { home: none.home, approverStore: store, out: () => {}, account: async (_value, step) => step({ accountId: none.userId, sessionId: "s", base,
      deviceRequest: async () => ({ status: 500, data: null }), approverRequest: async () => ({ status: 500, data: null }) }) })).toBe(2);
});

it("signs an approval the paired computer verifies itself, over every field it shows in full", async () => {
  const s = setup();
  await paired(s);
  const record = await s.record(), requestId = randomUUID(), challenge = randomBytes(32).toString("base64url");
  // The protocol already refuses control characters in every field; a bidirectional override still gets through.
  const command = "printf 'ok' \u202erm -rf ~ \u2066".repeat(40);
  const input = { command, cwd: "src/app", timeoutMs: 180_000, description: "Run the build", reason: "Needed \u202d", extendedTimeoutReason: "Slow box" };
  const createdAt = new Date(Date.now() - 1_000).toISOString(), approvalDeadline = new Date(Date.now() + 60_000).toISOString();
  s.approvals.set(requestId, { requestId, workspace: { id: s.workspaceId, name: "Not signed", title: null }, chat: { id: s.chatId, title: "Not signed" },
    input, machine: { id: record.machineId!, name: "build-box", platform: "linux", shell: "posix" }, challenge, createdAt, approvalDeadline });
  s.lines.length = 0;
  expect(await s.approver("list")).toBe(0);
  const listed = s.lines.join("\n");
  // Every hashed field, in full and escaped; the unsigned names are not shown.
  expect(listed).toContain(`Command: ${"printf 'ok' \\u202erm -rf ~ \\u2066".repeat(40)}`);
  expect(listed).toContain("Folder: src/app");
  expect(listed).toContain("Timeout: 180000 ms");
  expect(listed).toContain("Reason: Needed \\u202d");
  expect(listed).toContain("Longer timeout because: Slow box");
  expect(listed).toContain("(linux, posix shell)");
  expect(listed).not.toContain("Not signed");
  // Approving needs the person to type yes; anything else sends nothing.
  s.answers.push("y");
  expect(await s.approver("approve", requestId)).toBe(1);
  expect(s.statements.size).toBe(0);
  s.answers.push("yes");
  expect(await s.approver("approve", requestId)).toBe(0);
  const statement = s.statements.get(requestId)!;
  const notice = { requestId, state: "pending", workspace: { id: s.workspaceId, name: "Payments", title: null }, chat: { id: s.chatId, title: "t" },
    input, mac: "build-box", defaultMac: null, isDefaultTarget: false, createdAt, approvalDeadline, runDeadline: null } as unknown as LocalCommandPendingNotice;
  const check = (over: Partial<Parameters<typeof verifiedApproval>[0]> = {}) => verifiedApproval({ statement, notice, challenge, record,
    userId: s.userId, platform: "linux", shell: "posix", now: Date.now(), ...over });
  expect(check()).toMatchObject({ ok: true, decision: "approve" });
  // The computer refuses it for another command or another challenge.
  expect(check({ notice: { ...notice, input: { ...input, command: "echo other" } } })).toEqual({ ok: false, reason: "signature" });
  expect(check({ challenge: randomBytes(32).toString("base64url") })).toEqual({ ok: false, reason: "signature" });
  // Always allow needs the exact word.
  s.answers.push("yes");
  expect(await s.approver("always", requestId)).toBe(1);
  s.answers.push("always");
  expect(await s.approver("always", requestId)).toBe(0);
  expect(check({ statement: s.statements.get(requestId) })).toMatchObject({ ok: true, decision: "approve_always" });
  expect(await s.approver("deny", requestId)).toBe(0);
  expect(s.statements.get(requestId)!.decision).toBe("deny");
});

it("registers again once when Zeros no longer knows its registration, and forgets by revoking its key first", async () => {
  const s = setup();
  await paired(s);
  const approverKey = [...s.pairings.values()][0]!.approverKey;
  s.stale();
  expect(await s.approver("list")).toBe(0);
  expect(s.registrations).toHaveLength(2);
  expect(s.registrations[1]!.name).toBe("lead-laptop (Dev approver)");
  expect(await s.approver("forget")).toBe(0);
  expect(s.revoked).toEqual([createHash("sha256").update(Buffer.from(approverKey, "base64url")).digest("hex")]);
  expect(s.calls.slice(-2)).toEqual([`approver DELETE /v1/cloud-v2/device-approvers/${s.revoked[0]}`, expect.stringMatching(/^approver DELETE \/v1\/cloud-v2\/devices\//)]);
  expect(readdirSync(join(s.home, ".zeros-cli-dev")).filter(name => name.startsWith(`${lease}.approver`) && !name.endsWith(".lock"))).toEqual([]);
  expect(await s.approver("list")).toBe(1);
  expect(s.lines.at(-1)).toBe("This preview has no Dev approver yet. Pair a computer with zeros machine approver pair first.");
  // A revoke that never got a reply says so, and still forgets locally.
  const t = setup();
  await paired(t);
  t.offline();
  expect(await t.approver("forget")).toBe(0);
  expect(t.lines.slice(-2)).toEqual(["Zeros didn't revoke the approver key (no reply). Paired computers keep it until they are paired again.",
    "Forgot this preview's Dev approver."]);
});

it("refuses another account's approver and unknown requests", async () => {
  const s = setup();
  await paired(s);
  expect(await s.approver("approve", randomUUID())).toBe(1);
  expect(s.lines.at(-1)).toBe("That request isn't waiting for approval. Run zeros machine approver list to see what is.");
  const other = await runMachineCli(["machine", "approver", "list", "--preview", preview], { home: s.home, approverStore: store, out: line => s.lines.push(line),
    account: async (_value, step) => step({ accountId: randomUUID(), sessionId: "s", base, deviceRequest: async () => ({ status: 500, data: null }),
      approverRequest: async () => ({ status: 500, data: null }) }) });
  expect(other).toBe(1);
  expect(s.lines.at(-1)).toBe(`This preview's Dev approver belongs to another Zeros account. Run zeros machine approver forget --preview ${preview} first.`);
});
