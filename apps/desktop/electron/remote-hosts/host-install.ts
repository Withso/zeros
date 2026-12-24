// Source harness only. The local operator supplies the trusted build key,
// release manifest and byte source. None come from a paired controller.
import { setTimeout as delay } from "node:timers/promises";
import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomUUID, verify, type KeyObject } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  assertHostProfileIsolated, assertHostProfilePathsSafe, assertNoDesktopOverlap, canonicalHostPath, captureDesktopRoots, hostProfileLayout, within,
} from "../../src/engine/host/profile";
import { acquireHostProfileLock, HostProfileHeldError } from "../../src/engine/host/profile-lock";
import { assertWindowsStorage, createPrivateWindowsProfile, publishWindowsLedger } from "../../src/engine/host/windows-profile";
import { createPrivateDirectory } from "../../src/engine/env/private-directory";
import { syncDirectory } from "./controller-identity";
import { HOST_RELAY_ENVIRONMENTS } from "@zeros/protocol/relay/environments";

const manifest = z.strictObject({
  version: z.int().positive(), environment: z.enum(HOST_RELAY_ENVIRONMENTS),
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

function authenticate(options: Pick<Options, "environment" | "release" | "publicKey">): Release {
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

type Ownership = Pick<Options, "root" | "environment" | "current" | "signal">;

type RuntimeIdentity = { dev: bigint; ino: bigint };

function lockRuntime({ root, signal, current }: Ownership, create: boolean, expected?: RuntimeIdentity, exclusive = false, take = true, patience = 0) {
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
  if ((fresh && !create) || (exclusive && !fresh)) throw unavailable();
  if (fresh && windows) {
    // Provisioning verifies ownership and the inherited access rules before
    // returning. Existing installations always need a fresh inspection.
    createPrivateWindowsProfile(root);
  } else {
    if (fresh) mkdirSync(root, { mode: 0o700 });
    assertHostProfilePathsSafe(layout);
  }
  const identity = lstatSync(root, { bigint: true });
  if (expected && (identity.dev !== expected.dev || identity.ino !== expected.ino)) throw unavailable();
  if (!windows && (identity.mode & 0o077n)) throw unavailable();
  const owned = () => {
    const dir = lstatSync(root, { bigint: true });
    if (!dir.isDirectory() || dir.dev !== identity.dev || dir.ino !== identity.ino) throw unavailable();
    requireLive();
  };
  const lock = take ? waitForLock({ ...layout, lockFile: join(root, "install.lock") }, patience) : { release() {} };
  return { lock, owned, live, identity };
}

function waitForLock(layout: Parameters<typeof acquireHostProfileLock>[0], patience: number) {
  const until = performance.now() + patience;
  while (true) {
    try { return acquireHostProfileLock(layout); } catch (error) {
      if (!(error instanceof HostProfileHeldError) || performance.now() >= until) throw error;
    }
    // Uneven, so that commands waiting together do not keep meeting.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 + Math.random() * 60);
  }
}

const releaseName = (release: Release) => release.environment + "-" + release.version + "-" + release.sha256 + ".cjs";

// Tools can create AppData and caches just by starting. Keep disposable
// state outside the signed inventory and the separately owned host profile.
function temporaryHome(root: string) {
  const parent = canonicalHostPath(createPrivateDirectory("host-"));
  const home = join(parent, "home");
  if (within(home, root)) throw unavailable();
  if (windows) createPrivateWindowsProfile(home);
  else mkdirSync(home, { mode: 0o700 });
  const made = lstatSync(home, { bigint: true });
  const check = (path: string) => {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory() || stat.dev !== made.dev || stat.ino !== made.ino || canonicalHostPath(path) !== path) throw unavailable();
  };
  return {
    home,
    check: () => check(home),
    remove() {
      check(home);
      const aside = join(parent, "removing");
      renameSync(home, aside);
      check(aside);
      rmSync(aside, { recursive: true, maxRetries: 3 });
      rmdirSync(parent);
    },
  };
}

interface Prepared {
  home?: string;
  identity: RuntimeIdentity;
  file: string;
  releaseLock(): void;
  live(): boolean;
  installed: boolean;
  version: number;
}

// Keep the final signature and ownership checks in the same turn as fork.
async function prepareHost<T>(options: Options, consume: (ready: Prepared) => T, launch?: { identity?: RuntimeIdentity }) {
  const release = authenticate(options);
  const { root, download, signal } = options;
  const { lock, owned, live, identity } = lockRuntime(options, !launch?.identity, launch?.identity);
  let scratch: ReturnType<typeof temporaryHome> | undefined;
  const releaseLock = () => {
    try { scratch?.remove(); } finally { lock.release(); }
  };
  const name = releaseName(release);
  const file = join(root, name);
  try {
    owned();
    const entries = readdirSync(root);
    for (const entry of entries) {
      if (entry === "install.lock" || entry === name) continue;
      const match = /^([a-z]+)-([1-9][0-9]*)-[0-9a-f]{64}\.cjs$/.exec(entry);
      if (!match || match[1] !== release.environment || Number(match[2]) >= release.version) throw unavailable();
    }
    if (!entries.includes(name)) {
      const data = await fetchRelease(download, signal, live);
      owned();
      if (data.byteLength !== release.bytes) throw unavailable();
      const bytes = Buffer.from(data);
      checkBytes(bytes, release);
      assertHostProfilePathsSafe(hostProfileLayout(root));
      owned();
      publish(root, file, bytes);
    }
    if (launch) scratch = temporaryHome(root);
    verifyFile(root, file, release);
    owned();
    scratch?.check();
    return consume({ file, identity, releaseLock, ...(scratch && { home: scratch.home }), live, installed: !entries.includes(name), version: release.version });
  } catch (error) {
    releaseLock();
    throw error;
  }
}

/** Install or upgrade with no process start and no device enrollment. */
export async function stageHostRelease(options: Omit<Options, "initialize">) {
  return prepareHost(options, ({ releaseLock, installed, version }) => {
    releaseLock();
    return { version, installed };
  });
}

/** Only trusted local build manifests identify removable bytes. Keep the
 * profile, grants, login and repositories outside this operation. */
export function uninstallHostReleases(options: Ownership, manifests: readonly Pick<Options, "release" | "publicKey">[]) {
  const { root, environment } = options;
  const releases = manifests.map(({ publicKey, release }) => authenticate({ environment, release, publicKey }));
  const signed = new Map(releases.map(item => [releaseName(item), item]));
  const { lock, owned } = lockRuntime(options, false);
  try {
    owned();
    const files = readdirSync(root).filter(name => name !== "install.lock").map(name => {
      const release = signed.get(name);
      if (!release) throw unavailable();
      const file = join(root, name);
      verifyFile(root, file, release);
      return { file, release };
    });
    // An interrupted removal must leave the highest revision in place.
    files.sort((a, b) => a.release.version - b.release.version);
    for (const { file, release } of files) {
      verifyFile(root, file, release);
      owned();
      unlinkSync(file);
      if (!windows) syncDirectory(root);
    }
    return files.length;
  } finally { lock.release(); }
}

/** Keep the installation locked through child exit and never grant
 * the child the parent's login. */
export async function startInstalledHost(options: Options) {
  return launchInstalledHost(options);
}

function launchInstalledHost(options: Options, installation?: { identity?: RuntimeIdentity }) {
  const { signal, initialize } = options;
  return prepareHost(options, ({ file, home, live, releaseLock, identity }) => {
    if (!home) throw unavailable();
    if (installation) installation.identity ??= identity;
    const child = fork(file, [], {
      execArgv: [], cwd: home, serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: {
        HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home,
        ...(windows && { APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local") }),
        SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
      },
    });
    return supervise(child, signal, live, releaseLock, initialize);
  }, installation ?? {});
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

type SupervisorOptions = Omit<Options, "initialize"> & {
  initialize(child: ChildProcess, mode: "initial" | "resume"): void;
};

/** A crash can retry the existing installation twice. The launcher owns
 * enrollment and must reopen the same profile and device on resume. */
export async function superviseInstalledHost(options: SupervisorOptions) {
  const { initialize, signal: owner, current, ...source } = options;
  const stop = new AbortController();
  const signal = AbortSignal.any([owner, stop.signal]);
  const release = authenticate(options);
  // A restart may reuse only the folder we locked on the first start.
  const installation: { identity?: RuntimeIdentity } = {};
  let generation = 0;
  let withdrawn = false;
  function authorized() {
    if (signal.aborted || withdrawn) return false;
    try {
      if (current()) return true;
    } catch { /* End this generation permanently if the owner is unavailable. */ }
    withdrawn = true;
    return false;
  }
  async function launch() {
    const mode = generation ? "resume" : "initial";
    const host = await launchInstalledHost({
      ...source, signal, release, current: authorized,
      download: generation ? async () => { throw unavailable(); } : source.download,
      initialize: child => initialize(child, mode),
    }, installation);
    generation++;
    return host;
  }
  const first = await launch();
  async function follow() {
    let running = first;
    for (;;) {
      const code = await running.ended;
      if (stop.signal.aborted) return "stopped";
      if (!authorized()) return "access-ended";
      if (code === 0) return "exited";
      if (generation >= 3) return "restart-limit";
      try {
        await delay(generation * 500, undefined, { signal });
        running = await launch();
      } catch {
        if (stop.signal.aborted) return "stopped";
        return authorized() ? "restart-failed" : "access-ended";
      }
    }
  }
  const ended = follow();
  return {
    get generation() { return generation; },
    ended,
    stop: () => { stop.abort(); return ended; },
  };
}

/** The standalone installer uses the same protected root and lock as staging. */
/**
 * Every installed command holds this lock while it checks and loads its
 * version. A command waits for another one: Windows starts a service only
 * once, so giving up beside a status check would leave it stopped.
 */
export function lockHostInstallation(root: string, create: boolean) {
  return lockRuntime({ root, environment: "dev", current: () => true, signal: new AbortController().signal }, create, undefined, create, true,
    create ? 0 : 60_000);
}

/** The same checks without the lock, for a stop when the disk has no room to write one. */
export function checkHostInstallation(root: string) {
  return lockRuntime({ root, environment: "dev", current: () => true, signal: new AbortController().signal }, false, undefined, false, false);
}
