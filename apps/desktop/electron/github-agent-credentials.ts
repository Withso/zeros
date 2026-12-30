import type { GithubAuthMethod } from "@zeros/protocol/github-auth";
import type { Channel } from "../src/engine/runtime";

/** Whose GitHub login Local agents and terminals use. Zeros' own Git and
 * GitHub operations keep the selected Zeros method either way. */
export type AgentGitCredentials = "own" | "zeros";

export interface AgentGitCredentialsState {
  mode: AgentGitCredentials;
  /** This Mac stayed on the Zeros method because no own login was found. */
  notice: boolean;
}

export interface AgentGitCredentialsDependencies {
  channel(): Channel;
  /** Per-Mac choice; null until the one-time migration records it. */
  readSetting(): AgentGitCredentials | null;
  writeSetting(mode: AgentGitCredentials): void;
  readSelectedMethod(): GithubAuthMethod | null;
  /** Non-interactive: never prompts, and treats any failure as no login. */
  hasOwnLogin(): Promise<boolean>;
}

export interface AgentGitCredentialsPolicy {
  /** The mode to send now; `zeros` while the one-time migration is pending. */
  current(): AgentGitCredentials;
  state(): AgentGitCredentialsState;
  /** Starts the one-time migration if it is due. Resolves when it records a
   * mode; null when nothing was started. */
  migrate(): Promise<AgentGitCredentials> | null;
  useOwnLogin(): void;
}

/** Development keeps its own credential setup. */
export function ownLoginChannel(channel: Channel): boolean {
  return channel === "alpha" || channel === "stable";
}

export function createAgentGitCredentialsPolicy(
  deps: AgentGitCredentialsDependencies,
): AgentGitCredentialsPolicy {
  let migration: Promise<AgentGitCredentials> | null = null;

  const recorded = (): AgentGitCredentials | null =>
    ownLoginChannel(deps.channel()) ? deps.readSetting() : null;

  async function decide(): Promise<AgentGitCredentials> {
    const method = deps.readSelectedMethod();
    // A Mac on the GitHub CLI, or with no method, already relies on the
    // person's own login.
    if (method !== "github-app" && method !== "pat") return "own";
    return (await deps.hasOwnLogin().catch(() => false)) ? "own" : "zeros";
  }

  return {
    current() {
      return recorded() ?? "zeros";
    },
    state() {
      const mode = recorded();
      return { mode: mode ?? "zeros", notice: mode === "zeros" };
    },
    migrate() {
      if (migration || !ownLoginChannel(deps.channel()) || deps.readSetting())
        return null;
      migration = decide().then((mode) => {
        // An explicit choice made while the probe ran wins.
        const existing = deps.readSetting();
        if (existing) return existing;
        deps.writeSetting(mode);
        return mode;
      });
      migration.catch(() => {
        migration = null;
      });
      return migration;
    },
    useOwnLogin() {
      if (!ownLoginChannel(deps.channel()))
        throw new Error("Using your own Git login is not available in this version of Zeros.");
      deps.writeSetting("own");
    },
  };
}
