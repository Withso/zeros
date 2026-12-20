// The Node program a host or mirror service records at enable. process.execPath
// is the resolved binary, which Homebrew and similar package managers replace on
// upgrade (`/opt/homebrew/Cellar/node/24.1.0/bin/node` stops existing), so a
// recorded execPath leaves the service unable to start after `brew upgrade`.
// A well-known link that resolves to the same binary survives the upgrade and is
// recorded instead; without one the service keeps execPath. Windows keeps
// execPath: its installers and nvm-windows keep a fixed `nodejs` folder.
//
// The host package runs on one Node major only, so a link that may later follow
// another major is checked by `status` (serviceNodeMismatch), and links pinned
// to the running major come first.
import { execFile } from "node:child_process";
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { groupWriteIsTrusted } from "./private-group";

const PREFIXES = ["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"] as const;

/** Links that never cross a Node major: Homebrew's `node@<major>` keg links. */
export const versionedNodeLinks = (major: number) => PREFIXES.map(prefix => `${prefix}/opt/node@${major}/bin/node`);

/** Links that package managers keep pointing at the current Node, checked after the versioned ones and before PATH. */
export const STABLE_NODE_LINKS = PREFIXES.map(prefix => `${prefix}/bin/node`);

/** What the trust walk reads of a path, without following it. */
export interface NodeLinkStat {
  uid: number;
  gid: number;
  mode: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  isFile(): boolean;
}

export interface ServiceNodeDeps {
  platform?: NodeJS.Platform;
  /** The PATH searched after the well-known links. */
  searchPath?: string;
  /** The per-login runtime folder (XDG_RUNTIME_DIR), cleared at logout. */
  runtime?: string;
  /** The running Node's major. */
  major?: number;
  /** This account's user ID. */
  uid?: number;
  fs?: { lstat(file: string): NodeLinkStat; readlink(file: string): string; realpath(file: string): string };
  /** Whether group write on this account's folder gives no one else access; see groupWriteIsTrusted. */
  privateGroup?: (file: { gid: number }) => boolean;
}

/** The running Node's major version. */
export const runningNodeMajor = () => Number(process.versions.node.split(".")[0]);

/** Whether a recorded Node program exists, following its link. */
export function serviceNodeExists(file: string): boolean {
  try { return statSync(file).isFile(); } catch { return false; }
}

const realFs = { lstat: lstatSync, readlink: (file: string) => readlinkSync(file), realpath: (file: string) => realpathSync.native(file) };

/**
 * Whether a link can be run at every sign-in: each folder it is reached through
 * and each link on the way, as written and then as each link points, belongs to
 * this account or root and cannot be changed by anyone else. These are the
 * rules of trustedExecutable in agent-cli.ts: sticky folders are exempt, and
 * group write only counts for a group groupWriteIsTrusted accepts. The file
 * it ends at is the running binary and is not checked again.
 */
function trustedLink(file: string, deps: Required<Pick<ServiceNodeDeps, "fs" | "uid" | "privateGroup">>): boolean {
  const owned = (info: NodeLinkStat) => info.uid === 0 || info.uid === deps.uid;
  const unchangeable = (info: NodeLinkStat) => owned(info) && (!!(info.mode & 0o1000) ||
    (!(info.mode & 0o002) && (!(info.mode & 0o020) || (info.uid === deps.uid && deps.privateGroup(info)))));
  let pending = file.split(path.sep).filter(Boolean), at: string = path.sep;
  for (let hops = 0; ;) {
    const folder = deps.fs.lstat(at);
    if (!folder.isDirectory() || !unchangeable(folder)) return false;
    const [part, ...rest] = pending;
    if (part === undefined) return false;
    const next = path.join(at, part), info = deps.fs.lstat(next);
    if (info.isSymbolicLink()) {
      if (!owned(info) || ++hops > 40) return false;
      const target = path.resolve(at, deps.fs.readlink(next));
      pending = [...target.split(path.sep).filter(Boolean), ...rest];
      at = path.sep;
      continue;
    }
    if (!rest.length) return info.isFile();
    at = next;
    pending = rest;
  }
}

/**
 * The path a service should run Node as: the first link pinned to the running
 * major, then the first well-known link, then the first `node` on PATH, that
 * resolves to the same file as `execPath`, lies outside `temps` and is
 * trusted; otherwise `execPath`. PATH entries that are relative, inside a
 * temporary or runtime folder, or a per-shell folder of a version manager
 * (fnm's `fnm_multishells`) are skipped: they resolve now but vanish later.
 * When the running binary itself lies in a temporary folder, that real path is
 * returned, so the caller's temporary-folder check refuses it.
 */
export function serviceNode(execPath: string, temps: readonly string[], deps: ServiceNodeDeps = {}): string {
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") return execPath;
  const fs = deps.fs ?? realFs;
  const walk = { fs, uid: deps.uid ?? process.getuid?.() ?? -1,
    privateGroup: deps.privateGroup ?? ((file: { gid: number }) => groupWriteIsTrusted(file, platform)) };
  const runtime = deps.runtime ?? process.env.XDG_RUNTIME_DIR;
  const roots = runtime && path.isAbsolute(runtime) ? [...temps, runtime] : temps;
  const inside = (candidate: string) => roots.some(root => candidate === root || candidate.startsWith(root + path.sep));
  const real = (file: string) => { try { return fs.realpath(file); } catch { return null; } };
  const target = real(execPath);
  if (target === null) return execPath;
  if (temps.some(root => target === root || target.startsWith(root + path.sep))) return target;
  const transient = (entry: string) => {
    const resolved = real(entry);
    return inside(entry) || (resolved !== null && inside(resolved)) || entry.split(path.sep).includes("fnm_multishells");
  };
  const fromPath = (deps.searchPath ?? process.env.PATH ?? "").split(path.delimiter)
    .filter(entry => path.isAbsolute(entry) && !transient(entry)).map(entry => path.join(entry, "node"));
  for (const candidate of [...versionedNodeLinks(deps.major ?? runningNodeMajor()), ...STABLE_NODE_LINKS, ...fromPath]) {
    if (candidate === execPath) return execPath;
    try {
      if (real(candidate) === target && trustedLink(candidate, walk)) return candidate;
    } catch { /* a link that just went away */ }
  }
  return execPath;
}

/** The Node version a recorded program now starts, or null when it does not answer within 5 s. */
export function serviceNodeVersion(file: string): Promise<string | null> {
  return new Promise(resolve => {
    execFile(file, ["-p", "process.versions.node"], { timeout: 5_000, env: {}, encoding: "utf8", maxBuffer: 1_024, windowsHide: true },
      (error, stdout) => resolve(!error && /^\d+\.\d+\.\d+$/.test(stdout.trim()) ? stdout.trim() : null));
  });
}

/**
 * The status line for a recorded Node that now starts another major, which the
 * host package refuses before its supervisor runs; null when it matches, when
 * the settings predate the recorded major, or when the program does not answer.
 */
export async function serviceNodeMismatch(file: string, major: number | undefined, enable: string,
  version: (file: string) => Promise<string | null> = serviceNodeVersion): Promise<string | null> {
  if (major === undefined || !serviceNodeExists(file)) return null;
  const now = await version(file);
  if (now === null || Number(now.split(".")[0]) === major) return null;
  return `The service runs ${file}, which now starts Node ${now}; it needs Node ${major}. Install Node ${major}, then run ${enable} again.`;
}
