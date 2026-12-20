// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const restore = vi.hoisted(() => vi.fn());
vi.mock("../../../state/archive-actions", () => ({
  restoreWorkspaceWithFeedback: restore,
  useArchiveWorkspace: () => vi.fn(),
}));
vi.mock("../../../state/use-warm-workspace-history", () => ({ useWarmWorkspaceHistory: () => () => {} }));

import { RepoWorkspaceRow } from "../repo-page";
import type { Workspace } from "../../../platform/git";

const archived = {
  id: "w", path: "/r/w", repoRoot: "/r", repoSlug: "acme", branch: "zeros/w", title: "Old work",
  createdAt: 1, lastActiveAt: 5, archivedAt: 10, present: false, prNumber: null, prState: null, prUrl: null,
} as unknown as Workspace;

describe("an archived row on the repository page", () => {
  // Local and cloud rows restore through the same action, then open.
  it("unarchives from its hover action and opens the restored workspace", () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const onOpen = vi.fn();
    const onRestored = vi.fn();
    act(() => root.render(createElement(RepoWorkspaceRow, {
      row: { workspace: archived, title: "Old work", branch: "zeros/w" } as never,
      onOpen,
      onRestored,
    })));
    const button = host.querySelector<HTMLButtonElement>('[aria-label="Unarchive Old work"]');
    expect(button).not.toBeNull();
    act(() => button!.click());
    expect(onOpen).not.toHaveBeenCalled();
    expect(restore).toHaveBeenCalledWith(archived, expect.objectContaining({ label: "Old work" }));
    expect(button!.disabled).toBe(true);

    const restored = { ...archived, archivedAt: null, present: true };
    act(() => {
      restore.mock.lastCall![1].onRestored({ workspace: restored });
      restore.mock.lastCall![1].onSettled();
    });
    expect(onRestored).toHaveBeenCalledWith(restored);
    expect(button!.disabled).toBe(false);
    act(() => root.unmount());
  });

  it("offers no Unarchive on a live row", () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    act(() => root.render(createElement(RepoWorkspaceRow, {
      row: { workspace: { ...archived, archivedAt: null, present: true }, title: "Old work", branch: "zeros/w" } as never,
      onOpen: () => {},
      onRestored: () => {},
    })));
    expect(host.querySelector('[aria-label="Unarchive Old work"]')).toBeNull();
    act(() => root.unmount());
  });
});
