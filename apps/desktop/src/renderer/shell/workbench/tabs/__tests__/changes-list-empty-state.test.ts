import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { StatusResult } from "@/renderer/platform/git";
import { ChangesList, type RowActions } from "../changes-tab";
import { trackedFilesForScope } from "../changes-scope-files";

vi.mock("../../../scroll-memory", () => ({
  useScrollMemoryRef: () => () => undefined,
}));

const workspaceTargets = [
  ["Personal Local", "/workspaces/personal/project"],
  ["historical organization-owned Local", "/workspaces/legacy/project"],
  ["organization Cloud", "cloud://organization/workspace"],
] as const;

const emptyScopes = [
  "unstaged",
  "uncommitted",
  "all",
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

      const markup = renderEmptyList(viewedKey);
      expect(markup).not.toContain("No changes");
    },
  );

  for (const scopeName of emptyScopes) {
    it.each(workspaceTargets)(
      "does not repeat the " + scopeName + " empty status for %s",
      (_ownerAndPlacement, viewedKey) => {
        const markup = renderEmptyList(viewedKey);
        expect(markup).not.toContain("No changes");
      },
    );
  }

  it("keeps generic empty copy when the detail pane has no empty status", () => {
    expect(renderEmptyList("/workspaces/personal/project", "", false))
      .toContain("No changes");
    expect(renderEmptyList("/workspaces/personal/project", "README"))
      .toContain("No files match your search");
  });
});
