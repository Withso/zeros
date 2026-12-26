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
  /** A folder of the host's own programs. It comes first on the PATH, also when that is read again. */
  pathFront?(): string | null;
  /**
   * Files and folders a provider's own sandbox hides from the commands it
   * runs, read and write, as given and through links. A session's checkout
   * inside one of them stays reachable. Absent for sessions whose person has
   * the host account's own shell and chose a mode without that sandbox.
   */
  sandboxDenied?(): readonly string[];
  /** What such a command may still read in there, but never write, besides the checkout. */
  sandboxShown?(): readonly string[];
  /**
   * Whether this session's turn now belongs to a person who may let an agent act here without asking. Then Claude's own rules
   * decide what it asks about where the host has no sandbox for it.
   */
  ownRules?(sessionId: string): boolean;
}

/**
 * The login-shell PATH a host session may use: absolute entries only, none
 * inside `excluded`, each entry once as written, in their original order. An
 * entry and each root are compared both as written and through links on this
 * computer. A folder that doesn't exist yet is followed through its nearest
 * existing parent, since a controller could create it later; one that would
 * need `.` or `..` resolved past a missing folder is dropped.
 */
export function hostSessionPath(probed: string, excluded: readonly string[], platform: NodeJS.Platform = process.platform): string {
  const api = platform === "win32" ? path.win32 : path.posix;
  const local = platform === process.platform;
  const written = (value: string) => {
    const resolved = api.resolve(value);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  /** Through links, or null when that can't be known. */
  const canonical = (value: string): string | null => {
    if (!local) return written(value);
    const rest: string[] = [];
    for (let folder = value; ; ) {
      try {
        const real = realpathSync.native(folder);
        if (rest.some(part => part === "." || part === "..")) return null;
        return written(api.join(real, ...rest));
      } catch { /* missing: try its parent */ }
      const parent = api.dirname(folder);
      if (parent === folder) return written(value);
      const name = api.basename(folder);
      if (name) rest.unshift(name);
      folder = parent;
    }
  };
  const forms = (value: string) => {
    const real = canonical(value);
    return real === null ? null : [...new Set([written(value), real])];
  };
  const roots = excluded.filter(root => api.isAbsolute(root)).flatMap(root => forms(root) ?? [written(root)]);
  const inside = (entry: string) => roots.some(root => {
    const relative = api.relative(root, entry);
    return relative === "" || !(relative === ".." || relative.startsWith(".." + api.sep) || api.isAbsolute(relative));
  });
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const entry of probed.split(api.delimiter)) {
    if (!entry || !api.isAbsolute(entry) || entry.includes("\0")) continue;
    const same = written(entry);
    const compared = forms(entry);
    if (seen.has(same) || !compared || compared.some(inside)) continue;
    seen.add(same);
    kept.push(entry);
  }
  return kept.join(api.delimiter);
}
