import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { developmentContainers } from "../db/local-development-paths.cjs";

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
function canonical(p: string): string {
  let current = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(p);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

const within = (child: string, parent: string) =>
  child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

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
  const home = canonical(input.home ?? homedir());
  const containers = developmentContainers({ home, platform: input.platform ?? process.platform, env: input.env ?? process.env });
  const root = canonical(layout.root);
  const refuse = (reason: string): never => {
    throw new HostProfileError(`The host profile ${layout.root} ${reason}.`);
  };
  if (within(home, root)) refuse("contains your home folder");
  const zerosNamed = (segment: string | null) => segment !== null && /^\.?(com\.)?zeros/i.test(segment);
  if (zerosNamed(segmentBelow(root, home))) refuse("overlaps a Zeros desktop profile, state or workspace folder");
  for (const dir of [containers.appData, containers.cache, containers.logs]) {
    if (!dir) continue;
    const resolved = canonical(dir);
    if (within(resolved, root)) refuse("contains a system app-data, cache or log folder");
    if (zerosNamed(segmentBelow(root, resolved))) refuse("overlaps a Zeros desktop profile");
  }
}
