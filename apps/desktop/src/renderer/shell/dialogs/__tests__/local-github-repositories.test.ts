import { describe, expect, it } from "vitest";

import { filterRepositories, repositoryUrl } from "../local-github-repositories";

const rows = [
  { owner: "acme", name: "atlas", private: true, pushedAt: "2026-12-15T10:00:00Z" },
  { owner: "acme", name: "billing", private: true, pushedAt: "2026-12-14T10:00:00Z" },
  { owner: "ada", name: "dotfiles", private: false, pushedAt: null },
];

describe("Local GitHub repository list", () => {
  it("keeps GitHub's most-recently-pushed order and searches owner and name", () => {
    expect(filterRepositories(rows, "").map(row => row.name)).toEqual(["atlas", "billing", "dotfiles"]);
    expect(filterRepositories(rows, "ACME/B").map(row => row.name)).toEqual(["billing"]);
    expect(filterRepositories(rows, "ada").map(row => row.name)).toEqual(["dotfiles"]);
  });

  it("fills the URL box with the repository's HTTPS address", () => {
    expect(repositoryUrl(rows[0]!)).toBe("https://github.com/acme/atlas");
  });
});
