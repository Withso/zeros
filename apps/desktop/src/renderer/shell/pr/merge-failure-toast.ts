import { toast } from "../../shared/ui/primitives/elements";
import { gitErrorDescription, isPrChangedError } from "../../platform/git";
import { shellOpenUrl } from "../../platform/app";
import { openGithubSettings } from "../../features/settings/use-open-github-settings";
import { githubSettingsToastAction } from "./pr-github-access";

export const PR_CHANGED_DESCRIPTION =
  "Someone pushed to this PR after your last pull, so Zeros stopped instead of merging commits you haven't seen.";

/** A PR write (merge, approve) refused because the PR moved explains why and offers GitHub, where the new commits can be
 *  reviewed; one refused on GitHub sign-in offers GitHub settings. */
export function mergeFailureToast(
  title: string,
  err: unknown,
  prUrl: string | null | undefined,
  describe: (err: unknown) => string = gitErrorDescription,
  changedDescription: string = PR_CHANGED_DESCRIPTION,
): void {
  if (!isPrChangedError(err)) {
    toast.error(title, { description: describe(err), ...githubSettingsToastAction(err, openGithubSettings) });
    return;
  }
  toast.error(title, {
    description: changedDescription,
    ...(prUrl
      ? { action: { label: "Open on GitHub", onClick: () => void shellOpenUrl(prUrl).catch(() => {}) } }
      : {}),
  });
}
