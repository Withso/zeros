import path from "node:path";

/** Where Git looks for a person's own configuration in a host profile. */
export interface HostGitEnvironment {
  home: string;
  xdgConfigHome: string;
  globalConfig: string;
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
    for (const value of [next.home, next.xdgConfigHome, next.globalConfig]) {
      if (!path.isAbsolute(value) || value.includes("\0")) throw new Error("Host Git paths must be absolute.");
    }
  }
  hostGit = next ? Object.freeze({ ...next }) : null;
}

export function hostGitEnvironment(): HostGitEnvironment | null {
  return hostGit;
}

/** The HOME and XDG config root Git resolves `~/` and global files against. */
export function gitUserHome(): { home: string | undefined; xdgConfigHome: string | undefined } {
  if (hostGit) return { home: hostGit.home, xdgConfigHome: hostGit.xdgConfigHome };
  return { home: process.env.HOME, xdgConfigHome: process.env.XDG_CONFIG_HOME };
}

/** Applied last to every Git child environment. */
export function withHostGitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!hostGit) return env;
  return {
    ...env,
    HOME: hostGit.home,
    XDG_CONFIG_HOME: hostGit.xdgConfigHome,
    GIT_CONFIG_GLOBAL: hostGit.globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
  };
}
