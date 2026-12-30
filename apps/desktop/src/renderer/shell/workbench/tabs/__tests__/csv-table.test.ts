import { describe, expect, it } from "vitest";
import { copiedCells, csvHasRows, isCsvNumber, readCsv, shownCell, type CsvPoint, type CsvTable } from "../csv-table";

const read = (text: string, path = "a.csv") => {
  const { table, notice } = readCsv(text, path);
  return table ? Array.from({ length: table.rows }, (_, row) => [...table.row(row)]) : notice;
};
const table = (text: string) => readCsv(text, "a.csv").table!;

describe("reading a CSV file", () => {
  it.each([
    ["quoted commas, line breaks and doubled quotes", 'name,note\n"Lee, Ann","two\nlines"\nBo,"5"" pipe"\n', [["name", "note"], ["Lee, Ann", "two\nlines"], ["Bo", '5" pipe']]],
    ["empty cells, quoted or not", 'a,b,c\n,"",\n', [["a", "b", "c"], ["", "", ""]]],
    ["rows of different length", "a,b,c\n1\n1,2,3,4\n", [["a", "b", "c"], ["1"], ["1", "2", "3", "4"]]],
    ["a mark at the start of the file", '\uFEFF"id",name\n1,Ann\n', [["id", "name"], ["1", "Ann"]]],
    ["Windows line ends", 'a,b\r\n1,"x\r\ny"\r\n3,4\r\n', [["a", "b"], ["1", "x\r\ny"], ["3", "4"]]],
    ["old Mac line ends", "a,b\r1,2\r", [["a", "b"], ["1", "2"]]],
    ["a last line without an end", "a,b\n1,2", [["a", "b"], ["1", "2"]]],
    ["a last cell that is empty", "a,b\n1,", [["a", "b"], ["1", ""]]],
    ["a quoted last cell without a line end", 'a,b\n1,"2"', [["a", "b"], ["1", "2"]]],
    ["an empty line between rows", "a,b\n\n1,2\n", [["a", "b"], [""], ["1", "2"]]],
    ["one column", "name\nAnn\nBo\n", [["name"], ["Ann"], ["Bo"]]],
    ["quotes inside a cell without quotes", 'size,n\n5" pipe,2\n', [["size", "n"], ['5" pipe', "2"]]],
    ["blanks after a closing quote", 'a,b\n"1" ,2\n', [["a", "b"], ["1", "2"]]],
    ["only a header", "a,b", [["a", "b"]]],
    ["a file without a header", "1,2\n3,4\n", [["1", "2"], ["3", "4"]]],
    ["links, HTML and formulas as they are", 'a,b\n=1+1,<b>x</b>\nhttps://example.test,"=HYPERLINK(""x"")"\n', [["a", "b"], ["=1+1", "<b>x</b>"], ["https://example.test", '=HYPERLINK("x")']]],
  ])("keeps %s", (_what, text, rows) => {
    expect(read(text)).toEqual(rows);
  });

  it("knows the most columns any row has", () => {
    expect(table("a,b\n1,2,3\n4\n").columns).toBe(3);
  });

  it.each([
    ["never closes", 'a,b\n1,2\n"three,4\n5,6\n', 3],
    ["never closes in the first line", '"a,b\n1,2\n', 1],
    ["has text after it", 'a,b\n1,2\n1,"two"2\n', 3],
    ["closes at the next quote, lines below", 'a,b\n1,"two\n3,4\n5,"six"\n', 2],
    ["never closes after a cell with Windows line ends", 'a,b\r\n"1\r\n2",3\r\n"x,4\r\n', 4],
  ])("names the line of a quote that %s", (_what, text, line) => {
    expect(read(text)).toBe(`Shown as text. The quotes in line ${line} don't match.`);
  });

  it("says when a file has more rows or columns than can be drawn", () => {
    const tooMany = "Shown as text. This file has too many rows or columns.";
    expect(read("\n".repeat(1_200_000))).toBe(tooMany);
    expect(read(",".repeat(40_000))).toBe(tooMany);
    expect(readCsv(",".repeat(30_000), "a.csv").table!.columns).toBe(30_001);
  });

  it.each([["", false], ["\uFEFF", false], [" \r\n\n", false], ["a", true], [",", true]])("%j has rows: %s", (text, rows) => {
    expect(csvHasRows(text)).toBe(rows);
  });
});

describe("the separator", () => {
  it.each([
    ["semicolons", "a;b\n1;2\n", [["a", "b"], ["1", "2"]]],
    ["tabs", "a\tb\n1\t2\n", [["a", "b"], ["1", "2"]]],
    ["semicolons with decimal commas", "Artikel;Preis;Menge\nBrot;2,80;3\nMilch;1,15;12\n", [["Artikel", "Preis", "Menge"], ["Brot", "2,80", "3"], ["Milch", "1,15", "12"]]],
    ["semicolons when both would fit", "1,5;2,5\n3,5;4,5\n", [["1,5", "2,5"], ["3,5", "4,5"]]],
    ["commas with semicolons in the text", "id,note\n1,first; second\n2,plain\n3,a; b; c\n", [["id", "note"], ["1", "first; second"], ["2", "plain"], ["3", "a; b; c"]]],
    ["commas with one semicolon in every row", "id,note\n1,a; b\n2,c; d\n", [["id", "note"], ["1", "a; b"], ["2", "c; d"]]],
    ["commas with addresses in quotes", 'name,address\nAnn,"1 Main St, Springfield, IL"\nBo,"2 Oak Ave; rear, Troy"\n', [["name", "address"], ["Ann", "1 Main St, Springfield, IL"], ["Bo", "2 Oak Ave; rear, Troy"]]],
    ["semicolons with quoted semicolons and commas", 'a;b\n"x; y, z";2\n"p, q";3\n', [["a", "b"], ["x; y, z", "2"], ["p, q", "3"]]],
    ["commas when one of the first rows is longer", "a,b,c\n1,2,3\n1,2,3,4\n5,6,7\n", [["a", "b", "c"], ["1", "2", "3"], ["1", "2", "3", "4"], ["5", "6", "7"]]],
  ])("is right for %s", (_what, text, rows) => {
    expect(read(text)).toEqual(rows);
  });

  it.each([
    ["with commas in the text", "comment\nHello, world\nNice\nI like it, but, hmm\n"],
    ["with one comma in every row", "name\nLee, Ann\nRay, Bo\n"],
    ["with semicolons in the text", "comment\nfirst; second\nnone\n"],
  ])("isn't there in a file with one column %s", (_what, text) => {
    expect(read(text)).toEqual(text.trimEnd().split("\n").map((line) => [line]));
  });

  it("is always a tab in a TSV file", () => {
    expect(read("a, b\tc\n1, 2\t3\n", "a.tsv")).toEqual([["a, b", "c"], ["1, 2", "3"]]);
    expect(read("a,b\n1,2\n", "A.TSV")).toEqual([["a,b"], ["1,2"]]);
  });

  it("doesn't look further than the first rows", () => {
    const rows = Array.from({ length: 30 }, (_, row) => `${row},a`);
    expect(table([...rows, "x;y;z;1;2;3"].join("\n")).columns).toBe(2);
  });

  it("reads broken quotes with the separator the first line has", () => {
    expect(read('a,b\n1,"two\n')).toBe("Shown as text. The quotes in line 2 don't match.");
    expect(read('a,"b\n')).toBe("Shown as text. The quotes in line 1 don't match.");
  });
});

describe("numbers", () => {
  it.each(["0", "-12", "+3.5", "1,234,567.89", "1.234,5", "2,80", "1 234", "12%", "4.5e-3", ".5", "1’000"])("%s is one", (text) => {
    expect(isCsvNumber(text)).toBe(true);
  });
  it.each(["", "-", "2026-09-01", "12:30", "1.2.3.4", "a1", "10 GB", "NaN", "1".repeat(500_000) + "x"])("%.20s isn't", (text) => {
    expect(isCsvNumber(text)).toBe(false);
  });
});

describe("what a cell shows", () => {
  it("is its first line, cut when it is very long", () => {
    expect(shownCell("one\ntwo")).toBe("one");
    expect(shownCell("one\r\ntwo")).toBe("one");
    expect(shownCell("\ntwo")).toBe("");
    expect(shownCell("x".repeat(1_000_000))).toHaveLength(2_000);
  });
});

describe("copying cells", () => {
  const people = table('name,note,n\nAnn,"a, b",1\nBo,"two\nlines",2\nCy,"5"" x",3\nDi\n');
  const all = (row: number, column: number, at: number): CsvPoint => ({ row, column, at });
  const copy = (from: CsvPoint, to: CsvPoint, source: CsvTable = people) => copiedCells(source, from, to);

  it("puts tabs between the cells and quotes what would break them", () => {
    expect(copy(all(0, 0, 0), all(4, 2, Infinity))).toBe('name\tnote\tn\nAnn\ta, b\t1\nBo\t"two\nlines"\t2\nCy\t"5"" x"\t3\nDi');
  });

  it("starts the first row under its own columns", () => {
    expect(copy(all(1, 1, 0), all(2, 0, Infinity))).toBe("\ta, b\t1\nBo");
    expect(copy(all(1, 1, 0), all(1, 2, Infinity))).toBe("a, b\t1");
  });

  it("copies part of a cell as it is", () => {
    expect(copy(all(1, 1, 1), all(1, 1, 4))).toBe(", b");
    expect(copy(all(1, 0, 1), all(1, 1, 1))).toBe("nn\ta");
    expect(copy(all(3, 1, 0), all(3, 1, 3))).toBe('5" ');
  });

  it("copies all of a cell whose shown text is selected", () => {
    expect(copy(all(2, 1, 0), all(2, 1, 3))).toBe("two\nlines");
    const long = "x".repeat(5_000);
    expect(copy(all(1, 0, 0), all(1, 0, 2_000), table(`a\n${long}\n`))).toBe(long);
  });

  it("leaves out a cell the selection only touches", () => {
    expect(copy(all(1, 0, 0), all(1, 1, 0))).toBe("Ann");
    expect(copy(all(1, 1, 0), all(2, 0, 0))).toBe("a, b\t1");
    expect(copy(all(1, 1, 0), all(1, 1, 0))).toBe("");
  });

  it("copies a whole large table", () => {
    const large = table(Array.from({ length: 50_000 }, (_, row) => `${row},value ${row}`).join("\n"));
    const text = copy(all(0, 0, 0), all(large.rows - 1, 1, Infinity), large);
    expect(text.split("\n")).toHaveLength(50_000);
    expect(text.endsWith("49999\tvalue 49999")).toBe(true);
  });
});

describe("a large file", () => {
  it.each([
    ["one endless line", "x".repeat(2_000_000), 1, 1],
    ["a cell of 1 MB in quotes", `a,b\n1,"${"y\n".repeat(500_000)}"\n2,z\n`, 3, 2],
    ["a header cell of 100 KB in quotes", `"${"a; ".repeat(33_000)}",b\n1,2\n`, 2, 2],
    ["500 columns", Array.from({ length: 500 }, () => Array.from({ length: 500 }, (_, n) => n).join(",")).join("\n"), 500, 500],
    ["50,000 rows", Array.from({ length: 50_000 }, (_, n) => `${n},Ann,2026-09-01,120`).join("\n"), 50_000, 4],
  ])("with %s is read whole", (_what, text, rows, columns) => {
    expect(table(text)).toMatchObject({ rows, columns });
    expect(table(text).row(rows - 1)).toHaveLength(columns);
  });
});
