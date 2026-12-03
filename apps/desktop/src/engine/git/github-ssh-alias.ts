import { githubSshAliasUrl as resolveAlias } from "@zeros/protocol/github-ssh-alias";
import { runFile } from "./git-exec";

export function githubSshAliasUrl(remoteUrl: string, repoRoot: string): Promise<string | null> {
  return resolveAlias(remoteUrl, async () => {
    const result = await runFile("git", ["-C", repoRoot, "config", "--get", "--default", "", "core.sshCommand"], {
      timeoutMs: 2000,
    });
    return result.stdout;
  });
}
