import { useState } from "react";
import { toast } from "../../shared/ui/primitives/elements";
import { GithubWorkspaceMethod } from "./github-workspace-method";
import { useMachineGithub } from "./machine-github-store";

/** GitHub for programs on the person's own computers, beside this Mac and Cloud. Nothing while they have none. */
export function GithubOwnComputers({ surfaceActive }: { surfaceActive: boolean }) {
  const machines = useMachineGithub(surfaceActive), [busy, setBusy] = useState(false);
  if (!machines) return null;
  const { github, failed } = machines;
  const set = async (on: boolean) => {
    setBusy(true);
    try {
      await machines.set(on);
      if (!on) toast.info("Your computers lose access within a minute.");
    } catch { toast.error(on ? "Couldn’t use GitHub on your machines" : "Couldn’t stop using GitHub on your machines"); }
    finally { setBusy(false); }
  };
  const hint = !github ? failed ? "GitHub method unavailable" : "On your own computers"
    : !github.connected ? "Connect the GitHub App to use GitHub on your machines."
    : github.enabled && github.login ? `@${github.login}` : "No account in use";
  return <GithubWorkspaceMethod place="machines" methods={["github-app"]} method={github?.connected && github.enabled ? "github-app" : null} hint={hint}
    disabled={!github?.connected || busy} onChoose={() => void set(true)} onClear={() => void set(false)} />;
}
