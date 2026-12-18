// Source harness only. The local operator supplies the trusted build key,
// release manifest and byte source. None come from a paired controller.
import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomUUID, verify, type KeyObject } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  assertHostProfileIsolated, assertHostProfilePathsSafe, assertNoDesktopOverlap, canonicalHostPath, captureDesktopRoots, hostProfileLayout,
} from "../../src/engine/host/profile";
import { acquireHostProfileLock } from "../../src/engine/host/profile-lock";
import { assertWindowsStorage, createPrivateWindowsProfile, publishWindowsLedger } from "../../src/engine/host/windows-profile";
import { syncDirectory } from "./controller-identity";

const manifest = z.strictObject({
  version: z.int().positive(), environment: z.enum(["dev", "staging"]),
  platform: z.enum(["linux", "darwin", "win32"]), arch: z.enum(["arm64", "x64"]),
  bytes: z.int().positive().max(64 * 1024 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/), signature: z.string().regex(/^[\w-]{86}$/),
});
type Release = z.infer<typeof manifest>;
type Options = {
  root: string;
  environment: Release["environment"];
  publicKey: KeyObject;
  release: unknown;
  download: (signal: AbortSignal) => Promise<Uint8Array>;
  current: () => boolean;
  signal: AbortSignal;
  initialize?: (child: ChildProcess) => void;
};
const windows = process.platform === "win32";
const unavailable = () => new Error("host-install-unavailable");

function authenticate(options: Options): Release {
  const parsed = manifest.safeParse(options.release);
  if (!parsed.success) throw unavailable();
  const { environment, platform, arch, version, bytes, sha256, signature } = parsed.data;
  const key = options.publicKey;
  const sig = Buffer.from(signature, "base64url");
  const message = JSON.stringify(["zeros.remote.host.v1", environment, platform, arch, version, bytes, sha256]);
  if (platform !== process.platform || arch !== process.arch || environment !== options.environment ||
    key.type !== "public" || key.asymmetricKeyType !== "ed25519" || sig.toString("base64url") !== signature ||
    !verify(null, Buffer.from(message), key, sig)) throw unavailable();
  return parsed.data;
}

function checkBytes(data: Uint8Array, release: Release) {
  if (data.byteLength !== release.bytes || createHash("sha256").update(data).digest("hex") !== release.sha256)
    throw unavailable();
}

function verifyFile(root: string, file: string, release: Release) {
  if (windows) assertWindowsStorage(root, [file]);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(release.bytes) ||
      (!windows && (stat.uid !== BigInt(process.getuid!()) || stat.mode & 0o077n))) throw unavailable();
    checkBytes(readFileSync(fd), release);
    const live = lstatSync(file, { bigint: true });
    if (!live.isFile() || live.ino !== stat.ino || live.dev !== stat.dev) throw unavailable();
  } finally { closeSync(fd); }
}

function publish(root: string, file: string, bytes: Buffer) {
  const temp = join(root, "." + randomUUID() + ".tmp");
  const fd = openSync(temp, constants.O_CREAT | constants.O_WRONLY | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  let moved = false;
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (windows) {
      publishWindowsLedger(temp, file);
      moved = true;
    } else linkSync(temp, file);
  } finally {
    if (!moved) unlinkSync(temp);
  }
  if (!windows) syncDirectory(root);
}

async function fetchRelease(download: Options["download"], signal: AbortSignal, live: () => boolean) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const cancelled = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(unavailable()), { once: true });
  });
  const monitor = setInterval(() => { if (!live()) abort(); }, 500);
  const deadline = setTimeout(abort, 120_000);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([cancelled, download(controller.signal)]);
  } finally {
    clearInterval(monitor);
    clearTimeout(deadline);
    signal.removeEventListener("abort", abort);
  }
}

/** Ensure the pinned host is available on demand. Keep the installation
 * locked through child exit and never grant the child the parent's login. */
export async function startInstalledHost(options: Options) {
  const release = authenticate(options);
  const { root, signal, current, download, initialize } = options;
  const layout = hostProfileLayout(root);
  const live = () => {
    try { return !signal.aborted && current(); } catch { return false; }
  };
  const requireLive = () => { if (!live()) throw unavailable(); };
  requireLive();
  if (layout.root !== root || canonicalHostPath(root) !== root || process.versions.electron) throw unavailable();
  assertHostProfileIsolated(layout);
  assertNoDesktopOverlap(layout, captureDesktopRoots());
  const fresh = !lstatSync(root, { throwIfNoEntry: false });
  if (fresh && windows) {
    // Provisioning verifies ownership and the inherited access rules before
    // returning. Existing installations always need a fresh inspection.
    createPrivateWindowsProfile(root);
  } else {
    if (fresh) mkdirSync(root, { mode: 0o700 });
    assertHostProfilePathsSafe(layout);
  }
  const identity = lstatSync(root, { bigint: true });
  if (!windows && (identity.mode & 0o077n)) throw unavailable();
  const owned = () => {
    const dir = lstatSync(root, { bigint: true });
    if (!dir.isDirectory() || dir.dev !== identity.dev || dir.ino !== identity.ino) throw unavailable();
    requireLive();
  };
  const lock = acquireHostProfileLock({ ...layout, lockFile: join(root, "install.lock") });
  const name = release.environment + "-" + release.version + "-" + release.sha256 + ".cjs";
  const file = join(root, name);
  try {
    owned();
    const entries = readdirSync(root);
    for (const entry of entries) {
      if (entry === "install.lock" || entry === name) continue;
      const match = /^(dev|staging)-([1-9][0-9]*)-[0-9a-f]{64}\.cjs$/.exec(entry);
      if (!match || match[1] !== release.environment || Number(match[2]) >= release.version) throw unavailable();
    }
    if (!entries.includes(name)) {
      const data = await fetchRelease(download, signal, live);
      owned();
      if (data.byteLength !== release.bytes) throw unavailable();
      const bytes = Buffer.from(data);
      checkBytes(bytes, release);
      assertHostProfilePathsSafe(layout);
      owned();
      publish(root, file, bytes);
    }
    verifyFile(root, file, release);
    owned();
    const child = fork(file, [], {
      execArgv: [], cwd: root, serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
    });
    return supervise(child, signal, live, lock.release, initialize);
  } catch (error) {
    lock.release();
    throw error;
  }
}

async function supervise(child: ChildProcess, signal: AbortSignal, live: () => boolean,
  release: () => void, initialize?: Options["initialize"]) {
  let stopping = false;
  let force: NodeJS.Timeout | undefined;
  const close = () => {
    if (stopping) return;
    stopping = true;
    force = setTimeout(() => child.kill("SIGKILL"), 5000);
    if (child.connected) child.disconnect();
  };
  const monitor = setInterval(() => { if (!live()) close(); }, 500);
  signal.addEventListener("abort", close, { once: true });
  const ended = new Promise<number | null>((resolve, reject) => {
    // Node can omit "close" when the parent disconnects IPC and there
    // are no stdio streams. "exit" confirms that the process is gone.
    const finish = (code: number | null) => {
      stopping = true;
      clearInterval(monitor);
      clearTimeout(force);
      signal.removeEventListener("abort", close);
      try { release(); resolve(code); } catch (error) { reject(error); }
    };
    child.once("exit", finish);
    child.on("error", () => {
      if (child.pid === undefined) finish(null);
      else close();
    });
  });
  const stop = () => { close(); return ended; };
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const notify = (message: unknown) => {
    if (typeof message === "object" && message && "ready" in message && message.ready === true) ready();
  };
  child.on("message", notify);
  const deadline = setTimeout(close, 20_000);
  try {
    initialize?.(child);
    await Promise.race([started, ended]);
    if (stopping || !live() || !child.connected) throw unavailable();
    return { child, ended, stop };
  } catch {
    await stop();
    throw unavailable();
  } finally {
    clearTimeout(deadline);
    child.off("message", notify);
  }
}
