import { createTwoFilesPatch } from "diff";
import { getSingularPatch, parseDiffFromFile } from "@pierre/diffs";
import { describe, expect, it } from "vitest";
import {
  DiffRows,
  moveSelectedRows,
  resolveDiffRange,
  selectedDiffLines,
  selectedDiffText,
  type DiffLayout,
  type DiffPoint,
} from "../diff-selection";

const text = (lines: readonly string[]) => lines.map((line) => `${line}\n`).join("");
const numbered = (count: number, name = "line") => Array.from({ length: count }, (_, index) => `${name} ${index + 1}`);
const patched = (before: readonly string[], after: readonly string[], context = 3) =>
  getSingularPatch(createTwoFilesPatch("a/file.ts", "b/file.ts", text(before), text(after), "", "", { context }));
const replaced = (lines: readonly string[], changes: Record<number, string>) =>
  lines.map((line, index) => changes[index + 1] ?? line);
const at = (line: number, character = 0, side: DiffPoint["side"] = "additions", id = "a.ts"): DiffPoint => ({ id, side, line, character });

/** The text a selection copies from these files, in list order. */
function copied(files: Record<string, DiffRows | null>, anchor: DiffPoint, focus: DiffPoint, layout: DiffLayout = "unified") {
  const ids = Object.keys(files);
  const range = resolveDiffRange(anchor, focus, { layout, order: (id) => ids.indexOf(id), rows: (id) => files[id] });
  if (!range) return null;
  return selectedDiffText(range, ids.slice(ids.indexOf(range.start.id), ids.indexOf(range.end.id) + 1).map((id) => ({ id, rows: files[id] })));
}

const before = numbered(9);
const after = replaced(before, { 4: "line 4 new", 5: "line 5 new" });

describe("the lines a diff draws", () => {
  it("copies removed lines with the others in one column, in drawn order", () => {
    const rows = DiffRows.ofDiff(patched(before, after), "unified");
    expect(copied({ "a.ts": rows }, at(3), at(6, 99))).toBe(
      "line 3\nline 4\nline 5\nline 4 new\nline 5 new\nline 6");
  });

  it("copies the side both ends are on in two columns, else the right side", () => {
    const rows = DiffRows.ofDiff(patched(before, after), "split");
    const files = { "a.ts": rows };
    expect(copied(files, at(3), at(5, 99), "split")).toBe("line 3\nline 4 new\nline 5 new");
    expect(copied(files, at(3, 0, "deletions"), at(5, 99, "deletions"), "split")).toBe("line 3\nline 4\nline 5");
    // The left end has no letter of the right side, so its whole line counts.
    expect(copied(files, at(3, 4, "deletions"), at(5, 6), "split")).toBe("line 3\nline 4 new\nline 5");
    expect(copied(files, at(5, 4, "deletions"), at(4, 5), "split")).toBe("4 new\nline 5 new");
  });

  it("cuts the first and the last line at the letter, whichever end came first", () => {
    const rows = DiffRows.ofDiff(patched(before, after), "unified");
    expect(copied({ "a.ts": rows }, at(2, 5), at(4, 6))).toBe("2\nline 3\nline 4\nline 5\nline 4");
    expect(copied({ "a.ts": rows }, at(4, 6), at(2, 5))).toBe("2\nline 3\nline 4\nline 5\nline 4");
    expect(copied({ "a.ts": rows }, at(2, 2), at(2, 4))).toBe("ne");
  });

  it("keeps folded lines out until they are unfolded", () => {
    const old = numbered(40);
    const diff = parseDiffFromFile({ name: "a.ts", contents: text(old) }, { name: "a.ts", contents: text(replaced(old, { 5: "five", 30: "thirty" })) });
    const folded = DiffRows.ofDiff(diff, "unified");
    const whole = (rows: DiffRows) => copied({ "a.ts": rows }, at(2), at(33, 99))!.split("\n");
    expect(whole(folded)).toEqual(["line 2", "line 3", "line 4", "line 5", "five", "line 6", "line 7", "line 8", "line 9",
      "line 26", "line 27", "line 28", "line 29", "line 30", "thirty", "line 31", "line 32", "line 33"]);
    const unfolded = DiffRows.ofDiff(diff, "unified", new Map([[1, { fromStart: 2, fromEnd: 1 }], [2, { fromStart: 1, fromEnd: 0 }]]));
    expect(whole(unfolded)).toEqual(["line 2", "line 3", "line 4", "line 5", "five", "line 6", "line 7", "line 8", "line 9",
      "line 10", "line 11", "line 25", "line 26", "line 27", "line 28", "line 29", "line 30", "thirty", "line 31", "line 32", "line 33"]);
    // Four unchanged lines follow the last change, and one more is unfolded.
    expect(unfolded.rowOf("additions", 35)).toBeDefined();
    expect(unfolded.rowOf("additions", 36)).toBeUndefined();
    expect(DiffRows.ofDiff(diff, "unified", true).count).toBe(42);
  });

  it("reads new, deleted and plain files", () => {
    const added = DiffRows.ofDiff(getSingularPatch(createTwoFilesPatch("/dev/null", "b/file.ts", "", text(numbered(3)))), "unified");
    expect(copied({ "a.ts": added }, at(1), at(3, 99))).toBe("line 1\nline 2\nline 3");
    const deleted = DiffRows.ofDiff(getSingularPatch(createTwoFilesPatch("a/file.ts", "/dev/null", text(numbered(3)), "")), "split");
    expect(copied({ "a.ts": deleted }, at(1, 0, "deletions"), at(3, 99, "deletions"), "split")).toBe("line 1\nline 2\nline 3");
    expect(copied({ "a.ts": DiffRows.ofFile("one\r\n\r\n\ttwo") }, at(1, 1), at(3, 2))).toBe("ne\n\n\tt");
  });
});

describe("a selection across files", () => {
  const files = {
    "a.ts": DiffRows.ofFile(text(numbered(3, "a"))),
    "folded.ts": null,
    "b.ts": DiffRows.ofFile(text(numbered(2, "b"))),
    "c.ts": DiffRows.ofFile(text(numbered(3, "c"))),
  };

  it("puts the file names between the files and leaves folded ones out", () => {
    expect(copied(files, at(2, 2), at(2, 1, "additions", "c.ts"))).toBe("2\na 3\n\nb.ts\nb 1\nb 2\n\nc.ts\nc 1\nc");
    expect(copied(files, at(2, 1, "additions", "c.ts"), at(2, 2))).toBe("2\na 3\n\nb.ts\nb 1\nb 2\n\nc.ts\nc 1\nc");
  });

  it("names no file it takes nothing from", () => {
    expect(copied(files, at(3, 99), at(1, 3, "additions", "b.ts"))).toBe("b 1");
    expect(copied(files, at(3), at(1, 0, "additions", "b.ts"))).toBe("a 3");
  });

  it("ends when a file holding one of its ends is folded", () => {
    expect(copied({ ...files, "a.ts": null }, at(2), at(1, 1, "additions", "c.ts"))).toBeNull();
  });
});

describe("the lines Add to chat names", () => {
  const lines = (anchor: DiffPoint, focus: DiffPoint, layout: DiffLayout = "unified") => {
    const rows = DiffRows.ofDiff(patched(numbered(9), [...numbered(9).slice(0, 3), "four", ...numbered(9).slice(6)]), layout);
    const range = resolveDiffRange(anchor, focus, { layout, order: () => 0, rows: () => rows });
    return range && selectedDiffLines(range, rows);
  };
  it("counts the new file, and the old one only for removed lines alone", () => {
    expect(lines(at(2), at(6, 3))).toEqual({ start: 2, end: 6, removed: false });
    expect(lines(at(4, 0, "deletions"), at(6, 3, "deletions"))).toEqual({ start: 4, end: 6, removed: true });
  });
  it("counts the old file for the left side, unless the same lines are in the new one", () => {
    // Old lines 7 and 8 are 5 and 6 in the new file.
    expect(lines(at(7, 0, "deletions"), at(8, 3, "deletions"), "split")).toEqual({ start: 5, end: 6, removed: false });
    expect(lines(at(3, 0, "deletions"), at(7, 3, "deletions"), "split")).toEqual({ start: 3, end: 7, removed: true });
    expect(lines(at(6, 0, "deletions"), at(8, 3, "deletions"), "split")).toEqual({ start: 6, end: 8, removed: true });
    // Two lines were added between them.
    const rows = DiffRows.ofDiff(patched(numbered(6), [...numbered(3), "new", "new 2", ...numbered(6).slice(3)]), "split");
    const range = resolveDiffRange(at(3, 0, "deletions"), at(4, 3, "deletions"), { layout: "split", order: () => 0, rows: () => rows })!;
    expect(selectedDiffLines(range, rows)).toEqual({ start: 3, end: 4, removed: true });
  });
  it("leaves out a line the selection only touches", () => {
    expect(lines(at(1, 99), at(3, 0))).toEqual({ start: 2, end: 2, removed: false });
    expect(lines(at(1, 99), at(2, 0))).toBeNull();
    // An empty line has no text to stop after, but it is copied.
    const rows = DiffRows.ofFile("one\n\nthree\n");
    const range = resolveDiffRange(at(2), at(3, 2), { layout: "unified", order: () => 0, rows: () => rows })!;
    expect(selectedDiffLines(range, rows)).toEqual({ start: 2, end: 3, removed: false });
  });
});

describe("a file that changes under a selection", () => {
  const old = numbered(30);
  const move = (next: readonly string[], from: number, to: number) =>
    moveSelectedRows(DiffRows.ofFile(text(old)), DiffRows.ofFile(text(next)), "all", from, to);

  it("follows its lines when others are added above or below", () => {
    expect(move([...old, "more"], 4, 9)).toEqual({ from: 4, to: 9 });
    expect(move(["top", "top 2", ...old], 4, 9)).toEqual({ from: 6, to: 11 });
    expect(move(["top", ...old, "end"], 4, 9)).toEqual({ from: 5, to: 10 });
  });
  it("ends when one of its lines changed or went", () => {
    expect(move(replaced(old, { 7: "changed" }), 4, 9)).toBeNull();
    expect(move(old.filter((_, index) => index !== 6), 4, 9)).toBeNull();
    expect(move([...old.slice(0, 6), "inserted", ...old.slice(6)], 4, 9)).toBeNull();
    expect(move([], 4, 9)).toBeNull();
  });
  it("takes the nearest of several equal places", () => {
    const braces = ["{", "a", "}", "{", "b", "}", "{", "c", "}"];
    expect(moveSelectedRows(DiffRows.ofFile(text(braces)), DiffRows.ofFile(text(["{", "x", "a", "}", "{", "b", "}", "{", "y", "c", "}"])), "all", 5, 5)).toEqual({ from: 6, to: 6 });
  });
});
