// DEV ONLY: the controller test driver, `zeros remote`. It drives the same
// RemoteHostController the app uses, from a terminal, so gate 2 can be tested
// on two Macs with no UI. Not part of any shipped build: driver/entry.ts is a
// source-only entry run through tsx, and nothing the app or the `zeros`
// launcher bundles imports this folder (driver-packaging.test.ts).
//
// Every command needs ZEROS_REMOTE_DRIVER=1 and a driver profile made by
// `init`. Anything that reaches a host over the network (scan, pair, recover,
// connect and each reconnect) also needs ZEROS_REMOTE_LIVE_ADMISSION=1, read
// right before it acts, and checked again against the very address each SSH
// run is opened to. A profile sealed with the Linux CI file key reaches only
// a numeric loopback address.
//
// Output is JSON lines on stdout. `pair` reads the owner's "yes" from stdin;
// `connect` stays connected and reads one JSON command per line, so a send's
// parameters stay in memory for Check status and Retry exactly as in the app.
// Nothing a host sends is written to the profile.

import { z } from "zod";
import { REMOTE_READ_SCOPE_NOTICE } from "@zeros/protocol/remote-pairing";
import { deviceKeyFingerprint } from "../../../src/engine/host/device-key-fingerprint";
import { controllerProfile, sealedPairingKeys, type DeviceKeySealing } from "../controller-identity";
import {
  RemoteAnswerResponseSchema, RemoteAnswerSchema, RemoteHostController,
  type CarrierConnection, type RemoteHostPrompt, type RemoteHostSession,
} from "../controller";
import { selectedSsh, PairedHostStore, type PairedHost } from "../paired-hosts";
import { openSshCarrier, sshHostKeyValid, SSH_PIN_ALGORITHMS, type SshHostPin, type SshPinAlgorithm } from "../ssh-carrier";
import { readSshIdentity, sshKeyFingerprint, SSH_HOST_PATTERN, systemSshHostScanner, type SshHostScanner } from "../ssh-enrollment";
import { UncertainSendStore } from "../uncertain-sends";
import {
  DriverProfileError, initDriverProfile, ownDriverProfile, removeDriverProfile,
  type DriverMarker, type DriverProfileChecks, type DriverSealer, type OwnedDriverProfile,
} from "./profile";
import {
  createFileKey, createKeychainKey, deleteKeychainKey, DriverSealingError, fileSealing, keychainKeyDigest, keychainSealing, newKeychainKey, removeFileKey, systemSecurity,
  type KeychainOwnership, type SecurityRunner,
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
  /** Ends a pairing or a connection early (SIGINT or SIGTERM in the entry). */
  signal?: AbortSignal;
  /** Tests only: wraps each SSH run once it passed the network checks, to lose a frame on purpose. */
  connection?: (connection: CarrierConnection) => CarrierConnection;
  /** Tests only: runs after connect's early destination check, before the controller reads the destination again. */
  beforeConnect?: () => void;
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
  zeros remote dismiss <host-id>|unreadable <operation-id> --profile <dir>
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
  dismiss: { positional: 2, flags: ["profile"], required: ["profile"] },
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
  // Own entries only: a name such as toString is no command.
  const spec = Object.hasOwn(COMMANDS, name!) ? COMMANDS[name!] : undefined;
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

/** Numeric only: a name such as localhost is resolved by the system, which a file-sealed profile must not rely on. */
const LOOPBACK = new Set(["127.0.0.1", "::1"]);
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
  const route = selectedSsh(host);
  return {
    hostId: host.hostId,
    name: host.label,
    user: route.user,
    port: route.port,
    hostKeyFingerprint: deviceKeyFingerprint(host.hostKey),
    sshKeyFingerprint: sshKeyFingerprint(route.expectedPin.key),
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

/** A Keychain profile is for macOS and a file-key profile for the Linux CI lane, whichever command opens it. */
function assertSealerPlatform(marker: DriverMarker, platform: NodeJS.Platform): void {
  if (marker.sealer === "keychain" && platform !== "darwin") throw new RefusedError("sealer-unavailable", "This profile is sealed with the macOS Keychain.");
  if (marker.sealer === "file" && platform !== "linux") throw new RefusedError("sealer-unavailable", "This profile is sealed with the Linux CI file key.");
}

function sealingFor(root: string, marker: DriverMarker, deps: DriverDeps): DeviceKeySealing {
  return marker.sealer === "keychain"
    ? keychainSealing(marker.keychainAccount!, marker.keychainKeyDigest!, deps.security ?? systemSecurity)
    : fileSealing(root, deps.platform ?? process.platform, deps.checks?.uid);
}

/** The profile, owned by this process, on its own platform, with its sealing key there. */
async function own(flags: Record<string, string>, deps: DriverDeps): Promise<OwnedDriverProfile & { sealing: DeviceKeySealing }> {
  const owned = ownDriverProfile(flags.profile!, deps.checks);
  try {
    assertSealerPlatform(owned.marker, deps.platform ?? process.platform);
    const sealing = sealingFor(owned.root, owned.marker, deps);
    if (!(await sealing.available())) throw new RefusedError("sealer-unavailable", "The driver's sealing is not available.");
    return { ...owned, sealing };
  } catch (error) {
    owned.release();
    throw error;
  }
}

interface Opened {
  root: string;
  marker: DriverMarker;
  controller: RemoteHostController;
  /** Closes every SSH run still open, admitted or not, and waits for each to end (its run folder removed). */
  drain(): Promise<void>;
  release(): void;
}

async function open(flags: Record<string, string>, deps: DriverDeps, env: Record<string, string | undefined>): Promise<Opened> {
  const { root, marker, sealing, release } = await own(flags, deps);
  // Every run this process opened, until it ends: one stopped mid-admission has no session that would wait for it.
  const runs = new Set<CarrierConnection>();
  try {
    const profile = controllerProfile(root);
    const controller = new RemoteHostController({
      profile,
      store: new PairedHostStore(profile.hosts),
      keys: sealedPairingKeys(profile, sealing),
      notices: new UncertainSendStore(profile.uncertain, sealing),
      // The controller reads the destination from its store right before this: checked here, at the run itself, not on an earlier copy.
      open: target => {
        assertLive(env, marker, target.host, deps.signal);
        const opened = openSshCarrier(target, {
          ...(deps.ssh?.sshPath === undefined ? {} : { sshPath: deps.ssh.sshPath }),
          ...(deps.ssh?.agentSocket === undefined ? {} : { agentSocket: deps.ssh.agentSocket }),
          sessionDirectory: profile.sshRuns,
        });
        if (!opened.ok) return opened;
        const run = opened.connection;
        runs.add(run);
        void run.ended.finally(() => runs.delete(run));
        return deps.connection ? { ok: true, connection: deps.connection(run) } : opened;
      },
      ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
    });
    await controller.restoreUncertain();
    const drain = async () => {
      const open = [...runs];
      for (const run of open) run.close();
      await Promise.allSettled(open.map(run => run.ended));
    };
    return { root, marker, controller, drain, release };
  } catch (error) {
    release();
    throw error;
  }
}

/** Read right before each network action: the flag can't be set once and assumed later, and a stopped driver acts no more. */
function assertLive(env: Record<string, string | undefined>, marker: DriverMarker, host: string, signal?: AbortSignal): void {
  if (signal?.aborted) throw new RefusedError("stopped", "The driver is stopping.");
  if (env.ZEROS_REMOTE_LIVE_ADMISSION !== "1")
    throw new RefusedError("live-admission-off", "Reaching a host needs ZEROS_REMOTE_LIVE_ADMISSION=1.");
  if (marker.sealer === "file" && !LOOPBACK.has(host.toLowerCase()))
    throw new RefusedError("loopback-only", "A profile sealed with the CI file key reaches only 127.0.0.1 or ::1.");
}

/** Whether the driver may still act: the flag, re-read each time, and no stop requested. */
const mayAct = (env: Record<string, string | undefined>, signal?: AbortSignal) => () =>
  env.ZEROS_REMOTE_LIVE_ADMISSION === "1" && !signal?.aborted;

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
      const security = deps.security ?? systemSecurity;
      const key = sealer === "keychain" ? newKeychainKey() : null;
      // Whether this init made the key: one that was there before it, or another that appeared, is never taken back.
      let ownership: KeychainOwnership = "not-owned";
      const { root } = initDriverProfile(flags.profile!, sealer, {
        ...(key === null ? {} : { keychainKeyDigest: keychainKeyDigest(key) }),
        provision: (at, marker) => {
          if (key !== null) createKeychainKey(marker.keychainAccount!, key, security, outcome => (ownership = outcome));
          else createFileKey(at, platform, () => (ownership = "owned"));
        },
        unprovision: (at, marker) => {
          // Not known to be ours or not: the record stays, and cleanup removes the item only if it holds this key.
          if (ownership === "uncertain") throw new DriverSealingError("seal-key-uncertain", "Whether init stored the Keychain item is unknown; run cleanup.");
          if (ownership !== "owned") return;
          if (sealer === "keychain") deleteKeychainKey(marker.keychainAccount!, marker.keychainKeyDigest!, security, { madeNow: true });
          else removeFileKey(at);
        },
      }, deps.checks);
      io.out({ type: "initialized", profile: root, sealer });
      return DRIVER_EXIT.ok;
    }
    case "cleanup": {
      // Also finishes an `init` that stopped before its marker: its record names the Keychain item it may have made.
      const owned = ownDriverProfile(flags.profile!, deps.checks, { unfinished: true });
      try {
        assertSealerPlatform(owned.marker, platform);
        const { marker } = owned;
        // The Keychain item goes only once the folder is checked and moved aside: a refused cleanup leaves the pairings readable.
        removeDriverProfile(owned, deps.checks, () => {
          if (marker.sealer === "keychain") deleteKeychainKey(marker.keychainAccount!, marker.keychainKeyDigest!, deps.security ?? systemSecurity);
        });
      } finally {
        owned.release();
      }
      io.out({ type: "removed", profile: owned.root });
      return DRIVER_EXIT.ok;
    }
    case "scan": {
      const host = hostName(flags.host!);
      const target = { host, port: port(flags.port) };
      const owned = await own(flags, deps);
      try {
        assertLive(env, owned.marker, host, deps.signal);
        const scanned = await (deps.scan ?? systemSshHostScanner())(target);
        if (!scanned.ok) {
          io.out({ type: "scan-failed", reason: scanned.reason });
          return DRIVER_EXIT.failed;
        }
        io.out({ type: "scan", host, port: target.port, keys: scanned.keys.map(key => ({ algorithm: key.algorithm, key: key.key, fingerprint: key.fingerprint })) });
        return DRIVER_EXIT.ok;
      } finally {
        owned.release();
      }
    }
    default:
      break;
  }
  const opened = await open(flags, deps, env);
  const { controller } = opened;
  // A stop closes whatever the controller has open, so a pairing or recovery waiting on the host wakes at once.
  const onAbort = () => controller.shutdown();
  deps.signal?.addEventListener("abort", onAbort, { once: true });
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
        assertLive(env, opened.marker, pending.name, deps.signal);
        const outcome = await controller.recoverPairing(alias, controllerId, { mayAct: mayAct(env, deps.signal) });
        if (!outcome.ok) {
          io.out({ type: "recover-failed", reason: outcome.reason, ...(outcome.pending === undefined ? {} : { pending: outcome.pending }) });
          return DRIVER_EXIT.failed;
        }
        io.out({ type: "paired", host: hostView(controller, outcome.host), readScope: REMOTE_READ_SCOPE_NOTICE });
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
      case "dismiss": {
        const [scope, operationId] = args as [string, string];
        // Only a send listed for that host's current pairing, or a notice this keychain can't read: never another host's by id alone.
        const known = scope === "unreadable"
          ? controller.unreadableNotices().includes(operationId)
          : controller.uncertainSends(scope).some(send => send.operationId === operationId);
        if (!known) throw new RefusedError("unknown-operation", "No such uncertain send is listed there.");
        io.out({ type: "dismissed", operationId, removed: controller.dismissUncertain(operationId) });
        return DRIVER_EXIT.ok;
      }
      case "connect":
        return await connect(opened, args[0]!, deps, env);
      default:
        throw new UsageError(`Unknown command ${command.name}.`);
    }
  } finally {
    deps.signal?.removeEventListener("abort", onAbort);
    controller.shutdown();
    // The profile stays owned until its SSH runs are gone.
    await opened.drain();
    opened.release();
  }
}

async function pair(opened: Opened, flags: Record<string, string>, deps: DriverDeps, env: Record<string, string | undefined>): Promise<number> {
  const { io } = deps;
  const host = hostName(flags.host!);
  const sshPin = hostKey(flags["host-key"]!);
  const identity = readSshIdentity(flags.identity!);
  if (!identity.ok) throw new RefusedError(`identity-${identity.reason}`, "--identity must be the dedicated key's .pub file (its private half stays in the SSH agent).");
  assertLive(env, opened.marker, host, deps.signal);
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
      return answer?.trim() === "yes" && mayAct(env, deps.signal)();
    },
    onWaiting: view => io.out({ type: "waiting", hostId: view.hostId }),
    mayAct: mayAct(env, deps.signal),
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  if (!outcome.ok) {
    io.out({ type: "pair-failed", reason: outcome.reason, ...(outcome.pending === undefined ? {} : { pending: outcome.pending }) });
    return DRIVER_EXIT.failed;
  }
  io.out({ type: "paired", host: hostView(opened.controller, outcome.host), readScope: REMOTE_READ_SCOPE_NOTICE });
  return DRIVER_EXIT.ok;
}

type Destination = { kind: "repository"; hostId: string; repositoryId: string } | { kind: "workspace"; hostId: string; workspaceId: string };

const Name = z.string().min(1).max(256);
const DestinationInput = z.union([
  z.object({ repository: Name }).strict(),
  z.object({ workspace: Name }).strict(),
  z.object({ kind: z.literal("repository"), hostId: Name, repositoryId: Name }).strict(),
  z.object({ kind: z.literal("workspace"), hostId: Name, workspaceId: Name }).strict(),
]);
const RequestId = z.union([z.string().max(128), z.number().int().safe()]).optional();
const OperationId = z.string().regex(UUID);
/** Every command `connect` takes, exactly: an unknown key, a missing field or a wrong type is refused before anything is sent. */
const ConnectCommandSchema = z.discriminatedUnion("op", [
  z.object({ id: RequestId, op: z.literal("read"), operation: Name, destination: DestinationInput.optional(), params: z.unknown().optional() }).strict(),
  z.object({ id: RequestId, op: z.literal("operate"), operation: Name, destination: DestinationInput, params: z.unknown().optional() }).strict(),
  z.object({
    id: RequestId, op: z.literal("answer"),
    requestId: Name.optional(), decision: z.unknown().optional(), text: z.unknown().optional(), answer: z.unknown().optional(), response: z.unknown().optional(),
  }).strict(),
  z.object({ id: RequestId, op: z.literal("pending") }).strict(),
  z.object({ id: RequestId, op: z.literal("status"), operationId: OperationId }).strict(),
  z.object({ id: RequestId, op: z.literal("retry"), operationId: OperationId }).strict(),
  z.object({ id: RequestId, op: z.literal("uncertain") }).strict(),
  z.object({ id: RequestId, op: z.literal("dismiss"), operationId: OperationId }).strict(),
  z.object({ id: RequestId, op: z.literal("disconnect") }).strict(),
  z.object({ id: RequestId, op: z.literal("reconnect") }).strict(),
  z.object({ id: RequestId, op: z.literal("quit") }).strict(),
]);
type ConnectCommand = z.infer<typeof ConnectCommandSchema>;

class ForeignDestinationError extends Error {}

/** The connected host's destination; one that names another host is refused, never rewritten to this one. */
function destinationOf(hostId: string, given: z.infer<typeof DestinationInput> | undefined): Destination | undefined {
  if (given === undefined) return undefined;
  if ("kind" in given) {
    if (given.hostId !== hostId) throw new ForeignDestinationError("That destination names another host.");
    return given.kind === "repository"
      ? { kind: "repository", hostId, repositoryId: given.repositoryId }
      : { kind: "workspace", hostId, workspaceId: given.workspaceId };
  }
  return "repository" in given ? { kind: "repository", hostId, repositoryId: given.repository } : { kind: "workspace", hostId, workspaceId: given.workspace };
}

/** Parameters exactly as typed: a `null` stays `null` for the host to refuse; only a read with none given gets `{}`. */
function paramsOf(raw: Record<string, unknown>, required: boolean): { ok: true; params: unknown } | { ok: false } {
  if (Object.hasOwn(raw, "params")) return { ok: true, params: raw.params };
  return required ? { ok: false } : { ok: true, params: {} };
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
  if (!controller.paired().some(host => host.hostId === hostId)) throw new RefusedError("not-paired", "No paired host has that id.");
  /** Every prompt this connection was shown, so an answer can name one by its request id. */
  const prompts = new Map<string, RemoteHostPrompt>();
  const learn = (list: readonly RemoteHostPrompt[]) => {
    for (const prompt of list) prompts.set(prompt.requestId, prompt);
  };
  let session: RemoteHostSession | null = null;
  const live = mayAct(env, deps.signal);

  const attach = async (): Promise<boolean> => {
    // The destination is checked again where the SSH run opens (see open()); this is the early refusal.
    const host = controller.paired().find(entry => entry.hostId === hostId);
    if (!host) throw new RefusedError("not-paired", "No paired host has that id.");
    assertLive(env, opened.marker, selectedSsh(host).host, deps.signal);
    deps.beforeConnect?.();
    const outcome = await controller.connect(hostId, {
      // Unlike the app, the driver shows a provider's activity as it comes, so it announces agent sessions. It also keeps a
      // Relay recovery pass for a pairing that has a Relay route.
      announce: ["agent-sessions", "relay-recovery"],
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
    if (deps.signal?.aborted) {
      current.close();
      return false;
    }
    session = current;
    io.out({ type: "connected", hostId, mode: current.mode, grant: current.grant, agentSessions: current.agentSessions });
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
  // A stop ends the connection and any admission still under way: nothing more is opened, signed or sent.
  let stopping: Promise<unknown> | undefined;
  const onAbort = () => {
    stopping = stop();
    controller.shutdown();
  };
  deps.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (!(await attach())) return deps.signal?.aborted ? stopped(io) : DRIVER_EXIT.failed;
    for (;;) {
      const raw = await io.line();
      if (raw === null || deps.signal?.aborted) break;
      if (raw.trim() === "") continue;
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        io.out({ type: "response", id: null, ok: false, reason: "bad-command" });
        continue;
      }
      const parsed = ConnectCommandSchema.safeParse(json);
      const echoed = typeof json === "object" && json !== null && !Array.isArray(json) ? (json as { id?: unknown }).id : undefined;
      const id = typeof echoed === "string" || typeof echoed === "number" ? echoed : null;
      const reply = (value: Record<string, unknown>) => io.out({ type: "response", id, ...value });
      if (!parsed.success) {
        reply({ ok: false, reason: "bad-command" });
        continue;
      }
      const request = parsed.data;
      if (request.op === "quit") break;
      try {
        reply(await handle(request, json as Record<string, unknown>));
      } catch (error) {
        if (error instanceof ForeignDestinationError) reply({ ok: false, reason: "foreign-destination" });
        else if (error instanceof RefusedError) reply({ ok: false, reason: error.reason });
        else reply({ ok: false, reason: "failed", message: (error as Error).message });
      }
    }
    // The connection's end is reported before the driver exits, however it was stopped.
    await (stop() ?? stopping);
    return deps.signal?.aborted ? stopped(io) : DRIVER_EXIT.ok;
  } finally {
    deps.signal?.removeEventListener("abort", onAbort);
  }

  async function handle(request: Exclude<ConnectCommand, { op: "quit" }>, raw: Record<string, unknown>): Promise<Record<string, unknown>> {
    switch (request.op) {
      case "disconnect": {
        const ended = stop();
        return { ok: true, reading: ended ? await ended : null };
      }
      case "reconnect":
        await stop();
        return { ok: await attach() };
      case "uncertain":
        return { ok: true, sends: controller.uncertainSends(hostId), unreadable: controller.unreadableNotices() };
      case "dismiss":
        // This host's current pairing only: an operation id alone never reaches another host's notice.
        if (!controller.uncertainSends(hostId).some(send => send.operationId === request.operationId)) return { ok: false, reason: "unknown-operation" };
        return { ok: true, removed: controller.dismissUncertain(request.operationId) };
      default:
        break;
    }
    const current = session as RemoteHostSession | null;
    if (!current || current.closed) return { ok: false, reason: "not-connected" };
    switch (request.op) {
      case "read": {
        const params = paramsOf(raw, false);
        if (!params.ok) return { ok: false, reason: "bad-command" };
        return current.read(request.operation, destinationOf(hostId, request.destination), params.params as Record<string, unknown>);
      }
      case "operate": {
        const params = paramsOf(raw, true);
        if (!params.ok) return { ok: false, reason: "bad-command" };
        return current.operate(request.operation, destinationOf(hostId, request.destination)!, params.params);
      }
      case "pending": {
        const result = await current.pending();
        if (result.ok) learn((result.result as { requests: RemoteHostPrompt[] }).requests);
        return result;
      }
      case "status":
        return current.statusOf(request.operationId);
      case "retry":
        return current.retry(request.operationId);
      case "answer":
        return answer(current, hostId, prompts, request);
    }
  }
}

function stopped(io: DriverIo): number {
  io.out({ type: "stopped" });
  return DRIVER_EXIT.failed;
}

async function answer(
  session: RemoteHostSession, hostId: string, prompts: Map<string, RemoteHostPrompt>,
  request: { requestId?: string; decision?: unknown; text?: unknown; answer?: unknown; response?: unknown },
): Promise<Record<string, unknown>> {
  if (request.answer !== undefined) {
    if (request.requestId !== undefined || request.decision !== undefined || request.text !== undefined) return { ok: false, reason: "bad-command" };
    const raw = RemoteAnswerSchema.safeParse(request.answer);
    const response = RemoteAnswerResponseSchema.safeParse(request.response);
    if (!raw.success || !response.success) return { ok: false, reason: "bad-command" };
    if (raw.data.destination.hostId !== hostId) return { ok: false, reason: "foreign-destination" };
    return session.answer(raw.data, response.data);
  }
  if (request.response !== undefined || request.requestId === undefined) return { ok: false, reason: "bad-command" };
  const prompt = prompts.get(request.requestId);
  if (!prompt) return { ok: false, reason: "unknown-request" };
  // Each answer is explicit: a permission takes "allow" or "deny", a question its text; nothing defaults.
  if (prompt.kind === "permission" ? request.text !== undefined : request.decision !== undefined) return { ok: false, reason: "bad-command" };
  const response = RemoteAnswerResponseSchema.safeParse(prompt.kind === "permission" ? { decision: request.decision } : { text: request.text });
  if (!response.success) return { ok: false, reason: "bad-command" };
  return session.answer({
    destination: { hostId, workspaceId: prompt.workspaceId },
    requestId: prompt.requestId, resolverEpoch: prompt.resolverEpoch, turnId: prompt.turnId, kind: prompt.kind,
  }, response.data);
}
