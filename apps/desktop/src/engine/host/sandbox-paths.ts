import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { developmentContainers } from "../db/local-development-paths.cjs";
import { providerCredentialSources } from "./credential-sources";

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
 * Only paths that exist now are listed: Codex's sandbox can't start with a
 * hidden path whose folder is missing, and a sandboxed command can't create
 * one in the home folder. A login made later is hidden from the next session.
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
    ...providerCredentialSources(env, home).flatMap(source => source.watch),
    ...HOME_CREDENTIALS.map(file => path.join(home, file)),
    ...(sshEntries === null ? [ssh] : sshEntries.filter(name => !SSH_PUBLIC.test(name)).map(name => path.join(ssh, name))),
  ];
  return [...new Set(paths.filter(entry => path.isAbsolute(entry) && exists(entry))
    .flatMap(entry => [path.resolve(entry), throughLinks(entry)]))];
}

/** Whether anything is at the path, a link that leads nowhere included. */
function exists(entry: string): boolean {
  try {
    lstatSync(entry);
    return true;
  } catch (error) {
    // A folder on the way that can't be searched may still hold the path.
    return (error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR";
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
