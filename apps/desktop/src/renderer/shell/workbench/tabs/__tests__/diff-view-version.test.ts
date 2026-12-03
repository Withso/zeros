import { describe, expect, it } from "vitest";

import type { CodeViewItem } from "@pierre/diffs";
import type { ReviewAnnotationPayload } from "@/renderer/features/code-review/review-annotations";
import { retainReviewCodeViewItem } from "@/renderer/features/code-review/review-code-view-items";
import { resolvedConflictCodeViewItem } from "../changes-conflict-item";
import {
  changesLoadingCacheKey,
  loadingDiffContents,
  placeholderFileContents,
} from "../changes-diff-data";
import type { ChangedFile } from "../changes-parse";
import {
  diffViewVersion,
  diffViewVersionWithPlaceholderContents,
} from "../diff-view-version";

describe("diffViewVersion", () => {
  it("is stable for the same patch", () => {
    const patch = "@@ -1 +1 @@\n-old\n+new\n";
    expect(diffViewVersion(patch)).toBe(diffViewVersion(patch));
  });

  it("changes when an equal-length patch changes", () => {
    const before = "@@ -1 +1 @@\n-old\n+red\n";
    const after = "@@ -1 +1 @@\n-old\n+blue\n".replace("blue", "sky");

    expect(after).toHaveLength(before.length);
    expect(diffViewVersion(after)).not.toBe(diffViewVersion(before));
  });

  it("replaces a retained CodeView item when an empty placeholder becomes an error", () => {
    const revision = "same-empty-content-revision";
    const retained = new Map<string, CodeViewItem<ReviewAnnotationPayload>>();
    const item = (message: string): CodeViewItem<ReviewAnnotationPayload> => ({
      id: "empty.txt",
      type: "file",
      version: diffViewVersion(revision, message),
      file: placeholderFileContents("empty.txt", message),
    });

    const empty = retainReviewCodeViewItem(
      retained,
      item("No textual changes"),
    );
    const error = retainReviewCodeViewItem(
      retained,
      item("Unable to parse this diff"),
    );

    if (empty.type !== "file" || error.type !== "file")
      throw new Error("Expected retained file items");
    expect(error.version).not.toBe(empty.version);
    expect(error.file).not.toBe(empty.file);
    expect(error).not.toBe(empty);
  });

  it("always returns a safe non-negative integer", () => {
    const version = diffViewVersion("diff --git a/a b/a\n");
    expect(Number.isSafeInteger(version)).toBe(true);
    expect(version).toBeGreaterThanOrEqual(0);
  });

  it("publishes a new CodeView version when a conflict placeholder reserves more rows", () => {
    const file: ChangedFile = {
      path: "conflict.txt",
      status: "conflicted",
      additions: 0,
      deletions: 0,
      patch: "",
      binary: false,
    };
    const identity = "same-conflict-revision:true:false:";
    const retained = new Map<string, CodeViewItem<ReviewAnnotationPayload>>();
    const item = (lines: number): CodeViewItem<ReviewAnnotationPayload> => {
      const contents = loadingDiffContents(file, lines);
      return {
        id: file.path,
        type: "file",
        version: diffViewVersionWithPlaceholderContents(identity, contents),
        file: placeholderFileContents(
          file.path,
          contents,
          changesLoadingCacheKey(file.path, contents),
        ),
      };
    };

    const first = retainReviewCodeViewItem(retained, item(1));
    const reserved = retainReviewCodeViewItem(retained, item(40));

    if (first.type !== "file" || reserved.type !== "file")
      throw new Error("Expected retained file items");
    expect(reserved.file).not.toBe(first.file);
    expect(reserved.version).not.toBe(first.version);
    expect(reserved).not.toBe(first);
  });

  it("keeps resolved conflict source and annotations free of viewport spacer rows", () => {
    const sourceContents =
      "<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> theirs";
    const file = {
      name: "conflict.txt",
      contents: sourceContents,
      lang: "text",
      cacheKey: "conflict:source",
    };
    const annotations: NonNullable<
      Extract<
        CodeViewItem<ReviewAnnotationPayload>,
        { type: "file" }
      >["annotations"]
    > = [
      {
        lineNumber: 2,
        metadata: { id: "conflict-actions", threads: [] },
      },
    ];
    const item = resolvedConflictCodeViewItem({
      id: file.name,
      file,
      annotations,
      active: true,
      collapsed: false,
      accepting: false,
    });

    expect(item.file).toBe(file);
    expect(item.file.contents).toBe(sourceContents);
    expect(item.annotations).toBe(annotations);
    expect(item.annotations).toHaveLength(1);
  });
});
