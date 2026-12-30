import { describe, expect, it } from "vitest";
import { readCsv } from "../csv-table";
import { fitColumns, measureColumns } from "../csv-columns";

const table = (text: string) => readCsv(text, "a.csv").table!;
const measure = (text: string) => text.length * 7;
const none = new Map<number, number>();
const sum = (widths: number[]) => widths.reduce((total, width) => total + width, 0);

describe("the columns of a table", () => {
  it("are as wide as the longest of the header and the first rows", () => {
    const columns = measureColumns(table("id,description\n1,ab\n1234567,abc\n"), measure);
    expect(columns.map((column) => column.width)).toEqual([7 * 7 + 17, 11 * 7 + 17]);
  });

  it("measure different texts, since the longest by letters may be narrow", () => {
    const wide = (text: string) => (text.startsWith("W") ? text.length * 12 : measure(text));
    const rows = ["iiiiiiii", "iiiiiiii", "iiiiiiii", "iiiiiiii", "WWWWWWW"];
    expect(measureColumns(table(["a", ...rows].join("\n")), wide)[0].width).toBe(7 * 12 + 17);
  });

  it("don't look at rows far below", () => {
    const rows = Array.from({ length: 300 }, (_, row) => (row === 250 ? "x".repeat(40) : "x"));
    expect(measureColumns(table(["name,n", ...rows.map((name) => `${name},1`)].join("\n")), measure)[0].width).toBe(4 * 7 + 17);
  });

  it("are never too narrow to grab", () => {
    expect(measureColumns(table("a,b\n,\n"), measure).map((column) => column.width)).toEqual([40, 40]);
  });

  it("stand on the right when all their values are numbers", () => {
    const columns = measureColumns(table('name,n,price,zip,none,mixed\nAnn,1,"2,80",,,1\nBo,,1.5,10115,,x\n'), measure);
    expect(columns.map((column) => column.number)).toEqual([false, true, true, true, false, false]);
  });

  it("measures few texts, and only the start of a long one", () => {
    let measured = 0;
    let longest = 0;
    const header = Array.from({ length: 500 }, (_, column) => `c${column}`).join(",");
    const rows = Array.from({ length: 200 }, (_, row) => Array.from({ length: 500 }, (_, column) => row * column).join(","));
    measureColumns(table([header, ...rows, `${"x".repeat(100_000)},1`].join("\n")), (text) => { measured++; return measure(text); });
    expect(measured).toBeLessThanOrEqual(500 * 4);
    measureColumns(table(`a,b\n${"x".repeat(100_000)},1\n`), (text) => { longest = Math.max(longest, text.length); return measure(text); });
    expect(longest).toBeLessThanOrEqual(200);
  });
});

describe("fitting them into the view", () => {
  it("leaves them alone while there is room", () => {
    expect(fitColumns([60, 80, 100], 400, none)).toEqual([60, 80, 100]);
  });

  it("takes the room from the longest ones until all fit", () => {
    const widths = fitColumns([90, 90, 300, 250, 70, 50], 540, none);
    expect(widths.slice(0, 2)).toEqual([90, 90]);
    expect(widths.slice(4)).toEqual([70, 50]);
    expect(widths[2]).toBe(120);
    expect(sum(widths)).toBeLessThanOrEqual(540);
  });

  it("scrolls sideways instead of squeezing them below what can be read", () => {
    const widths = fitColumns([600, 180, 180, 180, 180, 180], 400, none);
    expect(widths).toEqual([240, 180, 180, 180, 180, 180]);
  });

  it("keeps the widths a person set, and fits the others around them", () => {
    expect(fitColumns([300, 300, 60], 500, new Map([[0, 200]]))).toEqual([200, 240, 60]);
    expect(fitColumns([300, 60], 500, new Map([[0, 900]]))).toEqual([900, 60]);
    expect(fitColumns([60], 500, new Map([[7, 900]]))).toEqual([60]);
  });

  it("copes with a view that has no size yet", () => {
    expect(fitColumns([60, 300], 0, none)).toEqual([60, 240]);
    expect(fitColumns([], 500, none)).toEqual([]);
  });
});
