import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { StatusResult } from "@/renderer/platform/git";
import { ChangesList, type RowActions } from "../changes-tab";
import { trackedFilesForScope } from "../changes-scope-files";
import type { Scope } from "../changes-scope";

vi.mock("../../../scroll-memory", () => ({
  useScrollMemoryRef: () => () => undefined,
}));

const workspaceTargets = [
  ["Personal Local", "/workspaces/personal/project"],
  ["historical organization-owned Local", "/workspaces/legacy/project"],
  ["organization Cloud", "cloud://organization/workspace"],
] as const;

const emptyScopes = [
  ["unstaged", { kind: "unstaged" }],
  ["uncommitted", { kind: "uncommitted" }],
  ["all", { kind: "all" }],
] as const;

const emptyRowActions = (viewedKey: string): RowActions => ({
  selected: null,
  busy: false,
  committed: false,
  interactive: false,
  viewedKey,
  viewedVersion: 0,
  onSelect: () => undefined,
  onDiscard: () => undefined,
});

function renderEmptyList(
  scope: Scope,
  viewedKey: string,
  searchQuery = "",
  detailEmptyStateVisible = true,
) {
  const props: ComponentProps<typeof ChangesList> = {
    sections: [],
    view: "tree" as const,
    loading: false,
    error: null,
    turnFilterActive: false,
    rowActions: emptyRowActions(viewedKey),
    searchQuery,
    scope,
    detailEmptyStateVisible,
  };
  return renderToStaticMarkup(createElement(ChangesList, props));
}

describe("Changes list empty state", () => {
  it.each(workspaceTargets)(
    "does not repeat the staged empty status for %s with only an unstaged README",
    (_ownerAndPlacement, viewedKey) => {
      const status: Pick<StatusResult, "staged" | "unstaged" | "conflicted"> = {
        staged: [],
        unstaged: [{ path: "README.md", status: "modified" }],
        conflicted: [],
      };
      expect(trackedFilesForScope([], status)).toEqual([]);
      expect(status.unstaged).toEqual([
        { path: "README.md", status: "modified" },
      ]);

      const markup = renderEmptyList({ kind: "staged" }, viewedKey);
      expect(markup).not.toContain("No changes");
    },
  );

  for (const [scopeName, scope] of emptyScopes) {
    it.each(workspaceTargets)(
      "does not repeat the " + scopeName + " empty status for %s",
      (_ownerAndPlacement, viewedKey) => {
        const markup = renderEmptyList(scope, viewedKey);
        expect(markup).not.toContain("No changes");
      },
    );
  }

  it("keeps the generic empty copy for other scopes and search misses", () => {
    expect(renderEmptyList({ kind: "all" }, "/workspaces/personal/project", "", false))
      .toContain("No changes");
    expect(renderEmptyList({ kind: "staged" }, "/workspaces/personal/project", "", false))
      .not.toContain("No changes");
    expect(renderEmptyList({ kind: "staged" }, "/workspaces/personal/project", "README"))
      .toContain("No files match your search");
  });
});
