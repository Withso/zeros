import { lstatSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { developmentContainers } from "../db/local-development-paths.cjs";
import { realProfileRoots, zerosDataDir, zerosDbPath, zerosDesignWorkspacesRoot, zerosLocalLogDir, zerosStateRoot, zerosWorkspacesRoot } from "../db/paths";
import { groupWriteIsPrivate } from "./private-group";
import { assertWindowsStorage, localWindowsPath } from "./windows-profile";

/** Every per-profile root a foreground host owns, all under one directory. */
export interface HostProfileLayout {
  root: string;
  /** zeros.db, engine runtime manifests, worktree recovery seeds, provider state. */
  dataDir: string;
  /** settings.toml, credentials, state.db, agent auth. */
  stateRoot: string;
  workspacesRoot: string;
  designWorkspacesRoot: string;
  logDir: string;
  /** The ownership lock and, later, the host socket. */
  runtimeDir: string;
  lockFile: string;
}

export class HostProfileError extends Error {
  readonly code = "HOST_PROFILE_REFUSED";
}

/** The profile was named by a path other than its real one, such as a Windows 8.3 short name or a link. */
export class HostProfileRealPathError extends HostProfileError {}

/**
 * The link checks compare the given root with what the filesystem resolves,
 * so only the real path is accepted. The refusal names it when it resolves.
 */
export function assertHostRealPath(root: string): void {
  const real = canonicalHostPath(root);
  if (real !== root) throw new HostProfileRealPathError(`The host profile path ${root} must be given by its real path: use ${real}.`);
}

export function hostProfileLayout(root: string): HostProfileLayout {
  if (!root || !path.isAbsolute(root)) throw new HostProfileError("The host profile must be an absolute path.");
  const base = path.resolve(root);
  const runtimeDir = path.join(base, "runtime");
  return {
    root: base,
    dataDir: path.join(base, "data"),
    stateRoot: path.join(base, "state"),
    workspacesRoot: path.join(base, "workspaces"),
    designWorkspacesRoot: path.join(base, "design workspaces"),
    logDir: path.join(base, "logs"),
    runtimeDir,
    lockFile: path.join(runtimeDir, "host.lock"),
  };
}

/** Variables the engine reads for its roots; the desktop's secret store is
 * withheld so a host never reads the person's stored credentials. */
export function hostProfileEnv(layout: HostProfileLayout): Record<string, string | undefined> {
  return {
    ZEROS_HOST_PROFILE: layout.root,
    ZEROS_DATA_DIR: layout.dataDir,
    ZEROS_HOME: layout.dataDir,
    ZEROS_STATE_ROOT: layout.stateRoot,
    ZEROS_USER_SETTINGS_DIR: layout.stateRoot,
    ZEROS_WORKSPACES_DIR: layout.workspacesRoot,
    ZEROS_DESIGN_WORKSPACES_DIR: layout.designWorkspacesRoot,
    ZEROS_LOG_DIR: layout.logDir,
    ZEROS_SECRETS_FILE: undefined,
    ZEROS_SHARED_SECRETS_DIR: undefined,
  };
}

export function applyHostProfile(layout: HostProfileLayout, env: NodeJS.ProcessEnv = process.env): void {
  for (const [name, value] of Object.entries(hostProfileEnv(layout))) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
}

/** Resolves symlinks on the deepest existing ancestor, keeping a missing tail. */
export function canonicalHostPath(p: string): string {
  let current = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      // Git for Windows records expanded drive paths even if TEMP used an
      // 8.3 alias. Establish the same name once, before granting ownership.
      const real = process.platform === "win32" ? realpathSync.native(current) : realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw new HostProfileError(`The path ${p} could not be resolved (${(error as Error).message}).`);
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(p);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

export function within(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

/** First path segment of `p` below `parent`, or null when `p` is not strictly below it. */
function segmentBelow(p: string, parent: string): string | null {
  if (p === parent || !within(p, parent)) return null;
  return path.relative(parent, p).split(path.sep)[0] ?? null;
}

type IsolationInput = { home?: string; platform?: NodeJS.Platform; env?: Record<string, string | undefined> };

/**
 * A host profile shares nothing with a desktop profile: not its app data,
 * state, visible workspaces, caches or logs, and never the home folder itself.
 */
export function assertHostProfileIsolated(layout: HostProfileLayout, input: IsolationInput = {}): void {
  const home = canonicalHostPath(input.home ?? homedir());
  const containers = developmentContainers({ home, platform: input.platform ?? process.platform, env: input.env ?? process.env });
  const root = canonicalHostPath(layout.root);
  const refuse = (reason: string): never => {
    throw new HostProfileError(`The host profile ${layout.root} ${reason}.`);
  };
  if (within(home, root)) refuse("contains your home folder");
  const zerosNamed = (segment: string | null) => segment !== null && /^\.?(com\.)?zeros/i.test(segment);
  if (zerosNamed(segmentBelow(root, home))) refuse("overlaps a Zeros desktop profile, state or workspace folder");
  for (const dir of [containers.appData, containers.cache, containers.logs]) {
    if (!dir) continue;
    const resolved = canonicalHostPath(dir);
    if (within(resolved, root)) refuse("contains a system app-data, cache or log folder");
    if (zerosNamed(segmentBelow(root, resolved))) refuse("overlaps a Zeros desktop profile");
  }
}

/** Variables through which a desktop launch can point its roots anywhere. */
const DESKTOP_ROOT_VARIABLES = [
  "ZEROS_DATA_DIR", "ZEROS_HOME", "ZEROS_STATE_ROOT", "ZEROS_USER_SETTINGS_DIR", "ZEROS_WORKSPACES_DIR",
  "ZEROS_DESIGN_WORKSPACES_DIR", "ZEROS_LOG_DIR", "ZEROS_SECRETS_FILE", "ZEROS_SHARED_SECRETS_DIR",
] as const;

/** Per-instance Local and Dev profiles live beside the base profiles in app
 * data (electron/storage-identity.ts enumerates them the same way). */
const PROFILE_SIBLING = /^(?:com\.zeros|zeros)(?:[.-]|$)/i;

export type DesktopRootsInput = {
  cwd?: string;
  profileRoots?: readonly string[];
  appData?: string;
};

/**
 * The roots this process would use as a desktop, captured before the host
 * replaces the environment: effective engine roots (overrides included, a
 * relative one resolved the way the engine resolves it, against the working
 * folder), the raw override variables, every real profile root and every
 * per-instance sibling profile that exists in app data.
 */
export function captureDesktopRoots(env: Record<string, string | undefined> = process.env, input: DesktopRootsInput = {}): string[] {
  const cwd = input.cwd ?? process.cwd();
  const real = input.profileRoots && input.appData !== undefined
    ? { profileRoots: input.profileRoots, appData: input.appData }
    : realProfileRoots();
  const roots: Array<string | null | undefined> = [
    zerosDataDir(), zerosDbPath(), zerosStateRoot(), zerosWorkspacesRoot(), zerosDesignWorkspacesRoot(), zerosLocalLogDir(),
    ...real.profileRoots,
  ];
  for (const name of DESKTOP_ROOT_VARIABLES) roots.push(env[name], process.env[name]);
  let siblings: string[] = [];
  try {
    siblings = readdirSync(real.appData).filter(name => PROFILE_SIBLING.test(name)).map(name => path.join(real.appData, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new HostProfileError(`The app-data folder ${real.appData} could not be read (${(error as Error).message}).`);
  }
  roots.push(...siblings);
  return [...new Set(roots
    .filter((root): root is string => typeof root === "string" && root.trim() !== "")
    .map(root => path.resolve(cwd, root.trim())))];
}

/** A host root must not be, contain or sit inside any desktop root, compared
 * both as written and as resolved through links. */
export function assertNoDesktopOverlap(layout: HostProfileLayout, desktopRoots: readonly string[]): void {
  const overlaps = (a: string, b: string) => within(a, b) || within(b, a);
  const lexical = path.resolve(layout.root);
  const physical = canonicalHostPath(layout.root);
  for (const root of desktopRoots) {
    if (overlaps(lexical, path.resolve(root)) || overlaps(physical, canonicalHostPath(root)))
      throw new HostProfileError(`The host profile ${layout.root} overlaps a desktop root (${root}).`);
  }
}

/** Folders the host creates and owns inside its profile root. */
export function hostProfileOwnedDirs(layout: HostProfileLayout): string[] {
  const git = hostGitPaths(layout);
  return [layout.dataDir, layout.stateRoot, git.home, git.xdgConfigHome, layout.workspacesRoot, layout.designWorkspacesRoot, layout.logDir, layout.runtimeDir];
}

/** The HOME, XDG config root and global config file host Git uses in place
 * of the Mac user's own, so their signing, hooks, aliases, credential helpers
 * and includes never apply to host work. */
export function hostGitPaths(layout: HostProfileLayout): { home: string; xdgConfigHome: string; globalConfig: string } {
  const home = path.join(layout.stateRoot, "git-home");
  return { home, xdgConfigHome: path.join(home, ".config"), globalConfig: path.join(home, "gitconfig") };
}

/** The host-only database beside zeros.db: receipts and workspace bindings. */
export function hostStateDbFile(layout: HostProfileLayout): string {
  return path.join(layout.dataDir, "host.db");
}

/** Written once the host has initialized its ledger, outside data/ so losing
 * the data folder is still detected. */
export function hostLedgerMarkerFile(layout: HostProfileLayout): string {
  return path.join(layout.runtimeDir, "ledger.json");
}

/** Both databases and their WAL companions, which must never alias another file. */
export function hostProfileDatabaseFiles(layout: HostProfileLayout): string[] {
  return [path.join(layout.dataDir, "zeros.db"), hostStateDbFile(layout)].flatMap(db => [db, `${db}-wal`, `${db}-shm`]);
}

type OwnershipInput = { uid?: number };

/**
 * Only the root may sit behind a link; everything the host owns beneath it is
 * checked without following links, so a linked data/, state/ or runtime/ (or
 * a linked or hard-linked database) can never redirect the lock or the writer
 * into another profile. Anything but "not there yet" fails closed.
 */
export function assertHostProfilePathsSafe(layout: HostProfileLayout, input: OwnershipInput = {}): void {
  const uid = input.uid ?? process.getuid?.();
  const refuse = (target: string, reason: string): never => {
    throw new HostProfileError(`The host profile path ${target} ${reason}.`);
  };
  const inspect = (target: string): Stats | null => {
    try {
      return lstatSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      return refuse(target, `could not be checked (${(error as Error).message})`);
    }
  };
  const onWindows = process.platform === "win32";
  const children: string[] = [];
  const owned = (target: string, stat: Stats) => {
    if (onWindows) {
      if (target !== layout.root) children.push(target);
      return;
    }
    if (uid !== undefined && stat.uid !== uid) refuse(target, "belongs to another user");
    if ((stat.mode & 0o002) || ((stat.mode & 0o020) && !groupWriteIsPrivate(stat)))
      refuse(target, `is writable by other users. Run chmod ${stat.isDirectory() ? 700 : 600} ${target}, then try again`);
  };
  assertHostRealPath(layout.root);
  const root = inspect(layout.root);
  if (root) {
    if (!root.isDirectory()) refuse(layout.root, "is not a folder");
    owned(layout.root, root);
  }
  for (const dir of hostProfileOwnedDirs(layout)) {
    const stat = inspect(dir);
    if (!stat) continue;
    if (stat.isSymbolicLink()) refuse(dir, "is a link");
    if (!stat.isDirectory()) refuse(dir, "is not a folder");
    owned(dir, stat);
  }
  for (const file of [layout.lockFile, hostLedgerMarkerFile(layout), hostGitPaths(layout).globalConfig, ...hostProfileDatabaseFiles(layout)]) {
    const stat = inspect(file);
    if (!stat) continue;
    if (stat.isSymbolicLink()) refuse(file, "is a link");
    if (!stat.isFile()) refuse(file, "is not a regular file");
    // The lock is published with link(2), so it briefly has two names.
    if (file !== layout.lockFile && stat.nlink !== 1) refuse(file, "has another name on disk");
    owned(file, stat);
  }
  if (onWindows) {
    if (!root || !localWindowsPath(layout.root)) refuse(layout.root, "requires a private local folder");
    try { assertWindowsStorage(layout.root, children); }
    catch { refuse(layout.root, "requires a private Windows access list"); }
  }
}
