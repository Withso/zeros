import { describe, expect, it } from "vitest";

import {
  buildFileTree,
  compareChangedFilePaths,
  parseUnifiedDiffFiles,
  sumLineCounts,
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

describe("buildFileTree folder rows", () => {
  const file = (
    path: string,
    additions = 1,
    deletions = 0,
    extra: Partial<ChangedFile> = {},
  ): ChangedFile => ({
    path,
    status: "modified",
    additions,
    deletions,
    patch: "",
    binary: false,
    ...extra,
  });
  const shape = (nodes: TreeNode[]): unknown[] =>
    nodes.map((node) =>
      node.file
        ? node.name
        : {
            [node.name]: shape(node.children),
            path: node.path,
            lines: [node.additions, node.deletions],
          },
    );

  it("joins single-folder chains into one row", () => {
    expect(
      shape(buildFileTree([file("apps/desktop/src/renderer/shell/a.ts", 3, 1)])),
    ).toEqual([
      {
        "apps/desktop/src/renderer/shell": ["a.ts"],
        path: "apps/desktop/src/renderer/shell",
        lines: [3, 1],
      },
    ]);
  });

  it("keeps a folder with several children as its own row and sums each folder", () => {
    const tree = buildFileTree([
      file("apps/desktop/src/a.ts", 4, 2),
      file("apps/web/src/b.ts", 1, 0),
      file("apps/web/src/c.ts", 0, 5),
      file("README.md", 7, 7),
    ]);
    expect(shape(tree)).toEqual([
      {
        apps: [
          { "desktop/src": ["a.ts"], path: "apps/desktop/src", lines: [4, 2] },
          { "web/src": ["b.ts", "c.ts"], path: "apps/web/src", lines: [1, 5] },
        ],
        path: "apps",
        lines: [5, 7],
      },
      "README.md",
    ]);
    expect(visiblePaths(tree)).toEqual(
      ["apps/desktop/src/a.ts", "apps/web/src/b.ts", "apps/web/src/c.ts", "README.md"],
    );
  });

  it("orders joined folders by their first folder name", () => {
    const paths = ["a-b/x.ts", "a/b/y.ts", "a/c/z.ts", "ab/q/r.ts"];
    const tree = buildFileTree(paths.map((path) => file(path)));
    expect(visiblePaths(tree)).toEqual([...paths].sort(compareChangedFilePaths));
  });

  it("skips files whose line counts are not known yet", () => {
    const files = [
      file("src/known.ts", 2, 1),
      file("src/new.txt", 0, 0, { lineCountsKnown: false, additions: 9 }),
    ];
    expect(buildFileTree(files)[0]).toMatchObject({ additions: 2, deletions: 1 });
    expect(sumLineCounts(files)).toEqual({ additions: 2, deletions: 1 });
    expect(sumLineCounts([])).toEqual({ additions: 0, deletions: 0 });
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

it("counts header-like additions and removals inside a hunk without changing the paths", () => {
  const patch = "diff --git a/real b/real\n--- a/real\n+++ b/real\n@@ -1 +1 @@\n--- old\n+++ needle\n";
  expect(parseUnifiedDiffFiles(patch)).toMatchObject([{ path: "real", oldPath: "real", additions: 1, deletions: 1 }]);
});
