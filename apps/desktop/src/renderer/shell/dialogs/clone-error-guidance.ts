import { isGitErrorShape } from "../../platform/git";
import { isGithubDotComRemote, parseRemote } from "../pr/github-url";

export interface CloneGuidance {
  description: string;
  /** The one fix worth a button: rewrite the address to HTTPS, or reconnect GitHub. */
  fix?: { kind: "use-https"; url: string } | { kind: "open-github-settings" };
}

const GENERIC_SIGN_IN =
  "Check credentials for the repository host and confirm the account can access the repository, then try again.";

/** SSH, in either git's scp-like form or as an ssh:// URL. */
function isSshAddress(url: string): boolean {
  return /^ssh:\/\//i.test(url) || (!url.includes("://") && parseRemote(url) !== null);
}

/** The engine keeps stderr out of the renderer, so a sign-in refusal is told
 *  apart by the address kind: SSH uses this Mac's keys, HTTPS on github.com
 *  uses the Zeros GitHub sign-in. */
function signInGuidance(url: string | undefined): CloneGuidance {
  const address = url?.trim() ?? "";
  const remote = parseRemote(address);
  if (!remote) return { description: GENERIC_SIGN_IN };
  const github = isGithubDotComRemote(address);
  if (isSshAddress(address)) {
    return github
      ? {
          description: "GitHub didn't accept this Mac's SSH key. Cloning over HTTPS uses your Zeros GitHub sign-in instead.",
          fix: { kind: "use-https", url: `https://github.com/${remote.owner}/${remote.repo}.git` },
        }
      : { description: `${remote.host} didn't accept this Mac's SSH key. Add the key to your account there, then try again.` };
  }
  return github
    ? {
        description: "GitHub refused your Zeros sign-in for this repository. Check the connection in Settings and that its account can access the repository.",
        fix: { kind: "open-github-settings" },
      }
    : { description: GENERIC_SIGN_IN };
}

export function cloneErrorGuidance(
  error: unknown,
  placement: "local" | "cloud",
  url?: string,
): CloneGuidance | null {
  if (placement !== "local" || !isGitErrorShape(error)) return null;

  switch (error.code) {
    case "CLONE_TIMEOUT":
      return { description: "No data for 60 seconds." };
    case "CLONE_DISK_FULL":
      return { description: "The disk is full." };
    case "CLONE_PERMISSION":
      return { description: "Zeros can’t write to this folder." };
    case "NOT_AUTHENTICATED":
      return signInGuidance(url);
    case "NETWORK_ERROR":
      return { description: "Couldn't reach the repository host. Check your connection, then try again." };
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
