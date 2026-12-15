import { toast } from "../../shared/ui/primitives/elements";
import { gitErrorDescription, isPrChangedError } from "../../platform/git";
import { shellOpenUrl } from "../../platform/app";

export const PR_CHANGED_DESCRIPTION =
  "Someone pushed to this PR after your last pull, so Zeros stopped instead of merging commits you haven't seen.";

/** A merge refused because the PR moved explains why and offers GitHub, where the new commits can be reviewed. */
export function mergeFailureToast(
  title: string,
  err: unknown,
  prUrl: string | null | undefined,
  describe: (err: unknown) => string = gitErrorDescription,
): void {
  if (!isPrChangedError(err)) {
    toast.error(title, { description: describe(err) });
    return;
  }
  toast.error(title, {
    description: PR_CHANGED_DESCRIPTION,
    ...(prUrl
      ? { action: { label: "Open on GitHub", onClick: () => void shellOpenUrl(prUrl).catch(() => {}) } }
      : {}),
  });
}
