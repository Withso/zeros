import { afterEach, describe, expect, it } from "vitest";

import {
  canPreviewChangedMarkdown,
  changedMarkdownPreviewShown,
  resetChangedMarkdownPreviewForTests,
  setChangedMarkdownPreview,
} from "../changes-markdown-preview";
import type { ChangedFile } from "../changes-parse";

const file = (path: string, status: ChangedFile["status"], extra: Partial<ChangedFile> = {}): ChangedFile =>
  ({ path, status, additions: 1, deletions: 0, binary: false, patch: "", ...extra });

afterEach(resetChangedMarkdownPreviewForTests);

describe("Changes Markdown preview", () => {
  it("offers Preview on Markdown that has a new version", () => {
    for (const path of ["README.md", "docs/a.markdown", "site/b.MDX"])
      expect(canPreviewChangedMarkdown(file(path, "modified"))).toBe(true);
    expect(canPreviewChangedMarkdown(file("a.md", "deleted"))).toBe(false);
    expect(canPreviewChangedMarkdown(file("a.md", "conflicted"))).toBe(false);
    expect(canPreviewChangedMarkdown(file("a.md", "modified", { binary: true }))).toBe(false);
    expect(canPreviewChangedMarkdown(file("a.ts", "added"))).toBe(false);
  });

  it("opens new files in Preview and modified ones on their diff", () => {
    expect(changedMarkdownPreviewShown("/repo", file("a.md", "added"))).toBe(true);
    expect(changedMarkdownPreviewShown("/repo", file("a.md", "untracked"))).toBe(true);
    expect(changedMarkdownPreviewShown("/repo", file("a.md", "renamed", { isNewFile: true }))).toBe(true);
    expect(changedMarkdownPreviewShown("/repo", file("a.md", "modified"))).toBe(false);
    expect(changedMarkdownPreviewShown("/repo", file("a.md", "renamed"))).toBe(false);
  });

  it("remembers a card's choice for the session, per comparison", () => {
    setChangedMarkdownPreview("/repo", "README.md", true);
    setChangedMarkdownPreview("/repo", "new.md", false);
    expect(changedMarkdownPreviewShown("/repo", file("README.md", "modified"))).toBe(true);
    expect(changedMarkdownPreviewShown("/repo", file("new.md", "added"))).toBe(false);
    expect(changedMarkdownPreviewShown("/other", file("README.md", "modified"))).toBe(false);
    // A file deleted after the choice keeps its diff.
    expect(changedMarkdownPreviewShown("/repo", file("README.md", "deleted"))).toBe(false);
  });
});
