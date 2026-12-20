import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { z } from "zod";
import { LOCAL_COMMAND_DEVICE_HEADERS as headers } from "@zeros/protocol/local-commands";
import { SyncGrantReplySchema } from "@zeros/protocol/workspace-sync";
import { DirectSyncConnection, SyncConnectError, type DirectDeps, type SyncSocket } from "../electron/workspace-sync/connection";
import { SyncEngine, SyncChangedError, type SyncResult } from "../electron/workspace-sync/engine";
import type { SyncProblem } from "../electron/workspace-sync/paths";
import { runCloudCopy, type CopyOptions } from "./cli-cloud-copy";
import { CliLoginEnded, CliLoginPending, loginEndingNotice, runCliAccount, type VerifiedCliAccount } from "./cli-account";
import { mirrorRunLock as vaultMirrorLock } from "./cli-vault";
import {
  assertHostProfileIsolated, assertNoDesktopOverlap, canonicalHostPath, captureDesktopRoots, hostProfileLayout,
} from "./engine/host/profile";
import { matchRecordedFolder, persistentIdentityOf, systemIdentityPlatform } from "./engine/host/persistent-identity";
import { HostProfileBusyError } from "./engine/host/profile-lock";
import { SERVICE_EXIT } from "./engine/host/service-exit";
import { assertWindowsStorage, createPrivateWindowsProfile } from "./engine/host/windows-profile";

const binding = z.strictObject({ deviceId: z.uuid(), registrationId: z.uuid(), instanceId: z.uuid() });
const usage = [
  "zeros connect --cloud <workspace-id> --preview <slot>/<lease> --folder <absolute-folder> [--once] [--remember|--resume] [--stored-unlock]",
  "zeros connect --cloud <workspace-id> --preview <slot>/<lease> --folder <absolute-folder> --service [--stored-unlock]",
  "zeros connect --cloud <source-id> --preview <slot>/<lease> --to-cloud <destination-id> --file <relative-text-path> [--file <path> ...] [--once]",
  "zeros disconnect --cloud <workspace-id> --preview <slot>/<lease> [--stored-unlock]",
].join("\n");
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

function metadataDigest(folder: string, incoming?: string) {
  const meta = join(folder, ".zeros-sync");
  if (realpathSync(meta) !== meta || !lstatSync(meta).isDirectory()) throw attention("Unsafe mirror metadata.");
  const hash = createHash("sha256");
  for (const name of ["root.json", "state.json"]) {
    if (name === "state.json" && incoming !== undefined) {
      hash.update(String(Buffer.byteLength(incoming)) + "/").update(incoming);
      continue;
    }
    let fd: number;
    try { fd = openSync(join(meta, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
      // No state yet: the folder as it is just before the engine's first state write, which the first seal records.
      if (name !== "state.json" || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      hash.update("-/");
      continue;
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024 * 1024) throw attention("Unsafe mirror metadata.");
      hash.update(String(info.size) + "/").update(readFileSync(fd));
    } finally { closeSync(fd); }
  }
  return hash.digest("hex");
}

/** The folder a stopped run created, still holding nothing but the engine's own metadata. */
function adoptFolder(folder: string, recorded: z.infer<typeof created>) {
  const layout = hostProfileLayout(folder);
  assertHostProfileIsolated(layout);
  assertNoDesktopOverlap(layout, captureDesktopRoots());
  const stat = lstatSync(folder, { bigint: true });
  if (process.platform === "win32") assertWindowsStorage(folder, []);
  else if (stat.uid !== BigInt(process.getuid!()) || stat.mode & 0o077n) throw attention("Mirror folder must be private.");
  if (!stat.isDirectory() || realpathSync(folder) !== folder || recorded.birth !== stat.birthtimeNs.toString() ||
      matchRecordedFolder(recorded, folder, stat, systemIdentityPlatform) !== "same" ||
      readdirSync(folder).some(name => name !== ".zeros-sync" && name !== ".DS_Store"))
    throw attention("Cloud mirror folder changed. Choose a new folder.");
  return stat;
}

function resumeFolder(folder: string, saved: unknown) {
  const record = checkpoint.parse(saved);
  const layout = hostProfileLayout(folder);
  assertHostProfileIsolated(layout);
  assertNoDesktopOverlap(layout, captureDesktopRoots());
  const stat = lstatSync(folder, { bigint: true });
  if (process.platform === "win32") assertWindowsStorage(folder, []);
  else if (stat.uid !== BigInt(process.getuid!()) || stat.mode & 0o077n) throw attention("Mirror folder must be private.");
  if (!stat.isDirectory() || realpathSync(folder) !== folder || record.birth !== stat.birthtimeNs.toString() ||
      matchRecordedFolder(record, folder, stat, systemIdentityPlatform) !== "same" ||
      ![record.metadata, record.previous].includes(metadataDigest(folder)))
    throw attention("Cloud mirror folder or metadata changed. Choose a new folder.");
  return stat;
}

type Persistence = "--remember" | "--resume" | undefined;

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
  const end = async (requestId?: string) => {
    const response = await account.post(path + "device/disconnect", requestId ? { requestId } : {}).catch((error: unknown) => {
      if (error instanceof CliLoginEnded) throw new LoginEnded(error.message + " Then run zeros disconnect --cloud for this workspace.");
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
          if (error instanceof CliLoginEnded) throw new LoginEnded(error.message);
          if (relink || error instanceof CliLoginPending) throw new RetryablePull();
          throw error;
        });
      if (enrolled.status >= 400 && enrolled.status < 500) {
        inFlight = undefined;
        attempt = randomUUID();
        record({});
        if (relink && enrolled.status === 409) {
          ended = true;
          throw endedBy("This mirror was disconnected or replaced by another zeros connect.");
        }
      }
      // A Zeros that is briefly unavailable, or busy, is waited out as it asks; only the device limit is not.
      if (enrolled.status >= 500 || enrolled.status === 429 && (relink || enrolled.code !== "local_commands_limited"))
        throw new RetryablePull(enrolled.retryAfter ?? (enrolled.status === 429 ? 60_000 : undefined));
      if (enrolled.status === 409 && enrolled.code === "device_registration_changed")
        throw endedBy("Cloud mirror enrollment changed. Run the same command again.");
      if (enrolled.status === 409)
        throw endedBy(`Another mirror of this workspace may be running with this CLI login. Stop it, or run zeros disconnect --cloud ${workspaceId} --preview ${preview} first.`);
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
    const grant = async (relinked = false): Promise<z.infer<typeof SyncGrantReplySchema>> => {
      signal.throwIfAborted();
      if (root && !sameFolder()) throw attention("Cloud mirror folder changed.");
      const { deviceId, registrationId, instanceId } = device!;
      const response = await account.post(path + "grant", {}, {
        [headers.deviceId]: deviceId, [headers.registrationId]: registrationId, [headers.instanceId]: instanceId,
      }).catch((error: unknown) => {
        if (error instanceof CliLoginEnded) throw new LoginEnded(error.message);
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
          return grant(true);
        }
        // Disconnected, or replaced by a newer run: this run's enrollment is no longer its to end.
        ended = true;
        throw endedBy("This mirror was disconnected or replaced by another zeros connect.");
      }
      // A link that went 7 days without a sync attempt (a machine that was off), never one that was ended.
      if (response.status === 403 && response.code === "sync_link_lapsed" && !relinked) {
        await enroll(true);
        out("Cloud mirror link renewed.");
        return grant(true);
      }
      if (response.status !== 200) throw refusedBy("Cloud sync access unavailable. Check workspace status and access.", response.status, response.code);
      const value = SyncGrantReplySchema.parse(response.data);
      if (Date.parse(value.expiresAt) <= now()) throw new MirrorError("Cloud sync grant expired.", SERVICE_EXIT.retryLater);
      return value;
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
    const beforeStatePublish = (text: string) => {
      if (lastDigest && metadataDigest(folder) !== lastDigest) throw attention("Cloud mirror metadata changed.");
      const next = metadataDigest(folder, text);
      if (next === lastDigest) return;
      // The first seal also accepts the folder without that state, so a stop before the write still resumes.
      seal(next, lastDigest ?? metadataDigest(folder));
      pending = true;
      lastDigest = next;
    };
    const wait = (ms: number) => deps.wait ? deps.wait(ms) : sleep(ms, undefined, { signal });
    // Each path the mirror lacks, and the Git state, is printed when it first appears or its reason changes.
    const reported = new Map<string, string>();
    let gitState = "ok";
    const notice = (result: SyncResult) => {
      const fresh = [...result.skipped, ...result.problems].filter(({ path, reason }) => reported.get(path) !== reason);
      for (const { path, reason } of fresh) if (reported.size < 10_000 || reported.has(path)) reported.set(path, reason);
      for (const { path, reason } of fresh.slice(0, 20)) out(`Not mirrored: ${quoted(path)}, ${skipText[reason]}.`);
      if (fresh.length > 20) out(`Not mirrored: ${fresh.length - 20} more paths.`);
      // A failed update is named once per attempt, with when the engine tries again.
      const git = result.git ?? "ok", state = git === "failed" ? git + "@" + (result.gitRetryAt ?? "") : git;
      if (state === gitState) return;
      gitState = state;
      if (git === "missing") out("Git is not installed here. Files keep syncing without the Git checkout.");
      else if (git === "failed") out("Could not update the Git checkout. Files keep syncing, and Git is retried " +
        (result.gitRetryAt ? `at ${new Date(result.gitRetryAt).toTimeString().slice(0, 5)}.` : "on the next pull."));
      else out("Git checkout recovered.");
    };
    const pull = async () => {
      // One engine across pulls. A late renewal belongs only to the socket
      // that asked for it, never to a later connection.
      let connection: DirectSyncConnection | undefined;
      let renewalFailure: unknown;
      let disconnected: SyncConnectError | undefined;
      try {
        connection = await DirectSyncConnection.connect({
          signal, renewMs: deps.renewMs ?? 30_000, dial: deps.dial ?? dial,
          grant: async () => {
            try { return await grant(); }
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
        if (!engine && resumed && storage) {
          const verified = resumeFolder(folder, storage.read());
          if (verified.dev !== root.dev || verified.ino !== root.ino || !current()) throw attention("Cloud mirror folder changed.");
        }
        engine ??= await SyncEngine.open(folder, { accountId: account.accountId, workspaceId, deviceId: device!.deviceId },
          { signal, isCurrent: () => !!active && current(), retryGitFailure: interrupted, beforeStatePublish: storage ? beforeStatePublish : undefined });
        const result = await engine.pull(connection);
        if (active !== connection || !current()) throw new MirrorError("Cloud mirror interrupted.", SERVICE_EXIT.retryLater);
        if (result.state === "retry") throw new RetryablePull();
        if (result.state === "in_sync") notice(result);
        // A continuous mirror keeps every file it can, as the desktop does. A snapshot reports what it lacks by exit status.
        if (result.state !== "in_sync" || once && (result.problems.length || result.skipped.length || (result.git && result.git !== "ok")))
          throw attention("Cloud mirror incomplete. Check workspace limits, Git and unsupported files.");
        if (storage) {
          if (!lastDigest || metadataDigest(folder) !== lastDigest) throw attention("Cloud mirror metadata changed.");
          if (pending) {
            seal(lastDigest);
            pending = false;
          }
        }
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
    out(error instanceof MirrorError ? error.message : "Cloud mirror unavailable. Check access, the destination and the Dev preview.");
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
