// Against the real @pierre/trees store, configured as WorkspaceFileTree configures it.
import { FileTree } from "@pierre/trees";
import { describe, expect, it, vi } from "vitest";
import { resetTreePaths } from "../tree-paths";

const makeTree = (paths: string[]) => new FileTree({ paths, initialExpansion: "closed", flattenEmptyDirectories: false });
const expand = (tree: FileTree, dir: string) => (tree.getItem(`${dir}/`) as unknown as { expand(): void }).expand();
const isOpen = (tree: FileTree, dir: string) =>
  (tree.getItem(`${dir}/`) as unknown as { isExpanded(): boolean } | null)?.isExpanded() ?? null;

const before = ["README.md", "src/index.ts", "src/lib/a.ts", "tools/todo/tests/store.test.ts", "docs/guide.md"];

describe("a Files tree whose tracked listing changes (a branch moved under it)", () => {
  it("keeps the directories the user opened", () => {
    const tree = makeTree(before);
    for (const dir of ["src", "src/lib", "tools", "tools/todo"]) expand(tree, dir);
    const after = [...before, "src/lib/b.ts", "src/new/c.ts", "CHANGELOG.md"];
    resetTreePaths(tree, after, after, []);
    expect(["src", "src/lib", "tools", "tools/todo", "tools/todo/tests", "docs", "src/new"].map(dir => isOpen(tree, dir)))
      .toEqual([true, true, true, true, false, false, false]);
  });

  it("still reopens ignored branches and drops directories the new listing no longer has", () => {
    const tree = makeTree([...before, "dist/", "dist/app.js"]);
    expand(tree, "src");
    resetTreePaths(tree, ["README.md", "lib/a.ts", "dist/", "dist/app.js"], ["README.md", "lib/a.ts"], ["dist"]);
    expect([isOpen(tree, "dist"), isOpen(tree, "src"), isOpen(tree, "lib")]).toEqual([true, null, false]);
  });

  it("keeps the opened directories on the tracked-only fallback", () => {
    const tree = makeTree(before);
    expand(tree, "src");
    // A file in one list and a directory in the other makes the store throw on the merged list.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    resetTreePaths(tree, ["src/index.ts", "src/index.ts/x"], ["README.md", "src/index.ts"], []);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
    expect([isOpen(tree, "src"), tree.getItem("README.md") !== null]).toEqual([true, true]);
  });
});
