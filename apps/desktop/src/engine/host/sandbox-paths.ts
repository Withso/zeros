import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { developmentContainers } from "../db/local-development-paths.cjs";
import { gitCredentialSources, providerCredentialSources } from "./credential-sources";

/** The folder names a Zeros desktop, Local or host install uses, as the profile isolation check reads them. */
const ZEROS_NAMED = /^\.?(com\.)?zeros/i;

/**
 * Credentials a sandboxed command never needs: Claude Code 2.1.341's default
 * credential preset (cloud CLIs, GnuPG, Vault, Terraform), and the Git,
 * GitHub CLI and netrc logins a push or fetch would use.
 */
const HOME_CREDENTIALS = [
  ".aws", ".azure", ".config/gcloud", ".gnupg", ".vault-token", ".terraformrc", ".terraform.d/credentials.tfrc.json",
  ".config/gh", ".git-credentials", ".netrc",
];

/** Public keys and known hosts stay readable, as Claude's preset leaves them, so `ssh` can still check a host. */
const SSH_PUBLIC = /(^known_hosts|\.pub$)/;

/**
 * What a host's provider sandbox hides from every command it runs, read and
 * write: the host profile (its database, keys, admin channel, logs and other
 * checkouts; a session's own checkout inside it stays reachable through the
 * sandbox's workspace root), the Zeros desktop, Local and CLI data of this
 * account, each provider's login, and the account's other credentials. Each
 * path appears as given and through links, since a command can name either.
 *
 * A path that doesn't exist yet is listed too, so a login made during the
 * session is hidden from the next command. Codex on Linux takes only what
 * exists from this list (`codexHostHidden`), so there it's hidden from the next
 * message. Two hidden paths under one missing folder stop every command where
 * that folder could be written, so such paths are listed once, as that
 * folder, unless it is home or a folder other programs share (`~/.config`,
 * `~/.local/share`, app data): then only the first is listed, and the rest are
 * hidden from the next session once they exist.
 */
export function hostSandboxDenied(
  profileRoot: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  const containers = developmentContainers({ home, platform, env });
  const named = (dir: string | null, pattern: RegExp) =>
    dir ? (entries(dir) ?? []).filter(name => pattern.test(name)).map(name => path.join(dir, name)) : [];
  const ssh = path.join(home, ".ssh");
  const sshEntries = entries(ssh);
  const paths = [
    profileRoot,
    ...named(home, /^\.zeros/i),
    ...[containers.appData, containers.cache, containers.logs].flatMap(dir => named(dir, ZEROS_NAMED)),
    ...(env.ZEROS_DATA_DIR ? [env.ZEROS_DATA_DIR] : []),
    ...HOME_CREDENTIALS.map(file => path.join(home, file)),
    ...providerCredentialSources(env, home).flatMap(source => source.watch),
    ...gitCredentialSources(env, home, platform).flatMap(source => source.watch),
    ...(sshEntries === null ? [ssh] : sshEntries.filter(name => !SSH_PUBLIC.test(name)).map(name => path.join(ssh, name))),
  ];
  const shared = new Set([home, ...[path.join(home, ".config"), path.join(home, ".local"), path.join(home, ".local", "share"),
    path.join(home, ".cache"), path.join(home, "Library"), env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME,
    containers.appData, containers.cache, containers.logs].flatMap(dir => dir ? [path.resolve(dir)] : [])]);
  const listed: string[] = [];
  const missing = new Map<string, string[]>();
  for (const entry of paths) {
    if (!path.isAbsolute(entry)) continue;
    const resolved = path.resolve(entry);
    const folder = firstMissing(resolved);
    if (folder === null) listed.push(resolved);
    else if (folder !== undefined) missing.set(folder, [...(missing.get(folder) ?? []), resolved]);
  }
  for (const [folder, group] of missing) {
    const holdsHome = !path.relative(folder, home).startsWith("..");
    if (group.length === 1) listed.push(group[0]!);
    else listed.push(group.includes(folder) || !(shared.has(folder) || holdsHome) ? folder : group[0]!);
  }
  return [...new Set(listed.flatMap(entry => [entry, throughLinks(entry)]))];
}

/**
 * The first folder or file on the way to `entry` that doesn't exist; null
 * when everything does, and undefined when a file stands where a folder on
 * the way would be, so the path can't exist.
 */
function firstMissing(entry: string): string | null | undefined {
  let found: string | null = null;
  for (let at = entry; ; at = path.dirname(at)) {
    try {
      const stat = lstatSync(at);
      // Windows reports ENOENT, not ENOTDIR, under a file, so the first existing folder on the way is checked too.
      return found !== null && !(stat.isDirectory() || (stat.isSymbolicLink() && isFolder(at))) ? undefined : found;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR") return undefined;
      // A folder on the way that can't be searched may still hold the path.
      if (code !== "ENOENT") return found;
      found = at;
    }
    if (path.dirname(at) === at) return found;
  }
}

function isFolder(entry: string): boolean {
  try {
    return statSync(entry).isDirectory();
  } catch {
    return false;
  }
}

/** A folder's entry names: none when it doesn't exist, and null when it exists but can't be listed. */
function entries(dir: string): string[] | null {
  try {
    return readdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? [] : null;
  }
}

/** The path through links on this computer, following a missing one through its nearest existing parent. */
function throughLinks(value: string): string {
  const rest: string[] = [];
  for (let folder = path.resolve(value); ; ) {
    try {
      return path.join(realpathSync.native(folder), ...rest);
    } catch { /* missing: try its parent */ }
    const parent = path.dirname(folder);
    if (parent === folder) return path.resolve(value);
    rest.unshift(path.basename(folder));
    folder = parent;
  }
}
