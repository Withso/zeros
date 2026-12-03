import { describe, expect, it } from "vitest";

import { buildFileTree, type ChangedFile, type TreeNode } from "../changes-parse";

function visiblePaths(nodes: TreeNode[]): string[] {
  return nodes.flatMap((node) =>
    node.file ? [node.file.path] : visiblePaths(node.children),
  );
}

describe("buildFileTree", () => {
  it("matches full-path order across root files and nested directories", () => {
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

    expect(visiblePaths(buildFileTree(files))).toEqual(
      [...paths].sort((a, b) => a.localeCompare(b)),
    );
  });
});
