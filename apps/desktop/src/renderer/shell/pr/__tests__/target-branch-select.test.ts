import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Workspace } from "../../../platform/git";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { TargetBranchButton } from "../target-branch-select";

vi.mock("../../../features/settings/use-git-remote", () => ({ useGitRemote: () => "origin" }));

const workspace = { id: "w", repoRoot: "/repo", path: "/repo", branch: "zeros/w-1", baseBranch: "main" } as Workspace;
const render = (change: Partial<Workspace> = {}, emptyBranch?: string) => renderToStaticMarkup(createElement(TooltipProvider, {
  children: createElement(TargetBranchButton, { workspace: { ...workspace, ...change }, emptyBranch }),
}));

it("shows only the branch where it isn't known what it merges into", () => {
  const html = render({ placement: "remote", baseBranch: "" });
  expect(html).toContain("zeros/w-1");
  expect(html).not.toContain("origin/");
  expect(html).not.toContain("<button");
  expect(html).not.toContain("lucide-arrow-right");
});

it.each(["local", "cloud"] as const)("offers the target branch in a %s workspace", placement => {
  expect(render({ placement })).toContain("origin/main");
  expect(render({ placement, baseBranch: "" }, "trunk")).toContain("trunk · empty");
});
