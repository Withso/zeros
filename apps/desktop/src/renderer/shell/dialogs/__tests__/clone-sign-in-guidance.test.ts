import { describe, expect, it } from "vitest";

import { cloneErrorGuidance } from "../clone-error-guidance";

const refused = { name: "GitError", code: "NOT_AUTHENTICATED", message: "The repository host rejected the request." };

describe("clone sign-in guidance", () => {
  it("names the SSH key and offers the HTTPS address for a refused GitHub SSH clone", () => {
    expect(cloneErrorGuidance(refused, "local", "git@github.com:acme/atlas.git")).toEqual({
      description: "GitHub didn't accept this Mac's SSH key. Cloning over HTTPS uses your Zeros GitHub sign-in instead.",
      fix: { kind: "use-https", url: "https://github.com/acme/atlas.git" },
    });
    expect(cloneErrorGuidance(refused, "local", "ssh://git@github.com/acme/atlas")?.fix)
      .toEqual({ kind: "use-https", url: "https://github.com/acme/atlas.git" });
  });

  it("points a refused GitHub HTTPS clone at GitHub settings", () => {
    expect(cloneErrorGuidance(refused, "local", "https://github.com/acme/atlas")).toEqual({
      description: "GitHub refused your Zeros sign-in for this repository. Check the connection in Settings and that its account can access the repository.",
      fix: { kind: "open-github-settings" },
    });
  });

  it("offers no Zeros fix for another host", () => {
    expect(cloneErrorGuidance(refused, "local", "git@gitlab.com:acme/atlas.git")).toEqual({
      description: "gitlab.com didn't accept this Mac's SSH key. Add the key to your account there, then try again.",
    });
    expect(cloneErrorGuidance(refused, "local", "https://gitlab.com/acme/atlas")?.fix).toBeUndefined();
  });

  it("keeps the general sentence when the address is unknown, and stays out of cloud", () => {
    expect(cloneErrorGuidance(refused, "local")?.description).toMatch(/^Check credentials for the repository host/);
    expect(cloneErrorGuidance(refused, "cloud", "git@github.com:acme/atlas.git")).toBeNull();
  });
});
