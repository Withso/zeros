import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { z } from "zod";
import { LOCAL_COMMAND_DEVICE_HEADERS as headers } from "@zeros/protocol/local-commands";
import { SyncGrantReplySchema } from "@zeros/protocol/workspace-sync";
import { DirectSyncConnection, SyncConnectError, type DirectDeps, type SyncSocket } from "../electron/workspace-sync/connection";
import { SyncEngine, SyncChangedError } from "../electron/workspace-sync/engine";
import { runCloudCopy, type CopyOptions } from "./cli-cloud-copy";
import { CliLoginEnded, CliLoginPending, runCliAccount, type VerifiedCliAccount } from "./cli-account";
import {
  assertHostProfileIsolated, assertNoDesktopOverlap, canonicalHostPath, captureDesktopRoots, hostProfileLayout,
} from "./engine/host/profile";
import { matchRecordedFolder, persistentIdentityOf, systemIdentityPlatform } from "./engine/host/persistent-identity";
import { assertWindowsStorage, createPrivateWindowsProfile } from "./engine/host/windows-profile";

const binding = z.strictObject({ deviceId: z.uuid(), registrationId: z.uuid(), instanceId: z.uuid() });
const usage = [
  "zeros connect --cloud <workspace-id> --preview <slot>/<lease> --folder <absolute-folder> [--once] [--remember|--resume]",
  "zeros connect --cloud <source-id> --preview <slot>/<lease> --to-cloud <destination-id> --file <relative-text-path> [--file <path> ...] [--once]",
  "zeros disconnect --cloud <workspace-id> --preview <slot>/<lease>",
].join("\n");
type Dependencies = CopyOptions & { dial?: DirectDeps["dial"]; signal?: AbortSignal };
const dial: DirectDeps["dial"] = (url, protocol, auth) => new WebSocket(url, protocol, {
  headers: auth, perMessageDeflate: false, followRedirects: false, handshakeTimeout: 15_000, maxPayload: 16 * 1024 * 1024 + 4096,
}) as unknown as SyncSocket;

class MirrorError extends Error {}
class LoginEnded extends MirrorError {}
class RetryablePull extends Error {
  constructor(readonly after?: number, readonly asleep = false) { super(); }
}
const retryMs = [1_000, 3_000, 10_000, 30_000, 60_000];

function interrupted(error: unknown) {
  if (error instanceof RetryablePull || error instanceof SyncChangedError) return true;
  return error instanceof SyncConnectError && error.kind === "unavailable" &&
    /^(?:dial_(?:error|timeout|502|503|504)|close_(?:1001|1006|1012|1013)|timeout)$/.test(error.detail ?? "");
}

function requireNewFolder(folder: string) {
  const layout = hostProfileLayout(folder);
  if (lstatSync(folder, { throwIfNoEntry: false }) || canonicalHostPath(folder) !== folder ||
      !lstatSync(dirname(folder)).isDirectory()) throw new MirrorError("Choose a new folder under an existing physical directory.");
  assertHostProfileIsolated(layout);
  assertNoDesktopOverlap(layout, captureDesktopRoots());
}

const checkpoint = z.strictObject({
  dev: z.string(), ino: z.string(), birth: z.string(),
  persistent: z.strictObject({ volumeUuid: z.string(), birthtimeNs: z.string() }).nullable(),
  metadata: z.string().length(64), previous: z.string().length(64).optional(),
});

function metadataDigest(folder: string, incoming?: string) {
  const meta = join(folder, ".zeros-sync");
  if (realpathSync(meta) !== meta || !lstatSync(meta).isDirectory()) throw new MirrorError("Unsafe mirror metadata.");
  const hash = createHash("sha256");
  for (const name of ["root.json", "state.json"]) {
    if (name === "state.json" && incoming !== undefined) {
      hash.update(String(Buffer.byteLength(incoming)) + "/").update(incoming);
      continue;
    }
    const fd = openSync(join(meta, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024 * 1024) throw new MirrorError("Unsafe mirror metadata.");
      hash.update(String(info.size) + "/").update(readFileSync(fd));
    } finally { closeSync(fd); }
  }
  return hash.digest("hex");
}

function resumeFolder(folder: string, saved: unknown) {
  const record = checkpoint.parse(saved);
  const layout = hostProfileLayout(folder);
  assertHostProfileIsolated(layout);
  assertNoDesktopOverlap(layout, captureDesktopRoots());
  const stat = lstatSync(folder, { bigint: true });
  if (process.platform === "win32") assertWindowsStorage(folder, []);
  else if (stat.uid !== BigInt(process.getuid!()) || stat.mode & 0o077n) throw new MirrorError("Mirror folder must be private.");
  if (!stat.isDirectory() || realpathSync(folder) !== folder || record.birth !== stat.birthtimeNs.toString() ||
      matchRecordedFolder(record, folder, stat, systemIdentityPlatform) !== "same" ||
      ![record.metadata, record.previous].includes(metadataDigest(folder)))
    throw new MirrorError("Cloud mirror folder or metadata changed. Choose a new folder.");
  return stat;
}

type Persistence = "--remember" | "--resume" | undefined;

async function mirror(account: VerifiedCliAccount, workspaceId: string, folder: string | undefined, once: boolean, deps: Dependencies, persistence: Persistence) {
  const path = "/v1/cloud-v2/workspaces/" + workspaceId + "/sync/";
  const out = deps.out ?? console.log;
  const now = deps.now ?? Date.now;
  const end = async (requestId?: string) => {
    const response = await account.post(path + "device/disconnect", requestId ? { requestId } : {}).catch((error: unknown) => {
      if (error instanceof CliLoginEnded) throw new MirrorError(error.message + " Then run zeros disconnect --cloud for this workspace.");
      return null;
    });
    if (response?.status !== 204) throw new MirrorError("Could not confirm disconnection. Run zeros disconnect --cloud with the same CLI login.");
  };
  if (!folder) {
    await end();
    out("Cloud mirror disconnected.");
    return 0;
  }
  const key = createHash("sha256").update(JSON.stringify([account.accountId, workspaceId, folder])).digest("hex");
  const storage = persistence && account.mirrorRecord(key);
  let root: BigIntStats | undefined;
  try {
    if (persistence === "--resume" && storage) root = resumeFolder(folder, storage.read());
    else requireNewFolder(folder);
  } catch (error) {
    storage?.release();
    throw error;
  }
  const requestId = randomUUID();
  const stop = new AbortController();
  const signal = deps.signal ? AbortSignal.any([stop.signal, deps.signal]) : stop.signal;
  const interrupt = () => stop.abort();
  process.on("SIGTERM", interrupt);
  process.on("SIGINT", interrupt);
  let active: DirectSyncConnection | undefined;
  let release = false;
  const close = () => active?.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    // The server may commit before its reply is lost. A cleanup request
    // includes this attempt's id and cannot retire a later enrollment.
    release = true;
    const enrolled = await account.post(path + "device", { platform: process.platform, requestId });
    if (enrolled.status >= 400 && enrolled.status < 500) release = false;
    if (enrolled.status === 409) throw new MirrorError("Another mirror may be running. Disconnect it before reconnecting.");
    if (enrolled.status !== 200) throw new MirrorError("Cloud workspace enrollment refused.");
    const device = binding.parse(enrolled.data);
    const sameFolder = () => {
      if (!root) return false;
      const live = lstatSync(folder, { bigint: true, throwIfNoEntry: false });
      return !!live?.isDirectory() && live.dev === root.dev && live.ino === root.ino && realpathSync(folder) === folder;
    };
    // Writes stop while the login is lapsed. A renewed login resumes them.
    const current = () => !signal.aborted && now() < account.expiresAt && sameFolder();
    const grant = async () => {
      signal.throwIfAborted();
      if (root && !sameFolder()) throw new MirrorError("Cloud mirror folder changed.");
      const response = await account.post(path + "grant", {}, {
        [headers.deviceId]: device.deviceId, [headers.registrationId]: device.registrationId, [headers.instanceId]: device.instanceId,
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
      if ([502, 503, 504].includes(response.status)) throw new RetryablePull();
      if (response.status === 429) throw new RetryablePull(60_000);
      // The mirror never wakes a stopped workspace. Its next start resumes the sync.
      if (response.status === 409 && response.code === "cloud_workspace_not_running") throw new RetryablePull(60_000, true);
      if (response.status !== 200) throw new MirrorError("Cloud sync access unavailable. Check workspace status and access.");
      const value = SyncGrantReplySchema.parse(response.data);
      if (Date.parse(value.expiresAt) <= now()) throw new MirrorError("Cloud sync grant expired.");
      return value;
    };
    let engine: SyncEngine | undefined;
    let lastDigest = root && storage ? metadataDigest(folder) : undefined;
    let pending = false;
    const seal = (metadata: string, previous?: string) => {
      if (!storage || !root || !current()) throw new MirrorError("Cloud mirror folder changed.");
      const persistent = persistentIdentityOf(folder, root, systemIdentityPlatform);
      if (!current()) throw new MirrorError("Cloud mirror folder changed.");
      storage.write({ dev: String(root.dev), ino: String(root.ino), birth: String(root.birthtimeNs), persistent, metadata, previous });
    };
    const beforeStatePublish = (text: string) => {
      if (lastDigest && metadataDigest(folder) !== lastDigest) throw new MirrorError("Cloud mirror metadata changed.");
      const next = metadataDigest(folder, text);
      if (next === lastDigest) return;
      seal(next, lastDigest);
      pending = true;
      lastDigest = next;
    };
    const wait = (ms: number) => deps.wait ? deps.wait(ms) : sleep(ms, undefined, { signal });
    const pull = async () => {
      // One engine across pulls. A late renewal belongs only to the socket
      // that asked for it, never to a later connection.
      let connection: DirectSyncConnection | undefined;
      let renewalFailure: unknown;
      let disconnected: SyncConnectError | undefined;
      try {
        connection = await DirectSyncConnection.connect({
          signal, renewMs: 30_000, dial: deps.dial ?? dial,
          grant: async () => {
            try { return await grant(); }
            catch (error) { renewalFailure = error; connection?.close(); throw error; }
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
        }
        if (!current()) throw new MirrorError("Cloud mirror folder changed.");
        if (!engine && persistence === "--resume" && storage) {
          const verified = resumeFolder(folder, storage.read());
          if (verified.dev !== root.dev || verified.ino !== root.ino || !current()) throw new MirrorError("Cloud mirror folder changed.");
        }
        engine ??= await SyncEngine.open(folder, { accountId: account.accountId, workspaceId, deviceId: device.deviceId },
          { signal, isCurrent: () => !!active && current(), retryGitFailure: interrupted, beforeStatePublish: storage ? beforeStatePublish : undefined });
        const result = await engine.pull(connection);
        if (active !== connection || !current()) throw new MirrorError("Cloud mirror interrupted.");
        if (result.state === "retry") throw new RetryablePull();
        if (result.state !== "in_sync" || result.problems.length || result.skipped.length || (result.git && result.git !== "ok"))
          throw new MirrorError("Cloud mirror incomplete. Check workspace limits, Git and unsupported files.");
        if (storage) {
          if (!lastDigest || metadataDigest(folder) !== lastDigest) throw new MirrorError("Cloud mirror metadata changed.");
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
    let ready = false, retries = 0, waiting = false;
    for (;;) {
      try { await pull(); }
      catch (error) {
        signal.throwIfAborted();
        // A pull cut short by a lapsed login resumes after renewal.
        const lapsed = !(error instanceof LoginEnded) && now() >= account.expiresAt;
        if (once || !interrupted(error) && !lapsed) throw error;
        const asleep = error instanceof RetryablePull && error.asleep;
        if (asleep ? !waiting : !retries)
          out(asleep ? "Cloud workspace is not running. Waiting for it to start." : "Cloud mirror interrupted. Retrying.");
        waiting ||= asleep;
        const delay = error instanceof RetryablePull && error.after || retryMs[Math.min(retries, retryMs.length - 1)]!;
        retries++;
        await wait(delay);
        continue;
      }
      if (retries && ready) out("Cloud mirror resumed.");
      retries = 0;
      waiting = false;
      if (!ready) {
        out(once ? "Cloud snapshot saved." : "Cloud mirror connected. Press Ctrl+C to stop.");
        ready = true;
      }
      if (once) break;
      await wait(30_000);
    }
    return 0;
  } catch (error) {
    if (signal.aborted) { out("Cloud mirror stopped."); return 0; }
    throw error;
  } finally {
    process.off("SIGTERM", interrupt);
    process.off("SIGINT", interrupt);
    signal.removeEventListener("abort", close);
    close();
    try { if (release) await end(requestId); } finally { storage?.release(); }
  }
}

export async function runCloudCli(args: readonly string[], deps: Dependencies = {}) {
  if (args[5] === "--to-cloud") return runCloudCopy(args, deps);
  const [command, flag, id, preview, lease, destination, folder, ...options] = args;
  const persistence = options.includes("--resume") ? "--resume" : options.includes("--remember") ? "--remember" : undefined;
  const out = deps.out ?? console.log;
  if (!id || !z.uuid().safeParse(id).success || flag !== "--cloud" || preview !== "--preview" || !lease ||
      !(command === "disconnect" && args.length === 5 || command === "connect" && destination === "--folder" && folder &&
        isAbsolute(folder) && resolve(folder) === folder && options.length === Number(options.includes("--once")) + Number(!!persistence) &&
        options.every(value => value === "--once" || value === persistence))) {
    out(usage);
    return 2;
  }
  try {
    return await runCliAccount(["whoami", preview, lease], deps, account => mirror(account, id.toLowerCase(), folder, options.includes("--once"), deps, persistence));
  } catch (error) {
    out(error instanceof MirrorError ? error.message : "Cloud mirror unavailable. Check access, the destination and the Dev preview.");
    return 1;
  }
}
