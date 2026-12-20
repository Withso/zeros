// The Node program a host or mirror service records at enable. process.execPath
// is the resolved binary, which Homebrew and similar package managers replace on
// upgrade (`/opt/homebrew/Cellar/node/24.1.0/bin/node` stops existing), so a
// recorded execPath leaves the service unable to start after `brew upgrade`.
// A well-known link that resolves to the same binary survives the upgrade and is
// recorded instead; without one the service keeps execPath. Windows keeps
// execPath: its installers and nvm-windows keep a fixed `nodejs` folder.
import { realpathSync, statSync } from "node:fs";
import path from "node:path";

/** Links that package managers keep pointing at the current Node, checked before PATH. */
export const STABLE_NODE_LINKS = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/home/linuxbrew/.linuxbrew/bin/node"] as const;

export interface ServiceNodeDeps {
  platform?: NodeJS.Platform;
  /** The PATH searched after the well-known links. */
  searchPath?: string;
  realpath?: (file: string) => string;
  /** Whether a path, following links, is a regular file. */
  isFile?: (file: string) => boolean;
  /** The per-login runtime folder (XDG_RUNTIME_DIR), cleared at logout. */
  runtime?: string;
}

/** Whether a recorded Node program exists, following its link. */
export function serviceNodeExists(file: string): boolean {
  return isFile(file);
}

function isFile(file: string) {
  try { return statSync(file).isFile(); } catch { return false; }
}

/**
 * The path a service should run Node as: the first well-known link, then the
 * first `node` on PATH, that resolves to the same file as `execPath` and lies
 * outside `temps`; otherwise `execPath`. PATH entries that are relative, inside
 * a temporary or runtime folder, or a per-shell folder of a version manager
 * (fnm's `fnm_multishells`) are skipped: they resolve now but vanish later.
 */
export function serviceNode(execPath: string, temps: readonly string[], deps: ServiceNodeDeps = {}): string {
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") return execPath;
  const resolve = deps.realpath ?? realpathSync.native, file = deps.isFile ?? isFile;
  let target: string;
  try { target = resolve(execPath); } catch { return execPath; }
  const runtime = deps.runtime ?? process.env.XDG_RUNTIME_DIR;
  const roots = runtime && path.isAbsolute(runtime) ? [...temps, runtime] : temps;
  const transient = (candidate: string) => roots.some(root => candidate === root || candidate.startsWith(root + path.sep)) ||
    candidate.split(path.sep).includes("fnm_multishells");
  const fromPath = (deps.searchPath ?? process.env.PATH ?? "").split(path.delimiter)
    .filter(entry => path.isAbsolute(entry)).map(entry => path.join(entry, "node"));
  for (const candidate of [...STABLE_NODE_LINKS, ...fromPath]) {
    if (candidate === execPath) return execPath;
    if (transient(candidate) || !file(candidate)) continue;
    try { if (resolve(candidate) === target) return candidate; } catch { /* a link that just went away */ }
  }
  return execPath;
}
