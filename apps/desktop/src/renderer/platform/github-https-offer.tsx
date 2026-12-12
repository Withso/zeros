import { Button } from "../shared/ui/primitives/button";
import { toast } from "../shared/ui/primitives/elements";
import { isCloudWorkspace } from "./bridge/cloud-workspace-key";

export type GithubHttpsChoice = "https" | "not-now";

/** Closes just before the engine's ten-minute offer expires. */
export const GITHUB_HTTPS_PROMPT_LIFETIME_MS = 9.5 * 60_000;

// One question per workspace at a time; concurrent failures share the answer.
const asking = new Map<string, Promise<GithubHttpsChoice | "expired">>();

/** The engine's offer id on a Local Git failure whose GitHub SSH connection
 * was blocked, if any. */
export function githubHttpsOfferId(error: unknown): string | null {
  const context = (error as { context?: unknown } | null)?.context;
  if (!context || typeof context !== "object") return null;
  const offer = (context as Record<string, unknown>).githubHttpsOffer;
  return typeof offer === "string" && offer.length > 0 ? offer : null;
}

function askGithubHttps(workspaceId: string): Promise<GithubHttpsChoice | "expired"> {
  const existing = asking.get(workspaceId);
  if (existing) return existing;
  const id = `github-https:${workspaceId}`;
  const asked = new Promise<GithubHttpsChoice | "expired">((resolve) => {
    let settled = false;
    const settle = (choice: GithubHttpsChoice | "expired") => {
      if (settled) return;
      settled = true;
      clearTimeout(expiry);
      asking.delete(workspaceId);
      toast.dismiss(id);
      resolve(choice);
    };
    const expiry = setTimeout(() => settle("expired"), GITHUB_HTTPS_PROMPT_LIFETIME_MS);
    toast.warning("GitHub over SSH is blocked on this network", {
      id,
      duration: Infinity,
      description: "Use HTTPS for this repository?",
      onDismiss: () => settle("not-now"),
      actions: (
        <>
          <Button variant="primary" onClick={() => settle("https")}>Use HTTPS</Button>
          <Button onClick={() => settle("not-now")}>Not now</Button>
        </>
      ),
    });
  });
  asking.set(workspaceId, asked);
  return asked;
}

/** The original failure, explaining that its HTTPS offer is no longer open. */
function expiredOffer(error: unknown): Error {
  const original = error as { code?: unknown; message?: unknown };
  return Object.assign(new Error(typeof original.message === "string" ? original.message : "Git failed"), {
    code: typeof original.code === "string" ? original.code : "NETWORK_ERROR",
    remediation: "GitHub over SSH is blocked on this network, and the HTTPS offer expired. Try again to be asked again.",
  });
}

/** Run a Local network Git operation; when the engine offers HTTPS because
 * GitHub over SSH is blocked, ask once and, if accepted, retry it once. */
export async function withGithubHttpsOffer<T>(
  workspaceId: string,
  run: () => Promise<T>,
  answer: (offerId: string, choice: GithubHttpsChoice) => Promise<void>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const offerId = githubHttpsOfferId(error);
    if (!offerId || isCloudWorkspace(workspaceId)) throw error;
    const choice = await askGithubHttps(workspaceId);
    if (choice === "expired") throw expiredOffer(error);
    try {
      await answer(offerId, choice);
    } catch {
      throw expiredOffer(error);
    }
    if (choice !== "https") throw error;
    return run();
  }
}
