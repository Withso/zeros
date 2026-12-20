// `zeros connect --preview zd-<id>/<lease>` on a paired computer: serve the commands a linked Cloud workspace's agent
// asks to run here, in the foreground, each only after the person at this terminal types y. Dev previews only.
//
// This reuses the Mac app's command service, journal and runner unchanged (electron/local-commands): the journal step
// is durable before it takes effect, a request is claimed before it runs and runs at most once, and after a restart an
// approved or running request is reported interrupted (with whether it may have run) and never runs again. What is
// this computer's own: its registration and every claim are signed by its machine key over a challenge and the request,
// the clock is the control plane's (measured by the CLI login), and the environment a command gets is an allowlist.
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { DEVICE_MACHINE_LIMITS, DeviceMachineChallengeReplySchema, deviceMachineProofMessage } from "@zeros/protocol/device-commands";
import {
  LocalCommandDeviceSchema, LocalCommandNoticeSchema, LocalCommandPresenceSchema, LocalCommandResultReplySchema,
  type LocalCommandDevice, type LocalCommandMacResult,
} from "@zeros/protocol/local-commands";
import { DeviceControlError, parseEventStream } from "../electron/local-commands/control";
import { LocalCommandJournal } from "../electron/local-commands/journal";
import { runLocalCommand } from "../electron/local-commands/runner";
import { LocalCommandService, type LocalCommandApprovalView, type LocalCommandServiceDeps } from "../electron/local-commands/service";
import { CliRequestRefused, type VerifiedCliAccount } from "./cli-account";
import type { MachineRecord, MachineSigner } from "./cli-machine-store";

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

/** Bidirectional controls, which could reorder the line a text is shown in. */
const BIDI = new Set([0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]);
/** Server-supplied text exactly as it is, with C0 and C1 controls (so every ANSI and OSC sequence), DEL, line and
 * paragraph separators and bidirectional controls made visible as \uXXXX, so nothing can repaint or reorder what this
 * terminal shows. */
export function shownText(text: string): string {
  return [...text].map(character => {
    const code = character.charCodeAt(0);
    return code < 32 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || BIDI.has(code)
      ? `\\u${code.toString(16).padStart(4, "0")}` : character;
  }).join("");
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
 * One prompt at a time, in arrival order. Only `y` or `yes` then Enter runs a command; any other answer declines.
 * Keys typed while no prompt is shown, or in its first moment, are discarded, so nothing typed earlier answers it. A
 * prompt whose deadline passes, or that Zeros withdrew, says so and moves on.
 */
export class TerminalApprovals {
  private readonly queue: LocalCommandApprovalView[] = [];
  private current?: { view: LocalCommandApprovalView; shownAt: number; typed: string };
  private readonly answered = new Set<string>();
  private readonly stop: () => void;

  constructor(private readonly deps: { terminal: ApprovalTerminal; decide(requestId: string, decision: "yes" | "deny"): void;
    now(): number; clock?: () => number; who: string; machine: string; interrupt(): void }) {
    this.stop = deps.terminal.keys(chunk => this.key(chunk));
  }
  close(): void { this.stop(); }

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
    this.deps.terminal.write(`Run it? Type y or yes, then Enter; anything else declines. Expires in ${seconds(Date.parse(view.approvalDeadline) - this.deps.now())}: `);
    this.current = { view, shownAt: (this.deps.clock ?? Date.now)(), typed: "" };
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
    const yes = ["y", "yes"].includes(current.typed.trim().toLowerCase());
    this.current = undefined;
    this.answered.add(current.view.requestId);
    this.deps.terminal.write(yes ? "\r\nRunning it.\r\n" : "\r\nDeclined. It was not run.\r\n");
    this.deps.decide(current.view.requestId, yes ? "yes" : "deny");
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
export function machineControl(login: CommandAccount, identity: { record: MachineRecord; signer: MachineSigner }, platform: "darwin" | "linux"):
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
      const shell = "posix", name = input.name;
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
    received: (device, requestId) => send("POST", device, request(requestId, "received"), {}, LocalCommandNoticeSchema),
    claim: (device, requestId, decision) => send("POST", device, request(requestId, "claim"), { decision,
      signature: identity.signer.sign(deviceMachineProofMessage({ action: "claim", userId: login.accountId, machineId, sessionId: login.sessionId,
        deviceId: device.deviceId, registrationId: device.registrationId, instanceId: device.instanceId, requestId, decision })) }, LocalCommandNoticeSchema),
    result: (device, requestId, result: LocalCommandMacResult) => send("POST", device, request(requestId, "result"), { result }, LocalCommandResultReplySchema),
    ack: (device, requestId) => send<void>("POST", device, request(requestId, "ack"), {}),
  };
}

/** The journal's private folder beside this login's vault files: `<vault>/<lease>.commands`, 0700, never a link. */
export function commandJournalRoot(vault: string, lease: string): string {
  const root = join(vault, `${lease}.commands`);
  if (!lstatSync(root, { throwIfNoEntry: false })) mkdirSync(root, { mode: 0o700 });
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid!()) throw new Error("This computer's command journal folder is not private.");
  chmodSync(root, 0o700);
  return root;
}

export type ServeDeps = {
  out: (line: string) => void;
  terminal: ApprovalTerminal;
  platform: "darwin" | "linux";
  /** The vault folder (cli-vault.ts vaultRoot) and this preview's lease name. */
  vault: string;
  lease: string;
  name?: string;
  /** Resolves when the person stops serving (Ctrl-C, SIGTERM). */
  stopped: Promise<void>;
  interrupt(): void;
  run?: LocalCommandServiceDeps["run"];
  journal?: LocalCommandServiceDeps["journal"];
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
};

/** Serves this paired machine's commands until `stopped`. The caller holds the machine store's lock throughout. */
export async function serveMachineCommands(login: CommandAccount, identity: { record: MachineRecord; signer: MachineSigner }, deps: ServeDeps): Promise<number> {
  const { out } = deps;
  const machine = deps.name ?? (hostname().trim().slice(0, DEVICE_MACHINE_LIMITS.nameChars) || "Linux computer");
  const now = () => login.serverNow?.() ?? Date.now();
  const approvals = new TerminalApprovals({ terminal: deps.terminal, now, ...(deps.clock ? { clock: deps.clock } : {}), who: userInfo().username,
    machine, interrupt: deps.interrupt, decide: (requestId, decision) => { void service.decide(requestId, decision); } });
  let ready = false, failing: string | undefined;
  const service: LocalCommandService = new LocalCommandService({
    control: machineControl(login, identity, deps.platform),
    events: async function* (device, signal) {
      let stream: ReadableStream<Uint8Array>;
      try { stream = await login.deviceEvents(device, signal); } catch (error) {
        throw error instanceof CliRequestRefused ? new DeviceControlError(error.status, error.code ?? "unavailable") : error;
      }
      yield* parseEventStream(stream);
    },
    journal: deps.journal ?? (accountId => LocalCommandJournal.open(commandJournalRoot(deps.vault, deps.lease), accountId)),
    run: deps.run ?? ((input, signal) => runLocalCommand(input, { signal, env: cliCommandEnvironment() })),
    identity: { deviceId: () => identity.record.machineId!, name: async () => machine },
    // Always allow is per device and signed by the Zeros app; until then every request is asked here.
    settings: { alwaysAllow: () => false, setAlwaysAllow: () => {} },
    session: async () => ({ accountId: login.accountId, sessionId: login.sessionId }),
    publish: views => approvals.update(views),
    notify: () => {},
    now, reportsMayHaveRun: true,
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    // Closed codes only; the few a person needs are said in words.
    log: line => {
      if (line.startsWith("registered") && !ready) { ready = true; failing = undefined; out(`Serving commands on "${shownText(machine)}" for its linked Cloud workspaces. Press Ctrl-C to stop.`); }
      const failed = /^register failed code=(\S+)/.exec(line)?.[1];
      if (failed && failed !== failing) { failing = failed; out(`Zeros didn't accept this computer's registration (${failed}). Retrying.`); }
      const ran = /^request ran id=\S+ outcome=(\S+)(?: exit=(-?\d+))?/.exec(line);
      if (ran) deps.terminal.write(`Finished: ${ran[1]}${ran[2] !== undefined ? `, exit code ${ran[2]}` : ""}.\r\n`);
      if (line === "channel stopped reason=signed_out") out("This CLI login ended. Run zeros login, then zeros connect again.");
    },
  });
  try {
    await service.start();
    await deps.stopped;
  } finally {
    await service.stop();
    approvals.close();
  }
  out("Stopped serving commands.");
  return 0;
}
