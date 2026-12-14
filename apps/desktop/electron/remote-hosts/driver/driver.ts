// DEV ONLY: the controller test driver, `zeros remote`. It drives the same
// RemoteHostController the app uses, from a terminal, so gate 2 can be tested
// on two Macs with no UI. Not part of any shipped build: driver/entry.ts is a
// source-only entry run through tsx, and nothing the app or the `zeros`
// launcher bundles imports this folder (driver-packaging.test.ts).
//
// Every command needs ZEROS_REMOTE_DRIVER=1 and a driver profile made by
// `init`. Anything that reaches a host over the network (scan, pair, recover,
// connect and each reconnect) also needs ZEROS_REMOTE_LIVE_ADMISSION=1, read
// right before it acts. A profile sealed with the Linux CI file key reaches
// only a loopback host.
//
// Output is JSON lines on stdout. `pair` reads the owner's "yes" from stdin;
// `connect` stays connected and reads one JSON command per line, so a send's
// parameters stay in memory for Check status and Retry exactly as in the app.
// Nothing a host sends is written to the profile.

import { deviceKeyFingerprint } from "../../../src/engine/host/device-key-fingerprint";
import { controllerProfile, sealedPairingKeys, type DeviceKeySealing } from "../controller-identity";
import {
  RemoteAnswerResponseSchema, RemoteAnswerSchema, RemoteHostController,
  type RemoteHostPrompt, type RemoteHostSession,
} from "../controller";
import { PairedHostStore, type PairedHost } from "../paired-hosts";
import { openSshCarrier, sshHostKeyValid, SSH_PIN_ALGORITHMS, type SshHostPin, type SshPinAlgorithm } from "../ssh-carrier";
import { readSshIdentity, sshKeyFingerprint, SSH_HOST_PATTERN, systemSshHostScanner, type SshHostScanner } from "../ssh-enrollment";
import { UncertainSendStore } from "../uncertain-sends";
import { DriverProfileError, initDriverProfile, lockDriverProfile, readDriverProfile, removeDriverProfile, type DriverMarker, type DriverProfileChecks, type DriverSealer } from "./profile";
import {
  createFileKey, createKeychainKey, deleteKeychainKey, fileSealing, keychainSealing, systemSecurity, type SecurityRunner,
} from "./sealing";

export const DRIVER_EXIT = Object.freeze({ ok: 0, failed: 1, usage: 2, refused: 3 });

export interface DriverIo {
  /** One JSON object per line on stdout. */
  out(value: Record<string, unknown>): void;
  /** Human-readable errors on stderr. */
  err(line: string): void;
  /** The owner's input, one line at a time; null at its end. */
  line(): Promise<string | null>;
}

export interface DriverDeps {
  io: DriverIo;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  checks?: DriverProfileChecks;
  security?: SecurityRunner;
  /** The OpenSSH client and agent the carrier uses; the system's by default. */
  ssh?: { sshPath?: string; agentSocket?: string | null };
  scan?: SshHostScanner;
  timeoutMs?: number;
  /** Ends a pairing or a connection early (SIGINT in the entry). */
  signal?: AbortSignal;
}

const USAGE = `Usage (development only; ZEROS_REMOTE_DRIVER=1):
  zeros remote init --profile <dir> [--sealer keychain|file]
  zeros remote cleanup --profile <dir>
  zeros remote scan --profile <dir> --host <name> [--port <n>]
  zeros remote pair --profile <dir> --user <user> --host <name> [--port <n>] --identity <key.pub> --host-key "<algorithm> <key>" [--name <controller name>]
  zeros remote hosts --profile <dir>
  zeros remote pairings --profile <dir>
  zeros remote recover <alias> <controller-id> --profile <dir>
  zeros remote abandon <alias> --profile <dir>
  zeros remote forget <host-id> --profile <dir>
  zeros remote uncertain --profile <dir>
  zeros remote dismiss <operation-id> --profile <dir>
  zeros remote connect <host-id> --profile <dir>
Network commands (scan, pair, recover, connect) also need ZEROS_REMOTE_LIVE_ADMISSION=1.`;

class UsageError extends Error {}
class RefusedError extends Error {
  constructor(readonly reason: string, message: string) {
    super(message);
  }
}

const COMMANDS: Record<string, { positional: number; flags: readonly string[]; required: readonly string[] }> = {
  init: { positional: 0, flags: ["profile", "sealer"], required: ["profile"] },
  cleanup: { positional: 0, flags: ["profile"], required: ["profile"] },
  scan: { positional: 0, flags: ["profile", "host", "port"], required: ["profile", "host"] },
  pair: { positional: 0, flags: ["profile", "user", "host", "port", "identity", "host-key", "name"], required: ["profile", "user", "host", "identity", "host-key"] },
  hosts: { positional: 0, flags: ["profile"], required: ["profile"] },
  pairings: { positional: 0, flags: ["profile"], required: ["profile"] },
  recover: { positional: 2, flags: ["profile"], required: ["profile"] },
  abandon: { positional: 1, flags: ["profile"], required: ["profile"] },
  forget: { positional: 1, flags: ["profile"], required: ["profile"] },
  uncertain: { positional: 0, flags: ["profile"], required: ["profile"] },
  dismiss: { positional: 1, flags: ["profile"], required: ["profile"] },
  connect: { positional: 1, flags: ["profile"], required: ["profile"] },
};

export interface DriverCommand {
  name: string;
  args: string[];
  flags: Record<string, string>;
}

export function parseDriverArgs(argv: readonly string[]): DriverCommand | { name: "help" } {
  if (argv.length === 0 || argv[0] === "help" || argv[0] === "--help") return { name: "help" };
  const [name, ...rest] = argv;
  const spec = COMMANDS[name!];
  if (!spec) throw new UsageError(`Unknown command ${name}.`);
  const args: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (token.startsWith("--")) {
      const flag = token.slice(2);
      const value = rest[i + 1];
      if (!spec.flags.includes(flag)) throw new UsageError(`${name} takes no --${flag}.`);
      if (value === undefined || value.startsWith("--")) throw new UsageError(`--${flag} needs a value.`);
      if (Object.hasOwn(flags, flag)) throw new UsageError(`--${flag} is given twice.`);
      flags[flag] = value;
      i += 1;
    } else {
      args.push(token);
    }
  }
  if (args.length !== spec.positional) throw new UsageError(`${name} takes ${spec.positional} argument(s).`);
  for (const flag of spec.required) if (!Object.hasOwn(flags, flag)) throw new UsageError(`${name} needs --${flag}.`);
  return { name: name!, args, flags };
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function port(value: string | undefined): number {
  if (value === undefined) return 22;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(n) || n < 1 || n > 65535) throw new UsageError("--port must be 1-65535.");
  return n;
}

function hostName(value: string): string {
  if (!SSH_HOST_PATTERN.test(value)) throw new UsageError("--host is not a valid host name or address.");
  return value;
}

function hostKey(value: string): SshHostPin {
  const [algorithm, key, ...extra] = value.trim().split(/\s+/);
  if (extra.length || !algorithm || !key || !(SSH_PIN_ALGORITHMS as readonly string[]).includes(algorithm) || !sshHostKeyValid(algorithm, key))
    throw new UsageError("--host-key must be \"<algorithm> <base64 key>\" as ssh-keyscan prints it.");
  return { algorithm: algorithm as SshPinAlgorithm, key };
}

function hostView(controller: RemoteHostController, host: PairedHost) {
  return {
    hostId: host.hostId,
    name: host.ssh.host,
    user: host.ssh.user,
    port: host.ssh.port,
    hostKeyFingerprint: deviceKeyFingerprint(host.hostKey),
    sshKeyFingerprint: sshKeyFingerprint(host.sshPin.key),
    lastSeen: host.lastSeen,
    grant: host.grant,
    repositories: controller.repositoryLabels(host.hostId),
  };
}

/** The checks every command shares, then the command. */
export async function runRemoteDriver(argv: readonly string[], deps: DriverDeps): Promise<number> {
  const { io } = deps;
  const env = deps.env ?? process.env;
  let command: DriverCommand | { name: "help" };
  try {
    command = parseDriverArgs(argv);
  } catch (error) {
    io.err(`${(error as Error).message}\n${USAGE}`);
    return DRIVER_EXIT.usage;
  }
  if (command.name === "help") {
    io.err(USAGE);
    return DRIVER_EXIT.ok;
  }
  if (env.ZEROS_REMOTE_DRIVER !== "1") {
    io.out({ type: "refused", reason: "driver-off" });
    io.err("The remote driver is for development only: set ZEROS_REMOTE_DRIVER=1.");
    return DRIVER_EXIT.refused;
  }
  try {
    return await run(command as DriverCommand, deps, env);
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`${error.message}\n${USAGE}`);
      return DRIVER_EXIT.usage;
    }
    if (error instanceof DriverProfileError && error.code === "profile-refused") {
      io.out({ type: "refused", reason: error.code });
      io.err(error.message);
      return DRIVER_EXIT.refused;
    }
    if (error instanceof RefusedError) {
      io.out({ type: "refused", reason: error.reason });
      io.err(error.message);
      return DRIVER_EXIT.refused;
    }
    const code = (error as { code?: unknown }).code;
    io.out({ type: "failed", reason: typeof code === "string" ? code : "failed" });
    io.err((error as Error).message);
    return DRIVER_EXIT.failed;
  }
}

function defaultSealer(platform: NodeJS.Platform): DriverSealer {
  return platform === "darwin" ? "keychain" : "file";
}

function sealingFor(root: string, marker: DriverMarker, deps: DriverDeps): DeviceKeySealing {
  return marker.sealer === "keychain"
    ? keychainSealing(marker.keychainAccount!, deps.security ?? systemSecurity)
    : fileSealing(root, deps.platform ?? process.platform, deps.checks?.uid);
}

interface Opened {
  root: string;
  marker: DriverMarker;
  controller: RemoteHostController;
  release(): void;
}

async function open(flags: Record<string, string>, deps: DriverDeps): Promise<Opened> {
  const { root, marker } = readDriverProfile(flags.profile!, deps.checks);
  const release = lockDriverProfile(root);
  try {
    const sealing = sealingFor(root, marker, deps);
    if (!(await sealing.available())) throw new RefusedError("sealer-unavailable", "The driver's sealing is not available.");
    const profile = controllerProfile(root);
    const controller = new RemoteHostController({
      profile,
      store: new PairedHostStore(profile.hosts),
      keys: sealedPairingKeys(profile, sealing),
      notices: new UncertainSendStore(profile.uncertain, sealing),
      open: target => openSshCarrier(target, {
        ...(deps.ssh?.sshPath === undefined ? {} : { sshPath: deps.ssh.sshPath }),
        ...(deps.ssh?.agentSocket === undefined ? {} : { agentSocket: deps.ssh.agentSocket }),
        sessionDirectory: profile.sshRuns,
      }),
      ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
    });
    await controller.restoreUncertain();
    return { root, marker, controller, release };
  } catch (error) {
    release();
    throw error;
  }
}

/** Read right before each network action: the flag can't be set once and assumed later. */
function assertLive(env: Record<string, string | undefined>, marker: DriverMarker, host: string): void {
  if (env.ZEROS_REMOTE_LIVE_ADMISSION !== "1")
    throw new RefusedError("live-admission-off", "Reaching a host needs ZEROS_REMOTE_LIVE_ADMISSION=1.");
  if (marker.sealer === "file" && !LOOPBACK.has(host.toLowerCase()))
    throw new RefusedError("loopback-only", "A profile sealed with the CI file key reaches only a loopback host.");
}

async function run(command: DriverCommand, deps: DriverDeps, env: Record<string, string | undefined>): Promise<number> {
  const { io } = deps;
  const { flags, args } = command;
  const platform = deps.platform ?? process.platform;
  switch (command.name) {
    case "init": {
      const sealer = (flags.sealer ?? defaultSealer(platform)) as DriverSealer;
      if (sealer !== "keychain" && sealer !== "file") throw new UsageError("--sealer is keychain or file.");
      if (sealer === "keychain" && platform !== "darwin") throw new RefusedError("sealer-unavailable", "The Keychain sealer is for macOS.");
      if (sealer === "file" && platform !== "linux") throw new RefusedError("sealer-unavailable", "The file sealer is only for the Linux CI lane.");
      const { root, marker } = initDriverProfile(flags.profile!, sealer, deps.checks);
      try {
        if (sealer === "keychain") createKeychainKey(marker.keychainAccount!, deps.security ?? systemSecurity);
        else createFileKey(root, platform);
      } catch (error) {
        removeDriverProfile(root);
        throw error;
      }
      io.out({ type: "initialized", profile: root, sealer });
      return DRIVER_EXIT.ok;
    }
    case "cleanup": {
      const { root, marker } = readDriverProfile(flags.profile!, deps.checks);
      const release = lockDriverProfile(root);
      try {
        if (marker.sealer === "keychain") deleteKeychainKey(marker.keychainAccount!, deps.security ?? systemSecurity);
      } finally {
        release();
      }
      removeDriverProfile(root);
      io.out({ type: "removed", profile: root });
      return DRIVER_EXIT.ok;
    }
    case "scan": {
      const host = hostName(flags.host!);
      const target = { host, port: port(flags.port) };
      const { marker } = readDriverProfile(flags.profile!, deps.checks);
      assertLive(env, marker, host);
      const scanned = await (deps.scan ?? systemSshHostScanner())(target);
      if (!scanned.ok) {
        io.out({ type: "scan-failed", reason: scanned.reason });
        return DRIVER_EXIT.failed;
      }
      io.out({ type: "scan", host, port: target.port, keys: scanned.keys.map(key => ({ algorithm: key.algorithm, key: key.key, fingerprint: key.fingerprint })) });
      return DRIVER_EXIT.ok;
    }
    default:
      break;
  }
  const opened = await open(flags, deps);
  const { controller } = opened;
  try {
    switch (command.name) {
      case "pair":
        return await pair(opened, flags, deps, env);
      case "hosts":
        io.out({ type: "hosts", hosts: controller.paired().map(host => hostView(controller, host)) });
        return DRIVER_EXIT.ok;
      case "pairings":
        io.out({ type: "pairings", pending: controller.pendingPairings() });
        return DRIVER_EXIT.ok;
      case "recover": {
        const [alias, controllerId] = args as [string, string];
        const pending = controller.pendingPairings().find(entry => entry.alias === alias);
        if (!pending) throw new RefusedError("not-pending", "No pending pairing has that alias.");
        assertLive(env, opened.marker, pending.name);
        const outcome = await controller.recoverPairing(alias, controllerId, { mayAct: () => env.ZEROS_REMOTE_LIVE_ADMISSION === "1" });
        if (!outcome.ok) {
          io.out({ type: "recover-failed", reason: outcome.reason, ...(outcome.pending === undefined ? {} : { pending: outcome.pending }) });
          return DRIVER_EXIT.failed;
        }
        io.out({ type: "paired", host: hostView(controller, outcome.host) });
        return DRIVER_EXIT.ok;
      }
      case "abandon":
        io.out({ type: "abandoned", alias: args[0], removed: controller.abandonPairing(args[0]!) });
        return DRIVER_EXIT.ok;
      case "forget": {
        const hostId = args[0]!;
        if (!controller.paired().some(host => host.hostId === hostId)) throw new RefusedError("not-paired", "No paired host has that id.");
        controller.forget(hostId);
        io.out({ type: "forgotten", hostId });
        return DRIVER_EXIT.ok;
      }
      case "uncertain":
        io.out({
          type: "uncertain",
          sends: controller.paired().flatMap(host => controller.uncertainSends(host.hostId).map(send => ({ hostId: host.hostId, ...send }))),
          unreadable: controller.unreadableNotices(),
        });
        return DRIVER_EXIT.ok;
      case "dismiss":
        io.out({ type: "dismissed", operationId: args[0], removed: controller.dismissUncertain(args[0]!) });
        return DRIVER_EXIT.ok;
      case "connect":
        return await connect(opened, args[0]!, deps, env);
      default:
        throw new UsageError(`Unknown command ${command.name}.`);
    }
  } finally {
    controller.shutdown();
    opened.release();
  }
}

async function pair(opened: Opened, flags: Record<string, string>, deps: DriverDeps, env: Record<string, string | undefined>): Promise<number> {
  const { io } = deps;
  const host = hostName(flags.host!);
  const sshPin = hostKey(flags["host-key"]!);
  const identity = readSshIdentity(flags.identity!);
  if (!identity.ok) throw new RefusedError(`identity-${identity.reason}`, "--identity must be the dedicated key's .pub file (its private half stays in the SSH agent).");
  assertLive(env, opened.marker, host);
  const outcome = await opened.controller.pair({
    ssh: { user: flags.user!, host, port: port(flags.port), identityFile: flags.identity! },
    sshPin,
    controllerName: flags.name ?? "Zeros test driver",
    confirmCode: async view => {
      io.out({
        type: "code", code: view.code, hostId: view.hostId,
        hostKeyFingerprint: deviceKeyFingerprint(view.hostKey), controllerKeyFingerprint: deviceKeyFingerprint(view.controllerKey),
        expiresAt: view.expiresAt, instruction: view.instruction,
      });
      io.out({ type: "confirm", prompt: "Type yes to send the confirmation, anything else cancels." });
      const answer = await io.line();
      return answer?.trim() === "yes" && env.ZEROS_REMOTE_LIVE_ADMISSION === "1";
    },
    onWaiting: view => io.out({ type: "waiting", hostId: view.hostId }),
    mayAct: () => env.ZEROS_REMOTE_LIVE_ADMISSION === "1",
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  if (!outcome.ok) {
    io.out({ type: "pair-failed", reason: outcome.reason, ...(outcome.pending === undefined ? {} : { pending: outcome.pending }) });
    return DRIVER_EXIT.failed;
  }
  io.out({ type: "paired", host: hostView(opened.controller, outcome.host) });
  return DRIVER_EXIT.ok;
}

type Destination = { kind: "repository"; hostId: string; repositoryId: string } | { kind: "workspace"; hostId: string; workspaceId: string };

function destinationOf(hostId: string, given: unknown): Destination | undefined {
  if (given === undefined) return undefined;
  const value = given as { repository?: unknown; workspace?: unknown; kind?: unknown; repositoryId?: unknown; workspaceId?: unknown };
  const repositoryId = value.repository ?? (value.kind === "repository" ? value.repositoryId : undefined);
  const workspaceId = value.workspace ?? (value.kind === "workspace" ? value.workspaceId : undefined);
  if (typeof repositoryId === "string" && workspaceId === undefined) return { kind: "repository", hostId, repositoryId };
  if (typeof workspaceId === "string" && repositoryId === undefined) return { kind: "workspace", hostId, workspaceId };
  throw new UsageError("destination is {\"repository\": id} or {\"workspace\": id}.");
}

/**
 * Stays connected and takes one JSON command per line:
 *   {"id":1,"op":"read","operation":"git.diff","destination":{"workspace":"<id>"},"params":{}}
 *   {"id":2,"op":"operate","operation":"AGENT_PROMPT","destination":{"workspace":"<id>"},"params":{...}}
 *   {"id":3,"op":"answer","requestId":"<id>","decision":"allow"}   (or "text": "...")
 *   {"op":"pending"} {"op":"status","operationId":"…"} {"op":"retry","operationId":"…"}
 *   {"op":"uncertain"} {"op":"dismiss","operationId":"…"} {"op":"disconnect"} {"op":"reconnect"} {"op":"quit"}
 * Each reply is {"type":"response","id":…,…}; events and syncs arrive as they happen.
 */
async function connect(opened: Opened, hostId: string, deps: DriverDeps, env: Record<string, string | undefined>): Promise<number> {
  const { io } = deps;
  const { controller } = opened;
  if (!UUID.test(hostId)) throw new UsageError("connect needs a host id.");
  const paired = controller.paired().find(host => host.hostId === hostId);
  if (!paired) throw new RefusedError("not-paired", "No paired host has that id.");
  /** Every prompt this connection was shown, so an answer can name one by its request id. */
  const prompts = new Map<string, RemoteHostPrompt>();
  const learn = (list: readonly RemoteHostPrompt[]) => {
    for (const prompt of list) prompts.set(prompt.requestId, prompt);
  };
  let session: RemoteHostSession | null = null;
  const live = () => env.ZEROS_REMOTE_LIVE_ADMISSION === "1";

  const attach = async (): Promise<boolean> => {
    assertLive(env, opened.marker, paired.ssh.host);
    const outcome = await controller.connect(hostId, {
      onEvent: (event, cursor) => {
        if (event.kind === "permission" || event.kind === "question") prompts.set(event.requestId, event);
        io.out({ type: "event", cursor, event });
      },
      onSync: sync => {
        prompts.clear();
        learn(sync.requests);
        io.out({ type: "sync", mode: sync.mode, snapshot: sync.snapshot, requests: sync.requests });
      },
      mayDispatch: live,
    });
    if (!outcome.ok) {
      io.out({ type: "connect-failed", reading: outcome.reading });
      return false;
    }
    const current = outcome.session;
    session = current;
    io.out({ type: "connected", hostId, mode: current.mode, grant: current.grant });
    void current.ended.then(reading => {
      if (session === current) session = null;
      io.out({ type: "ended", reading });
    });
    return true;
  };

  const stop = () => {
    const current = session;
    session = null;
    current?.close();
    return current?.ended;
  };
  deps.signal?.addEventListener("abort", () => void stop(), { once: true });

  if (!(await attach())) return DRIVER_EXIT.failed;
  for (;;) {
    const raw = await io.line();
    if (raw === null || deps.signal?.aborted) break;
    if (raw.trim() === "") continue;
    let request: Record<string, unknown>;
    try {
      request = JSON.parse(raw) as Record<string, unknown>;
      if (typeof request !== "object" || request === null || Array.isArray(request)) throw new Error("not an object");
    } catch {
      io.out({ type: "response", ok: false, reason: "bad-command" });
      continue;
    }
    const id = request.id ?? null;
    const reply = (value: Record<string, unknown>) => io.out({ type: "response", id, ...value });
    const op = request.op;
    try {
      if (op === "quit") break;
      if (op === "disconnect") {
        const ended = stop();
        reply({ ok: true, reading: ended ? await ended : null });
        continue;
      }
      if (op === "reconnect") {
        await stop();
        reply({ ok: await attach() });
        continue;
      }
      if (op === "uncertain") {
        reply({ ok: true, sends: controller.uncertainSends(hostId), unreadable: controller.unreadableNotices() });
        continue;
      }
      if (op === "dismiss") {
        reply({ ok: true, removed: controller.dismissUncertain(String(request.operationId)) });
        continue;
      }
      const current = session as RemoteHostSession | null;
      if (!current || current.closed) {
        reply({ ok: false, reason: "not-connected" });
        continue;
      }
      if (op === "read") {
        reply(await current.read(String(request.operation), destinationOf(hostId, request.destination), (request.params ?? {}) as Record<string, unknown>));
      } else if (op === "operate") {
        const destination = destinationOf(hostId, request.destination);
        if (!destination) throw new UsageError("operate needs a destination.");
        reply(await current.operate(String(request.operation), destination, request.params ?? {}));
      } else if (op === "pending") {
        const result = await current.pending();
        if (result.ok) learn((result.result as { requests: RemoteHostPrompt[] }).requests);
        reply(result);
      } else if (op === "status") {
        reply(await current.statusOf(String(request.operationId)));
      } else if (op === "retry") {
        reply(await current.retry(String(request.operationId)));
      } else if (op === "answer") {
        reply(await answer(current, hostId, prompts, request));
      } else {
        reply({ ok: false, reason: "unknown-op" });
      }
    } catch (error) {
      reply({ ok: false, reason: error instanceof UsageError ? "bad-command" : "failed", message: (error as Error).message });
    }
  }
  await stop();
  return DRIVER_EXIT.ok;
}

async function answer(session: RemoteHostSession, hostId: string, prompts: Map<string, RemoteHostPrompt>, request: Record<string, unknown>) {
  if (request.answer !== undefined) {
    const raw = RemoteAnswerSchema.safeParse(request.answer);
    const response = RemoteAnswerResponseSchema.safeParse(request.response);
    if (!raw.success || !response.success) return { ok: false, reason: "bad-command" };
    return session.answer(raw.data, response.data);
  }
  const prompt = prompts.get(String(request.requestId));
  if (!prompt) return { ok: false, reason: "unknown-request" };
  // Each answer is explicit: a permission takes "allow" or "deny", a question its text; nothing defaults.
  const response = RemoteAnswerResponseSchema.safeParse(prompt.kind === "permission" ? { decision: request.decision } : { text: request.text });
  if (!response.success) return { ok: false, reason: "bad-command" };
  return session.answer({
    destination: { hostId, workspaceId: prompt.workspaceId },
    requestId: prompt.requestId, resolverEpoch: prompt.resolverEpoch, turnId: prompt.turnId, kind: prompt.kind,
  }, response.data);
}
