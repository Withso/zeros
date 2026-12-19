// Internal builds only. The owner's terminal is this host's only admin
// channel: the child opens no socket, and no controller can approve itself.
import { fork, type ChildProcess } from "node:child_process";
import { createCipheriv, createDecipheriv, createPrivateKey, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { RemoteCapabilitySchema } from "@zeros/protocol/remote-host";
import { encoded, randomToken } from "@zeros/protocol/relay/credentials";
import { registerDevRoom, RelayConnector } from "../../../electron/remote-hosts/relay-connector";
import { relayEndpoint, type TestRelayTarget } from "../../../electron/remote-hosts/relay-target";
import { runCliAccount, type CliAccountDependencies, type VerifiedCliAccount } from "../../cli-account";
import { hiddenLine } from "../../cli-vault";
import { RelayChildLink } from "../transport/relay-child";
import { deviceSigner, generateDeviceKey } from "./device-keys";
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
import { openHostProfile } from "./start";

export const RELAY_HOST_USAGE = "Expected host start --relay <origin> --profile <folder> [--preview <slot>/<lease>] " +
  "[--repository <id>=<folder>]... [--grant <capability,...>] [--terminal]";
export const RELAY_REMOVE_USAGE = "Expected host remove-room --relay <origin> --profile <folder> --preview <slot>/<lease>";
const ROOM_FILE = "relay-room";
const repositoryId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const lease = /^zd-(?:[1-9][0-9]?|[a-z0-9]{8})\/[0-9a-f]{12}$/;
const room = z.strictObject({
  version: z.literal(1), origin: z.string().max(256), roomId: encoded(16), slot: encoded(16),
  key: z.string().min(1).max(512), registered: z.boolean(),
});
type Room = z.infer<typeof room>;
const reservation = z.strictObject({
  status: z.literal("issued"),
  reservation: z.strictObject({ owner: encoded(32), roomId: encoded(16), roomKey: encoded(32), slot: encoded(16), issuedAt: z.int().positive() }),
});
const signedRequest = z.strictObject({ request: z.strictObject({ body: z.string().max(1024), proof: z.string().length(86) }) });
const ticketReply = z.strictObject({ ticket: z.string().max(1024), expiresAt: z.int().positive() });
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
  /** What runs `host relay`: the parent's own signed launcher and flags by default. */
  launch?: { file: string; execArgv: string[] };
  signal?: AbortSignal;
};
type Options = {
  target: TestRelayTarget; origin: string; root: string; lease?: string; terminal: boolean;
  repositories: Map<string, string>; grant: string[];
};
class Refused extends Error {}

function parse(args: readonly string[]): Options | null {
  const seen = new Set<string>();
  const options: Partial<Options> = { terminal: false, repositories: new Map(), grant: ["read"] };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === "--terminal") {
      if (options.terminal) return null;
      options.terminal = true;
      continue;
    }
    const value = args[++i];
    if (value === undefined || (flag !== "--repository" && seen.has(flag))) return null;
    seen.add(flag);
    if (flag === "--relay") options.origin = value;
    else if (flag === "--profile" && isAbsolute(value)) options.root = value;
    else if (flag === "--preview" && lease.test(value)) options.lease = value;
    else if (flag === "--grant") {
      const grant = value.split(",");
      if (new Set(grant).size !== grant.length || !grant.every(c => RemoteCapabilitySchema.safeParse(c).success) ||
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

function readRoom(root: string, unlock: Buffer, profileId: string): Room | null {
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
  const key = roomCipher(unlock, profileId);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
    decipher.setAAD(Buffer.from("zeros.host.relay-room.v1\0" + profileId));
    decipher.setAuthTag(sealed.subarray(12, 28));
    return room.parse(JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString()));
  } finally { key.fill(0); }
}

function writeRoom(root: string, unlock: Buffer, profileId: string, value: Room) {
  const key = roomCipher(unlock, profileId);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("zeros.host.relay-room.v1\0" + profileId));
  const body = Buffer.concat([cipher.update(JSON.stringify(room.parse(value))), cipher.final()]);
  key.fill(0);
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
 * or removing the same room concurrently.
 */
function unlockProfile(root: string, phrase: string) {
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
    const unlock = hostUnlockKey(phrase, id.profileId);
    try { protectedHostKeys(profile.hostDb, unlock, "resume").invitationKey.fill(0); } catch (error) {
      unlock.fill(0);
      throw error;
    }
    return { profileId: id.profileId, unlock, release: () => profile.release() };
  } catch (error) {
    profile.release();
    throw error;
  }
}

function unlocked(root: string, phrase: string) {
  if (phrase.length < 12 || phrase.length > 1024) throw new Refused("Host unavailable. Check the profile and unlock phrase.");
  try { return unlockProfile(root, phrase); } catch (error) {
    throw new Refused(error instanceof HostProfileRealPathError ? error.message
      : error instanceof HostProfileBusyError ? "This host is already running. Stop it first."
      : "Host unavailable. Run host init first, and check the profile and unlock phrase.");
  }
}

function issuerPost(origin: string, path: "/issuer/reserve" | "/issuer/remove", signed: { body: string; proof: string }) {
  return fetch(origin + path, {
    method: "POST", redirect: "error", body: signed.body, signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/json", "X-Zeros-Issuer-Proof": signed.proof },
  });
}

/** Reserves with the issuer's signature, then has the issuer ticket what the Relay reserved. */
async function provision(account: VerifiedCliAccount, options: Options, saved: Room | null, save: (value: Room) => void) {
  const { origin } = relayEndpoint(options.target);
  const key = saved ? createPrivateKey({ key: Buffer.from(saved.key, "base64url"), format: "der", type: "pkcs8" })
    : generateDeviceKey().privateKey;
  const signer = deviceSigner(key);
  const roomId = saved?.roomId ?? randomToken(16);
  const relay = async (action: "reserve" | "ticket", input: unknown) => {
    const reply = await account.relay(action, input);
    if (reply.status === 403) throw new Refused("This Zeros login cannot reserve a Relay room.");
    if (reply.status !== 200) throw new Refused("Zeros did not issue a Relay room. Retry later.");
    return reply.data;
  };
  const { request } = signedRequest.parse(await relay("reserve", { roomId, roomKey: signer.publicKey }));
  const response = await issuerPost(origin, "/issuer/reserve", request);
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new Refused("Relay did not reserve a room.");
  }
  const reserved = await response.json() as { status?: unknown };
  // A conflict for the saved room means an earlier run registered it before it could record that.
  if (saved && reserved.status === "conflict") return { ...saved, registered: true };
  if (reserved.status === "room-limit") throw new Refused("This account already has three Relay rooms.");
  if (reserved.status === "ticket-limit") throw new Refused("Too many Relay reservations this hour. Retry later.");
  const { reservation: r } = reservation.parse(reserved);
  if (r.roomId !== roomId || r.roomKey !== signer.publicKey) throw new Refused("Relay reserved a different room.");
  const record: Room = {
    version: 1, origin: options.origin, roomId, slot: r.slot,
    key: key.export({ format: "der", type: "pkcs8" }).toString("base64url"), registered: false,
  };
  // Saved before registration: a crash after it still holds the key that owns the room.
  save(record);
  const { ticket } = ticketReply.parse(await relay("ticket", { roomId, roomKey: signer.publicKey, slot: r.slot, issuedAt: r.issuedAt }));
  await registerDevRoom({ enabled: true, ...options.target, roomId, slot: r.slot, roomKey: signer, token: randomToken(32),
    runtimeDir: "", signal: AbortSignal.timeout(15_000) }, ticket);
  return { ...record, registered: true };
}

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
    if (!result?.ok) throw new Refused("The host refused " + action + ".");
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
  let child: ChildProcess | undefined;
  try {
    const opened = unlocked(options.root, await (deps.secret ?? hiddenLine)("Host unlock phrase: "));
    unlock = opened.unlock;
    let saved: Room | null;
    try {
      const { profileId } = opened;
      saved = readRoom(options.root, unlock, profileId);
      if (saved && saved.origin !== options.origin) throw new Refused("This profile's Relay room uses a different Relay.");
      if (!saved?.registered) {
        if (!options.lease) throw new Refused("To reserve a Relay room, add --preview <slot>/<lease> and sign in with zeros login.");
        const prior = saved;
        const save = (value: Room) => writeRoom(options.root, unlock!, profileId, value);
        let provisioned: Room | undefined;
        const code = await runCliAccount(["whoami", "--preview", options.lease], { ...deps.account, out: line => err(line) }, async account => {
          provisioned = await provision(account, options, prior, save);
          return 0;
        });
        if (code !== 0 || !provisioned) return 1;
        save(provisioned);
        saved = provisioned;
        out("Reserved a Relay room for this host.");
      }
    } finally { opened.release(); }
    const signer = deviceSigner(createPrivateKey({ key: Buffer.from(saved.key, "base64url"), format: "der", type: "pkcs8" }));
    const { environment } = relayEndpoint(options.target);
    const token = randomToken(32);
    // Its own process group on macOS and Linux: Ctrl-C reaches only this
    // parent, which then stops the host in order.
    child = fork(deps.launch?.file ?? process.argv[1]!, ["host", "relay"], {
      serialization: "advanced", stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: deps.launch?.execArgv ?? process.execArgv,
      detached: process.platform !== "win32",
    });
    const admin = childAdmin(child);
    const link = new RelayChildLink(child);
    const started = await admin.send("start", { mode: "resume", root: options.root, unlock, token, environment,
      roomId: saved.roomId, roomKey: signer.publicKey, terminal: options.terminal });
    unlock.fill(0);
    unlock = undefined;
    const hostId = String((started.identity as { hostId?: unknown } | undefined)?.hostId ?? "");
    for (const [id, folder] of options.repositories) {
      try { await admin.send("approve-repository", { repositoryId: id, root: folder }); }
      catch { err(`Repository ${id} was not approved. It may already be approved, or the folder is not a Git checkout.`); }
    }
    let connected = false;
    const room = { enabled: true, ...options.target, roomId: saved.roomId, slot: saved.slot, roomKey: signer, token,
      link, runtimeDir: "", signal: stop.signal };
    const supervise = (async () => {
      let announced = false, lost = false;
      for (let delay = 1000; !stop.signal.aborted;) {
        let connector: RelayConnector | undefined;
        try {
          connector = await RelayConnector.connect(room);
          await admin.send("publish");
          connected = true;
          delay = 1000;
          if (!announced) out(`Host ${hostId} is online through Relay.` +
            (options.repositories.size ? "" : " To pair a device, restart with --repository <id>=<folder>."));
          else if (lost) out("Reconnected to Relay.");
          announced = true;
          lost = false;
          await connector.ended;
        } catch { connector?.stop(); }
        connected = false;
        if (stop.signal.aborted) break;
        if (!lost) err("Relay connection lost. Retrying.");
        lost = true;
        await sleep(delay, undefined, { signal: stop.signal }).catch(() => {});
        delay = Math.min(delay * 3, 30_000);
      }
    })();
    const reader = lineReader(deps);
    const stopped = new Promise<null>(resolve => stop.signal.addEventListener("abort", () => resolve(null), { once: true }));
    const repositories = Object.fromEntries([...options.repositories.keys()].map(id => [id, options.grant]));
    const summary = [...options.repositories.keys()].map(id => `${id} (${options.grant.join(", ")})`).join("; ");
    const decide = async (offer: Offer) => {
      out(`Pairing request from "${offer.name}", device key ${deviceKeyFingerprint(String(offer.controllerKey))}, for ${summary}.`);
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
      if (code) {
        try {
          const approved = await admin.send("approve", { pairingId: offer.pairingId, code, repositories });
          out("Approved device " + String(approved.controllerId) + ".");
          return;
        } catch { /* refused below, as a mismatched code must be */ }
      }
      await admin.send("refuse", { invitationId: offer.invitationId }).catch(() => {});
      err(code ? "Pairing refused: the code did not match, or the device disconnected. Someone else may be in the middle of this connection."
        : "Pairing refused.");
    };
    const pairing = (async () => {
      if (!options.repositories.size) return;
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
    return child.exitCode === 0 ? 0 : 1;
  } catch (error) {
    err(error instanceof Refused ? error.message : "Relay host unavailable.");
    if (child && child.exitCode === null) child.kill();
    return 1;
  } finally {
    unlock?.fill(0);
    for (const name of signals) process.off(name, abort);
    deps.signal?.removeEventListener("abort", abort);
  }
}

/** Frees one of the account's rooms. Devices paired through it can no longer reach this host. */
export async function removeRelayRoom(args: readonly string[], deps: RelayHostDeps = {}): Promise<number> {
  const out = deps.out ?? console.log, err = deps.err ?? console.error;
  const options = args.length === 6 ? parse(args) : null;
  if (!options?.lease) { err(RELAY_REMOVE_USAGE); return 2; }
  const { lease, root } = options;
  let unlock: Buffer | undefined;
  try {
    const opened = unlocked(root, await (deps.secret ?? hiddenLine)("Host unlock phrase: "));
    unlock = opened.unlock;
    try {
      const saved = readRoom(root, unlock, opened.profileId);
      if (!saved) throw new Refused("This profile has no Relay room.");
      if (saved.origin !== options.origin) throw new Refused("This profile's Relay room uses a different Relay.");
      unlock.fill(0);
      unlock = undefined;
      const { origin } = relayEndpoint(options.target);
      const code = await runCliAccount(["whoami", "--preview", lease], { ...deps.account, out: line => err(line) }, async account => {
        const reply = await account.relay("remove", { roomId: saved.roomId, slot: saved.slot });
        if (reply.status === 403) throw new Refused("This Zeros login cannot manage Relay rooms.");
        if (reply.status !== 200) throw new Refused("Zeros did not sign the removal. Retry later.");
        const response = await issuerPost(origin, "/issuer/remove", signedRequest.parse(reply.data).request);
        await response.body?.cancel().catch(() => {});
        if (response.status !== 204) throw new Refused("Relay did not remove the room. Retry later.");
        unlinkSync(join(root, ROOM_FILE));
        return 0;
      });
      if (code !== 0) return 1;
    } finally { opened.release(); }
    out("Removed this host's Relay room. Devices paired through it can no longer reach this host.");
    return 0;
  } catch (error) {
    err(error instanceof Refused ? error.message : "Relay room removal unavailable.");
    return 1;
  } finally {
    unlock?.fill(0);
  }
}
