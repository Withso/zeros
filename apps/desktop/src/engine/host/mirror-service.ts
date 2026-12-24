// `zeros mirror service`: keeps a Cloud mirror running across sign-ins and
// reboots with the platform's service manager. Internal builds only. The
// supervisor (`mirror service run`) starts `connect --cloud … --service
// --stored-unlock` as a child, which opens the CLI login with its stored key
// itself; the supervisor never handles a key. Stopping keeps the mirror's
// registration, as `--service` runs do: only `zeros disconnect` ends it. A
// service only resumes a folder a foreground `connect` already mirrors; it
// never creates one, so a disk not mounted yet cannot become an empty
// mirror on the disk underneath.
import { type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  MIRROR_CONNECTED, MIRROR_INTERRUPTED, MIRROR_RESUMED, MIRROR_SYNCING, MIRROR_WAITING, mirrorRunLock, STOP_ON_STDIN_CLOSE,
} from "../../cli-cloud";
import { holdsLogin, removeVaultKey, storedVaultKey, vaultRoot } from "../../cli-vault";
import { PROJECT_INDEX, ProjectIndexSchema } from "../../../electron/workspace-sync/project-index";
import { acquireExclusiveLock, LockBusyError, ownerAlive } from "../../../../../scripts/exclusive-file-lock.mjs";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "./private-file";
import { mirrorServiceFolder, mirrorServicesRoot } from "./mirror-service-paths";
import { canonicalHostPath } from "./profile";
import { atPlace, builtPlace, isPlace, wordsHere } from "../../cli-place";

export { mirrorServiceFolder, mirrorServicesRoot };
import { assertServiceSpec, type ServiceSpec } from "./service-definition";
import { SERVICE_EXIT } from "./service-exit";
import { installService, lingering, opensWindow, serviceState, startService, uninstallService, type ServiceInstallDeps } from "./service-install";
import { clearServiceMarker, readServiceMarker } from "./service-marker";
import { runningSupervisor, runSupervisor, stopRunningSupervisor, type SupervisorRunDeps } from "./service-runner";
import { runningNodeMajor, serviceNode, serviceNodeExists, serviceNodeMismatch, type ServiceNodeDeps } from "./service-node";
import { createPrivateWindowsProfile } from "./windows-profile";

export const MIRROR_SERVICE_USAGE = wordsHere("Expected mirror service enable --cloud <workspace-id> --preview <slot>/<lease> --folder <absolute-folder>, " +
  "or mirror service disable|start|stop|status --cloud <workspace-id> --folder <absolute-folder>.");
export const MIRROR_SERVICE_PREFIX = "build.zeros.mirror.";
const CONFIG_FILE = "service.json";
/** Names the child that last reported itself syncing, connected or retrying; `status` exits 0 only while it runs connected. */
export const MIRROR_READY_FILE = "ready";
const LOCK_KIND = "zeros-mirror-service";
/** Names the supervisor's current child, its start and how many it has started, for `status --serving`. */
const MIRROR_CHILD_FILE = "child";
/** `status` while the mirror is not connected: enabled but stopped, waiting, or still connecting. */
export const MIRROR_NOT_CONNECTED = 3;
/**
 * How long one child must run without exiting for `status --serving` to count
 * a mirror that says it is at work but not connected as serving: syncing its
 * first pull, which can be a long catch-up, or retrying (interrupted, or
 * waiting for a stopped workspace).
 */
export const MIRROR_SERVING_MS = 30_000;
/** How long `status --serving` waits for a child that has said none of these, within `zeros update`'s own limit. */
export const MIRROR_SERVING_LIMIT_MS = 120_000;
/** What `status --serving` prints when it exits 0, which `zeros update` repeats. */
export const MIRROR_SERVING = {
  connected: "connected",
  running: "running, not yet connected: still syncing, or the workspace may be stopped or offline",
} as const;
const SERVICES_LOCK = "services.lock";

const serviceLabel = /^build\.zeros\.mirror\.[0-9a-f]{32}$/;
const Config = z.strictObject({
  version: z.literal(1),
  /** Names this service's stop marker. */
  id: z.uuid(),
  workspaceId: z.uuid(),
  folder: z.string().min(1).max(4096),
  lease: z.string().refine(isPlace),
  node: z.string().min(1).max(4096),
  /** The Node major the service was enabled with; absent in settings from before it was recorded. */
  nodeMajor: z.number().int().positive().optional(),
  launcher: z.string().min(1).max(4096),
});
type Config = z.infer<typeof Config>;
const Spawned = z.strictObject({ token: z.string().min(1).max(128), pid: z.int().positive(), spawn: z.uuid() });
/** The child's last status line: connected or resumed, or interrupted or waiting for its workspace. A supervisor
 * from before the state was recorded wrote it only once connected. */
const Ready = Spawned.extend({ state: z.enum(["syncing", "connected", "retrying"]).default("connected") });
const Child = Spawned.extend({ started: z.int().nonnegative(), starts: z.int().positive() });
type Child = z.infer<typeof Child>;

export interface MirrorServiceDeps {
  io?: { out(line: string): void; err(line: string): void };
  install?: ServiceInstallDeps;
  /** The CLI login's home; the user's home folder by default. */
  home?: string;
  /** Whether this login has a stored key; the CLI vault's answer by default. */
  storedKey?: (home: string, vaultName: string) => boolean;
  /** Forgets this login's stored key, as `zeros login unlock-key remove --without-phrase` does; whether one was removed. */
  removeKey?: (home: string, vaultName: string) => Promise<boolean>;
  node?: string;
  /** How the recorded Node is chosen; see serviceNode. */
  nodeLinks?: ServiceNodeDeps;
  /** The Node version a recorded program now starts; see serviceNodeVersion. */
  nodeVersion?: (file: string) => Promise<string | null>;
  launcher?: string;
  tempRoots?: readonly string[];
  wait?: (ms: number) => Promise<void>;
  /** The clock `status --serving` measures a child's run with. */
  now?: () => number;
  run?: SupervisorRunDeps;
}

/** One service per workspace and folder, named from the folder as the mirror's own records name it. */
export function mirrorServiceLabel(workspaceId: string, folder: string): string {
  return MIRROR_SERVICE_PREFIX + createHash("sha256").update(JSON.stringify([workspaceId.toLowerCase(), folder])).digest("hex").slice(0, 32);
}


/**
 * The folder as the mirror recorded it: `connect` names a folder by its
 * real path, which also settles case on APFS and NTFS, links, `C:` against
 * `c:` and a trailing separator. `null` while it does not exist, as on a
 * disk not mounted yet.
 */
function realFolder(folder: string): string | null {
  try { return realpathSync.native(folder); } catch { return null; }
}

function privateFolder(dir: string) {
  if (lstatSync(dir, { throwIfNoEntry: false })) return;
  if (process.platform === "win32") createPrivateWindowsProfile(dir);
  else mkdirSync(dir, { mode: 0o700 });
}

export function mirrorServiceSpec(dir: string, label: string, config: Config): ServiceSpec {
  return {
    label, description: "Zeros Cloud mirror",
    program: config.node,
    // Only the label: the folder's name never has to survive a definition's quoting and expansion.
    args: ["--no-global-search-paths", config.launcher, "mirror", "service", "run", "--label", label],
    workingDirectory: dir, logDirectory: path.join(dir, "logs"),
    // A mirror on a disk mounted after boot.
    mounts: [config.folder],
  };
}

/** The child the supervisor runs: the mirror itself, opening the login with its stored key and never prompting. */
export function mirrorServiceChildArgs(config: Config): string[] {
  // As a person would type it: a released program refuses the option, also from itself.
  return ["--no-global-search-paths", config.launcher, "connect", "--cloud", config.workspaceId, ...(builtPlace ? [] : ["--preview", config.lease]),
    "--folder", config.folder, "--service", STOP_ON_STDIN_CLOSE, "--stored-unlock"];
}

type Verb = "enable" | "disable" | "start" | "stop" | "status" | "run";
type Command = { verb: Verb; detached: boolean; serving: boolean; preview?: string } &
  ({ label: string; workspaceId?: undefined; folder?: undefined } | { label?: undefined; workspaceId: string; folder: string });

function parse(args: readonly string[]): Command | null {
  const [verb, ...rest] = args;
  if (!["enable", "disable", "start", "stop", "status", "run"].includes(verb ?? "")) return null;
  const flags = new Map<string, string>();
  let detached = false, serving = false;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    if (flag === "--detached" && verb === "run" && !detached) detached = true;
    // `zeros update`'s health check; not in the usage, like `run`.
    else if (flag === "--serving" && verb === "status" && !serving) serving = true;
    else if (["--cloud", "--folder", "--preview", "--label"].includes(flag) && !flags.has(flag) && rest[i + 1]) flags.set(flag, rest[++i]!);
    else return null;
  }
  const preview = flags.get("--preview");
  if (verb === "enable" ? !preview || !isPlace(preview) : preview !== undefined) return null;
  const label = flags.get("--label"), cloud = flags.get("--cloud"), folder = flags.get("--folder");
  // A service's own definition and the update name it by label; a person by workspace and folder.
  if (label !== undefined) {
    if (verb === "enable" || cloud !== undefined || folder !== undefined || !serviceLabel.test(label)) return null;
    return { verb: verb as Verb, detached, serving, label };
  }
  if (verb === "run" || !cloud || !z.uuid().safeParse(cloud).success || !folder || !path.isAbsolute(folder)) return null;
  return { verb: verb as Verb, detached, serving, preview, workspaceId: cloud.toLowerCase(), folder: path.resolve(folder) };
}

function readConfig(dir: string): Config | null {
  let text: string | null;
  try { text = readPrivateFile(dir, CONFIG_FILE, 16_384); } catch { return null; }
  return text === null ? null : Config.parse(JSON.parse(text));
}

const sameFolder = (a: string, b: string) => process.platform === "darwin" || process.platform === "win32"
  ? a.toLowerCase() === b.toLowerCase() : a === b;

/** This workspace and folder's service, also while the folder is missing and so cannot name itself. */
function locate(home: string, workspaceId: string, folder: string) {
  const real = realFolder(folder) ?? canonicalHostPath(folder);
  const label = mirrorServiceLabel(workspaceId, real);
  const dir = mirrorServiceFolder(home, label);
  let config: Config | null = null;
  try { config = readConfig(dir); } catch { /* reported as not enabled */ }
  if (config) return { label, dir, config };
  let names: string[] = [];
  try { names = readdirSync(mirrorServicesRoot(home)); } catch { /* no services yet */ }
  for (const name of names) {
    if (!serviceLabel.test(name)) continue;
    try {
      const other = readConfig(mirrorServiceFolder(home, name));
      if (other && other.workspaceId === workspaceId && (sameFolder(other.folder, real) || sameFolder(other.folder, folder)))
        return { label: name, dir: mirrorServiceFolder(home, name), config: other };
    } catch { /* not this one */ }
  }
  return { label, dir, config: null };
}

/** The metadata file's text, checked and read through one descriptor: never a link, a device, another name of a file,
 * another user's file or a large one. */
function readMarker(file: string, limit = 65_536): string {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || (process.getuid && stat.uid !== process.getuid()))
      throw new Error("not a mirror's metadata");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** The workspace and account a mirror folder's own metadata names, in either layout; "both" when it holds both, which
 * no mirror ever does; null when it names none. */
function mirrorIdentity(folder: string): { workspaceId: string; accountId: string } | "both" | null {
  try {
    const meta = lstatSync(path.join(folder, ".zeros-sync"), { throwIfNoEntry: false });
    const index = lstatSync(path.join(folder, PROJECT_INDEX), { throwIfNoEntry: false });
    if (meta && index) return "both";
    if (index) {
      const parsed = ProjectIndexSchema.safeParse(JSON.parse(readMarker(path.join(folder, PROJECT_INDEX), 1024 * 1024)));
      return parsed.success ? { workspaceId: parsed.data.workspaceId, accountId: parsed.data.accountId } : null;
    }
    if (!meta?.isDirectory()) return null;
    const root = JSON.parse(readMarker(path.join(folder, ".zeros-sync", "root.json"))) as { workspaceId?: unknown; accountId?: unknown };
    return typeof root.workspaceId === "string" && typeof root.accountId === "string" ? { workspaceId: root.workspaceId, accountId: root.accountId } : null;
  } catch { return null; }
}

/**
 * Whether `folder` is this workspace's mirror for this CLI login: its
 * metadata names the workspace and the login holds its sealed record,
 * named as `connect` names it.
 */
function mirrorRecorded(vaultDir: string, vaultName: string, workspaceId: string, folder: string): boolean {
  const root = mirrorIdentity(folder);
  if (!root || root === "both" || root.workspaceId.toLowerCase() !== workspaceId) return false;
  try {
    return [...new Set([root.workspaceId, workspaceId])].some(id => {
      const key = createHash("sha256").update(JSON.stringify([root.accountId, id, folder])).digest("hex");
      return lstatSync(path.join(vaultDir, `${vaultName}.mirror-${key}.sealed`), { throwIfNoEntry: false })?.isFile() === true;
    });
  } catch { return false; }
}

/**
 * The message for a `connect` of this mirror that runs outside the service and
 * holds its record, or null. The service's child would only wait for it, so
 * enable and start name it instead. Best effort: a folder or lock that cannot
 * be read names nothing, and the child still refuses a second run itself.
 */
function foregroundMirror(home: string, lease: string, workspaceId: string, folder: string): string | null {
  let held: { pid: number | null } | null;
  const root = mirrorIdentity(folder);
  if (!root || root === "both") return null;
  try { held = mirrorRunLock(home, lease, root.accountId, workspaceId, folder); } catch { return null; }
  if (!held) return null;
  return held.pid ? `A zeros connect for this folder is running in process ${held.pid}. Stop it first.`
    : "A zeros connect for this folder is running. Stop it first.";
}

/** A path the platform's usual shell, sh or PowerShell, reads back unchanged. */
function quoteArg(value: string, platform = process.platform) {
  if (/^[\w./:\\-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", platform === "win32" ? "''" : "'\\''")}'`;
}

/** What a permanent stop means for the mirror whose service keeps `dir`, and the command that comes next. */
function mirrorStopReason(code: number, config: Pick<Config, "workspaceId" | "folder" | "lease">, dir: string): string {
  const selector = `--cloud ${config.workspaceId} --folder ${quoteArg(config.folder)}`;
  const start = `zeros mirror service start ${selector}`;
  switch (code) {
    case SERVICE_EXIT.usage:
      return "The service's settings are not valid for this mirror. Run zeros mirror service enable again.";
    case SERVICE_EXIT.needsSignIn:
      return holdsLogin(path.dirname(path.dirname(dir)), config.lease.replace("/", "-"))
        ? `This computer's sign-in ran out. Run zeros login${atPlace(config.lease)}, then ${start}`
        : `This computer is signed out. Run zeros login${atPlace(config.lease)}, then zeros connect with a new folder.`;
    case SERVICE_EXIT.ended:
      return `This mirror was disconnected, replaced or lost access to the workspace; remove its service with zeros mirror service disable ${selector}`;
    case SERVICE_EXIT.unlockUnavailable:
      return `The stored CLI login key cannot be used. Run zeros login unlock-key store${atPlace(config.lease)}, then ${start}`;
    case SERVICE_EXIT.needsAttention:
      return `The mirror is waiting for you: its folder or metadata changed, or the workspace cannot be mirrored. Resolve it, then ${start}`;
    default:
      return `The service stopped with exit code ${code}. To start it again: ${start}`;
  }
}

function exists(file: string) {
  try { return lstatSync(file).isFile(); } catch { return false; }
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

const insideTemp = (file: string, roots: readonly string[]) => roots.some(root => file === root || file.startsWith(root + path.sep));

/** A folder this mirror can resume: present, with the metadata `connect` keeps in it, in either layout. */
function mirrorFolderReady(folder: string) {
  try {
    const meta = lstatSync(path.join(folder, ".zeros-sync"), { throwIfNoEntry: false });
    const index = lstatSync(path.join(folder, PROJECT_INDEX), { throwIfNoEntry: false });
    return lstatSync(folder).isDirectory() && (meta ? !index && meta.isDirectory() : index?.isFile() === true);
  } catch { return false; }
}

/** Whether the running supervisor's current child last reported itself connected, or at work (syncing or retrying), and that child. */
function connected(dir: string) {
  const supervisor = runningSupervisor(dir, LOCK_KIND);
  if (!supervisor) return { supervisor, connected: false, working: false, child: null };
  let child: Child | null = null;
  try {
    const found = Child.parse(JSON.parse(readPrivateFile(dir, MIRROR_CHILD_FILE, 512) ?? "null"));
    if (found.token === supervisor.token && alive(found.pid)) child = found;
  } catch { /* no child runs */ }
  try {
    const ready = Ready.parse(JSON.parse(readPrivateFile(dir, MIRROR_READY_FILE, 512) ?? "null"));
    const current = ready.token === supervisor.token && alive(ready.pid) && ready.spawn === child?.spawn;
    return { supervisor, child, connected: current && ready.state === "connected", working: current && ready.state !== "connected" };
  } catch { return { supervisor, child, connected: false, working: false }; }
}

/**
 * `zeros update`'s health check: whether the mirror serves again. It does
 * once its current child reports itself connected or resumed, or once that
 * same child has run for MIRROR_SERVING_MS without exiting and last said it
 * is syncing or retrying, as it does during a long catch-up or while its
 * workspace is stopped or offline. A child that exits in the window, with any
 * code, fails it, so a crash loop never passes, and so does one that says
 * none of these within MIRROR_SERVING_LIMIT_MS.
 */
async function serving(dir: string, now: () => number, wait: (ms: number) => Promise<void>): Promise<keyof typeof MIRROR_SERVING | string> {
  const first = connected(dir);
  if (!first.supervisor) return "The mirror service is not running.";
  if (!first.child) return "The mirror service is starting its mirror.";
  const begin = now();
  for (;;) {
    const state = connected(dir);
    const same = state.child?.spawn === first.child.spawn && state.child.starts === first.child.starts;
    if (!same) return "The mirror restarted while it was checked.";
    if (state.connected) return "connected";
    const window = first.child.started + MIRROR_SERVING_MS - now();
    if (state.working && window <= 0) return "running";
    if (now() - begin >= MIRROR_SERVING_LIMIT_MS) return "The mirror has not connected, and has not said it is syncing, waiting or retrying.";
    await wait(window > 0 ? Math.min(1000, window) : 1000);
  }
}

/** The supervisor the service manager runs for one mirror, kept in `dir`. */
export function runMirrorService(dir: string, deps: SupervisorRunDeps = {}): Promise<number> {
  let token: string | undefined, current: { pid: number; spawn: string } | undefined, starts = 0;
  const clearReady = () => { try { removePrivateFile(dir, MIRROR_READY_FILE); } catch { /* status then compares its token */ } };
  const clearChild = () => { try { removePrivateFile(dir, MIRROR_CHILD_FILE); } catch { /* status then checks its process */ } };
  const config = () => { try { return readConfig(dir); } catch { return null; } };
  return runSupervisor({
    dir, kind: LOCK_KIND, prefix: "mirror: ", tag: "zeros-mirror", what: "mirror", stdin: "pipe",
    relaunch: ["mirror", "service", "run", "--label", path.basename(dir)],
    // Never start into a missing folder: that is a disk not mounted yet, and the mirror would create a new one.
    folderReady: () => {
      const settings = config();
      return !settings || mirrorFolderReady(settings.folder);
    },
    load() {
      const settings = config();
      return settings && { id: settings.id, node: settings.node, args: mirrorServiceChildArgs(settings), cwd: dir };
    },
    // Left by a run before a power loss or a killed supervisor; this one has not connected yet.
    locked(held) {
      token = held;
      clearReady();
      clearChild();
    },
    spawned(child: ChildProcess) {
      starts++;
      current = child.pid ? { pid: child.pid, spawn: randomUUID() } : undefined;
      if (!current || !token) return clearChild();
      try {
        writePrivateFile(dir, MIRROR_CHILD_FILE, JSON.stringify({ token, ...current, started: Date.now(), starts }), { exclusive: false });
      } catch { clearChild(); }
    },
    // With STOP_ON_STDIN_CLOSE the child stops in order when its stdin ends, keeping its registration, on every
    // platform; nothing is ever written to it. It is killed after the drain time. A supervisor that dies closes the
    // pipe too, so its child never outlives it. launchd and systemd stops also reach the child as SIGTERM.
    drain: child => { child.stdin?.end(); },
    line: text => {
      // The child's last status: each line is printed once per change, as a whole line.
      const state = text === MIRROR_SYNCING ? "syncing" : text === MIRROR_CONNECTED || text === MIRROR_RESUMED ? "connected"
        : text === MIRROR_INTERRUPTED || text === MIRROR_WAITING ? "retrying" : null;
      if (!state || !token || !current) return;
      try { writePrivateFile(dir, MIRROR_READY_FILE, JSON.stringify({ token, ...current, state }), { exclusive: false }); } catch { clearReady(); }
    },
    ended: () => {
      current = undefined;
      clearReady();
      clearChild();
    },
    stopped: code => {
      const settings = config();
      return settings ? mirrorStopReason(code, settings, dir) : undefined;
    },
  }, deps);
}

/** One enable or disable of any service under this home at a time, so the shared login key is never orphaned or lost. */
async function withServicesLock<T>(root: string, wait: (ms: number) => Promise<void>, work: () => Promise<T> | T): Promise<T> {
  privateFolder(root);
  for (let waited = 0; ; waited += 250) {
    let release: (() => void) | undefined;
    try {
      release = acquireExclusiveLock({
        file: path.join(root, SERVICES_LOCK), record: { kind: "zeros-services" },
        classify: ({ owner }) => owner?.kind === "zeros-services" && !ownerAlive(owner) ? "stale" : "live",
      });
    } catch (error) {
      if (!(error instanceof LockBusyError) || waited >= 10_000) {
        throw error instanceof LockBusyError ? new Error("Another service is being enabled or disabled. Retry in a moment.") : error;
      }
      await wait(250);
      continue;
    }
    try { return await work(); } finally { release(); }
  }
}

/** The other services of this home that start with this login's stored key, of any kind. */
function otherServicesOf(root: string, label: string, preview: string) {
  let names: string[] = [];
  try { names = readdirSync(root); } catch { return 0; }
  return names.filter(name => {
    if (name === label || !/^build\.zeros\.[a-z]+\.[0-9a-f-]{32,36}$/.test(name)) return false;
    try { return (JSON.parse(readPrivateFile(path.join(root, name), CONFIG_FILE, 16_384) ?? "null") as { lease?: unknown })?.lease === preview; } catch { return false; }
  }).length;
}

export async function manageMirrorService(args: readonly string[], deps: MirrorServiceDeps = {}): Promise<number> {
  const out = deps.io?.out ?? console.log, err = deps.io?.err ?? console.error;
  const command = parse(args);
  if (!command) {
    err(MIRROR_SERVICE_USAGE);
    return SERVICE_EXIT.usage;
  }
  const home = deps.home ?? homedir();
  const wait = deps.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const platform = deps.install?.platform ?? process.platform;
  const servicesRoot = mirrorServicesRoot(home);
  if (command.verb === "run") return runMirrorService(mirrorServiceFolder(home, command.label!), { ...deps.run, detached: command.detached });
  try {
    if (command.verb === "enable") {
      const { workspaceId, preview } = command as Command & { workspaceId: string; preview: string };
      const temps = deps.tempRoots ?? [realpathSync.native(tmpdir())];
      const node = serviceNode(deps.node ?? process.execPath, temps, deps.nodeLinks);
      const launcher = deps.launcher ?? path.resolve(process.argv[1] ?? "");
      if (!path.isAbsolute(launcher) || !serviceNodeExists(node) || !exists(launcher) || insideTemp(node, temps) || insideTemp(launcher, temps)) {
        err("Install zeros outside a temporary folder before enabling the service, so it still exists after a restart.");
        return 1;
      }
      const vault = vaultRoot(home);
      if (path.join(vault.root, "services") !== servicesRoot) throw new Error("Mirror service unavailable.");
      const vaultName = preview.replace("/", "-");
      const folder = realFolder(command.folder!);
      const connectFirst = `Connect it once first: zeros connect --cloud ${workspaceId}${atPlace(preview)} --folder ${quoteArg(command.folder!)}`;
      if (folder && mirrorIdentity(folder) === "both") {
        err(`${command.folder} holds the metadata of both a one-repository mirror and a mirror of several repositories. ` +
          "Choose a new folder and connect it once.");
        return 1;
      }
      if (!folder || !mirrorRecorded(vault.root, vaultName, workspaceId, folder)) {
        err(`${command.folder} is not a Cloud mirror of this workspace for this CLI login. ${connectFirst}`);
        return 1;
      }
      if (insideTemp(folder, temps)) {
        err("Choose a mirror folder outside the temporary folder, so it still exists after a restart.");
        return 1;
      }
      const hasKey = () => (deps.storedKey ?? ((h, name) => storedVaultKey(h, name) !== null))(home, vaultName);
      if (!hasKey()) {
        err(`Store the CLI login key first: zeros login unlock-key store${atPlace(preview)}`);
        return 1;
      }
      const label = mirrorServiceLabel(workspaceId, folder), dir = mirrorServiceFolder(home, label);
      if (runningSupervisor(dir, LOCK_KIND)) {
        err("This mirror service is running. Stop it first, then rerun this command.");
        return 1;
      }
      const foreground = foregroundMirror(home, preview, workspaceId, folder);
      if (foreground) {
        err(foreground);
        return 1;
      }
      const config = await withServicesLock(servicesRoot, wait, () => {
        // A disable that just removed the key it found unused must not leave this service without one.
        if (!hasKey()) return null;
        privateFolder(dir);
        const previous = readConfig(dir);
        const next = Config.parse({ version: 1, id: previous?.id ?? randomUUID(), workspaceId, folder, lease: preview, node,
          nodeMajor: deps.nodeLinks?.major ?? runningNodeMajor(), launcher });
        assertServiceSpec(mirrorServiceSpec(dir, label, next));
        vault.check();
        writePrivateFile(dir, CONFIG_FILE, JSON.stringify(next), { exclusive: false });
        clearServiceMarker(dir);
        installService(mirrorServiceSpec(dir, label, next), deps.install);
        return next;
      });
      if (!config) {
        err(`Store the CLI login key first: zeros login unlock-key store${atPlace(preview)}`);
        return 1;
      }
      out("Mirror service enabled. It keeps this Cloud mirror running now and whenever you sign in.");
      if (opensWindow(mirrorServiceSpec(dir, label, config), deps.install)) out("At each sign-in a console window opens for a moment while the service starts in the background.");
      if (platform === "linux") {
        out(lingering(deps.install)
          ? "Lingering is on, so it also starts at boot before you sign in."
          : "It starts when you sign in. To start it at boot, run: sudo loginctl enable-linger <your user>");
      }
      return 0;
    }
    const found = command.label !== undefined
      ? { label: command.label, dir: mirrorServiceFolder(home, command.label), config: readConfig(mirrorServiceFolder(home, command.label)) }
      : locate(home, command.workspaceId, command.folder);
    const { label, dir, config } = found;
    if (!config) {
      if (command.verb === "status") {
        out("No mirror service is enabled for this workspace and folder.");
        return MIRROR_NOT_CONNECTED;
      }
      err("No mirror service is enabled for this workspace and folder. Run mirror service enable first.");
      return 1;
    }
    const stop = () => stopRunningSupervisor(dir, LOCK_KIND, { wait: deps.wait, what: "mirror service" });
    if (command.verb === "start") {
      if (runningSupervisor(dir, LOCK_KIND)) {
        clearServiceMarker(dir);
        out("Mirror service is already running.");
        return 0;
      }
      // Its own child holds the record only while its supervisor runs, so a holder now is another run.
      const foreground = foregroundMirror(home, config.lease, config.workspaceId, config.folder);
      if (foreground) {
        err(foreground);
        return 1;
      }
      clearServiceMarker(dir);
      startService(label, deps.install);
      out("Mirror service started.");
      return 0;
    }
    if (command.verb === "stop") {
      out(await stop() ? "Mirror service stopped. The mirror stays registered; it starts again when you next sign in, or with mirror service start."
        : "The mirror service is not running.");
      return 0;
    }
    if (command.verb === "status" && command.serving) {
      const result = await serving(dir, deps.now ?? Date.now, wait);
      if (result === "connected" || result === "running") {
        out(MIRROR_SERVING[result]);
        return 0;
      }
      out(result);
      return MIRROR_NOT_CONNECTED;
    }
    if (command.verb === "status") {
      const state = serviceState(label, deps.install);
      const now = connected(dir);
      out(`Mirror service: ${state.installed ? "enabled" : "not loaded"}, ` +
        `${now.supervisor ? `running (supervisor process ${now.supervisor.pid})` : "not running"}, ${now.connected ? "connected" : "not connected"}.`);
      if (!mirrorFolderReady(config.folder))
        out(`The mirror folder ${config.folder} is not available. If its disk is not mounted yet, the service waits for it.`);
      const marker = readServiceMarker(dir, config.id);
      if (marker) out(`Stopped at ${marker.at}: ${mirrorStopReason(marker.code, config, dir)}`);
      for (const [file, present] of [[config.node, serviceNodeExists], [config.launcher, exists]] as const) {
        if (!present(file)) out(`The service runs ${file}, which no longer exists. Run zeros mirror service enable again.`);
      }
      const mismatch = await serviceNodeMismatch(config.node, config.nodeMajor, "zeros mirror service enable", deps.nodeVersion);
      if (mismatch) out(mismatch);
      return now.connected ? 0 : MIRROR_NOT_CONNECTED;
    }
    // disable: remove the definition, stop in order, then the settings and, if nothing else uses it, the login's key.
    // All of it under the lock, so an enable of this mirror either finishes before it or starts after it,
    // never leaving a definition without its settings, or settings whose key was just removed.
    vaultRoot(home);
    let current = config;
    const others = await withServicesLock(servicesRoot, wait, async () => {
      current = readConfig(dir) ?? config;
      uninstallService(label, deps.install);
      await stop();
      removePrivateFile(dir, CONFIG_FILE);
      removePrivateFile(dir, MIRROR_READY_FILE);
      removePrivateFile(dir, MIRROR_CHILD_FILE);
      clearServiceMarker(dir);
      const remaining = otherServicesOf(servicesRoot, label, current.lease);
      if (remaining) return remaining;
      const vaultName = current.lease.replace("/", "-");
      try {
        const removed = await (deps.removeKey ?? (async (h, name) => (await removeVaultKey(h, name, null)).removed))(home, vaultName);
        if (removed) out("Removed the stored CLI login key, since no other service uses it. " +
          `Store it again with zeros login unlock-key store${atPlace(current.lease)} if something else needs it.`);
      } catch (error) {
        err(`The stored CLI login key was not removed${error instanceof Error && error.message ? ": " + error.message : "."} ` +
          `Remove it with zeros login unlock-key remove${atPlace(current.lease)} --without-phrase`);
      }
      return 0;
    });
    if (others) out(`Kept the stored CLI login key: ${others === 1 ? "another service uses" : `${others} other services use`} it.`);
    out("Mirror service disabled. The mirror stays registered and its folder is kept. " +
      `To end it: zeros disconnect --cloud ${current.workspaceId}${atPlace(current.lease)}`);
    return 0;
  } catch (error) {
    err(error instanceof Error && error.message ? error.message : "Mirror service unavailable.");
    return 1;
  }
}
