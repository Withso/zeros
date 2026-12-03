import { describe, expect, it } from "vitest";

import {
  buildFileTree,
  compareChangedFilePaths,
  type ChangedFile,
  type TreeNode,
} from "../changes-parse";

function visiblePaths(nodes: TreeNode[]): string[] {
  return nodes.flatMap((node) =>
    node.file ? [node.file.path] : visiblePaths(node.children),
  );
}

describe("buildFileTree", () => {
  it("orders root files before nested directories and sorts names consistently", () => {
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
    const expected = files
      .map((file) => file.path)
      .sort(compareChangedFilePaths);

    expect(visiblePaths(buildFileTree(files))).toEqual(expected);
    expect(expected.slice(0, rootFiles.length)).toEqual(rootFiles);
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
