import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

/** Where Git looks for a person's own configuration in a host profile. */
export interface HostGitEnvironment {
  home: string;
  xdgConfigHome: string;
  globalConfig: string;
  /** The profile's own workspace root: host checkouts are created here and
   * nowhere else, whatever the person's workspaces.path preference says. */
  workspacesRoot?: string;
}

type GitActor = { name: string; email: string };
const authorship = new AsyncLocalStorage<GitActor>();

export function withHostGitActor<T>(actor: GitActor | undefined, run: () => T): T {
  return actor ? authorship.run(actor, run) : run();
}

export function gitActorEnvironment(actor: GitActor | null | undefined): Record<string, string> {
  if (actor === undefined) return {};
  // Empty names make Git refuse a commit even when the checkout has a configured identity.
  const name = actor?.name ?? "", email = actor?.email ?? "";
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

let hostGit: HostGitEnvironment | null = null;

/**
 * A host profile must never read the Mac user's ~/.gitconfig, XDG Git files or
 * /etc/gitconfig: they can carry signing, hooks, aliases, credential helpers
 * and includes. Set once by the host profile, before any Git runs; null
 * restores the desktop's behavior.
 */
export function setHostGitEnvironment(next: HostGitEnvironment | null): void {
  if (next) {
    for (const value of [next.home, next.xdgConfigHome, next.globalConfig, ...(next.workspacesRoot ? [next.workspacesRoot] : [])]) {
      if (!path.isAbsolute(value) || value.includes("\0")) throw new Error("Host Git paths must be absolute.");
    }
  }
  hostGit = next ? Object.freeze({ ...next }) : null;
}

export function hostGitEnvironment(): HostGitEnvironment | null {
  return hostGit;
}

/** The host profile's workspace root, or null outside a host profile. */
export function hostWorkspacesRoot(): string | null {
  return hostGit?.workspacesRoot ?? null;
}

/**
 * A host checkout must physically sit inside the profile's workspace root:
 * every existing folder from the root down to `target`'s parent is a real
 * folder (no link anywhere on the way), and the resolved parent is still
 * inside the resolved root. Outside a host profile this does nothing.
 */
export function assertHostWorkspacePath(target: string): void {
  const root = hostWorkspacesRoot();
  if (!root) return;
  const lexicalRoot = path.resolve(root);
  const resolved = path.resolve(target);
  if (!resolved.startsWith(lexicalRoot + path.sep))
    throw new Error(`A host workspace must be created inside ${lexicalRoot}.`);
  let current = lexicalRoot;
  const parts = path.relative(lexicalRoot, path.dirname(resolved)).split(path.sep).filter(Boolean);
  for (const part of ["", ...parts]) {
    current = part ? path.join(current, part) : current;
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new Error(`A host workspace path must not pass through a link or file (${current}).`);
  }
  const physicalRoot = realpathSync(lexicalRoot);
  if (physicalRoot !== lexicalRoot)
    throw new Error("The host workspace root must be given by its real path.");
}

/** The HOME and XDG config root Git resolves `~/` and global files against. */
export function gitUserHome(): { home: string | undefined; xdgConfigHome: string | undefined } {
  if (hostGit) return { home: hostGit.home, xdgConfigHome: hostGit.xdgConfigHome };
  return { home: process.env.HOME, xdgConfigHome: process.env.XDG_CONFIG_HOME };
}

/** Git variables a host Git child may keep: the engine's own fixed
 * non-interactive settings, the narrow identity values its callers pass, and
 * the workspace ceiling. Everything else, including an inherited GIT_DIR,
 * GIT_INDEX_FILE, GIT_CONFIG_COUNT, GIT_SSH_COMMAND or GIT_ASKPASS, is dropped. */
const HOST_GIT_KEEP = new Set([
  "GIT_ATTR_NOSYSTEM", "GIT_EDITOR", "GIT_NO_REPLACE_OBJECTS", "GIT_PAGER", "GIT_SEQUENCE_EDITOR",
  "GIT_TERMINAL_PROMPT", "GIT_OPTIONAL_LOCKS", "GIT_CEILING_DIRECTORIES",
  "GIT_AUTHOR_DATE", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_NAME",
  "GIT_COMMITTER_DATE", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_NAME",
]);

/** Values the engine itself chose for one Git invocation, kept apart from the
 * environment so an inherited value can never pass as the engine's. */
export interface ExplicitGitEnvironment {
  /** A scratch index the engine created for this command. */
  indexFile?: string;
}

/**
 * Applied last to every Git child environment, synchronous probes included.
 * A host is offline: GIT_ALLOW_PROTOCOL set to an empty list refuses every
 * transport (it outranks the engine's own `-c protocol.*.allow`), so a partial
 * clone can never lazily fetch a missing object; GIT_NO_LAZY_FETCH says the
 * same to Git 2.45 and later. An alternate index is honoured only when the
 * engine passed it explicitly: an inherited one would change what tracked-file
 * checks see.
 */
export function withHostGitEnvironment(env: NodeJS.ProcessEnv, explicit: ExplicitGitEnvironment = {}): NodeJS.ProcessEnv {
  if (!hostGit) return env;
  const kept: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    // Windows environment names are case-insensitive, while spread copies
    // are ordinary JS objects. Drop mixed-case aliases before overriding.
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (name.startsWith("GIT_") && (!HOST_GIT_KEEP.has(name) || name !== key)) continue;
    kept[name] = value;
  }
  return {
    ...kept,
    ...gitActorEnvironment(authorship.getStore()),
    ...(explicit.indexFile ? { GIT_INDEX_FILE: explicit.indexFile } : {}),
    // Git logs who moved a branch. With no email it makes one from the computer's name, and asks the
    // network when no local list has that name. EMAIL comes after every configured email, and
    // user.useConfigOnly never takes it for an author.
    EMAIL: kept.EMAIL || "host@zeros.local",
    HOME: hostGit.home,
    XDG_CONFIG_HOME: hostGit.xdgConfigHome,
    GIT_CONFIG_GLOBAL: hostGit.globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
  };
}
