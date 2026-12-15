import { isGitErrorShape } from "../../platform/git";
import { parseRemote } from "../pr/github-url";

export function cloneErrorGuidance(
  error: unknown,
  placement: "local" | "cloud",
): string | null {
  if (placement !== "local" || !isGitErrorShape(error)) return null;

  switch (error.code) {
    case "NOT_AUTHENTICATED":
      return "Check credentials for the repository host and confirm the account can access the repository, then try again.";
    case "NETWORK_ERROR":
      return "Couldn't reach the repository host. Check your connection, then try again.";
    default:
      return null;
  }
}

/** Whether two remote URLs name the same repository (host, owner and name,
 *  ignoring case, protocol and a `.git` suffix). */
export function sameRepository(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const left = parseRemote(a);
  const right = parseRemote(b);
  if (!left || !right) return false;
  const host = (h: string) => h.toLowerCase().replace(/^(?:www|ssh)\.(?=github\.com$)/, "");
  return (
    host(left.host) === host(right.host) &&
    left.owner.toLowerCase() === right.owner.toLowerCase() &&
    left.repo.toLowerCase() === right.repo.toLowerCase()
  );
}
