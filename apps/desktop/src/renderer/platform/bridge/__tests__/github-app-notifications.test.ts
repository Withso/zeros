import { describe, expect, it } from "vitest";

import { githubAppErrorReason } from "../../git";
import { githubAppErrorCopy, githubAppErrorOpensSettings } from "../github-app-notifications";

describe("GitHub App notification copy", () => {
  it("explains an unconfigured control plane instead of offering a retry", () => {
    const copy = githubAppErrorCopy("not_configured");

    expect(copy?.title).toMatch(/isn’t available/);
    expect(copy?.description).toMatch(/control plane.*not configured/i);
    expect(copy?.description).toMatch(/gh CLI or a Personal Access Token/);
    expect(copy?.description).not.toMatch(/try again/i);
  });

  it("recovers the reason main tagged onto a rejected command", () => {
    const tagged = Object.assign(new Error("nope"), {
      code: "not_configured",
    });
    expect(githubAppErrorReason(tagged)).toBe("not_configured");
    // GitError codes are not GitHub App connection reasons.
    expect(
      githubAppErrorReason(
        Object.assign(new Error("nope"), { code: "NOT_AUTHENTICATED" }),
      ),
    ).toBeNull();
    expect(githubAppErrorReason(new Error("nope"))).toBeNull();
  });

  it("does not toast a user-cancelled browser consent flow", () => {
    expect(githubAppErrorCopy("access_denied")).toBeNull();
  });

  it("uses actionable bottom-right toast copy for real failures", () => {
    expect(githubAppErrorCopy("handoff_expired")).toEqual({
      title: "GitHub connection expired",
      description: "Start the connection again from Settings.",
    });
    expect(githubAppErrorCopy("github_unavailable")).toMatchObject({
      title: "GitHub is temporarily unavailable",
    });
  });
});

describe("GitHub App notification action", () => {
  it("opens GitHub settings when the next step is reconnecting there", () => {
    expect(githubAppErrorOpensSettings("authorization_expired")).toBe(true);
    expect(githubAppErrorOpensSettings("handoff_expired")).toBe(true);
    expect(githubAppErrorOpensSettings("account_mismatch")).toBe(true);
  });

  it("offers no Settings button where Settings is not the fix", () => {
    expect(githubAppErrorOpensSettings("signed_out")).toBe(false);
    expect(githubAppErrorOpensSettings("storage_failed")).toBe(false);
    expect(githubAppErrorOpensSettings("not_configured")).toBe(false);
    expect(githubAppErrorOpensSettings("github_unavailable")).toBe(false);
  });
});
