import { describe, expect, it } from "vitest";

import type { CodeViewItem } from "@pierre/diffs";
import type { ReviewAnnotationPayload } from "@/renderer/features/code-review/review-annotations";
import { retainReviewCodeViewItem } from "@/renderer/features/code-review/review-code-view-items";
import {
  changesLoadingCacheKey,
  conflictViewportSpacer,
  loadingDiffContents,
  placeholderFileContents,
} from "../changes-diff-data";
import type { ChangedFile } from "../changes-parse";
import { reviewContentRevision } from "@/renderer/features/code-review/review-anchors";
import {
  diffViewVersion,
  diffViewVersionWithPlaceholderContents,
} from "../diff-view-version";

type SpacerAnnotation = ReviewAnnotationPayload & {
  conflictViewportSpacer?: number;
};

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
    const retained = new Map<string, CodeViewItem<SpacerAnnotation>>();
    const item = (lines: number): CodeViewItem<SpacerAnnotation> => {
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

    const sourceContents =
      "<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> theirs";
    const sourceFile = {
      name: file.path,
      contents: sourceContents,
      lang: "text",
      cacheKey: "conflict:source",
    };
    const itemAtReservation = (lines: number): CodeViewItem<SpacerAnnotation> => {
      const spacer = conflictViewportSpacer(sourceContents, lines, 16);
      if (!spacer) throw new Error("Expected a conflict viewport spacer");
      return {
        id: file.path,
        type: "file",
        version: diffViewVersion(
          `${reviewContentRevision(sourceContents)}:true:false:false:${spacer.height}`,
        ),
        file: sourceFile,
        annotations: [
          {
            lineNumber: spacer.lineNumber,
            metadata: {
              id: `viewport-spacer:${spacer.height}`,
              threads: [],
              conflictViewportSpacer: spacer.height,
            },
          },
        ],
      };
    };
    const loadedShort = retainReviewCodeViewItem(retained, itemAtReservation(20));
    const loadedTall = retainReviewCodeViewItem(retained, itemAtReservation(40));
    if (loadedShort.type !== "file" || loadedTall.type !== "file")
      throw new Error("Expected retained file items");
    expect(loadedShort.file).toBe(sourceFile);
    expect(loadedTall.file).toBe(sourceFile);
    expect(loadedTall.file.contents).toBe(sourceContents);
    expect(loadedTall.file.cacheKey).toBe("conflict:source");
    expect(loadedTall.version).not.toBe(loadedShort.version);
    expect(loadedTall.annotations?.[0]?.lineNumber).toBe(
      conflictViewportSpacer(sourceContents, 40, 16)?.lineNumber,
    );
  });
});
