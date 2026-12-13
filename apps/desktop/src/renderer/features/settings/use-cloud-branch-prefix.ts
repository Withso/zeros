import { branchPrefixFor } from "../../shared/lib/branch-name";
import { useGithubLogin } from "./use-github-login";
import { useResolvedSettings } from "./use-settings";

/** Settings → Git's namespace for a new cloud branch, by the rule Local creation
 * uses (null: none). Undefined until the settings are read: the create then
 * leaves the name to the server, as older desktops do. */
export function useCloudBranchPrefix(enabled: boolean): string | null | undefined {
  const settings = useResolvedSettings(undefined, undefined, enabled);
  const login = useGithubLogin(enabled);
  if (!enabled || !settings.resolved) return undefined;
  const git = (settings.resolved.effective as { git?: { branch_prefix_type?: unknown; branch_prefix?: unknown } } | undefined)?.git;
  return branchPrefixFor(git?.branch_prefix_type, typeof git?.branch_prefix === "string" ? git.branch_prefix : null, login);
}
