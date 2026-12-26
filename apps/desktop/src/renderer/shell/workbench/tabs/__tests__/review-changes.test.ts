// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/renderer/features/code-review/review-code-view", () => ({ ReviewPatchDiff: () => null }));
vi.mock("@/renderer/features/code-review/review-feedback", () => ({ ReviewFeedback: () => null }));
vi.mock("@/renderer/features/code-review/use-code-review", () => ({ useCodeReview: () => ({}) }));

import { TooltipProvider } from "@/renderer/shared/ui/primitives";
import { parseUnifiedDiffFiles } from "../changes-parse";
import { ReviewChangesSection } from "../review-changes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const rows = (patch: string) => {
  act(() =>
    root.render(
      createElement(TooltipProvider, null,
        createElement(ReviewChangesSection, {
          files: parseUnifiedDiffFiles(patch), loading: false, error: null, baseBranch: "main", onRetry: () => {},
        })),
    ),
  );
  return [...host.querySelectorAll("button[aria-expanded]")].map((row) => row.textContent);
};

it("shows the path of an edited or deleted file once", () => {
  const patch = [
    "diff --git a/docs/guide.md b/docs/guide.md", "--- a/docs/guide.md", "+++ b/docs/guide.md", "@@ -1 +1 @@", "-old", "+new",
    "diff --git a/src/gone.ts b/src/gone.ts", "deleted file mode 100644", "--- a/src/gone.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-old", "",
  ].join("\n");
  expect(rows(patch)).toEqual([
    expect.stringMatching(/^docs\/guide\.md\+1/),
    expect.stringMatching(/^src\/gone\.tsDeleted/),
  ]);
});

it("shows both paths of a moved file", () => {
  const patch = [
    "diff --git a/src/before.ts b/src/after.ts", "similarity index 100%", "rename from src/before.ts", "rename to src/after.ts", "",
  ].join("\n");
  expect(rows(patch)).toEqual([expect.stringMatching(/^src\/before\.ts\s*→\s*src\/after\.tsRenamed/)]);
});
