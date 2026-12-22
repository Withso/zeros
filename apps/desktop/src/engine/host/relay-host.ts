import { fork, type ChildProcess } from "node:child_process";
import { createCipheriv, createDecipheriv, createPrivateKey, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { RemoteCapabilitySchema, type RemoteCapability } from "@zeros/protocol/remote-host";
import { encoded, randomToken } from "@zeros/protocol/relay/credentials";
import { registerDevRoom, RelayConnector, RelayRefusedError } from "../../../electron/remote-hosts/relay-connector";
import { relayEndpoint, relayHeaders, type TestRelayTarget } from "../../../electron/remote-hosts/relay-target";
import { CliLoginEnded, CliLoginPending, runCliAccount, type CliAccountDependencies, type VerifiedCliAccount } from "../../cli-account";
import { hiddenLine } from "../../cli-vault";
import { RelayChildLink } from "../transport/relay-child";
import { inviteMachine } from "./machine-invite";
import { OWN_WORKSPACES_NOTICE } from "./approval-args";
import { deviceSigner, generateDeviceKey } from "./device-keys";
import { callHostAdmin, HostNotRunningError } from "./admin-channel";
import { normalizeCode } from "./cli";
import { deviceKeyFingerprint } from "./device-key-fingerprint";
import { readHostIdentity } from "./host-db";
import { HostProfileBusyError } from "./profile-lock";
import { hostUnlockKey } from "./internal-launch";
import {
  assertHostProfileIsolated, assertHostProfilePathsSafe, assertHostRealPath, assertNoDesktopOverlap, HostProfileRealPathError,
  captureDesktopRoots, hostLedgerMarkerFile, hostProfileLayout, hostStateDbFile,
} from "./profile";
import { protectedHostKeys } from "./protected-host";
import { enrolledAccount, recordEnrolledAccount } from "./desktop-attachment";
import { clockSkew, RelayRetry, type RelayAttempt } from "./relay-retry";
import { parseAllowedSource } from "./repository-source";
import { SERVICE_EXIT } from "./service-exit";
import { askFullTerminal } from "./full-terminal";
import { openHostProfile } from "./start";
import { storedStartExit, storedUnlockFor, unlockExitCode } from "./unlock-cli";
import type { HostUnlockStoreDeps } from "./unlock-store";

declare const __ZEROS_HOST_PACKAGE__: boolean;

export const RELAY_HOST_USAGE = "Expected host start --relay <origin> --profile <folder> [--preview <slot>/<lease>] " +
  "[--repository <id>=<folder>]... [--prepare <address>]... [--prepare-folder <folder>] [--grant <capability,...>] " +
  "[--own-workspaces] [--terminal] [--stored-unlock]";
export const RELAY_REMOVE_USAGE = "Expected host remove-room --relay <origin> --profile <folder> --preview <slot>/<lease> [--stored-unlock]";
export const RELAY_INVITE_USAGE = "Expected host invite [--app | --profile <folder>] or host invite --reentry --profile <folder>";
/** `host start --relay` ended because Relay no longer knows its room. Restarting it unchanged cannot help. */
export const RELAY_ROOM_GONE_EXIT = SERVICE_EXIT.relayRoomGone;
const ROOM_FILE = "relay-room";
const repositoryId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const lease = /^zd-(?:[1-9][0-9]?|[a-z0-9]{8})\/[0-9a-f]{12}$/;
const room = z.strictObject({
  version: z.literal(1), origin: z.string().max(256), roomId: encoded(16), slot: encoded(16),
  key: z.string().min(1).max(512), registered: z.boolean(),
  /** Relay no longer knew the room: registering it again must not mistake the old binding for this one. */
  expired: z.literal(true).optional(),
});
type Room = z.infer<typeof room>;
const reservation = z.strictObject({
  status: z.literal("issued"),
  reservation: z.strictObject({ owner: encoded(32), roomId: encoded(16), roomKey: encoded(32), slot: encoded(16), issuedAt: z.int().positive() }),
});
const signedRequest = z.strictObject({ request: z.strictObject({ body: z.string().max(1024), proof: z.string().length(86) }) });
const ticketReply = z.strictObject({ ticket: z.string().max(1024), expiresAt: z.int().positive() });
const ROOM_GONE = "This host's Relay room expired after a long time offline, or was removed. " +
  "Start the host again with --preview <slot>/<lease> to register the same room. Then let each device paired before " +
  "then back in with host invite --reentry --profile <folder>.";
/** relay-routes.ts ends an unclaimed invitation after ten minutes. */
const INVITATION_LIFE = 10 * 60_000;
type Offer = {
  state?: string; confirmed?: boolean; name?: string; pairingId?: string; invitationId?: string; controllerKey?: string;
};

export type RelayHostDeps = {
  secret?: typeof hiddenLine;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** The owner's typed lines, after any phrase prompt. */
  lines?: AsyncIterable<string>;
  account?: CliAccountDependencies;
  /** Spreads long reconnection waits; `Math.random` by default. */
  random?: () => number;
  /** What runs `host relay`: this program again, with its flags, by default. */
  launch?: { file: string; execArgv: string[] };
  signal?: AbortSignal;
  /** Where `--stored-unlock` reads the profile's unlock key. */
  unlockStore?: HostUnlockStoreDeps;
};
type Options = {
  target: TestRelayTarget; origin: string; root: string; lease?: string; terminal: boolean; storedUnlock: boolean;
  repositories: Map<string, string>; grant: RemoteCapability[]; ownWorkspaces?: true;
  /** Addresses a paired device may bring repositories from, and where they go. */
  prepare: string[]; prepareFolder?: string;
};
/**
 * An installed release runs the build its launcher verified and loaded here.
 * The launcher itself would refuse: this process holds the installation's run
 * lock, which also keeps that build from being replaced while the child runs.
 */
const ownProgram = () => typeof __ZEROS_HOST_PACKAGE__ !== "undefined" && __ZEROS_HOST_PACKAGE__ ? __filename : process.argv[1]!;
/** A refusal the owner reads, with the exit code a service manager acts on. */
export class Refused extends Error {
  constructor(message: string, readonly exit: number = SERVICE_EXIT.failed) { super(message); }
}

function parse(args: readonly string[]): Options | null {
  const seen = new Set<string>();
  const options: Partial<Options> = { terminal: false, storedUnlock: false, repositories: new Map(), grant: ["read"], prepare: [] };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === "--own-workspaces") {
      if (options.ownWorkspaces) return null;
      options.ownWorkspaces = true;
      continue;
    }
    if (flag === "--terminal" || flag === "--stored-unlock") {
      const name = flag === "--terminal" ? "terminal" : "storedUnlock";
      if (options[name]) return null;
      options[name] = true;
      continue;
    }
    const value = args[++i];
    if (value === undefined || (flag !== "--repository" && flag !== "--prepare" && seen.has(flag))) return null;
    seen.add(flag);
    if (flag === "--relay") options.origin = value;
    else if (flag === "--profile" && isAbsolute(value)) options.root = value;
    else if (flag === "--preview" && lease.test(value)) options.lease = value;
    else if (flag === "--prepare" && options.prepare!.length < 32 && parseAllowedSource(value)) options.prepare!.push(value);
    else if (flag === "--prepare-folder" && isAbsolute(value)) options.prepareFolder = value;
    else if (flag === "--grant") {
      const grant = value.split(",").filter((name): name is RemoteCapability => RemoteCapabilitySchema.safeParse(name).success);
      if (new Set(grant).size !== grant.length || grant.length !== value.split(",").length ||
          (grant.includes("run-agent") && !grant.includes("read"))) return null;
      options.grant = grant;
    } else if (flag === "--repository") {
      const split = value.indexOf("=");
      const id = value.slice(0, split), folder = value.slice(split + 1);
      if (split < 1 || !repositoryId.test(id) || !isAbsolute(folder) || options.repositories!.has(id) ||
          options.repositories!.size >= 16) return null;
      options.repositories!.set(id, folder);
    } else return null;
  }
  if (!options.origin || !options.root) return null;
  if (options.prepareFolder && !options.prepare!.length) return null;
  if (options.prepare!.length && !options.grant!.includes("create-workspace")) return null;
  // A Dev preview issues staging tickets only, so every host room is a staging room.
  options.target = { account: { origin: options.origin } };
  try { relayEndpoint(options.target); } catch { return null; }
  return options as Options;
}

// The saved room is sealed with the profile's unlock key, so only the owner's
// phrase can restart its connection or provision it again.
function roomCipher(unlock: Buffer, profileId: string) {
  return Buffer.from(hkdfSync("sha256", unlock, "zeros.host.relay-room.v1", profileId, 32));
}

function readRoom(root: string, key: Buffer, profileId: string): Room | null {
  const file = join(root, ROOM_FILE);
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let sealed: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) throw new Error();
    sealed = readFileSync(fd);
  } finally { closeSync(fd); }
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
  decipher.setAAD(Buffer.from("zeros.host.relay-room.v1\0" + profileId));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return room.parse(JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString()));
}

function writeRoom(root: string, key: Buffer, profileId: string, value: Room) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("zeros.host.relay-room.v1\0" + profileId));
  const body = Buffer.concat([cipher.update(JSON.stringify(room.parse(value))), cipher.final()]);
  const temp = join(root, "." + ROOM_FILE + "." + randomUUID() + ".tmp");
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, Buffer.concat([iv, cipher.getAuthTag(), body]));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { renameSync(temp, join(root, ROOM_FILE)); } catch (error) {
    try { unlinkSync(temp); } catch { /* the rename failed first */ }
    throw error;
  }
}

/**
 * The profile from `host init`, held until `release`, with an unlock key the
 * profile itself has confirmed. Holding it keeps a second run from reserving
 * or removing the same room concurrently. `--stored-unlock` reads the stored
 * key instead of asking for the phrase, and never prompts.
 */
async function unlockProfile(root: string, source: { phrase: string } | { stored: HostUnlockStoreDeps }) {
  const layout = hostProfileLayout(root);
  assertHostProfileIsolated(layout);
  assertNoDesktopOverlap(layout, captureDesktopRoots());
  assertHostRealPath(root);
  assertHostProfilePathsSafe(layout);
  if (!lstatSync(hostStateDbFile(layout)).isFile() || !lstatSync(hostLedgerMarkerFile(layout)).isFile()) throw new Error();
  const profile = openHostProfile({ root }, { expectRoot: lstatSync(root, { bigint: true }) });
  try {
    const id = readHostIdentity(profile.hostDb);
    if (!id) throw new Error();
    if ("stored" in source) {
      // Confirmed against the profile, and removed if the profile refuses it.
      const loaded = await storedUnlockFor(profile, source.stored);
      if (!loaded.ok) throw new Refused(loaded.message, unlockExitCode(loaded));
      return { profileId: id.profileId, profile, unlock: loaded.key, release: () => profile.release() };
    }
    const unlock = hostUnlockKey(source.phrase, id.profileId);
    try { protectedHostKeys(profile.hostDb, unlock, "resume").invitationKey.fill(0); } catch (error) {
      unlock.fill(0);
      throw error;
    }
    return { profileId: id.profileId, profile, unlock, release: () => profile.release() };
  } catch (error) {
    profile.release();
    throw error;
  }
}

export async function unlocked(options: Pick<Options, "root" | "storedUnlock">, deps: Pick<RelayHostDeps, "secret" | "unlockStore">) {
  let source: { phrase: string } | { stored: HostUnlockStoreDeps } = { stored: deps.unlockStore ?? {} };
  if (!options.storedUnlock) {
    const phrase = await (deps.secret ?? hiddenLine)("Host unlock phrase: ");
    if (phrase.length < 12 || phrase.length > 1024) throw new Refused("Host unavailable. Check the profile and unlock phrase.");
    source = { phrase };
  }
  try { return await unlockProfile(options.root, source); } catch (error) {
    if (error instanceof Refused) throw error;
    // Another run holding the profile lets go of it again; a service retries later.
    if (error instanceof HostProfileBusyError) throw new Refused("This host is already running. Stop it first.", SERVICE_EXIT.retryLater);
    // Unattended, a missing folder may be a disk not mounted yet, and a profile it refuses needs the owner.
    throw new Refused(error instanceof HostProfileRealPathError ? error.message
      : "Host unavailable. Run host init first, and check the profile and unlock phrase.",
      options.storedUnlock ? storedStartExit(options.root, error) : SERVICE_EXIT.failed);
  }
}

/**
 * Tells the owner why a run ended with `error`, and returns the service exit
 * code for it, so a service manager restarts only what can recover.
 */
export function failed(error: unknown, err: (line: string) => void, otherwise: string): number {
  if (error instanceof Refused) {
    err(error.message);
    return error.exit;
  }
  if (error instanceof CliLoginEnded) {
    // Signed out, replaced or refused: only a new `zeros login` continues.
    err(error.message || "The Zeros login ended. Run zeros login again.");
    return SERVICE_EXIT.needsSignIn;
  }
  if (error instanceof CliLoginPending) {
    err("The Zeros login could not be renewed yet. Retry later.");
    return SERVICE_EXIT.retryLater;
  }
  err(otherwise);
  return SERVICE_EXIT.failed;
}

function issuerPost(origin: string, path: "/issuer/reserve" | "/issuer/remove", signed: { body: string; proof: string }) {
  return fetch(origin + path, {
    method: "POST", redirect: "error", body: signed.body, signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/json", "X-Zeros-Issuer-Proof": signed.proof },
  });
}

/**
 * Whether Relay knows the room at all, whoever holds it. The probe carries
 * only the room ID: Relay answers 410 for an unknown room and refuses the
 * missing proof of a known one.
 */
async function roomKnown(target: TestRelayTarget, roomId: string) {
  const probe = Buffer.from(JSON.stringify({ roomId })).toString("base64url");
  const response = await fetch(relayEndpoint(target).origin + "/certificate", {
    redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: relayHeaders(target, "/certificate", { Authorization: "Bearer " + probe }),
  });
  await response.body?.cancel().catch(() => {});
  if (response.status === 410 && response.headers.get("x-relay-notice") === "room-unknown") return false;
  if (response.status === 401) return true;
  throw new Refused("Relay could not confirm the room. Retry later.", SERVICE_EXIT.retryLater);
}

/** Reserves with the issuer's signature, then has the issuer ticket what the Relay reserved. */
async function provision(account: VerifiedCliAccount, options: Options, saved: Room | null, save: (value: Room) => void, signal: AbortSignal) {
  const { origin } = relayEndpoint(options.target);
  const key = saved ? createPrivateKey({ key: Buffer.from(saved.key, "base64url"), format: "der", type: "pkcs8" })
    : generateDeviceKey().privateKey;
  const signer = deviceSigner(key);
  const roomId = saved?.roomId ?? randomToken(16);
  if (saved && !saved.expired) {
    const owner = enrolledAccount(options.root);
    if (owner && owner !== account.accountId)
      throw new Refused("Sign in with the account that reserved this host's Relay room.", SERVICE_EXIT.needsAttention);
  }
  const relay = async (action: "reserve" | "ticket" | "remove", input: unknown) => {
    signal.throwIfAborted();
    const reply = await account.relay(action, input);
    if (reply.status === 403) throw new Refused("This Zeros login cannot reserve a Relay room.", SERVICE_EXIT.needsAttention);
    if (reply.status !== 200) throw new Refused("Zeros did not issue a Relay room. Retry later.", SERVICE_EXIT.retryLater);
    return reply.data;
  };
  const reserve = async () => {
    const { request } = signedRequest.parse(await relay("reserve", { roomId, roomKey: signer.publicKey }));
    const response = await issuerPost(origin, "/issuer/reserve", request);
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      throw new Refused("Relay did not reserve a room.");
    }
    return await response.json() as { status?: unknown };
  };
  let reserved = await reserve();
  if (saved && reserved.status === "conflict") {
    // After expiry the conflict is the old binding, which Relay erases within minutes.
    if (saved.expired) throw new Refused("Relay is still removing this host's expired room. Retry in a few minutes.", SERVICE_EXIT.retryLater);
    // The slot may be binding after a failed registration, or registered with the reply lost.
    if (await roomKnown(options.target, roomId)) return saved;
    const { request } = signedRequest.parse(await relay("remove", { roomId, slot: saved.slot }));
    signal.throwIfAborted();
    const removed = await issuerPost(origin, "/issuer/remove", request);
    await removed.body?.cancel().catch(() => {});
    if (removed.status !== 204) throw new Refused("Relay could not release this reservation. Retry later.", SERVICE_EXIT.retryLater);
    reserved = await reserve();
  }
  if (reserved.status === "room-limit") throw new Refused("This account already has three Relay rooms.", SERVICE_EXIT.needsAttention);
  if (reserved.status === "ticket-limit") throw new Refused("Too many Relay reservations this hour. Retry later.", SERVICE_EXIT.retryLater);
  const { reservation: r } = reservation.parse(reserved);
  if (r.roomId !== roomId || r.roomKey !== signer.publicKey) throw new Refused("Relay reserved a different room.");
  const record: Room = {
    version: 1, origin: options.origin, roomId, slot: r.slot,
    key: key.export({ format: "der", type: "pkcs8" }).toString("base64url"), registered: false,
  };
  // Saved before registration: a crash after it still holds the key that owns the room.
  save(record);
  recordEnrolledAccount(options.root, account.accountId);
  const { ticket, expiresAt } = ticketReply.parse(await relay("ticket", { roomId, roomKey: signer.publicKey, slot: r.slot, issuedAt: r.issuedAt }));
  await registerDevRoom({ enabled: true, ...options.target, roomId, slot: r.slot, roomKey: signer, token: randomToken(32),
    runtimeDir: "", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }, ticket, expiresAt);
  return { ...record, registered: true };
}

/** The host's own reason, written for its owner. */
class HostRefusal extends Refused {}

// The child refuses a command that arrives while another runs, so the
// connection and pairing loops take turns. A waiter settles on its reply,
// its timeout or the child's exit, so polling retains nothing per command.
function childAdmin(child: ChildProcess) {
  const waiting = new Map<string, (reply: Record<string, unknown> | null) => void>();
  child.on("message", (message: Record<string, unknown>) => {
    if (message?.channel === "host-admin" && typeof message.id === "string") waiting.get(message.id)?.(message);
  });
  const exited = new Promise<void>(resolve => {
    const end = () => {
      for (const settle of waiting.values()) settle(null);
      resolve();
    };
    child.once("exit", end);
    // A child that never started reports only this error.
    child.on("error", () => { if (child.pid === undefined) end(); });
  });
  let turn: Promise<unknown> = Promise.resolve();
  const run = async (action: string, payload: Record<string, unknown>) => {
    if (!child.connected || child.exitCode !== null || child.signalCode !== null) throw new Refused("The host stopped.");
    const id = randomUUID();
    const reply = new Promise<Record<string, unknown> | null>(resolve => waiting.set(id, resolve));
    const timeout = setTimeout(() => waiting.get(id)?.(null), 30_000);
    try {
      child.send({ channel: "host-admin", id, action, ...payload }, error => { if (error) waiting.get(id)?.(null); });
    } catch { waiting.get(id)?.(null); }
    const result = await reply;
    clearTimeout(timeout);
    waiting.delete(id);
    if (!result?.ok) throw typeof result?.message === "string" ? new HostRefusal(result.message) : new Refused("The host refused " + action + ".");
    return result;
  };
  return {
    exited,
    send(action: string, payload: Record<string, unknown> = {}) {
      const next = turn.then(() => run(action, payload));
      turn = next.catch(() => {});
      return next;
    },
  };
}

function lineReader(deps: RelayHostDeps) {
  if (deps.lines) {
    const iterator = deps.lines[Symbol.asyncIterator]();
    return { next: () => iterator.next().then(next => next.done ? null : next.value), close() {}, cancel() {} };
  }
  // A line typed while nothing is asked is dropped, so a stray Enter cannot
  // answer a later pairing request.
  const terminal = createInterface({ input: process.stdin, terminal: false });
  let waiting: ((line: string | null) => void) | undefined, closed = false;
  terminal.on("line", line => { waiting?.(line); waiting = undefined; });
  terminal.once("close", () => { closed = true; waiting?.(null); waiting = undefined; });
  return {
    next: () => closed ? Promise.resolve(null) : new Promise<string | null>(resolve => { waiting = resolve; }),
    close: () => terminal.close(),
    cancel: () => { waiting?.(null); waiting = undefined; },
  };
}

export async function runRelayHost(args: readonly string[], deps: RelayHostDeps = {}): Promise<number> {
  const out = deps.out ?? console.log, err = deps.err ?? console.error;
  const options = parse(args);
  if (!options) { err(RELAY_HOST_USAGE); return 2; }
  const stop = new AbortController();
  const signals = deps.signal ? [] : (["SIGINT", "SIGTERM"] as const);
  const abort = () => stop.abort();
  for (const name of signals) process.once(name, abort);
  deps.signal?.addEventListener("abort", abort, { once: true });
  if (deps.signal?.aborted) abort();
  let unlock: Buffer | undefined;
  // Kept for the run, so a room Relay no longer knows can be marked for
  // registering again. It seals only the room record, whose key the run
  // already holds.
  let roomKey: Buffer | undefined;
  let child: ChildProcess | undefined;
  try {
    const opened = await unlocked(options, deps);
    unlock = opened.unlock;
    const { profileId } = opened;
    roomKey = roomCipher(unlock, profileId);
    let saved: Room | null;
    try {
      saved = readRoom(options.root, roomKey, profileId);
      if (saved && saved.origin !== options.origin) throw new Refused("This profile's Relay room uses a different Relay.", SERVICE_EXIT.needsAttention);
      if (!saved?.registered) {
        if (saved?.expired && (!options.lease || options.storedUnlock)) throw new Refused(ROOM_GONE, RELAY_ROOM_GONE_EXIT);
        if (!options.lease) {
          throw new Refused("To reserve a Relay room, add --preview <slot>/<lease> and sign in with zeros login.", SERVICE_EXIT.needsAttention);
        }
        // Reserving signs in with the CLI login, which asks for its own phrase.
        if (options.storedUnlock) {
          throw new Refused("This host has no Relay room yet. Start it once in a terminal with --preview <slot>/<lease> " +
            "to reserve one; --stored-unlock never asks for a phrase.", SERVICE_EXIT.needsAttention);
        }
        const prior = saved;
        const save = (value: Room) => writeRoom(options.root, roomKey!, profileId, value);
        let provisioned: Room | undefined;
        const code = await runCliAccount(["whoami", "--preview", options.lease], { ...deps.account, out: line => err(line) }, async account => {
          provisioned = await provision(account, options, prior, save, stop.signal);
          return 0;
        });
        if (code !== 0 || !provisioned) return 1;
        if (provisioned.registered) save(provisioned);
        saved = provisioned;
        if (saved.registered) out(prior?.expired ? "Registered this host's Relay room again." : "Reserved a Relay room for this host.");
      }
    } finally { opened.release(); }
    const signer = deviceSigner(createPrivateKey({ key: Buffer.from(saved.key, "base64url"), format: "der", type: "pkcs8" }));
    const { environment } = relayEndpoint(options.target);
    const token = randomToken(32);
    // Its own process group on macOS and Linux: Ctrl-C reaches only this
    // parent, which then stops the host in order.
    child = fork(deps.launch?.file ?? ownProgram(), ["host", "relay"], {
      serialization: "advanced", stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: deps.launch?.execArgv ?? process.execArgv,
      detached: process.platform !== "win32",
    });
    const admin = childAdmin(child);
    const link = new RelayChildLink(child);
    const started = await admin.send("start", { mode: "resume", root: options.root, unlock, token, environment,
      roomId: saved.roomId, roomKey: signer.publicKey, terminal: options.terminal,
      ...(options.ownWorkspaces && { ownWorkspaces: true }) });
    unlock.fill(0);
    unlock = undefined;
    const hostId = String((started.identity as { hostId?: unknown } | undefined)?.hostId ?? "");
    for (const [id, folder] of options.repositories) {
      try { await admin.send("approve-repository", { repositoryId: id, root: folder }); }
      catch (error) { err(`Repository ${id} was not approved. ${error instanceof HostRefusal ? error.message : "The host did not answer."}`); }
    }
    if (options.prepare.length) {
      const chosen = (await admin.send("preparation-folder", options.prepareFolder ? { folder: options.prepareFolder } : {}).catch(() => null))
        ?.preparation as { folder: string | null; usable: boolean } | undefined;
      if (!chosen?.usable) err(chosen && !options.prepareFolder ? "No device can bring a repository yet: add --prepare-folder <folder> to choose where they go."
        : "The clone folder can't be used. It must exist, belong to this account alone and be outside the host profile.");
    }
    const pairs = options.repositories.size > 0 || options.prepare.length > 0;
    let connected = false, gone = false, unconfirmed = false;
    const room = { enabled: true, ...options.target, roomId: saved.roomId, slot: saved.slot, roomKey: signer, token,
      link, runtimeDir: "", signal: stop.signal };
    const record = saved;
    const supervise = (async () => {
      let announced = false, lost = false, skewed = false;
      const retry = new RelayRetry(deps.random);
      while (!stop.signal.aborted) {
        let connector: RelayConnector | undefined;
        let attempt: RelayAttempt = { kind: "failed" };
        try {
          connector = await RelayConnector.connect(room);
          await admin.send("publish");
          if (!record.registered) {
            writeRoom(options.root, roomKey!, profileId, { ...record, registered: true });
            record.registered = true;
          }
          connected = true;
          attempt = { kind: "connected" };
          if (!announced) out(`Host ${hostId} is online through Relay.` +
            (pairs ? "" : " To pair a device, restart with --repository <id>=<folder>, or let one bring its own with --prepare <address>."));
          else if (lost) out("Reconnected to Relay.");
          announced = true;
          lost = false;
          await connector.ended;
        } catch (error) {
          connector?.stop();
          if (error instanceof RelayRefusedError) attempt = { kind: "refused", status: error.status, notice: error.notice };
          if (error instanceof RelayRefusedError && error.status === 410 && error.notice === "room-unknown") {
            if (!record.registered) {
              err("Relay has not confirmed this reservation. Retry with --preview <slot>/<lease>.");
              unconfirmed = true;
              stop.abort();
              break;
            }
            // The room expired or was removed. The child holds the profile while this is written.
            // If the write fails, the next start meets the same answer and stops here again.
            try { writeRoom(options.root, roomKey!, profileId, { ...record, registered: false, expired: true }); } catch { /* as above */ }
            err(ROOM_GONE);
            gone = true;
            stop.abort();
            break;
          }
          const skew = error instanceof RelayRefusedError && error.status === 401 ? clockSkew(error.skewMs) : undefined;
          if (skew && !skewed) {
            skewed = true;
            const seconds = Math.round(Math.abs((error as RelayRefusedError).skewMs!) / 1000);
            err(`This computer's clock is about ${seconds} seconds ${skew} of Relay's, so Relay refuses this host. ` +
              "Correct the clock; the host keeps retrying.");
            lost = true;
          }
        }
        connected = false;
        if (stop.signal.aborted) break;
        if (!lost) err("Relay connection lost. Retrying.");
        lost = true;
        await sleep(retry.next(attempt), undefined, { signal: stop.signal }).catch(() => {});
      }
    })();
    const reader = lineReader(deps);
    const stopped = new Promise<null>(resolve => stop.signal.addEventListener("abort", () => resolve(null), { once: true }));
    const repositories = Object.fromEntries([...options.repositories.keys()].map(id => [id, options.grant]));
    const preparation = options.prepare.length ? { sources: options.prepare, capabilities: options.grant } : undefined;
    const summary = [
      ...[...options.repositories.keys()].map(id => `${id} (${options.grant.join(", ")})`),
      ...(preparation ? [`repositories it brings from ${preparation.sources.join(", ")} (${options.grant.join(", ")})`] : []),
    ].join("; ");
    const decide = async (offer: Offer) => {
      out(`Pairing request from "${offer.name}", device key ${deviceKeyFingerprint(String(offer.controllerKey))}, for ${summary}.`);
      if (options.ownWorkspaces) out(OWN_WORKSPACES_NOTICE);
      out("Type the 6-character code shown on that device to approve it, or press Enter to refuse.");
      // `zeros host` in another terminal can answer the same request through the admin channel.
      const asked = new AbortController();
      const elsewhere = (async () => {
        while (!asked.signal.aborted) {
          await sleep(1000, undefined, { signal: asked.signal }).catch(() => {});
          if (asked.signal.aborted) break;
          const current = (await admin.send("review").catch(() => undefined))?.offer as Offer | undefined;
          if (!asked.signal.aborted && current?.invitationId !== offer.invitationId) return true;
        }
        return false;
      })();
      const line = await Promise.race([reader.next(), stopped, elsewhere]);
      asked.abort();
      if (stop.signal.aborted) return;
      if (line === true) {
        reader.cancel();
        out("That pairing request was answered from another terminal, or it ended.");
        return;
      }
      const code = normalizeCode(typeof line === "string" ? line : "");
      let why = code ? "the code did not match, or the device disconnected. Someone else may be in the middle of this connection." : "";
      if (code) {
        try {
          const approved = await admin.send("approve", { pairingId: offer.pairingId, code, repositories, ...(preparation && { preparation }) });
          if (typeof approved.outdated === "string") {
            await admin.send("refuse", { invitationId: offer.invitationId }).catch(() => {});
            err(`Pairing refused: ${approved.outdated}`);
            return;
          }
          out("Approved device " + String(approved.controllerId) + ".");
          await askFullTerminal({
            device: `"${offer.name}"`, capabilities: options.grant, enrolled: approved.enrolled === true, out,
            ask: async question => {
              out(question);
              return await Promise.race([reader.next(), stopped]);
            },
            allow: () => admin.send("full-terminal", { controllerId: approved.controllerId }).then(() => true),
          });
          return;
        } catch (error) {
          // Refused below, as a mismatched code must be.
          if (error instanceof HostRefusal) why = error.message;
        }
      }
      await admin.send("refuse", { invitationId: offer.invitationId }).catch(() => {});
      err(why ? `Pairing refused: ${why}` : "Pairing refused.");
    };
    const pairing = (async () => {
      if (!pairs) return;
      let invitedAt = -Infinity;
      while (!stop.signal.aborted && child!.exitCode === null) {
        try {
          const offer = connected ? (await admin.send("review")).offer as Offer | undefined : undefined;
          if (offer?.state === "connected" && offer.confirmed) {
            await decide(offer);
            invitedAt = -Infinity;
          } else if (connected && !offer && Date.now() - invitedAt >= INVITATION_LIFE) {
            const { invitation } = await admin.send("invite");
            out("Pairing invitation for one device, valid for 10 minutes:");
            out(JSON.stringify(invitation));
            invitedAt = Date.now();
          }
        } catch {
          // The child refused or stopped. Its exit ends the run; anything else is retried.
        }
        await sleep(1000, undefined, { signal: stop.signal }).catch(() => {});
      }
    })();
    await Promise.race([stopped, admin.exited]);
    stop.abort();
    reader.close();
    await Promise.allSettled([supervise, pairing]);
    if (child.connected) child.disconnect();
    const kill = setTimeout(() => child?.kill(), 6000);
    await admin.exited;
    clearTimeout(kill);
    link.close();
    if (unconfirmed) return SERVICE_EXIT.retryLater;
    if (gone) return RELAY_ROOM_GONE_EXIT;
    return child.exitCode === 0 ? 0 : 1;
  } catch (error) {
    if (child && child.exitCode === null) child.kill();
    return failed(error, err, "Relay host unavailable.");
  } finally {
    unlock?.fill(0);
    roomKey?.fill(0);
    for (const name of signals) process.off(name, abort);
    deps.signal?.removeEventListener("abort", abort);
  }
}

/**
 * Prints a re-entry invitation from the running Relay host: a device this host
 * already knows uses it to receive new passes for its existing grant, as after
 * the room was registered again. It cannot pair a new device, so the host asks
 * no one to approve it.
 */
export async function inviteRelayDevice(args: readonly string[], deps: Pick<RelayHostDeps, "out" | "err"> & { prompt?: (question: string) => Promise<string> } = {}): Promise<number> {
  const out = deps.out ?? console.log, err = deps.err ?? console.error;
  const at = args.indexOf("--profile"), root = at < 0 ? undefined : args[at + 1];
  const app = args.length === 1 && args[0] === "--app";
  if ((args.length === 0 || app || (args.length === 2 && at === 0 && root && isAbsolute(root))) &&
      (deps.prompt || (process.stdin.isTTY && process.stdout.isTTY)))
    return inviteMachine(root, { out, err, prompt: deps.prompt }, app);
  if (args.length !== 3 || !args.includes("--reentry") || at < 0 || !root || !isAbsolute(root)) { err(RELAY_INVITE_USAGE); return 2; }
  try {
    const reply = await callHostAdmin(root, { op: "relay.invite", mode: "reentry" });
    if (!reply.ok || !("invitation" in reply)) {
      err(reply.ok || reply.reason !== "not-available" ? "The host did not issue an invitation. Retry once it is online."
        : "This host does not use Relay.");
      return 1;
    }
    out("Re-entry invitation for a device already paired with this host, valid for 10 minutes. Paste it into that device's pairing screen:");
    out(JSON.stringify(reply.invitation));
    return 0;
  } catch (error) {
    err(error instanceof HostNotRunningError ? "No Relay host is running for this profile. Start it with host start --relay first."
      : "The host did not issue an invitation. Retry once it is online.");
    return 1;
  }
}

/** Frees one of the account's rooms. Devices paired through it can no longer reach this host. */
export async function removeRelayRoom(args: readonly string[], deps: RelayHostDeps = {}): Promise<number> {
  const out = deps.out ?? console.log, err = deps.err ?? console.error;
  // Exactly --relay, --profile and --preview, and optionally --stored-unlock.
  const options = parse(args);
  if (!options?.lease || args.length !== (options.storedUnlock ? 7 : 6)) {
    err(RELAY_REMOVE_USAGE);
    return 2;
  }
  const { lease, root } = options;
  let unlock: Buffer | undefined;
  try {
    const opened = await unlocked(options, deps);
    unlock = opened.unlock;
    let gone = false;
    try {
      const key = roomCipher(unlock, opened.profileId);
      let saved: Room | null;
      try { saved = readRoom(root, key, opened.profileId); } finally { key.fill(0); }
      if (!saved) throw new Refused("This profile has no Relay room.", SERVICE_EXIT.needsAttention);
      if (saved.origin !== options.origin) throw new Refused("This profile's Relay room uses a different Relay.", SERVICE_EXIT.needsAttention);
      unlock.fill(0);
      unlock = undefined;
      const { origin } = relayEndpoint(options.target);
      const code = await runCliAccount(["whoami", "--preview", lease], { ...deps.account, out: line => err(line) }, async account => {
        const reply = await account.relay("remove", { roomId: saved.roomId, slot: saved.slot });
        if (reply.status === 403) throw new Refused("This Zeros login cannot manage Relay rooms.", SERVICE_EXIT.needsAttention);
        if (reply.status !== 200) throw new Refused("Zeros did not sign the removal. Retry later.", SERVICE_EXIT.retryLater);
        const response = await issuerPost(origin, "/issuer/remove", signedRequest.parse(reply.data).request);
        await response.body?.cancel().catch(() => {});
        // 404: this login holds no such room. Only a room Relay no longer knows, as after expiry, is forgotten here.
        if (response.status === 404 && await roomKnown(options.target, saved.roomId))
          throw new Refused("Relay keeps this room for another Zeros login. Sign in with the account that reserved it.", SERVICE_EXIT.needsAttention);
        if (response.status !== 204 && response.status !== 404) throw new Refused("Relay did not remove the room. Retry later.", SERVICE_EXIT.retryLater);
        gone = response.status === 404;
        unlinkSync(join(root, ROOM_FILE));
        return 0;
      });
      if (code !== 0) return 1;
    } finally { opened.release(); }
    out(gone ? "Relay no longer had this host's room, so this profile no longer records it."
      : "Removed this host's Relay room. Devices paired through it can no longer reach this host.");
    return 0;
  } catch (error) {
    return failed(error, err, "Relay room removal unavailable.");
  } finally {
    unlock?.fill(0);
  }
}
