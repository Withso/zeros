import { describe, expect, it } from "vitest";
import { CREATE_GITHUB_TOKEN_URL } from "../github-token-link";

describe("CREATE_GITHUB_TOKEN_URL", () => {
  it("opens GitHub's own token form with what Zeros uses filled in, and nothing about the person", () => {
    const url = new URL(CREATE_GITHUB_TOKEN_URL);
    expect(url.origin + url.pathname).toBe("https://github.com/settings/personal-access-tokens/new");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      name: "Zeros",
      description: "Lets Zeros work with your code, issues and pull requests.",
      expires_in: "365",
      contents: "write",
      pull_requests: "write",
      issues: "read",
      workflows: "write",
      actions: "write",
      statuses: "read",
      deployments: "read",
      merge_queues: "read",
    });
  });
});
