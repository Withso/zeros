import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
  type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { z } from "zod";
import { LOCAL_COMMAND_DEVICE_HEADERS as headers } from "@zeros/protocol/local-commands";
import { SYNC_REPOSITORY_CLOSE_CODE, SyncGrantReplySchema, SyncRepositoryGrantReplySchema, SyncRepositoryListSchema,
  syncRepositoryRefusal, type SyncRepository, type SyncRepositoryRefusal } from "@zeros/protocol/workspace-sync";
import { DirectSyncConnection, SyncConnectError, type DirectDeps, type SyncSocket } from "../electron/workspace-sync/connection";
import { SyncEngine, SyncChangedError, type SyncResult } from "../electron/workspace-sync/engine";
import { SyncRootError } from "../electron/workspace-sync/engine-errors";
import { PROJECT_INDEX, ProjectIndexSchema, type ProjectIndex } from "../electron/workspace-sync/project-index";
import type { SyncProblem } from "../electron/workspace-sync/paths";
import { runCloudCopy, type CopyOptions } from "./cli-cloud-copy";
import { CliLoginEnded, CliLoginPending, LOGIN_EXPIRED, loginEndingNotice, runCliAccount, type VerifiedCliAccount } from "./cli-account";
import { mirrorRunLock as vaultMirrorLock } from "./cli-vault";
import {
  assertHostProfileIsolated, assertNoDesktopOverlap, canonicalHostPath, captureDesktopRoots, hostProfileLayout,
} from "./engine/host/profile";
import { matchRecordedFolder, persistentIdentityOf, systemIdentityPlatform } from "./engine/host/persistent-identity";
import { HostProfileBusyError } from "./engine/host/profile-lock";
import { SERVICE_EXIT } from "./engine/host/service-exit";
import { assertWindowsStorage, createPrivateWindowsProfile } from "./engine/host/windows-profile";
import { atPlace, builtPlace, wordsHere } from "./cli-place";

const binding = z.strictObject({ deviceId: z.uuid(), registrationId: z.uuid(), instanceId: z.uuid() });
const usage = wordsHere([
  "zeros connect --cloud <workspace-id> --preview <slot>/<lease> --folder <absolute-folder> [--once] [--remember|--resume] [--stored-unlock]",
  "zeros connect --cloud <workspace-id> --preview <slot>/<lease> --folder <absolute-folder> --service [--stored-unlock]",
  "zeros connect --cloud <source-id> --preview <slot>/<lease> --to-cloud <destination-id> --file <relative-text-path> [--file <path> ...] [--once]",
  "zeros disconnect --cloud <workspace-id> --preview <slot>/<lease> [--stored-unlock]",
].join("\n"));
/** `renewMs`: how often an open sync socket renews its grant (30 seconds; shorter in tests). */
/** `stdin`: the supervisor's pipe for STOP_ON_STDIN_CLOSE (process.stdin; a stream in tests). */
type Dependencies = CopyOptions & Partial<Pick<DirectDeps, "dial" | "renewMs">> & { signal?: AbortSignal; stdin?: NodeJS.ReadableStream };
/** The line a service mirror prints once it is syncing. A supervisor that waits for readiness matches it exactly. */
export const MIRROR_CONNECTED = "Cloud mirror connected.";
/** For a service supervisor only, after `--service` and before `--stored-unlock`: the end of stdin stops the run as
 * SIGTERM does, keeping its registration. Windows has no SIGTERM, and a supervisor that dies closes the pipe, so its
 * orphaned mirror stops too. Never implied by `--service`: a service manager may give stdin /dev/null. */
export const STOP_ON_STDIN_CLOSE = "--stop-on-stdin-close";
/** Status lines a service mirror prints once per change, each a whole line: a supervisor matches them, never a copy. */
export const MIRROR_INTERRUPTED = "Cloud mirror interrupted. Retrying.";
export const MIRROR_WAITING = "Cloud workspace is not running. Waiting for it to start.";
export const MIRROR_RESUMED = "Cloud mirror resumed.";
/** Printed once by a service mirror as its first pull starts: a long catch-up is work, not a hang. */
export const MIRROR_SYNCING = "Cloud mirror syncing.";
const dial: DirectDeps["dial"] = (url, protocol, auth) => new WebSocket(url, protocol, {
  headers: auth, perMessageDeflate: false, followRedirects: false, handshakeTimeout: 15_000, maxPayload: 16 * 1024 * 1024 + 4096,
}) as unknown as SyncSocket;

/** A stop, with the exit code a `--service` run gives for it (engine/host/service-exit.ts). */
class MirrorError extends Error {
  constructor(message: string, readonly exit: number = SERVICE_EXIT.failed) { super(message); }
}
class LoginEnded extends MirrorError {
  constructor(message: string) { super(message, SERVICE_EXIT.needsSignIn); }
}
/** Only the person can resolve it: a changed or copied folder, changed metadata or workspace limits. */
const attention = (message: string) => new MirrorError(message, SERVICE_EXIT.needsAttention);
/** Disconnected, replaced, revoked or without access: a restart must not undo it. */
const endedBy = (message: string) => new MirrorError(message, SERVICE_EXIT.ended);
/** A refused request: lost access ends the mirror; a server error, or a workspace runtime due an update, passes; a
 * workspace of several repositories waits for the person. Sync grants never answer the direct_* read or terminal codes. */
const refusedBy = (message: string, status: number, code?: string) => new MirrorError(message,
  status === 403 || status === 404 ? SERVICE_EXIT.ended : code === "sync_unsupported" ? SERVICE_EXIT.needsAttention
    : status >= 500 || status === 429 || code === "worker_update_required" ? SERVICE_EXIT.retryLater : SERVICE_EXIT.failed);
class RetryablePull extends Error {
  constructor(readonly after?: number, readonly asleep = false) { super(); }
}
/** One repository changed while it was pulled: it is pulled again, after the others in its pass. */
class RepositoryBusy extends RetryablePull {}
/** sync-repositories-v1: the workspace has several repositories, each mirrored into its own subfolder. */
class SeveralRepositories extends Error {}
/** That repository is no longer the workspace's at that position under that folder: its subfolder stops. */
class RepositoryChanged extends Error {}
const sameRepository = (a: SyncRepository, b: SyncRepository) =>
  a.position === b.position && a.repositoryId === b.repositoryId && a.folder === b.folder;
/** Why a subfolder is not mirrored now, as the terminal names it once per change. */
type RepositoryState = SyncRepositoryRefusal | "held" | "in_the_way" | "changed" | "removed" | "moved" | "unavailable" | "too_many_files" | "too_many_bytes";
const repositoryText: Record<RepositoryState, string> = {
  no_folder: "it has no folder in the workspace yet", reserved_name: "its folder name is reserved", unportable_name: "its folder name is not portable",
  duplicate_name: "its folder name matches another repository's on this computer", held: "the folder holds another repository's files",
  in_the_way: "a local file or folder is in the way", changed: "the repository changed in the workspace; its folder is kept",
  removed: "no longer in the workspace; its folder is kept", moved: "the repository moved; its folder is kept",
  unavailable: "not available in the workspace right now",
  too_many_files: "the workspace's mirror is over its file limit", too_many_bytes: "the workspace's mirror is over its size limit",
};
const retryMs = [1_000, 3_000, 10_000, 30_000, 60_000];
const skipText: Record<SyncResult["skipped"][number]["reason"] | SyncProblem["reason"], string> = {
  too_large: "over the file size limit", symlink_outside: "a link outside the workspace", unsupported: "not a file, folder or link",
  context_limit: "over the .context size limit", invalid_path: "not a valid name on this computer", not_nfc: "a name that is not NFC Unicode",
  case_collision: "differs from another path only in case", unsafe_parent: "inside a folder that is not safe to write",
  local_file: "a local file is in the way", type_conflict: "a local file or folder is in the way", changed: "changed while downloading",
  permission_denied: "not readable or writable by this user",
};

/** A workspace file name for the terminal: JSON-quoted, with every control, format (bidi override) and line or paragraph
 * separator character escaped, so a name can neither drive the terminal nor read as another path. */
const quoted = (path: string) => JSON.stringify(path)
  .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => char.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));

/** A permission refusal for the mirror folder, its metadata or an ancestor: only the person can grant access. (The
 * engine skips a single entry it may not reach as permission_denied and keeps syncing the rest.) */
function denied(error: unknown, folder: string) {
  const { code, path } = (error ?? {}) as NodeJS.ErrnoException;
  if (code !== "EACCES" && code !== "EPERM" || typeof path !== "string" ||
      !(path === folder || path.startsWith(folder + sep) || folder.startsWith(path + sep))) return undefined;
  // On macOS EPERM comes from privacy protection (a service in Desktop, Documents, Downloads, iCloud Drive or a
  // removable volume), but also from an immutable flag or System Integrity Protection.
  return attention(process.platform === "darwin" && code === "EPERM"
    ? `macOS blocked access to ${quoted(folder)}. If this folder is in Desktop, Documents, Downloads, iCloud Drive or a ` +
      "removable volume, allow it under System Settings › Privacy & Security, or choose another folder."
    : `Permission denied for ${quoted(path)}. Give this user read and write access to it, or choose another folder.`);
}

function interrupted(error: unknown) {
  if (error instanceof RetryablePull || error instanceof SyncChangedError) return true;
  return error instanceof SyncConnectError && error.kind === "unavailable" &&
    /^(?:dial_(?:error|timeout|502|503|504)|close_(?:1001|1006|1012|1013)|timeout)$/.test(error.detail ?? "");
}

function requireNewFolder(folder: string) {
  const layout = hostProfileLayout(folder);
  if (lstatSync(folder, { throwIfNoEntry: false }) || canonicalHostPath(folder) !== folder ||
      !lstatSync(dirname(folder)).isDirectory()) throw attention("Choose a new folder under an existing physical directory.");
  assertHostProfileIsolated(layout);
  assertNoDesktopOverlap(layout, captureDesktopRoots());
}

const checkpoint = z.strictObject({
  dev: z.string(), ino: z.string(), birth: z.string(),
  persistent: z.strictObject({ volumeUuid: z.string(), birthtimeNs: z.string() }).nullable(),
  metadata: z.string().length(64), previous: z.string().length(64).optional(),
  /** The registration this folder's mirror holds: a restart proves it to replace a crashed run. */
  device: binding.optional(),
  /** The enrollment request in flight, sealed before it is sent, so a run that loses its reply replays it. */
  pending: z.uuid().optional(),
});
/** The physical folder a run created, recorded before the engine saves any state in it. */
const created = z.strictObject({
  dev: z.string(), ino: z.string(), birth: z.string(),
  persistent: z.strictObject({ volumeUuid: z.string(), birthtimeNs: z.string() }).nullable(),
});
/** The record before a new folder holds saved state: the folder is created only after the first connection, but a
 * crash in between must still let the next run prove or replay its enrollment, and resume the folder it created. */
const enrollment = z.strictObject({ device: binding.optional(), pending: z.uuid().optional(), folder: created.optional() });
/** The enrollment fields of either record. */
const proof = z.object(enrollment.shape);

/** A metadata file as the sealed record hashes it, or null when there is none. */
function metadataFile(path: string): Buffer | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024 * 1024) throw attention("Unsafe mirror metadata.");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

/** One engine folder's `.zeros-sync` (root.json and state.json). `incoming`: the state about to be written. `optional`: a
 * repository's subfolder, which counts as none until its engine writes state. */
function engineDigest(folder: string, incoming?: string, optional = false) {
  const meta = join(folder, ".zeros-sync");
  if (optional && !lstatSync(meta, { throwIfNoEntry: false })) return "-";
  if (realpathSync(meta) !== meta || !lstatSync(meta).isDirectory()) throw attention("Unsafe mirror metadata.");
  const state = incoming === undefined ? metadataFile(join(meta, "state.json")) : Buffer.from(incoming);
  if (optional && !state) return "-";
  const marker = metadataFile(join(meta, "root.json"));
  // The folder as it is just before the engine's first state write, which the first seal records.
  if (!marker) throw attention("Unsafe mirror metadata.");
  const hash = createHash("sha256").update(String(marker.length) + "/").update(marker);
  hash.update(state ? String(state.length) + "/" : "-/");
  if (state) hash.update(state);
  return hash.digest("hex");
}


/**
 * The mirror's metadata as its sealed record names it. One repository: the folder's `.zeros-sync`. Several: the
 * project index and each indexed subfolder's `.zeros-sync`. `incoming`: a file's next contents, as a write is about to
 * publish it.
 */
function metadataDigest(folder: string, incoming?: { file: string; text: string }) {
  const own = (file: string) => incoming?.file === file ? incoming.text : undefined;
  if (lstatSync(join(folder, ".zeros-sync"), { throwIfNoEntry: false })) return engineDigest(folder, own(join(folder, ".zeros-sync", "state.json")));
  const indexPath = join(folder, PROJECT_INDEX), next = own(indexPath);
  const index = next === undefined ? metadataFile(indexPath) : Buffer.from(next);
  const hash = createHash("sha256").update("several/");
  if (!index) return hash.update("-").digest("hex");
  hash.update(String(index.length) + "/").update(index);
  let entries: ProjectIndex["repositories"];
  try { entries = ProjectIndexSchema.parse(JSON.parse(index.toString("utf8"))).repositories; } catch { throw attention("Unsafe mirror metadata."); }
  for (const entry of entries) {
    const sub = join(folder, entry.folder);
    hash.update("\0" + entry.folder + "/" + engineDigest(sub, own(join(sub, ".zeros-sync", "state.json")), true));
  }
  return hash.digest("hex");
}

/** `folder` (`stat` just read there) is the recorded mirror folder, private to this account, and `contents` accepts it. */
export function checkMirrorFolder(folder: string, stat: BigIntStats, recorded: z.infer<typeof created>, contents: () => boolean,
  changed: string, platform: NodeJS.Platform = process.platform) {
  if (platform !== "win32" && (stat.uid !== BigInt(process.getuid!()) || stat.mode & 0o077n)) throw attention("Mirror folder must be private.");
  if (!stat.isDirectory() || realpathSync(folder) !== folder || recorded.birth !== stat.birthtimeNs.toString() ||
      matchRecordedFolder(recorded, folder, stat, systemIdentityPlatform) !== "same")
    throw attention(changed);
  // The access-list check fails the same way for a loose list as for a check that couldn't run, so it stays a plain,
  // retried failure; it comes after the identity checks, which name a folder made in this one's place for the owner.
  if (platform === "win32") assertWindowsStorage(folder, []);
  if (!contents()) throw attention(changed);
}

/** The folder a stopped run created, still holding nothing but the engine's own metadata. */
function adoptFolder(folder: string, recorded: z.infer<typeof created>) {
  const layout = hostProfileLayout(folder);
  assertHostProfileIsolated(layout);
  assertNoDesktopOverlap(layout, captureDesktopRoots());
  const stat = lstatSync(folder, { bigint: true });
  checkMirrorFolder(folder, stat, recorded, () => readdirSync(folder).every(name => name === ".zeros-sync" || name === ".DS_Store"),
    "Cloud mirror folder changed. Choose a new folder.");
  return stat;
}

function resumeFolder(folder: string, saved: unknown) {
  const record = checkpoint.parse(saved);
  const layout = hostProfileLayout(folder);
  assertHostProfileIsolated(layout);
  assertNoDesktopOverlap(layout, captureDesktopRoots());
  const stat = lstatSync(folder, { bigint: true });
  checkMirrorFolder(folder, stat, record, () => [record.metadata, record.previous].includes(metadataDigest(folder)),
    "Cloud mirror folder or metadata changed. Choose a new folder.");
  return stat;
}

type Persistence = "--remember" | "--resume" | undefined;

/** The id Zeros gives this sign-in's mirror of the workspace (CloudLocalDevices.mirrorId); a record with another one is
 * of an earlier sign-in. */
function mirrorDeviceId(account: Pick<VerifiedCliAccount, "accountId" | "sessionId">, workspaceId: string) {
  const hex = createHash("sha256").update(JSON.stringify(["zeros.cli-mirror.v1", account.accountId, account.sessionId, workspaceId.toLowerCase()])).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), "4" + hex.slice(13, 16), "8" + hex.slice(17, 20), hex.slice(20, 32)].join("-");
}

/** A mirror's sealed record, and the lock its run holds, are named by the CLI login's account, the workspace and the
 * folder. */
const mirrorKey = (accountId: string, workspaceId: string, folder: string) =>
  createHash("sha256").update(JSON.stringify([accountId, workspaceId.toLowerCase(), folder])).digest("hex");

/** The process running this mirror (`connect --cloud <workspace> --preview <lease> --folder <folder>`), or null when
 * none is. `pid` is null when a run holds it but cannot be named. Reads only, for a service manager to refuse a start
 * that the run itself would refuse. `accountId` is the CLI login's account, as the folder's `.zeros-sync/root.json`
 * names it. */
export function mirrorRunLock(home: string, lease: string, accountId: string, workspaceId: string, folder: string) {
  return vaultMirrorLock(home, lease.replace("/", "-"), mirrorKey(accountId, workspaceId, folder));
}

/** `service`: run unattended under a service manager. A stop leaves the registration open for the next start, which
 * proves it under the strict relink rule, and every exit says whether a restart can help. */
async function mirror(account: VerifiedCliAccount, workspaceId: string, folder: string | undefined, once: boolean, deps: Dependencies,
  persistence: Persistence, preview: string, service = false) {
  const path = "/v1/cloud-v2/workspaces/" + workspaceId + "/sync/";
  const out = deps.out ?? console.log;
  const now = deps.now ?? Date.now;
  const resumable = () => { try { return !!(persistence || service) && !!storage?.read(); } catch { return false; } };
  const loginEnded = (error: CliLoginEnded, next = "") => new LoginEnded(!folder || error.message !== LOGIN_EXPIRED ? error.message + next
    : "This computer's sign-in ran out. Run zeros login" + (service ? resumable() ? ", then start this mirror's service again." : ", then zeros connect with a new folder to go on copying."
      : ` to go on copying. Then run this command again with ${resumable() ? "--resume" : "a new folder"}.`));
  const end = async (requestId?: string) => {
    const response = await account.post(path + "device/disconnect", requestId ? { requestId } : {}).catch((error: unknown) => {
      if (error instanceof CliLoginEnded) throw loginEnded(error, " Then run zeros disconnect --cloud for this workspace.");
      return null;
    });
    return response?.status === 204;
  };
  if (!folder) {
    if (!await end()) throw new MirrorError("Could not confirm disconnection. Run zeros disconnect --cloud with the same CLI login.");
    out("Cloud mirror disconnected.");
    return 0;
  }
  const key = mirrorKey(account.accountId, workspaceId, folder);
  // Every run holds its record's lock from before it enrolls until it exits, so a second run of this mirror never
  // starts, nor replaces a live one's registration. A continuous mirror always keeps its sealed record: without it a
  // crashed run could neither resume its folder nor replace its own registration, and a restart service has nothing
  // to resume from. A one-time snapshot keeps one only when asked.
  let held: ReturnType<VerifiedCliAccount["mirrorRecord"]>;
  try { held = account.mirrorRecord(key); } catch (error) {
    if (!(error instanceof HostProfileBusyError)) throw error;
    let owner: number | null | undefined;
    try { owner = mirrorRunLock(deps.home ?? homedir(), preview, account.accountId, workspaceId, folder)?.pid; } catch { owner = undefined; }
    throw new MirrorError(owner ? `This mirror is already running in process ${owner}. Stop it first.`
      : "Another zeros connect is mirroring this folder with this CLI login. Stop it first.", SERVICE_EXIT.retryLater);
  }
  const storage = persistence || !once ? held : undefined;
  let root: BigIntStats | undefined, adopted = false, saved: z.infer<typeof enrollment> | undefined;
  try {
    // A service resumes its record once it has one; its first start enrolls a new folder.
    if (storage && (persistence === "--resume" || service && storage.exists())) {
      let stored: unknown;
      try { stored = storage.read(); } catch (error) {
        if (service) throw attention("This folder's mirror record cannot be opened with this CLI login. Choose a new folder.");
        throw error;
      }
      const prior = enrollment.safeParse(stored);
      // A folder this login's run created and stopped in before saving state there is resumed; any other is refused.
      if (prior.success && prior.data.folder && lstatSync(folder, { throwIfNoEntry: false })) {
        root = adoptFolder(folder, prior.data.folder);
        adopted = true;
      }
      else if (prior.success) requireNewFolder(folder);
      else root = resumeFolder(folder, stored);
      saved = prior.success ? prior.data : checkpoint.parse(stored);
      if (service && root && !saved.device) throw attention("This mirror's record cannot prove its registration. Choose a new folder.");
    } else {
      requireNewFolder(folder);
      // A new folder at this path may still prove the registration a crashed run left. A record sealed under an
      // earlier login's phrase proves nothing.
      if (storage?.exists()) try { saved = proof.parse(storage.read()); } catch { saved = undefined; }
    }
  } catch (error) {
    held.release();
    throw error;
  }
  // Updates the sealed record as it is now: a seal may have replaced the checkpoint read at start. Until this run
  // seals a folder, the record holds only its enrollment.
  // An adopted folder has no checkpoint yet: the engine's first state write seals one.
  const resumed = !!root && !adopted;
  let sealed = resumed;
  const record = (fields: Partial<z.infer<typeof checkpoint>> & Pick<z.infer<typeof enrollment>, "folder">) => {
    if (!storage) return;
    const current = storage.exists() ? storage.read() : {};
    const prior = enrollment.safeParse(current).data ?? saved;
    const { pending: _, ...rest } = { ...sealed ? checkpoint.parse(current)
      : { device: prior?.device, ...prior?.folder && { folder: prior.folder } }, ...fields };
    storage.write(fields.pending ? { ...rest, pending: fields.pending } : rest);
  };
  // The server may commit an enrollment whose reply is lost. `inFlight` is sealed before it is sent, so a later run
  // replays it, and cleanup ends whichever of it and `enrolledAs` holds the registration; neither ends a later run's.
  let attempt = saved?.pending ?? randomUUID(), inFlight: string | undefined, enrolledAs: string | undefined;
  let device: z.infer<typeof binding> | undefined, ended = false;
  const release = async () => {
    // A service's registration outlives each run; only a Disconnect ends it.
    if (service) return;
    const held = ended ? [] : [...new Set([inFlight, enrolledAs].filter(id => id !== undefined))];
    if (!held.length) return;
    let confirmed = false;
    for (const id of held) if ((confirmed = await end(id))) break;
    if (!confirmed) throw new MirrorError("Could not confirm disconnection. Run zeros disconnect --cloud with the same CLI login.");
    record({});
  };
  const stop = new AbortController();
  const signal = deps.signal ? AbortSignal.any([stop.signal, deps.signal]) : stop.signal;
  const interrupt = () => stop.abort();
  process.on("SIGTERM", interrupt);
  process.on("SIGINT", interrupt);
  let active: DirectSyncConnection | undefined;
  const close = () => active?.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    /** `relink`: renews this run's own lapsed link, proving its current registration; anything else ended it. */
    const enroll = async (relink: boolean) => {
      const proof = relink ? device ?? saved?.device : saved?.device;
      inFlight = attempt;
      record({ pending: attempt });
      const enrolled = await account.post(path + "device", { platform: process.platform, requestId: attempt,
        ...(proof && { takeover: { registrationId: proof.registrationId, instanceId: proof.instanceId } }), ...(relink && { relink: true }) })
        .catch((error: unknown) => {
          if (error instanceof CliLoginEnded) throw loginEnded(error);
          if (relink || error instanceof CliLoginPending) throw new RetryablePull();
          throw error;
        });
      if (enrolled.status >= 400 && enrolled.status < 500) {
        inFlight = undefined;
        attempt = randomUUID();
        record({});
        if (relink && enrolled.status === 409) {
          ended = true;
          throw endedBy(proof && proof.deviceId !== mirrorDeviceId(account, workspaceId)
            ? "This mirror can't go on after the new sign-in. Run zeros connect with a new folder and --service, stop it, then enable its service."
            : "This mirror was disconnected or replaced by another zeros connect.");
        }
      }
      // A Zeros that is briefly unavailable, or busy, is waited out as it asks; only the device limit is not.
      if (enrolled.status >= 500 || enrolled.status === 429 && (relink || enrolled.code !== "local_commands_limited"))
        throw new RetryablePull(enrolled.retryAfter ?? (enrolled.status === 429 ? 60_000 : undefined));
      if (enrolled.status === 409 && enrolled.code === "device_registration_changed")
        throw endedBy("Cloud mirror enrollment changed. Run the same command again.");
      if (enrolled.status === 409)
        throw endedBy(`Another mirror of this workspace may be running with this CLI login. Stop it, or run zeros disconnect --cloud ${workspaceId}${atPlace(preview)} first.`);
      // A full device list frees up only when the person disconnects something.
      if (enrolled.status === 429 && enrolled.code === "local_commands_limited")
        throw attention("This account already has 20 connected devices and mirrors. Disconnect ones you no longer use, in the Zeros app or with zeros disconnect --cloud, then try again.");
      if (enrolled.status !== 200) throw refusedBy("Cloud workspace enrollment refused.", enrolled.status);
      device = binding.parse(enrolled.data);
      enrolledAs = attempt;
      inFlight = undefined;
      attempt = randomUUID();
      record({ device });
    };
    // A login the server briefly refuses (CliLoginPending) does not stop a starting mirror; anything else does. A
    // service that holds a registration may only renew it: open, never revoked, and this login's.
    const strict = service && !!saved?.device;
    for (let retries = 0; ; retries++) {
      try { await enroll(strict); break; } catch (error) {
        if (once || !(error instanceof RetryablePull)) throw error;
        if (!retries) out(MIRROR_INTERRUPTED);
        const delay = error.after ?? retryMs[Math.min(retries, retryMs.length - 1)]!;
        await (deps.wait ? deps.wait(delay) : sleep(delay, undefined, { signal }));
      }
    }
    const sameFolder = () => {
      if (!root) return false;
      const live = lstatSync(folder, { bigint: true, throwIfNoEntry: false });
      return !!live?.isDirectory() && live.dev === root.dev && live.ino === root.ino && realpathSync(folder) === folder;
    };
    // Writes stop while the login is lapsed. A renewed login resumes them.
    const current = () => !signal.aborted && now() < account.expiresAt && sameFolder();
    type Reply = Awaited<ReturnType<VerifiedCliAccount["post"]>>;
    /** One sync request for this registration. A lapsed or replaced link is renewed and the request sent once more. */
    const call = async (send: (deviceHeaders: Record<string, string>) => Promise<Reply>, relinked = false): Promise<Reply> => {
      signal.throwIfAborted();
      if (root && !sameFolder()) throw attention("Cloud mirror folder changed.");
      const { deviceId, registrationId, instanceId } = device!;
      const response = await send({
        [headers.deviceId]: deviceId, [headers.registrationId]: registrationId, [headers.instanceId]: instanceId,
      }).catch((error: unknown) => {
        if (error instanceof CliLoginEnded) throw loginEnded(error);
        if (error instanceof CliLoginPending) throw new RetryablePull();
        const code = (error as { cause?: { code?: string } })?.cause?.code;
        if (error instanceof Error && error.name === "TimeoutError" ||
            error instanceof TypeError && code && /^(?:EAI_AGAIN|ENETUNREACH|ECONNRESET|ETIMEDOUT|EHOSTUNREACH)$/.test(code))
          throw new RetryablePull();
        throw error;
      });
      signal.throwIfAborted();
      if ([502, 503, 504].includes(response.status)) throw new RetryablePull(response.retryAfter);
      if (response.status === 429) throw new RetryablePull(response.retryAfter ?? 60_000);
      // The mirror never wakes a stopped workspace. Its next start resumes the sync.
      if (response.status === 409 && response.code === "cloud_workspace_not_running") throw new RetryablePull(60_000, true);
      if (response.status === 409 && response.code === "device_registration_changed") {
        // A relink the server committed whose reply was lost: replaying the same request returns its registration,
        // and is refused if the mirror was ended since.
        if (inFlight && !relinked) {
          await enroll(true);
          out("Cloud mirror link renewed.");
          return call(send, true);
        }
        // Disconnected, or replaced by a newer run: this run's enrollment is no longer its to end.
        ended = true;
        throw endedBy("This mirror was disconnected or replaced by another zeros connect.");
      }
      // A link that went 7 days without a sync attempt (a machine that was off), never one that was ended.
      if (response.status === 403 && response.code === "sync_link_lapsed" && !relinked) {
        await enroll(true);
        out("Cloud mirror link renewed.");
        return call(send, true);
      }
      return response;
    };
    /** `repository`: that repository's grant, in a mirror of several (sync-repositories-v1). */
    const grant = async (repository?: SyncRepository): Promise<z.infer<typeof SyncGrantReplySchema>> => {
      const response = await call(deviceHeaders => account.post(path + "grant", repository ? { repository } : {}, deviceHeaders));
      // A workspace of several repositories mirrors each into its own subfolder.
      if (!repository && response.status === 409 && response.code === "sync_unsupported") throw new SeveralRepositories();
      if (repository && response.status === 409 && response.code === "sync_repository_changed") throw new RepositoryChanged();
      if (response.status !== 200) throw refusedBy("Cloud sync access unavailable. Check workspace status and access.", response.status, response.code);
      let value: z.infer<typeof SyncGrantReplySchema>;
      if (repository) {
        const { repository: granted, ...reply } = SyncRepositoryGrantReplySchema.parse(response.data);
        if (!sameRepository(granted, repository)) throw new RepositoryChanged();
        value = reply;
      } else value = SyncGrantReplySchema.parse(response.data);
      if (Date.parse(value.expiresAt) <= now()) throw new MirrorError("Cloud sync grant expired.", SERVICE_EXIT.retryLater);
      return value;
    };
    /** The workspace's repositories, or undefined once it has one. Needs only the link, never a running workspace. */
    const listRepositories = async () => {
      // The workspace said it has several just before: a Zeros without the list cannot mirror it yet.
      const unavailable = () => attention("Mirroring a workspace of several repositories isn't available yet.");
      const list = account.get;
      if (!list) throw unavailable();
      const response = await call(deviceHeaders => list(path + "repositories", deviceHeaders));
      if (response.status === 409 && response.code === "sync_repositories_single") return undefined;
      // Only a control plane without the route; a workspace hidden from this person ends the mirror like a grant's 404.
      if (response.status === 404 && response.code === "not_found") throw unavailable();
      if (response.status !== 200) throw refusedBy("Cloud sync access unavailable. Check workspace status and access.", response.status, response.code);
      return SyncRepositoryListSchema.parse(response.data).repositories;
    };
    let engine: SyncEngine | undefined;
    let lastDigest = resumed && storage ? metadataDigest(folder) : undefined;
    let pending = false;
    const seal = (metadata: string, previous?: string) => {
      if (!storage || !root || !current()) throw attention("Cloud mirror folder changed.");
      const persistent = persistentIdentityOf(folder, root, systemIdentityPlatform);
      if (!current()) throw attention("Cloud mirror folder changed.");
      storage.write({ dev: String(root.dev), ino: String(root.ino), birth: String(root.birthtimeNs), persistent, metadata, previous, device });
      sealed = true;
    };
    /** Seals the metadata as `file` is about to be written, before it is: a stop on either side of the write resumes. */
    const beforePublish = (file: string, text: string) => {
      if (lastDigest && metadataDigest(folder) !== lastDigest) throw attention("Cloud mirror metadata changed.");
      const next = metadataDigest(folder, { file, text });
      if (next === lastDigest) return;
      // The first seal also accepts the folder without that state, so a stop before the write still resumes.
      seal(next, lastDigest ?? metadataDigest(folder));
      pending = true;
      lastDigest = next;
    };
    const wait = (ms: number) => deps.wait ? deps.wait(ms) : sleep(ms, undefined, { signal });
    // Each path the mirror lacks, and the Git state, is printed when it first appears or its reason changes.
    const reported = new Map<string, string>();
    const gitStates = new Map<string, string>();
    /** `prefix`: the repository's subfolder in a mirror of several, which names its paths and its Git checkout. */
    const notice = (result: SyncResult, prefix?: string) => {
      const named = (path: string) => prefix ? `${prefix}/${path}` : path;
      const fresh = [...result.skipped, ...result.problems].filter(({ path, reason }) => reported.get(named(path)) !== reason);
      for (const { path, reason } of fresh) if (reported.size < 10_000 || reported.has(named(path))) reported.set(named(path), reason);
      for (const { path, reason } of fresh.slice(0, 20)) out(`Not mirrored: ${quoted(named(path))}, ${skipText[reason]}.`);
      if (fresh.length > 20) out(`Not mirrored: ${fresh.length - 20} more paths.`);
      // A failed update is named once per attempt, with when the engine tries again.
      const git = result.git ?? "ok", state = git === "failed" ? git + "@" + (result.gitRetryAt ?? "") : git;
      if (state === (gitStates.get(prefix ?? "") ?? "ok")) return;
      gitStates.set(prefix ?? "", state);
      const checkout = prefix ? `the Git checkout of ${quoted(prefix)}` : "the Git checkout";
      if (git === "missing") out("Git is not installed here. Files keep syncing without the Git checkout.");
      else if (git === "failed") out(`Could not update ${checkout}. Files keep syncing, and Git is retried ` +
        (result.gitRetryAt ? `at ${new Date(result.gitRetryAt).toTimeString().slice(0, 5)}.` : "on the next pull."));
      else out(prefix ? `Git checkout of ${quoted(prefix)} recovered.` : "Git checkout recovered.");
    };
    /** Opens one sync socket with `grantFor`, runs `work` on it, and closes it. A late renewal belongs only to the socket
     * that asked for it, never to a later connection. */
    const connected = async <T>(grantFor: () => Promise<z.infer<typeof SyncGrantReplySchema>>,
      work: (connection: DirectSyncConnection) => Promise<T>): Promise<T> => {
      let connection: DirectSyncConnection | undefined;
      let renewalFailure: unknown;
      let disconnected: SyncConnectError | undefined;
      try {
        connection = await DirectSyncConnection.connect({
          signal, renewMs: deps.renewMs ?? 30_000, dial: deps.dial ?? dial,
          grant: async () => {
            try { return await grantFor(); }
            catch (error) {
              // A Zeros briefly unavailable at a renewal leaves the open socket syncing: the worker allows 10 minutes
              // between grants, and the next renewal tries again in 30 seconds.
              if (connection && error instanceof RetryablePull && !error.asleep) throw error;
              renewalFailure = error; connection?.close(); throw error;
            }
          },
        }, {
          hint() {},
          closed(detail) {
            disconnected = new SyncConnectError("unavailable", detail);
            if (active === connection) active = undefined;
          },
        });
        if (disconnected) throw disconnected;
        active = connection;
        signal.throwIfAborted();
        return await work(connection);
      } catch (error) {
        // A mid-read close also prevents the engine's final state write.
        // Keep ownership of published files even if the final state write
        // was interrupted. The engine advances only a committed cursor.
        throw renewalFailure ?? disconnected ?? error;
      } finally {
        connection?.close();
        connection = undefined;
        active = undefined;
      }
    };
    /** Creates the mirror folder on the first pull that reaches the workspace. */
    const ensureRoot = () => {
      if (!root) {
        requireNewFolder(folder);
        if (process.platform === "win32") createPrivateWindowsProfile(folder);
        else mkdirSync(folder, { mode: 0o700 });
        root = lstatSync(folder, { bigint: true });
        // Before the engine saves anything there, so a run stopped in between resumes this folder.
        record({ folder: { dev: String(root.dev), ino: String(root.ino), birth: String(root.birthtimeNs),
          persistent: persistentIdentityOf(folder, root, systemIdentityPlatform) } });
      }
      if (!current()) throw attention("Cloud mirror folder changed.");
    };
    let verified = false;
    /** A resumed folder is checked against its sealed record once more before any engine opens in it. */
    const verifyResumed = () => {
      if (verified || !resumed || !storage) return;
      const checked = resumeFolder(folder, storage.read());
      if (checked.dev !== root!.dev || checked.ino !== root!.ino || !current()) throw attention("Cloud mirror folder changed.");
      verified = true;
    };
    /** After a whole pass: the metadata is still what this run sealed, and its last write is sealed as done. */
    const settle = () => {
      if (!storage) return;
      if (!lastDigest || metadataDigest(folder) !== lastDigest) throw attention("Cloud mirror metadata changed.");
      if (pending) {
        seal(lastDigest);
        pending = false;
      }
    };
    const pullOne = () => connected(() => grant(), async connection => {
      ensureRoot();
      if (lstatSync(join(folder, PROJECT_INDEX), { throwIfNoEntry: false }))
        throw attention("This folder mirrors a workspace of several repositories, and this workspace now has one. Choose a new folder.");
      verifyResumed();
      engine ??= await SyncEngine.open(folder, { accountId: account.accountId, workspaceId, deviceId: device!.deviceId },
        { signal, isCurrent: () => !!active && current(), retryGitFailure: interrupted,
          beforeStatePublish: storage ? text => beforePublish(join(folder, ".zeros-sync", "state.json"), text) : undefined });
      const result = await engine.pull(connection);
      if (active !== connection || !current()) throw new MirrorError("Cloud mirror interrupted.", SERVICE_EXIT.retryLater);
      if (result.state === "retry") throw new RetryablePull();
      if (result.state === "in_sync") notice(result);
      // A continuous mirror keeps every file it can, as the desktop does. A snapshot reports what it lacks by exit status.
      if (result.state !== "in_sync" || once && (result.problems.length || result.skipped.length || (result.git && result.git !== "ok")))
        throw attention("Cloud mirror incomplete. Check workspace limits, Git and unsupported files.");
      settle();
    });

    // sync-repositories-v1: a mirror of several repositories, one engine per subfolder.
    let several = false;
    const engines = new Map<number, { repository: SyncRepository; engine: SyncEngine; dev: bigint; ino: bigint }>();
    const readIndex = (): ProjectIndex["repositories"] | undefined => {
      const text = metadataFile(join(folder, PROJECT_INDEX));
      if (!text) return undefined;
      let index: ProjectIndex;
      try { index = ProjectIndexSchema.parse(JSON.parse(text.toString("utf8"))); } catch { throw attention("Unsafe mirror metadata."); }
      if (index.workspaceId !== workspaceId || index.accountId !== account.accountId) throw attention("This folder mirrors another workspace. Choose a new folder.");
      return index.repositories;
    };
    const writeIndex = (repositories: ProjectIndex["repositories"]) => {
      const file = join(folder, PROJECT_INDEX), text = JSON.stringify({ version: 1, workspaceId, accountId: account.accountId, repositories });
      if (storage) beforePublish(file, text);
      if (!current()) throw attention("Cloud mirror folder changed.");
      const temporary = join(folder, `.zeros-sync-project.${randomUUID()}.tmp`);
      try {
        writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
        renameSync(temporary, file);
      } finally { rmSync(temporary, { force: true }); }
    };
    /** Names a subfolder's state once per change; a repository that syncs again clears it. */
    /** `to`: where a moved repository is mirrored now. */
    const announce = (name: string, state: RepositoryState | undefined, to?: string) => {
      const key = "\0repository:" + name, value = to ? `${state}:${to}` : state;
      if (!state) { reported.delete(key); return; }
      if (reported.get(key) === value) return;
      reported.set(key, value!);
      const text = state === "moved" && to ? `the repository moved to ${quoted(to)}; its folder is kept` : repositoryText[state];
      out(`${state === "changed" || state === "removed" || state === "moved" ? "Stopped mirroring" : "Not mirrored"}: ${quoted(name)}, ${text}.`);
    };
    /** One repository's pull into its subfolder; true when it is in sync. A problem only this repository has is named,
     * and the others keep syncing. */
    const pullRepository = async (repository: SyncRepository, index: ProjectIndex["repositories"]): Promise<boolean> => {
      const sub = join(folder, repository.folder);
      const recorded = index.some(entry => entry.folder === repository.folder);
      if (!recorded && lstatSync(sub, { throwIfNoEntry: false })) { announce(repository.folder, "in_the_way"); return false; }
      if (!recorded) { index.push(repository); writeIndex(index); }
      // A subfolder this mirror created and the person removed is created again, empty.
      if (!lstatSync(sub, { throwIfNoEntry: false })) mkdirSync(sub, { mode: 0o700 });
      const info = lstatSync(sub, { bigint: true });
      if (!info.isDirectory() || realpathSync(sub) !== sub) { announce(repository.folder, "in_the_way"); engines.delete(repository.position); return false; }
      const slot = engines.get(repository.position);
      if (slot && (slot.dev !== info.dev || slot.ino !== info.ino)) throw attention("Cloud mirror folder changed.");
      const same = () => {
        const live = lstatSync(sub, { bigint: true, throwIfNoEntry: false });
        return !!live?.isDirectory() && live.dev === info.dev && live.ino === info.ino && realpathSync(sub) === sub;
      };
      const currentHere = () => current() && same();
      let result: SyncResult | "held";
      try {
        // Opened on its socket, as the engine of a single repository is.
        result = await connected(() => grant(repository), async connection => {
          let opened = slot?.engine;
          if (!opened) {
            try {
              opened = await SyncEngine.open(sub, { accountId: account.accountId, workspaceId, deviceId: device!.deviceId, repositoryId: repository.repositoryId },
                { signal, isCurrent: () => !!active && currentHere(), retryGitFailure: interrupted,
                  beforeStatePublish: storage ? text => beforePublish(join(sub, ".zeros-sync", "state.json"), text) : undefined });
            } catch (error) {
              if (error instanceof SyncRootError && (error.code === "other_workspace" || error.code === "not_empty")) return "held" as const;
              throw error;
            }
            engines.set(repository.position, { repository, engine: opened, dev: info.dev, ino: info.ino });
          }
          const pulled = await opened.pull(connection);
          if (active !== connection || !currentHere()) throw new MirrorError("Cloud mirror interrupted.", SERVICE_EXIT.retryLater);
          return pulled;
        });
      } catch (error) {
        // The worker no longer holds this repository there, or does not have it ready: this subfolder only.
        if (error instanceof RepositoryChanged || error instanceof SyncConnectError && error.detail === `close_${SYNC_REPOSITORY_CLOSE_CODE}`) {
          engines.delete(repository.position);
          announce(repository.folder, "changed");
          return false;
        }
        if (error instanceof SyncConnectError && error.detail === "reply_SYNC_REPOSITORY_UNAVAILABLE") { announce(repository.folder, "unavailable"); return false; }
        throw error;
      }
      if (result === "held") { announce(repository.folder, "held"); return false; }
      if (result.state === "retry") throw new RepositoryBusy();
      if (result.state === "stopped") { announce(repository.folder, result.stopped === "too_many_files" ? "too_many_files" : "too_many_bytes"); return false; }
      announce(repository.folder, undefined);
      notice(result, repository.folder);
      return !(result.problems.length || result.skipped.length || (result.git && result.git !== "ok"));
    };
    const pullSeveral = async () => {
      const listed = await listRepositories();
      if (!listed) throw attention("This folder mirrors a workspace of several repositories, and this workspace now has one. Choose a new folder.");
      ensureRoot();
      if (lstatSync(join(folder, ".zeros-sync"), { throwIfNoEntry: false }))
        throw attention("This folder mirrors one repository, and this workspace now has several. Choose a new folder.");
      verifyResumed();
      const index = readIndex() ?? [];
      // Written before any subfolder, so the folder is never an unsealed mix.
      if (!metadataFile(join(folder, PROJECT_INDEX))) writeIndex(index);
      const admitted: string[] = [], wanted: SyncRepository[] = [];
      for (const entry of listed) {
        const name = entry.folder ?? entry.repository;
        // Beside what this pass admitted and the subfolders other repositories left, never under another's name.
        const refusal = syncRepositoryRefusal(entry, [...admitted, ...index.filter(other => other.folder !== entry.folder).map(other => other.folder)]);
        if (refusal) { announce(name, refusal); continue; }
        const repository = { position: entry.position, repositoryId: entry.repositoryId!, folder: entry.folder! };
        if (index.some(other => other.folder === repository.folder && other.repositoryId !== repository.repositoryId)) { announce(name, "held"); continue; }
        admitted.push(repository.folder);
        wanted.push(repository);
      }
      // A repository that left, or moved, stops; its subfolder stays as it is.
      for (const [position, slot] of engines) if (!wanted.some(repository => sameRepository(repository, slot.repository))) engines.delete(position);
      for (const entry of index) {
        if (wanted.some(repository => repository.folder === entry.folder) || listed.some(other => other.folder === entry.folder)) continue;
        // Still in the workspace under another folder: it moved, and is mirrored there.
        const moved = listed.find(other => other.repositoryId === entry.repositoryId && other.folder);
        if (moved) announce(entry.folder, "moved", moved.folder!);
        else announce(entry.folder, "removed");
      }
      let complete = wanted.length === listed.length, busy: RepositoryBusy | undefined;
      for (const repository of wanted) {
        try { complete = await pullRepository(repository, index) && complete; }
        catch (error) {
          // A repository that keeps changing waits its turn again after the others; a stopped workspace, the network
          // or the login still ends the pass, since every repository shares them.
          if (!(error instanceof RepositoryBusy)) throw error;
          complete = false;
          if (!busy || (error.after ?? 0) < (busy.after ?? 0)) busy = error;
        }
      }
      settle();
      if (busy) throw busy;
      if (once && !complete) throw attention("Cloud mirror incomplete. Check workspace limits, Git and unsupported files.");
    };
    const pull = async () => {
      if (several) return pullSeveral();
      try { await pullOne(); }
      catch (error) {
        if (!(error instanceof SeveralRepositories)) throw error;
        several = true;
        await pullSeveral();
      }
    };
    let ready = false, retries = 0, waiting = false, warnedAt = -Infinity;
    // Named at each start, and once a day while a service runs, from 14 days before the sign-in ends.
    const warnLogin = () => {
      const notice = loginEndingNotice(account.sessionEndsAt, now());
      if (notice && now() - warnedAt >= 24 * 60 * 60_000) { out(notice); warnedAt = now(); }
    };
    warnLogin();
    if (service) out(MIRROR_SYNCING);
    for (;;) {
      try { await pull(); }
      catch (error) {
        signal.throwIfAborted();
        // A pull cut short by a lapsed login resumes after renewal.
        const lapsed = !(error instanceof LoginEnded) && now() >= account.expiresAt;
        if (once || !interrupted(error) && !lapsed) throw error;
        const asleep = error instanceof RetryablePull && error.asleep;
        if (asleep ? !waiting : !retries)
          out(asleep ? MIRROR_WAITING : MIRROR_INTERRUPTED);
        waiting ||= asleep;
        const delay = error instanceof RetryablePull && error.after || error instanceof SyncConnectError && error.retryAfter ||
          retryMs[Math.min(retries, retryMs.length - 1)]!;
        retries++;
        await wait(delay);
        continue;
      }
      if (retries && ready) out(MIRROR_RESUMED);
      retries = 0;
      waiting = false;
      if (!ready) {
        out(once ? "Cloud snapshot saved." : service ? MIRROR_CONNECTED : MIRROR_CONNECTED + " Press Ctrl+C to stop.");
        ready = true;
      }
      if (once) break;
      if (service) warnLogin();
      await wait(30_000);
    }
    return 0;
  } catch (error) {
    if (signal.aborted) { out(service ? "Cloud mirror stopped. It stays connected for its next start." : "Cloud mirror stopped."); return 0; }
    throw error;
  } finally {
    process.off("SIGTERM", interrupt);
    process.off("SIGINT", interrupt);
    signal.removeEventListener("abort", close);
    close();
    try { await release(); } finally { held.release(); }
  }
}

export async function runCloudCli(args: readonly string[], deps: Dependencies = {}) {
  if (args[5] === "--to-cloud") return runCloudCopy(args, deps);
  // `--stored-unlock`, last: open the CLI login with its stored key instead of asking for the phrase.
  const storedUnlock = args.at(-1) === "--stored-unlock";
  const [command, flag, id, preview, lease, destination, folder, ...options] = storedUnlock ? args.slice(0, -1) : args;
  const persistence = options.includes("--resume") ? "--resume" : options.includes("--remember") ? "--remember" : undefined;
  // A service run is continuous and resumes on its own; it takes no other option. A supervised one, which never
  // prompts because it opens the login with the stored key, may also stop when its stdin ends.
  const supervised = storedUnlock && options.length === 2 && options[0] === "--service" && options[1] === STOP_ON_STDIN_CLOSE;
  const service = supervised || options.length === 1 && options[0] === "--service";
  const out = deps.out ?? console.log;
  if (!id || !z.uuid().safeParse(id).success || flag !== "--cloud" || preview !== "--preview" || !lease ||
      !(command === "disconnect" && args.length === 5 + Number(storedUnlock) || command === "connect" && destination === "--folder" && folder &&
        isAbsolute(folder) && resolve(folder) === folder && (service || options.length === Number(options.includes("--once")) + Number(!!persistence) &&
        options.every(value => value === "--once" || value === persistence)))) {
    out(usage);
    return 2;
  }
  const watched = supervised ? watchStdin(deps) : undefined;
  const run = watched ? { ...deps, signal: deps.signal ? AbortSignal.any([deps.signal, watched.signal]) : watched.signal } : deps;
  try {
    return await runCliAccount(["whoami", preview, lease], run,
      account => mirror(account, id.toLowerCase(), folder, options.includes("--once"), run, persistence, lease, service),
      { service, storedUnlock, waitForZeros: command === "connect" && !options.includes("--once") });
  } catch (caught) {
    const error = folder && denied(caught, folder) || caught;
    out(error instanceof MirrorError ? error.message : `Cloud mirror unavailable. Check access${builtPlace ? " and the destination" : ", the destination and the Dev preview"}.`);
    if (!service) return 1;
    if (error instanceof MirrorError) return error.exit;
    return error instanceof TypeError || (error as Error | null)?.name === "TimeoutError" ? SERVICE_EXIT.retryLater : SERVICE_EXIT.failed;
  } finally { watched?.detach(); }
}

/** Aborts when the supervisor's pipe ends, closes or fails. Input is read and discarded. */
function watchStdin(deps: Dependencies) {
  const input = deps.stdin ?? process.stdin, ended = new AbortController();
  const stop = () => ended.abort();
  for (const event of ["end", "close", "error"]) input.on(event, stop);
  input.resume();
  return {
    signal: ended.signal,
    detach() {
      for (const event of ["end", "close", "error"]) input.off(event, stop);
      // process.stdin would otherwise keep a finished run alive while the pipe stays open.
      if (input === process.stdin) process.stdin.destroy();
      else input.pause();
    },
  };
}
