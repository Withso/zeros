import { describe, expect, it } from "vitest";
import { cloudGithubAccountLabel, cloudGithubHealthCopy, cloudGithubHealthMessage } from "../cloud-github-health";

const status = (accountConnection: boolean, configured = true) => ({
  ...(accountConnection ? { accountConnection: true as const } : {}),
  methods: {
    "github-app": configured ? { configured: true, login: "octocat", health: "connected" as const } : { configured: false, health: "not-connected" as const },
    pat: { configured: false, health: "not-connected" as const },
  },
});

describe("the account's GitHub App connection in an organization", () => {
  it("names the account's login only when the server uses the account connection", () => {
    expect(cloudGithubAccountLabel(status(true))).toBe("Your GitHub App connection (@octocat)");
    expect(cloudGithubAccountLabel(status(false))).toBeNull();
    expect(cloudGithubAccountLabel(status(true, false))).toBeNull();
    expect(cloudGithubAccountLabel(undefined)).toBeNull();
  });

  it("points an organization without a selection at the connected account instead of asking to connect", () => {
    expect(cloudGithubHealthMessage(status(true), "not-connected")).toBe(
      "Your GitHub App connection (@octocat) isn’t used in this organization yet. Choose it in cloud settings.");
    expect(cloudGithubHealthMessage(status(false), "not-connected")).toBe(cloudGithubHealthCopy["not-connected"]);
    expect(cloudGithubHealthMessage(status(true, false), "not-connected")).toBe(cloudGithubHealthCopy["not-connected"]);
    expect(cloudGithubHealthMessage(status(true), "expired")).toBe(cloudGithubHealthCopy.expired);
  });
});
