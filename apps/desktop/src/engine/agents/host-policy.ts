import { realpathSync } from "node:fs";
import path from "node:path";

/**
 * What changes when the gateway runs sessions for a remote controller on a
 * host, rather than for the person at this computer. A session still gets the
 * host account's login-shell PATH, as a Local one does, but no entry that a
 * controller could plant: nothing relative and nothing inside the session's
 * checkout or a private root. It loads no direnv, no repository or user
 * settings environment or provider configuration, no push environment and no
 * MCP servers: a controller can edit checkout files, and those would otherwise
 * run or configure code at session start.
 */
export interface AgentHostPolicy {
  /** Folders no PATH entry may be inside, besides the session's own checkout: the host profile and approved repositories. */
  privateRoots(): readonly string[];
}

/**
 * The login-shell PATH a host session may use: absolute entries only, none
 * inside `excluded` (compared through links where they exist on this
 * computer), each entry once as written, in their original order.
 */
export function hostSessionPath(probed: string, excluded: readonly string[], platform: NodeJS.Platform = process.platform): string {
  const api = platform === "win32" ? path.win32 : path.posix;
  const local = platform === process.platform;
  const written = (value: string) => {
    const resolved = api.resolve(value);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const key = (value: string) => {
    if (!local) return written(value);
    try { return written(realpathSync.native(value)); } catch { return written(value); /* A missing folder is compared as written. */ }
  };
  const roots = excluded.filter(root => api.isAbsolute(root)).map(key);
  const inside = (entry: string) => roots.some(root => {
    const relative = api.relative(root, entry);
    return relative === "" || !(relative === ".." || relative.startsWith(".." + api.sep) || api.isAbsolute(relative));
  });
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const entry of probed.split(api.delimiter)) {
    if (!entry || !api.isAbsolute(entry) || entry.includes("\0")) continue;
    const same = written(entry);
    if (seen.has(same) || inside(key(entry))) continue;
    seen.add(same);
    kept.push(entry);
  }
  return kept.join(api.delimiter);
}
