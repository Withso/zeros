import { describe, expect, it } from "vitest";
import { availableWorkspaceTabs } from "../tab-capabilities";
import { defaultTabs } from "../tab-model";

describe("Review tab availability", () => {
  it.each([
    null,
    { isGitRepository: false, originUrl: null },
    { isGitRepository: true, originUrl: null },
    {
      isGitRepository: true,
      originUrl: "https://gitlab.com/example/project.git",
    },
    { isGitRepository: false, originUrl: "git@github.com:example/project.git" },
  ])(
    "hides Review without Git and a supported review remote: %j",
    (project) => {
      const { tabs } = defaultTabs();
      const visible = availableWorkspaceTabs(tabs, project);
      expect(visible.some((tab) => tab.type === "review")).toBe(false);
      expect(
        visible.filter((tab) => tab.type !== "terminal").map((tab) => tab.type),
      ).toEqual(
        tabs
          .filter((tab) => tab.type !== "review" && tab.type !== "terminal")
          .map((tab) => tab.type),
      );
    },
  );

  it.each([true, undefined])(
    "keeps Review for GitHub repositories, including legacy metadata (%s)",
    (isGitRepository) => {
      const { tabs } = defaultTabs();
      expect(
        availableWorkspaceTabs(tabs, {
          isGitRepository,
          originUrl: "git@github.com:example/project.git",
        }).find((tab) => tab.type === "review"),
      ).toBe(tabs.find((tab) => tab.type === "review"));
    },
  );

  it("enables Review for an SSH alias when the repository resolves to GitHub", () => {
    const { tabs } = defaultTabs();
    const project = { isGitRepository: true, originUrl: "git@github_work:example/project.git", repoRoot: "/Users/me/project" };
    const review = tabs.find(tab => tab.type === "review");
    expect(availableWorkspaceTabs(tabs, project)).not.toContain(review);
    expect(availableWorkspaceTabs(tabs, project, "https://github.com/example/project")).toContain(review);
  });

  it("preserves stored Review identity and choices through capability changes without exposing docked terminals", () => {
    const { tabs } = defaultTabs();
    const review = tabs.find((tab) => tab.type === "review")!;
    review.reviewSubtab = "checks";
    const terminal = tabs.find((tab) => tab.type === "terminal")!;
    terminal.terminalPlacement = "panel";
    const original = structuredClone(tabs);
    const github = {
      isGitRepository: true,
      originUrl: "https://github.com/example/project.git",
    };
    expect(
      availableWorkspaceTabs(tabs, { ...github, isGitRepository: false }),
    ).not.toContain(review);
    const restored = availableWorkspaceTabs(tabs, github);
    expect(restored).toContain(review);
    expect(restored).not.toContain(terminal);
    expect(tabs).toEqual(original);
  });
  it("hides Review for a cloud workspace even with a GitHub remote", () => {
    const { tabs } = defaultTabs();
    const github = "https://github.com/example/project.git";
    const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    expect(availableWorkspaceTabs(tabs, { isGitRepository: true, originUrl: github, repoRoot: cloud })
      .some((tab) => tab.type === "review")).toBe(false);
    expect(availableWorkspaceTabs(tabs, { isGitRepository: true, originUrl: github, repoRoot: "/Users/me/project" })
      .some((tab) => tab.type === "review")).toBe(true);
  });
});

describe("Design tab availability", () => {
  const github = { isGitRepository: true, originUrl: "git@github.com:example/project.git" };

  it("requires explicit cloud preview availability and keeps Remote unsupported", () => {
    const { tabs } = defaultTabs();
    const visible = availableWorkspaceTabs(tabs, { ...github, repoRoot: "cloud://org/workspace-1" });
    expect(visible.some((tab) => tab.type === "design")).toBe(false);
    expect(visible.some((tab) => tab.type === "changes")).toBe(true);
    const design = tabs.find(tab => tab.type === "design");
    expect(availableWorkspaceTabs(tabs, { ...github, repoRoot: "cloud://org/workspace-1" }, undefined, true)).toContain(design);
    expect(availableWorkspaceTabs(tabs, { ...github, repoRoot: "remote://host/workspace-1" }, undefined, true)).not.toContain(design);
  });

  it("keeps the Design home in Local workspaces", () => {
    const { tabs } = defaultTabs();
    for (const repoRoot of ["/Users/me/project", undefined]) {
      expect(availableWorkspaceTabs(tabs, { ...github, repoRoot }).some((tab) => tab.type === "design")).toBe(true);
    }
  });
});
