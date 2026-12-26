import { afterEach, describe, expect, it } from "vitest";

import {
  canPreviewChange,
  changePreviewShown,
  resetChangePreviewForTests,
  setChangePreview,
} from "../changes-preview";
import type { ChangedFile } from "../changes-parse";

const file = (path: string, status: ChangedFile["status"], extra: Partial<ChangedFile> = {}): ChangedFile =>
  ({ path, status, additions: 1, deletions: 0, binary: false, patch: "", ...extra });

afterEach(resetChangePreviewForTests);

describe("a changed file's preview", () => {
  it("is offered on Markdown and SVG that have a new version", () => {
    for (const path of ["README.md", "docs/a.markdown", "site/b.MDX", "assets/logo.SVG"])
      expect(canPreviewChange(file(path, "modified"))).toBe(true);
    expect(canPreviewChange(file("a.md", "deleted"))).toBe(false);
    expect(canPreviewChange(file("a.md", "conflicted"))).toBe(false);
    expect(canPreviewChange(file("a.md", "modified", { binary: true }))).toBe(false);
    expect(canPreviewChange(file("a.ts", "added"))).toBe(false);
  });

  it("opens new files in Preview and modified ones on their diff", () => {
    expect(changePreviewShown("/repo", file("a.md", "added"))).toBe(true);
    expect(changePreviewShown("/repo", file("a.md", "untracked"))).toBe(true);
    expect(changePreviewShown("/repo", file("a.md", "renamed", { isNewFile: true }))).toBe(true);
    expect(changePreviewShown("/repo", file("a.md", "modified"))).toBe(false);
    expect(changePreviewShown("/repo", file("a.md", "renamed"))).toBe(false);
  });

  it("remembers a card's choice for the session, per comparison", () => {
    setChangePreview("/repo", "README.md", true);
    setChangePreview("/repo", "new.md", false);
    expect(changePreviewShown("/repo", file("README.md", "modified"))).toBe(true);
    expect(changePreviewShown("/repo", file("new.md", "added"))).toBe(false);
    expect(changePreviewShown("/other", file("README.md", "modified"))).toBe(false);
    // A file deleted after the choice keeps its diff.
    expect(changePreviewShown("/repo", file("README.md", "deleted"))).toBe(false);
  });
});
