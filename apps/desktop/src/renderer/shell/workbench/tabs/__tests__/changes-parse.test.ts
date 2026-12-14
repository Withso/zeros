import { describe, expect, it } from "vitest";

import {
  buildFileTree,
  compareChangedFilePaths,
  parseUnifiedDiffFiles,
  type ChangedFile,
  type TreeNode,
} from "../changes-parse";

function visiblePaths(nodes: TreeNode[]): string[] {
  return nodes.flatMap((node) =>
    node.file ? [node.file.path] : visiblePaths(node.children),
  );
}

describe("buildFileTree", () => {
  it("orders nested directories before root files and sorts names consistently", () => {
    const paths = [
      "nested/page.ts",
      "$env.txt",
      "audit-long.md",
      "foo.ts",
      "foo/page.ts",
      "Foo.md",
      "foo!bar.ts",
      "foo.bar.ts",
    ];
    const files: ChangedFile[] = paths.map((path) => ({
      path,
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: "",
      binary: false,
    }));
    const rootFiles = paths
      .filter((path) => !path.includes("/"))
      .sort((a, b) => a.localeCompare(b));
    const expected = ["foo/page.ts", "nested/page.ts", ...rootFiles];

    expect(visiblePaths(buildFileTree(files))).toEqual(expected);
    expect([...paths].sort(compareChangedFilePaths)).toEqual(expected);
  });

  it("keeps interleaved full-path results together by directory", () => {
    const paths = ["Foo/a.ts", "foo/b.ts", "Foo/z.ts"];
    const files: ChangedFile[] = paths.map((path) => ({
      path,
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: "",
      binary: false,
    }));
    const expected = [...paths].sort(compareChangedFilePaths);

    expect([...paths].sort((a, b) => a.localeCompare(b))).not.toEqual(expected);
    expect(visiblePaths(buildFileTree(files))).toEqual(expected);
  });
});

describe("parseUnifiedDiffFiles on a cloud PR diff assembled from GitHub's files listing", () => {
  it("lists every file, including one GitHub gave no patch for", () => {
    const patch = [
      "diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+one\n+two\n",
      "diff --git a/src/gone.ts b/src/gone.ts\ndeleted file mode 100644\n--- a/src/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n",
      "diff --git a/src/before.ts b/src/moved.ts\nrename from src/before.ts\nrename to src/moved.ts\n",
      "diff --git a/assets/logo.png b/assets/logo.png\n",
    ].join("");
    expect(
      parseUnifiedDiffFiles(patch).map(({ path, oldPath, status, additions, deletions }) => ({
        path, oldPath, status, additions, deletions,
      })),
    ).toEqual([
      { path: "src/new.ts", oldPath: undefined, status: "added", additions: 2, deletions: 0 },
      { path: "src/gone.ts", oldPath: "src/gone.ts", status: "deleted", additions: 0, deletions: 1 },
      { path: "src/moved.ts", oldPath: "src/before.ts", status: "renamed", additions: 0, deletions: 0 },
      { path: "assets/logo.png", oldPath: undefined, status: "modified", additions: 0, deletions: 0 },
    ]);
  });
});
