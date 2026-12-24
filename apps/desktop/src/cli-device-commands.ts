// `zeros connect --preview zd-<id>/<lease>` on a paired computer: serve the commands a linked Cloud workspace's agent
// asks to run here, in the foreground, each only after the person approves it: y at this terminal, the Zeros app, or
// this computer's Always allow. Dev previews only.
//
// This reuses the Mac app's command service, journal and runner unchanged (electron/local-commands): the journal step
// is durable before it takes effect, a request is claimed before it runs and runs at most once, and after a restart an
// approved or running request is reported interrupted (with whether it may have run) and never runs again. What is
// this computer's own: its registration and every claim are signed by its machine key over a challenge and the request,
// the clock is the control plane's (measured by the CLI login), and the environment a command gets is an allowlist.
// Besides its terminal, it accepts an approver's signed statement and its own Always allow (cli-device-approvals.ts);
// without a terminal, only those. Whichever decides first wins, at the journal's step from `prompted`.
import { chmodSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { REMOTE_AUTHORITY_REFUSALS } from "@zeros/protocol/remote-authority";
import { DEVICE_MACHINE_LIMITS, DeviceApproverRevocationsReplySchema, DeviceMachineAlwaysAllowReplySchema, DeviceMachineChallengeReplySchema, DeviceMachinesReplySchema, deviceMachineProofMessage } from "@zeros/protocol/device-commands";
import {
  LocalCommandDeviceSchema, LocalCommandNoticeSchema, LocalCommandPresenceSchema, LocalCommandResultReplySchema,
  type LocalCommandDevice, type LocalCommandMacResult,
} from "@zeros/protocol/local-commands";
import { DeviceControlError, parseEventStream } from "../electron/local-commands/control";
import { LocalCommandJournal } from "../electron/local-commands/journal";
import { runLocalCommand } from "../electron/local-commands/runner";
import { runWindowsCommand } from "../electron/local-commands/windows-runner";
import { LocalCommandService, type LocalCommandApprovalView, type LocalCommandServiceDeps } from "../electron/local-commands/service";
import { MACHINE_SYSTEMS, shownText } from "../shared/machine-text";
import { CliLoginEnded, CliRequestRefused, type VerifiedCliAccount } from "./cli-account";
import { alwaysAllowAlso, alwaysAllowCovers, alwaysAllowed, alwaysAllowFile, verifiedApproval, withoutRevoked, type AlwaysAllowFile } from "./cli-device-approvals";
import type { MachineRecord, MachineSigner } from "./cli-machine-store";
import { assertWindowsStorage } from "./engine/host/windows-profile";

export const machineRuntime = {
  darwin: { shell: "posix", label: MACHINE_SYSTEMS.darwin },
  linux: { shell: "posix", label: MACHINE_SYSTEMS.linux },
  win32: { shell: "powershell", label: MACHINE_SYSTEMS.win32 },
} as const;

type MachinePlatform = keyof typeof machineRuntime;

/** What serving needs from the CLI login (cli-account.ts). */
export type CommandAccount = Pick<VerifiedCliAccount, "accountId" | "sessionId" | "deviceRequest" | "deviceEvents" | "serverNow">;

/** Names a command may see on Linux and macOS. Everything else the `zeros` process had (ZEROS_*, NODE_OPTIONS, tokens,
 * SSH_AUTH_SOCK, the shell that launched it) stays out; the login shell then sets up the person's own environment, and
 * may set some of those again. This keeps Zeros' own state away from a command; it is not containment: the command
 * runs as this OS account, with its files and network. */
const POSIX_NAMES = new Set(["HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "TZ", "TMPDIR", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME",
  "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]);
export function cliCommandEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { TERM: "dumb" };
  for (const [name, value] of Object.entries(source))
    if (value !== undefined && (POSIX_NAMES.has(name) || /^LC_[A-Z_]+$/.test(name))) env[name] = value;
  return env;
}

/** The terminal a person approves at: raw keys in, text out. */
export interface ApprovalTerminal {
  write(text: string): void;
  /** Raw key input; returns an unsubscribe. */
  keys(listener: (chunk: string) => void): () => void;
}

/** Input that arrives this soon after a prompt appears was typed before it and is discarded. */
const SETTLE_MS = 250;
const seconds = (ms: number) => { const total = Math.max(0, Math.round(ms / 1000)); return total >= 60 ? `${Math.floor(total / 60)}m ${total % 60}s` : `${total}s`; };

/**
 * Only an eligible request offers a second question for Always allow. Keys typed while no
 * prompt is shown, or in a question's first moment, are discarded, so nothing typed earlier answers it. A prompt whose
 * deadline passes, that Zeros withdrew, or that an approver decided says so and moves on.
 */
export class TerminalApprovals {
  private readonly queue: LocalCommandApprovalView[] = [];
  private current?: { view: LocalCommandApprovalView; shownAt: number; typed: string; stage: "answer" | "always" };
  private readonly answered = new Set<string>();
  private readonly stop: () => void;

  constructor(private readonly deps: { terminal: ApprovalTerminal; decide(requestId: string, decision: "yes" | "deny"): void;
    now(): number; clock?: () => number; who: string; machine: string;
    /** Keeps Always allow for this workspace; false when this computer can't. */
    always(workspaceId: string): boolean; interrupt(): void }) {
    this.stop = deps.terminal.keys(chunk => this.key(chunk));
  }
  close(): void { this.stop(); }

  /** An approver decided `requestId` (or Always allow did): say so, and never ask about it here. False when this terminal
   * already answered it, so the approver's decision does not apply. */
  settled(requestId: string, text: string): boolean {
    if (this.answered.has(requestId)) return false;
    this.answered.add(requestId);
    const index = this.queue.findIndex(view => view.requestId === requestId);
    if (index >= 0) this.queue.splice(index, 1);
    const shown = this.current?.view.requestId === requestId;
    if (shown) this.current = undefined;
    this.deps.terminal.write(`${shown ? "\r\n" : ""}${text}\r\n`);
    if (shown) this.next();
    return true;
  }

  /** The service's pending approvals (publish). */
  update(approvals: LocalCommandApprovalView[]): void {
    const pending = new Set(approvals.map(view => view.requestId));
    if (this.current && !pending.has(this.current.view.requestId)) {
      const { view } = this.current;
      this.current = undefined;
      if (!this.answered.delete(view.requestId)) this.deps.terminal.write(this.deps.now() >= Date.parse(view.approvalDeadline)
        ? "\r\nThis request expired before you answered. It was not run.\r\n"
        : "\r\nThis request ended in Zeros before you answered. It was not run.\r\n");
    }
    for (let index = this.queue.length - 1; index >= 0; index--) if (!pending.has(this.queue[index]!.requestId)) this.queue.splice(index, 1);
    for (const view of approvals)
      if (view.requestId !== this.current?.view.requestId && !this.queue.some(queued => queued.requestId === view.requestId)) this.queue.push(view);
    this.next();
  }

  private next(): void {
    if (this.current) return;
    const view = this.queue.shift();
    if (!view) return;
    const write = (line: string) => this.deps.terminal.write(`${line}\r\n`);
    write("");
    write(`Command request from the Cloud workspace "${shownText(view.workspaceName)}"${view.workspaceTitle ? ` (${shownText(view.workspaceTitle)})` : ""}, chat "${shownText(view.chatTitle)}":`);
    write(`  ${shownText(view.command)}`);
    write(`  in ${view.cwd === undefined ? "~" : shownText(view.cwd)}, for up to ${seconds(view.timeoutMs)}${view.extendedTimeoutReason ? ` (${shownText(view.extendedTimeoutReason)})` : ""}`);
    if (view.description) write(`  what: ${shownText(view.description)}`);
    if (view.reason) write(`  why here: ${shownText(view.reason)}`);
    write(`It runs on ${shownText(this.deps.machine)} as ${shownText(this.deps.who)}, with this account's files and network.`);
    this.deps.terminal.write(`Run it? Type y or yes and press Enter. Type a for Always allow. Anything else declines. Expires in ${seconds(Date.parse(view.approvalDeadline) - this.deps.now())}: `);
    this.current = { view, shownAt: (this.deps.clock ?? Date.now)(), typed: "", stage: "answer" };
  }

  private key(chunk: string): void {
    // Ctrl-C stops serving at any time, even with no prompt shown.
    if (chunk.includes("\u0003")) { this.deps.interrupt(); return; }
    const current = this.current;
    if (!current || (this.deps.clock ?? Date.now)() - current.shownAt < SETTLE_MS) return;
    // Escape sequences (arrows, pastes with controls) are not answers.
    if (chunk.includes("\u001b")) return;
    for (const character of chunk) {
      if (character === "\r" || character === "\n") { this.answer(current); return; }
      if (character === "\u007f" || character === "\b") {
        if (current.typed) { current.typed = current.typed.slice(0, -1); this.deps.terminal.write("\b \b"); }
        continue;
      }
      if (character < " " || current.typed.length >= 16) continue;
      current.typed += character;
      this.deps.terminal.write(character);
    }
  }

  private answer(current: NonNullable<TerminalApprovals["current"]>): void {
    const typed = current.typed.trim();
    const eligible = this.deps.now() < Date.parse(current.view.approvalDeadline);
    if (current.stage === "answer" && typed.toLowerCase() === "a" && eligible) {
      // A second question, read afresh: typeahead never turns this on.
      const write = (line: string) => this.deps.terminal.write(`${line}\r\n`);
      write("");
      write("Always allow runs every command that this Cloud workspace asks for on this computer, without asking, until you turn it off");
      write(`(zeros machine always-allow off). Each command runs as ${shownText(this.deps.who)} and can read what this account can, including this`);
      write("computer's stored Zeros login. Use a dedicated OS account on a computer that allows always.");
      this.deps.terminal.write("Type always, then Enter, to turn it on and run this command; anything else runs nothing: ");
      this.current = { ...current, typed: "", stage: "always", shownAt: (this.deps.clock ?? Date.now)() };
      return;
    }
    const decision = current.stage === "always" ? (typed === "always" && eligible ? "always" : "deny") : ["y", "yes"].includes(typed.toLowerCase()) ? "yes" : "deny";
    this.current = undefined;
    this.answered.add(current.view.requestId);
    this.deps.terminal.write(decision === "always" ? this.deps.always(current.view.workspaceId) ? "\r\nAlways allow is on for this workspace. Running it.\r\n"
        : `\r\nRunning it. ${NOT_KEPT}\r\n`
      : decision === "yes" ? "\r\nRunning it.\r\n"
      : current.stage === "always" ? "\r\nAlways allow stays off. It was not run.\r\n" : "\r\nDeclined. It was not run.\r\n");
    this.deps.decide(current.view.requestId, decision === "deny" ? "deny" : "yes");
    this.next();
  }
}

const MachineRegistrationReplySchema = z.object({ machineId: z.uuid(), device: LocalCommandDeviceSchema, presence: LocalCommandPresenceSchema,
  heartbeatIntervalMs: z.union([z.literal(25_000), z.literal(300_000), z.literal(1_800_000)]) }).strict();

/**
 * The command service's control-plane calls for a paired machine, on the CLI login. Registration goes through the
 * machine route over a fresh challenge; every claim carries the machine key's signature. Refusals become the
 * DeviceControlError the service already understands.
 */
export function machineControl(login: CommandAccount, identity: { record: MachineRecord; signer: MachineSigner }, platform: MachinePlatform):
  LocalCommandServiceDeps["control"] {
  const machineId = identity.record.machineId!;
  const refused = (reply: { status: number; code?: string }) => new DeviceControlError(reply.status, reply.code ?? "unavailable");
  const send = async <T>(method: "GET" | "POST" | "DELETE", device: LocalCommandDevice, suffix: string, body: unknown, schema?: z.ZodType<T>) => {
    const reply = await login.deviceRequest(method, `/v1/cloud-v2/devices/${device.deviceId}${suffix}`, body, device);
    if (reply.status !== 200 && reply.status !== 204) throw refused(reply);
    if (!schema) return undefined as T;
    const parsed = schema.safeParse(reply.data);
    if (!parsed.success) throw new DeviceControlError(reply.status, "invalid_response");
    return parsed.data;
  };
  const request = (requestId: string, action?: string) => `/requests/${requestId}${action ? `/${action}` : ""}`;
  // One challenge per registration request: a retry of the same request (a lost reply) signs the same challenge.
  let challenged: { requestId: string; challenge: string } | undefined;
  return {
    async register(_deviceId, input) {
      if (challenged?.requestId !== input.requestId) {
        const reply = await login.deviceRequest("POST", `/v1/cloud-v2/machines/${machineId}/challenge`, {});
        const parsed = reply.status === 200 ? DeviceMachineChallengeReplySchema.safeParse(reply.data) : undefined;
        if (!parsed?.success) throw reply.status === 200 ? new DeviceControlError(200, "invalid_response") : refused(reply);
        challenged = { requestId: input.requestId, challenge: parsed.data.challenge };
      }
      const { shell } = machineRuntime[platform], name = input.name;
      const signature = identity.signer.sign(deviceMachineProofMessage({ action: "register", userId: login.accountId, machineId,
        sessionId: login.sessionId, requestId: input.requestId, name, platform, shell, challenge: challenged.challenge }));
      const reply = await login.deviceRequest("PUT", `/v1/cloud-v2/machines/${machineId}/registration`,
        { requestId: input.requestId, name, platform, shell, signature });
      if (reply.status !== 200) {
        // The challenge was replaced or expired: the service starts a new registration request, with a new challenge.
        if (reply.code === "machine_challenge_required") { challenged = undefined; throw new DeviceControlError(409, "device_registration_conflict"); }
        throw refused(reply);
      }
      const parsed = MachineRegistrationReplySchema.safeParse(reply.data);
      if (!parsed.success || parsed.data.machineId !== machineId) throw new DeviceControlError(200, "invalid_response");
      return { device: parsed.data.device, presence: parsed.data.presence, heartbeatIntervalMs: parsed.data.heartbeatIntervalMs };
    },
    unregister: device => send<void>("DELETE", device, "", undefined),
    heartbeat: device => send("POST", device, "/heartbeat", {}, LocalCommandPresenceSchema),
    get: (device, requestId) => send("GET", device, request(requestId), undefined, LocalCommandNoticeSchema),
    // The challenge the journal holds for the request, which an approver's statement must name.
    received: (device, requestId, challenge) => send("POST", device, request(requestId, "received"), challenge === undefined ? {} : { challenge },
      LocalCommandNoticeSchema),
    claim: (device, requestId, decision, approvedVia) => send("POST", device, request(requestId, "claim"), { decision,
      signature: identity.signer.sign(deviceMachineProofMessage({ action: "claim", userId: login.accountId, machineId, sessionId: login.sessionId,
        deviceId: device.deviceId, registrationId: device.registrationId, instanceId: device.instanceId, requestId, decision })),
      ...(approvedVia === undefined ? {} : { approvedVia }) }, LocalCommandNoticeSchema),
    result: (device, requestId, result: LocalCommandMacResult) => send("POST", device, request(requestId, "result"), { result }, LocalCommandResultReplySchema),
    ack: (device, requestId) => send<void>("POST", device, request(requestId, "ack"), {}),
  };
}

/** Windows journal entries inherit the vault's private ACL. Check existing entries before the journal reads them. */
export function commandJournalRoot(vault: string, lease: string, platform: NodeJS.Platform = process.platform): string {
  const root = join(vault, `${lease}.commands`);
  const invalid = () => new Error("This computer's command journal folder is not private.");
  const directory = (path: string) => {
    if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid();
    if (platform === "win32") assertWindowsStorage(vault, [path]);
    else {
      if (stat.uid !== process.getuid!()) throw invalid();
      chmodSync(path, 0o700);
    }
  };
  directory(root);
  if (platform === "win32") {
    const folder = join(root, "local-commands");
    directory(folder);
    const files = readdirSync(folder).map(name => join(folder, name));
    for (const file of files) {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1) throw invalid();
    }
    if (files.length) assertWindowsStorage(vault, files);
  }
  return root;
}

export type ServeDeps = {
  out: (line: string) => void;
  /** The terminal a person approves at; absent without one, when only approvers and Always allow decide. */
  terminal?: ApprovalTerminal;
  platform: MachinePlatform;
  /** The vault folder (cli-vault.ts vaultRoot) and this preview's lease name. */
  vault: string;
  lease: string;
  name?: string;
  /** Resolves when the person stops serving (Ctrl-C, SIGTERM). */
  stopped: Promise<void>;
  interrupt(): void;
  /** Keeps the machine record after a revoked approver's pin was removed (the machine store's save). */
  saveRecord?: (record: MachineRecord) => void;
  run?: LocalCommandServiceDeps["run"];
  journal?: LocalCommandServiceDeps["journal"];
  alwaysAllow?: AlwaysAllowFile;
  sleep?: (ms: number) => Promise<void>;
  /** The terminal's clock (typeahead) and this computer's own clock (an approval's time); tests pass fakes. */
  clock?: () => number;
  localNow?: () => number;
};

const NOT_KEPT = "This computer couldn't keep Always allow, so it asks again next time.";
export const alwaysAllowText = (workspaces: number) => `Always allow is on for ${workspaces} workspace${workspaces === 1 ? "" : "s"}: ${workspaces === 1 ? "its" : "their"} commands run without asking.`;
const fingerprintOf = (keyId: string) => keyId.slice(0, 16).replace(/(.{4})(?!$)/g, "$1 ");

export const REMOVED_IN_ZEROS = "This computer's pairing was removed in Zeros. Pair it again from a Cloud chat with a new code.";
/** True only when Zeros listed all of this account's machines and `machineId` is not among them. */
export async function removedInZeros(login: Pick<CommandAccount, "deviceRequest">, machineId: string): Promise<boolean> {
  const listed = await login.deviceRequest("GET", "/v1/cloud-v2/machines");
  const machines = listed.status === 200 ? DeviceMachinesReplySchema.safeParse(listed.data) : undefined;
  return machines?.success === true && machines.data.machines.length < DEVICE_MACHINE_LIMITS.listed
    && !machines.data.machines.some(machine => machine.machineId === machineId);
}

/** Serves this paired machine's commands until `stopped`. The caller holds the machine store's lock throughout. */
export async function serveMachineCommands(login: CommandAccount, identity: { record: MachineRecord; signer: MachineSigner }, deps: ServeDeps): Promise<number> {
  const { out } = deps;
  /** Set once Zeros said that nobody is signed in here any more: serving stops by itself. */
  let ended: CliLoginEnded | undefined, over!: () => void;
  const signedOut = new Promise<void>(resolve => { over = resolve; });
  const ending = <T>(call: Promise<T>): Promise<T> => call.catch((error: unknown) => {
    if (!(error instanceof CliLoginEnded)) throw error;
    ended = error;
    throw new DeviceControlError(401, "session_revoked");
  });
  const account: CommandAccount = { accountId: login.accountId, get sessionId() { return login.sessionId; }, serverNow: () => login.serverNow?.() ?? Date.now(),
    deviceRequest: (...args) => ending(login.deviceRequest(...args)), deviceEvents: (...args) => ending(login.deviceEvents(...args)) };
  const { shell, label } = machineRuntime[deps.platform];
  const machine = deps.name ?? (hostname().trim().slice(0, DEVICE_MACHINE_LIMITS.nameChars) || label);
  const machineId = identity.record.machineId!;
  const now = () => login.serverNow?.() ?? Date.now(), localNow = deps.localNow ?? Date.now;
  const always = deps.alwaysAllow ?? alwaysAllowFile(deps.vault, deps.lease, { platform: deps.platform });
  /** Remembers a person's always for one workspace. A computer that can't keep it goes on asking. */
  const allow = (workspaceId: string, via: "terminal" | "app", approverKeyId: string | null): boolean => {
    try {
      always.enable(alwaysAllowAlso(always.read(machineId), identity.record, workspaceId, { enabledAt: new Date(localNow()).toISOString(), via, approverKeyId }));
      return alwaysAllowed(always.read(machineId), identity.record).some(entry => entry.workspaceId === workspaceId);
    } catch { return false; } finally { void tellAlways(); }
  };
  const say = (text: string) => deps.terminal ? deps.terminal.write(`${text}\r\n`) : out(text);
  const approvals = deps.terminal ? new TerminalApprovals({ terminal: deps.terminal, now, ...(deps.clock ? { clock: deps.clock } : {}), who: userInfo().username,
    machine: `${machine} running ${label}`, always: workspaceId => allow(workspaceId, "terminal", null), interrupt: deps.interrupt,
    decide: (requestId, decision) => { void service.decide(requestId, decision, "terminal"); } }) : undefined;

  /** Removes the pins of approver keys the person revoked. A reply can only remove pins; anything unusable changes nothing. */
  const revocations = async () => {
    const reply = await login.deviceRequest("GET", `/v1/cloud-v2/machines/${machineId}/approver-revocations`).catch(() => null);
    const parsed = reply?.status === 200 ? DeviceApproverRevocationsReplySchema.safeParse(reply.data) : undefined;
    const next = parsed?.success ? withoutRevoked(identity.record, parsed.data.revoked) : null;
    if (!next) return;
    const keys = (record: MachineRecord) => new Set(record.approvers.map(pin => pin.keyId)).size;
    const removed = keys(identity.record) - keys(next);
    const state = always.read(machineId), before = alwaysAllowed(state, identity.record);
    identity.record = next;
    deps.saveRecord?.(next);
    say(`Removed ${removed === 1 ? "a revoked Zeros app key" : `${removed} revoked Zeros app keys`} from the keys that approve commands here.`);
    if (!state || !before.length) return;
    const left = alwaysAllowed({ ...state, workspaces: before }, next);
    if (left.length === before.length) return;
    try { if (left.length) always.enable({ ...state, workspaces: left }); else always.disable(); } catch { always.disable(); }
    say(left.length ? "Some workspaces ask again: the Zeros app key that allowed them was revoked." : "Always allow is off: the Zeros app key that turned it on was revoked.");
  };

  let told: string | undefined, untellable = false, telling = Promise.resolve();
  /** Says to Zeros whether Always allow is on here, and ends it once the person asked for that in the Zeros app. */
  const tellAlways = () => telling = telling.then(sayAlways);
  const sayAlways = async (): Promise<void> => {
    if (untellable) return;
    const stamp = always.stamp(), on = alwaysAllowed(always.read(machineId), identity.record).length > 0;
    const reply = await login.deviceRequest("PUT", `/v1/cloud-v2/machines/${machineId}/always-allow`, { on }).catch(() => null);
    // An older Zeros doesn't know the route, or opens it to no pass.
    if (reply?.status === 404 || reply?.status === 403) untellable = true;
    const parsed = reply?.status === 200 ? DeviceMachineAlwaysAllowReplySchema.safeParse(reply.data) : undefined;
    if (!parsed?.success) return;
    told = stamp;
    if (!parsed.data.askEachTime || !always.disable()) return;
    say("Always allow was ended in the Zeros app. Each command asks again.");
    return sayAlways();
  };
  const watchAlways = async (over: AbortSignal) => {
    const pause = deps.sleep ?? (ms => new Promise<void>(resolve => { setTimeout(resolve, ms).unref(); }));
    while (!over.aborted && !untellable) { await pause(5_000); if (!over.aborted && always.stamp() !== told) await tellAlways(); }
  };

  /** A decision without this terminal: an approver's statement, verified here, or this computer's Always allow. */
  const decides: NonNullable<LocalCommandServiceDeps["decides"]> = async (held, approval, challenge) => {
    if (approval) {
      if (approval.decision !== "deny") await revocations();
      if (now() >= Date.parse(held.approvalDeadline)) return null;
      const verdict = verifiedApproval({ statement: approval, notice: held, challenge, record: identity.record, userId: login.accountId,
        platform: deps.platform, shell, now: localNow() });
      if (!verdict.ok) { say(`An approval from Zeros for a command here didn't verify on this computer (${verdict.reason}), so it was ignored.`); return null; }
      const settled = (text: string) => approvals ? approvals.settled(held.requestId, text) : (out(text), true);
      if (verdict.decision === "deny") return settled("Denied in the Zeros app. It was not run.") ? { decision: "deny", via: "app" } : null;
      if (!settled(`Approved in the Zeros app. Running: ${shownText(held.input.command)}`)) return null;
      if (verdict.decision === "approve_always") say(allow(held.workspace.id, "app", verdict.approverKeyId)
        ? `Always allow is on for "${shownText(held.workspace.name)}", turned on from the Zeros app (key ${fingerprintOf(verdict.approverKeyId)}).` : NOT_KEPT);
      return { decision: "approve", via: "app" };
    }
    // What the person ended elsewhere goes first: a revoked approver's pin with what it allowed, and Always allow itself.
    if (!always.read(machineId)) return null;
    await Promise.all([revocations(), tellAlways()]);
    if (now() >= Date.parse(held.approvalDeadline) || !alwaysAllowCovers(always.read(machineId), identity.record, held)) return null;
    const text = `Always allow: running a command from "${shownText(held.workspace.name)}": ${shownText(held.input.command)}`;
    if (approvals && !approvals.settled(held.requestId, text)) return null;
    if (!approvals) out(text);
    return { decision: "approve", via: "always" };
  };

  let ready = false, paused = false, failing: string | undefined;
  const control = machineControl(account, identity, deps.platform);
  const service: LocalCommandService = new LocalCommandService({
    control: { ...control, register: (...args) => control.register(...args).catch(async (error: unknown) => {
      // Not found is also a Zeros that has this turned off for now, so only its list says that this computer was removed.
      if (!(error instanceof DeviceControlError) || error.status !== 404 || !await removedInZeros(account, machineId).catch(() => false)) throw error;
      ended = new CliLoginEnded(REMOVED_IN_ZEROS);
      throw new DeviceControlError(401, "session_revoked");
    }) },
    events: async function* (device, signal) {
      let stream: ReadableStream<Uint8Array>;
      try { stream = await account.deviceEvents(device, signal); } catch (error) {
        throw error instanceof CliRequestRefused ? new DeviceControlError(error.status, error.code ?? "unavailable") : error;
      }
      for await (const event of parseEventStream(stream)) if (event.event === "ask-each-time") void tellAlways(); else yield event;
    },
    journal: deps.journal ?? (accountId => LocalCommandJournal.open(commandJournalRoot(deps.vault, deps.lease, deps.platform), accountId)),
    run: deps.run ?? ((input, signal) => shell === "powershell"
      ? runWindowsCommand(input, { signal })
      : runLocalCommand(input, { signal, env: cliCommandEnvironment() })),
    identity: { deviceId: () => identity.record.machineId!, name: async () => machine },
    // This computer's Always allow is its own file, read for each request (decides); the Mac's setting never applies.
    settings: { alwaysAllow: () => false, setAlwaysAllow: () => {} },
    session: async () => ended ? null : { accountId: login.accountId, sessionId: login.sessionId },
    publish: views => approvals?.update(views),
    notify: () => {},
    now, reportsMayHaveRun: true, challenges: true, decides, runsItself: held => alwaysAllowCovers(always.read(machineId), identity.record, held),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    // Closed codes only; the few a person needs are said in words.
    log: line => {
      if (line.startsWith("registered") && !ready) {
        ready = true; failing = undefined;
        out(`Serving commands on "${shownText(machine)}" for its linked Cloud workspaces. Press Ctrl-C to stop.`);
        out(`Commands run on ${label}.`);
        const pins = identity.record.approvers.length, allowed = alwaysAllowed(always.read(machineId), identity.record).length;
        if (deps.terminal) out(`Approve each command here${pins ? ", or in the Zeros app" : ""}.${allowed ? ` ${alwaysAllowText(allowed)}` : ""}`);
        else if (pins || allowed) out(`No terminal here, so this computer takes approvals ${[pins ? "from the Zeros app" : "", allowed ? "by Always allow, which is on" : ""].filter(Boolean).join(" and ")}.`);
        else out("No terminal here, no Zeros app approves commands for this computer, and Always allow is off: requests will expire unanswered. Run zeros connect in a terminal to approve them here.");
      }
      if (line.startsWith("ready ")) paused = false;
      const failed = /^register failed code=(\S+)/.exec(line)?.[1];
      if (failed === "remote-access-paused" || line.startsWith("channel closed reason=remote-access-paused")) {
        if (!paused) out(REMOTE_AUTHORITY_REFUSALS["remote-access-paused"]);
        paused = true;
        return;
      }
      if (failed && !ended && failed !== failing) { failing = failed; out(`Zeros didn't accept this computer's registration (${failed}). Retrying.`); }
      const ran = /^request ran id=\S+ outcome=(\S+)(?: exit=(-?\d+))?/.exec(line);
      if (ran) say(`Finished: ${ran[1]}${ran[2] !== undefined ? `, exit code ${ran[2]}` : ""}.`);
      if (line === "channel stopped reason=signed_out") { out(ended?.message || "This CLI login ended. Run zeros login, then zeros connect again."); over(); }
    },
  });
  await revocations();
  const serving = new AbortController();
  try {
    void tellAlways().then(() => watchAlways(serving.signal));
    await service.start();
    await Promise.race([deps.stopped, signedOut]);
  } finally {
    serving.abort();
    await service.stop();
    approvals?.close();
  }
  out("Stopped serving commands.");
  return ended ? 1 : 0;
}
