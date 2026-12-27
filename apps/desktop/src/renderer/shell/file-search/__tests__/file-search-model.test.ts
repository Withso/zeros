import { describe, expect, it } from "vitest";
import { FILE_SEARCH_LIMIT, type FileSearchHit } from "@zeros/protocol/file-search";

import { addPage, countLabel, joinParts, noMatchesLabel, NO_OPTIONS, searchRows, selectedIndex, shownLine, stepFile, stepRow, type FileSearchPart, type FoundFile } from "../file-search-model";

const hit = (line: number, ranges: [number, number][] = [[0, 3]], more: Partial<FileSearchHit> = {}): FileSearchHit =>
  ({ line, column: 1, text: "foo bar", ranges, ...more });
const file = (path: string, ...lines: number[]): FoundFile => ({ path, hits: lines.map((line) => hit(line)) });
const FILES = [file("a.ts", 1, 4), file("b.ts", 2), file("c.ts", 3, 5)];

describe("addPage", () => {
  it("goes on with the file the last page ended in, and never changes what is there", () => {
    const before = [file("a.ts", 1), file("b.ts", 2)];
    const page = { files: [{ path: "b.ts", hits: [hit(9)] }, { path: "c.ts", hits: [hit(1)] }] };
    expect(addPage(before, page)).toEqual([file("a.ts", 1), file("b.ts", 2, 9), file("c.ts", 1)]);
    expect(before[1]).toEqual(file("b.ts", 2));
    expect(addPage(before, { files: [] })).toBe(before);
    expect(addPage([], page)).toEqual(page.files);
  });
});

describe("joinParts", () => {
  const query = { text: "foo", ...NO_OPTIONS };
  const part = (folder: string, files: FoundFile[], more: Partial<FileSearchPart> = {}): FileSearchPart =>
    ({ folder, files, over: true, limited: false, ...more });
  const shown = (parts: FileSearchPart[]) => {
    const { files, limited, repositories } = joinParts(query, parts);
    return { paths: files.map(({ path }) => path), limited, repositories: repositories!.map(({ folder, failed }) => `${folder}${failed ? "!" : ""}`) };
  };

  it("adds a repository once those before it are through, so that nothing moves down", () => {
    const api = part("api", [file("api/a.ts", 1)]);
    expect(shown([part("web", [file("web/a.ts", 1)], { over: false }), api])).toEqual({ paths: ["web/a.ts"], limited: false, repositories: ["web"] });
    expect(shown([part("web", [file("web/a.ts", 1)]), api])).toEqual({ paths: ["web/a.ts", "api/a.ts"], limited: false, repositories: ["web", "api"] });
    expect(shown([part("web", [], { error: new Error("socket closed") }), api])).toEqual({ paths: ["api/a.ts"], limited: false, repositories: ["web!", "api"] });
  });

  it("stops at the limit for all of them together, in the middle of a line if need be", () => {
    const many = hit(1, Array.from({ length: FILE_SEARCH_LIMIT - 3 }, (_, at): [number, number] => [at, at + 1]));
    const web = part("web", [{ path: "web/a.ts", hits: [many] }]);
    const api = part("api", [{ path: "api/a.ts", hits: [hit(1), hit(2, [[0, 1], [1, 2], [2, 3]]), hit(3)] }, file("api/b.ts", 1)]);
    const { files, limited, repositories } = joinParts(query, [web, api, part("docs", [file("docs/a.ts", 1)])]);
    expect([files.length, files[1]!.hits.map(({ line, ranges }) => [line, ranges.length]), limited, repositories!.length]).toEqual([2, [[1, 1], [2, 2]], true, 2]);
    expect(api.files[0]!.hits[1]!.ranges).toHaveLength(3);
    // Exactly full isn't over it.
    expect(joinParts(query, [web, part("api", [file("api/a.ts", 1, 2, 3)])]).limited).toBe(false);
  });

  it("leaves a workspace of one repository as it is", () => {
    expect(joinParts(query, [{ ...part("", FILES, { limited: true }), folder: null }])).toEqual({ query, files: FILES, limited: true });
  });
});

describe("the words above the list", () => {
  it("counts matches, also those a long line leaves out", () => {
    expect(countLabel([file("a.ts", 1)])).toBe("1 match in 1 file");
    expect(countLabel([{ path: "a.ts", hits: [hit(1, [[0, 1], [2, 3]]), hit(2, [[0, 1]], { matches: 1_200 })] }, file("b.ts", 1)])).toBe("1,203 matches in 2 files");
  });

  it("names the options that may be why there is nothing", () => {
    expect(noMatchesLabel({ text: "cokie", ...NO_OPTIONS })).toBe("No matches for “cokie”");
    expect(noMatchesLabel({ text: "cokie", ...NO_OPTIONS, matchCase: true })).toBe("No matches for “cokie” with Match case on");
    expect(noMatchesLabel({ text: "x", matchCase: true, wholeWord: true, regex: true })).toBe("No matches for “x” with Match case, Whole word and Regular expression on");
  });
});

describe("moving through the list", () => {
  const rows = searchRows({ files: FILES }, new Set(["b.ts"]));
  const id = (index: number) => rows[index]!.id;

  it("lists files with their lines, and a folded one alone", () => {
    expect(rows.map((row) => row.id)).toEqual(["a.ts", "a.ts:1", "a.ts:4", "b.ts", "c.ts", "c.ts:3", "c.ts:5"]);
  });

  it("puts the files of each repository below its name, and leaves out one without any", () => {
    const several = searchRows({
      files: [file("web/a.ts", 1), file("web-ui/a.ts", 2)],
      repositories: [{ folder: "web", failed: false }, { folder: "api", failed: false }, { folder: "web-ui", failed: false }, { folder: "docs", failed: true }],
    }, new Set(["web/a.ts"]));
    expect(several.map((row) => row.id)).toEqual(["web/", "web/a.ts", "web-ui/", "web-ui/a.ts", "web-ui/a.ts:2", "docs/"]);
    expect(several.flatMap((row) => (row.kind === "file" ? [[row.repository, row.position]] : []))).toEqual([["web", 1], ["web-ui", 1]]);
    expect([selectedIndex(several, null), selectedIndex(several, "web-ui/")]).toEqual([1, 1]);
    expect([stepRow(several, 1, 1), stepRow(several, 4, 1), stepFile(several, 1, 1), stepFile(several, 4, -1)]).toEqual([4, 4, 4, 1]);
  });

  it("starts at the first line, and stays with the row that was selected", () => {
    expect(id(selectedIndex(rows, null))).toBe("a.ts:1");
    expect(id(selectedIndex(rows, "c.ts:3"))).toBe("c.ts:3");
    expect(id(selectedIndex(rows, "b.ts"))).toBe("b.ts");
    // Gone since, or the name of a file whose lines show.
    expect(id(selectedIndex(rows, "gone.ts:1"))).toBe("a.ts:1");
    expect(id(selectedIndex(rows, "c.ts"))).toBe("a.ts:1");
    expect(selectedIndex([], null)).toBe(-1);
  });

  it("goes line by line, over the names of open files, and stops at the ends", () => {
    const walk = [1];
    for (let step = 0; step < 6; step += 1) walk.push(stepRow(rows, walk.at(-1)!, 1));
    expect(walk.map(id)).toEqual(["a.ts:1", "a.ts:4", "b.ts", "c.ts:3", "c.ts:5", "c.ts:5", "c.ts:5"]);
    expect(id(stepRow(rows, 5, -1))).toBe("b.ts");
    expect(id(stepRow(rows, 1, -1))).toBe("a.ts:1");
  });

  it("goes file by file, first to the top of its own", () => {
    expect(id(stepFile(rows, 1, 1))).toBe("b.ts");
    expect(id(stepFile(rows, 3, 1))).toBe("c.ts:3");
    expect(id(stepFile(rows, 6, 1))).toBe("c.ts:5");
    expect(id(stepFile(rows, 6, -1))).toBe("c.ts:3");
    expect(id(stepFile(rows, 5, -1))).toBe("b.ts");
    expect(id(stepFile(rows, 1, -1))).toBe("a.ts:1");
  });
});

describe("shownLine", () => {
  const marked = (shown: ReturnType<typeof shownLine>) => shown.ranges.map(([start, end]) => shown.text.slice(start, end));

  it("leaves out the indent", () => {
    const shown = shownLine(hit(1, [[4, 10]], { text: "\t\t  cookie = 1;" }));
    expect(shown.text).toBe("cookie = 1;");
    expect(marked(shown)).toEqual(["cookie"]);
  });

  it("keeps spaces that match", () => {
    expect(shownLine(hit(1, [[0, 2]], { text: "    x" })).text).toBe("    x");
  });

  it("starts shortly before a match far to the right", () => {
    const text = `  ${"word ".repeat(40)}cookie and more`;
    const at = text.indexOf("cookie"), shown = shownLine(hit(1, [[at, at + 6]], { text }));
    expect(shown.text).toMatch(/^…d (word ){4}cookie and more$/);
    expect(marked(shown)).toEqual(["cookie"]);
  });

  it("says that the start is missing when the search left it out", () => {
    const shown = shownLine(hit(1, [[3, 9]], { text: "ab cookie", cut: true }));
    expect([shown.text, marked(shown)]).toEqual(["…ab cookie", ["cookie"]]);
  });

  it("draws a short part of a very long line, and never half a sign", () => {
    const text = `${"😀".repeat(60)}cookie${"x".repeat(270)}cookie`;
    const shown = shownLine(hit(1, [[120, 126], [396, 402]], { text }));
    expect(shown.text.length).toBeLessThan(245);
    expect(shown.text.startsWith("…😀")).toBe(true);
    expect(marked(shown)).toEqual(["cookie"]);
  });
});
