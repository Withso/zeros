// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findCountLabel, type FindResult } from "../../../shared/ui/find-bar";
import { parseFindQuery } from "../../../shared/lib/find-query";
import { TerminalSearch, searchBuffer } from "../terminal-search";

// xterm measures glyphs on a canvas, which jsdom reports as an error.
vi.hoisted(() => { HTMLCanvasElement.prototype.getContext = () => null; });

const cleanup: Array<() => void> = [];

function terminal({ cols = 40, rows = 10, scrollback = 6_000 } = {}) {
  const term = new Terminal({ cols, rows, scrollback });
  cleanup.push(() => term.dispose());
  return term;
}
const write = (term: Terminal, data: string) => new Promise<void>((resolve) => term.write(data, () => setTimeout(resolve)));
const lines = (count: number, line: (index: number) => string) => Array.from({ length: count }, (_, i) => line(i)).join("\r\n");

const matchesOf = (term: Terminal, query: string) => {
  const pattern = parseFindQuery(query)?.pattern;
  return pattern ? searchBuffer(term.buffer.active, pattern) : [];
};

function search(term: Terminal, covers: (screenRow: number, endCell: number) => boolean = () => false) {
  const moveAside = vi.fn();
  let result: FindResult = { position: 0, total: 0 };
  const results = vi.fn((next: FindResult) => { result = next; });
  const find = new TerminalSearch(term, results, { covers, moveAside });
  cleanup.push(() => find.dispose());
  return { find, results, moveAside, at: () => `${result.position}/${result.total}`, result: () => result };
}
const top = (term: Terminal) => term.buffer.active.viewportY;
/** Longer than the wait between two searches under steady output. */
const refreshed = () => new Promise((resolve) => setTimeout(resolve, 260));

afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
  vi.unstubAllGlobals();
});

describe("the matches in a terminal's buffer", () => {
  it("finds a word near the top of 5,000 lines", async () => {
    const term = terminal();
    await write(term, lines(5_000, (i) => (i === 3 ? "the needle" : `line ${i}`)));
    expect(matchesOf(term, "needle")).toEqual([{ line: 3, at: 4, row: 3, column: 4, length: 6 }]);
    const { find, at } = search(term);
    find.find("needle");
    expect(at()).toBe("1/1");
    expect(top(term)).toBe(0);
  });

  it("ignores case, and a query is never a pattern", async () => {
    const term = terminal();
    await write(term, "Error ERROR error\r\n[a-z] \\d+ (x|y) $1 a.c abc / {2}\r\n");
    const count = (query: string) => matchesOf(term, query).length;
    expect(count("eRRor")).toBe(3);
    for (const query of ["[", "[a-z]", "\\d", "\\d+", "(x|y)", "$1", "a.c", "/ {2}"]) expect([query, count(query)]).toEqual([query, 1]);
    expect(count(".*")).toBe(0);
    expect(count("   ")).toBe(0);
  });

  it("finds a match across a soft wrap, and not across two lines", async () => {
    const term = terminal({ cols: 20 });
    await write(term, `${"x".repeat(17)}needle and needle\r\nnee\r\ndle\r\n`);
    expect(matchesOf(term, "needle")).toEqual([
      { line: 0, at: 17, row: 0, column: 17, length: 6 },
      { line: 0, at: 28, row: 1, column: 8, length: 6 },
    ]);
  });

  it("finds wide characters where one did not fit at the end of a row", async () => {
    const term = terminal({ cols: 20 });
    await write(term, `${"x".repeat(17)}日本語 日本語\r\n`);
    expect(term.buffer.active.getLine(1)?.isWrapped).toBe(true);
    expect(matchesOf(term, "日本語").map(({ row, column }) => [row, column])).toEqual([[0, 17], [1, 3]]);
  });
});

it("finds an accent written either way, and places a match as xterm draws its row", async () => {
  const term = terminal({ cols: 20 });
  // A colour change puts what follows in a cell of its own, which has no width.
  await write(term, "caf\u00e9 cafe\u0301\r\n\u200bneedle\r\ne\x1b[31m\u0301\x1b[0m needle\r\n");
  expect(matchesOf(term, "caf\u00e9").map(({ at, length }) => [at, length])).toEqual([[0, 4], [5, 5]]);
  expect(matchesOf(term, "cafe\u0301")).toHaveLength(2);
  expect(matchesOf(term, "needle").map(({ row, column }) => [row, column])).toEqual([[1, 0], [2, 2]]);
});

describe("the current match", () => {
  it("starts at the lowest match on screen without moving the view", async () => {
    const term = terminal();
    await write(term, lines(100, (i) => (i % 4 ? `line ${i}` : `line ${i} needle`)));
    const { find, at } = search(term);
    const before = top(term);
    find.find("needle");
    expect([at(), top(term)]).toEqual(["25/25", before]);
    term.scrollToLine(41);
    find.find("");
    expect(at()).toBe("0/0");
    find.find("needle");
    // Rows 41–50 show lines 44 and 48.
    expect([at(), top(term)]).toEqual(["13/25", 41]);
  });

  it("goes to the closest match above, else below", async () => {
    const term = terminal();
    await write(term, lines(100, (i) => (i === 20 || i === 30 ? "above" : i === 90 ? "below" : `line ${i}`)));
    term.scrollToLine(50);
    const { find, at } = search(term);
    find.find("above");
    expect([at(), top(term)]).toEqual(["2/2", 25]);
    find.find("below");
    expect([at(), top(term)]).toEqual(["1/1", 85]);
  });

  it("stays while typing on and moves nowhere without a match", async () => {
    const term = terminal();
    await write(term, lines(100, (i) => (i % 10 ? `line ${i}` : `needles ${i}`)));
    term.scrollToLine(35);
    const { find, at } = search(term);
    const seen: string[] = [];
    for (const query of ["n", "ne", "nee", "need", "needl", "needle", "needles"]) {
      find.find(query);
      seen.push(`${query} ${at()} ${top(term)}`);
    }
    // "n" and "ne" are in "line" too, so they start on the lowest row. The rest share one match.
    expect(seen.slice(2)).toEqual(["nee", "need", "needl", "needle", "needles"].map((query) => `${query} 5/10 35`));
    find.find("needless");
    expect([at(), top(term)]).toEqual(["0/0", 35]);
  });

  it("steps through every match and around both ends, past the count's limit too", async () => {
    const term = terminal();
    await write(term, lines(1_500, (i) => `needle ${i}`));
    const { find, at, result } = search(term);
    find.find("needle");
    expect(at()).toBe("1500/1500");
    expect(findCountLabel("needle", result())).toBe("1,000+");
    find.step(1);
    expect([at(), top(term)]).toEqual(["1/1500", 0]);
    expect(findCountLabel("needle", result())).toBe("1 of 1,000+");
    find.step(-1);
    find.step(-1);
    expect(at()).toBe("1499/1500");
  });

  it("scrolls a match out from under the find bar", async () => {
    const term = terminal({ cols: 60 });
    await write(term, lines(100, (i) => (i === 50 ? `${" ".repeat(50)}needle` : i === 60 ? "needle" : `line ${i}`)));
    const { find, at } = search(term, (screenRow, endColumn) => screenRow < 3 && endColumn > 30);
    term.scrollToLine(60);
    find.find("needle");
    expect([at(), top(term)]).toEqual(["2/2", 60]);
    term.scrollToLine(49);
    find.find("needle");
    find.step(-1);
    expect([at(), top(term)]).toEqual(["1/2", 45]);
  });

  it("measures wide characters by the cells they take", async () => {
    const term = terminal({ cols: 60 });
    await write(term, lines(100, (i) => (i === 50 ? `${"\u65e5".repeat(14)}needle` : `line ${i}`)));
    const { find } = search(term, (screenRow, endCell) => screenRow < 3 && endCell > 30);
    term.scrollToLine(49);
    find.find("needle");
    expect(top(term)).toBe(45);
  });

  it("asks the bar to move only when nothing can scroll the match out from under it", async () => {
    const term = terminal();
    await write(term, "one\r\ntwo needle\r\nthree\r\nfour\r\nfive needle");
    const { find, at, moveAside } = search(term, (screenRow) => screenRow < 3);
    find.find("needle");
    expect([at(), moveAside.mock.lastCall]).toEqual(["2/2", [false]]);
    find.step(-1);
    expect([at(), moveAside.mock.lastCall]).toEqual(["1/2", [true]]);
    find.step(1);
    expect(moveAside.mock.lastCall).toEqual([false]);
    find.step(-1);
    await write(term, "\x1b[H\x1b[2Jcleared");
    await refreshed();
    expect([at(), moveAside.mock.lastCall]).toEqual(["0/0", [false]]);
  });

  it("goes above the lowest row when the bar covers the middle too", async () => {
    const term = terminal({ rows: 5 });
    await write(term, lines(100, (i) => (i === 50 ? "needle" : `line ${i}`)));
    const { find, moveAside } = search(term, (screenRow) => screenRow < 3);
    find.find("needle");
    expect([top(term), moveAside.mock.lastCall]).toEqual([46, [false]]);
  });
});

describe("output while the find bar is open", () => {
  it("keeps the view and the current match, and counts what is new", async () => {
    const term = terminal();
    await write(term, `${lines(50, (i) => (i % 10 ? `line ${i}` : `line ${i} needle`))}\r\nneedle here\r\n`);
    const { find, at } = search(term);
    find.find("needle");
    expect(at()).toBe("6/6");
    const before = top(term);
    await write(term, `${lines(40, () => "more needle")}\r\n`);
    expect(top(term)).toBe(before);
    await refreshed();
    expect([at(), top(term)]).toEqual(["6/46", before]);
  });

  it("follows the output while the person types in the terminal", async () => {
    const term = terminal();
    const host = document.body.appendChild(document.createElement("div"));
    cleanup.push(() => host.remove());
    vi.stubGlobal("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
    term.open(host);
    await write(term, "needle\r\n$ ");
    const { find, moveAside } = search(term, (screenRow) => screenRow < 3);
    find.find("needle");
    expect(moveAside.mock.lastCall).toEqual([true]);
    term.focus();
    await write(term, "l");
    expect(moveAside.mock.lastCall).toEqual([false]);
    await write(term, `\r\n${lines(20, (i) => `result ${i}`)}`);
    expect(top(term)).toBe(term.buffer.active.baseY);
  });

  it("follows the output again once the person has left the match", async () => {
    const term = terminal();
    await write(term, lines(60, (i) => (i === 5 ? "needle" : `line ${i}`)));
    const { find } = search(term);
    find.find("needle");
    term.scrollToBottom();
    await write(term, `\r\n${lines(20, (i) => `tail ${i}`)}`);
    expect(top(term)).toBe(term.buffer.active.baseY);
  });

  it("keeps its match while a full buffer drops lines above it, then takes one on screen", async () => {
    const term = terminal({ scrollback: 90 });
    await write(term, lines(100, (i) => (i % 25 ? `line ${i}` : `line ${i} needle`)));
    const { find, at } = search(term);
    find.find("needle");
    find.step(-1);
    expect(at()).toBe("3/4");
    const row = () => term.buffer.active.getLine(top(term) + 5)?.translateToString(true);
    expect(row()).toBe("line 50 needle");
    await write(term, `\r\n${lines(30, (i) => `late ${i}`)}`);
    expect(row()).toBe("line 50 needle");
    await refreshed();
    expect([at(), row()]).toEqual(["1/2", "line 50 needle"]);
    await write(term, `\r\n${lines(300, (i) => `late needle ${i}`)}`);
    await refreshed();
    expect([at(), top(term)]).toEqual(["10/100", 0]);
  });

  it("keeps its place when a program erases its screen and draws it again", async () => {
    const term = terminal();
    const screen = "needle one\r\ntwo\r\nneedle three\r\nneedle four";
    await write(term, screen);
    const { find, at } = search(term);
    find.find("needle");
    find.step(-1);
    await write(term, `\x1b[H\x1b[2J${screen}`);
    await refreshed();
    expect(at()).toBe("2/3");
  });

  it("does not search for each write", async () => {
    const term = terminal();
    await write(term, "needle");
    const { find, results } = search(term);
    find.find("needle");
    for (let i = 0; i < 40; i++) await write(term, `\r\nneedle ${i}`);
    await refreshed();
    expect(results.mock.calls.length).toBeLessThan(6);
    expect(results.mock.lastCall).toEqual([{ position: 1, total: 41 }]);
  });
});

it("keeps the current match in place when the width changes", async () => {
  const term = terminal({ cols: 40 });
  await write(term, `${lines(30, (i) => `${"x".repeat(35)} needle ${i} needle`)}\r\n`);
  const { find, at } = search(term);
  find.find("needle");
  find.step(-1);
  for (const cols of [25, 90, 40]) {
    term.resize(cols, 10);
    expect(at()).toBe("59/60");
  }
});

it("searches the screen that is showing, and starts over when it changes", async () => {
  const term = terminal();
  await write(term, lines(50, (i) => `needle ${i}`));
  const { find, at } = search(term);
  find.find("needle");
  await write(term, "\x1b[?1049h\x1b[Hneedle in a full screen");
  await refreshed();
  expect(at()).toBe("1/1");
  find.step(1);
  await write(term, "\x1b[?1049l");
  await refreshed();
  expect(at()).toBe("50/50");
  term.reset();
  await refreshed();
  expect(at()).toBe("0/0");
});

describe("the marks on the drawn rows", () => {
  let registry: Map<string, Set<StaticRange>>;
  beforeEach(() => {
    registry = new Map();
    vi.stubGlobal("CSS", { highlights: registry });
    vi.stubGlobal("Highlight", Set);
  });

  /** Rows as xterm draws them: one element each, its text split over spans. */
  function draw(term: Terminal) {
    const rows = term.element!.querySelector(".xterm-rows")!;
    rows.replaceChildren(...Array.from({ length: term.rows }, (_, i) => {
      const row = document.createElement("div");
      const text = term.buffer.active.getLine(top(term) + i)?.translateToString(true) ?? "";
      row.append(...[text.slice(0, 5), text.slice(5)].filter(Boolean).map((part) => {
        const span = document.createElement("span");
        span.textContent = part;
        return span;
      }));
      return row;
    }));
    return Promise.resolve();
  }
  function drawn(term: Terminal) {
    const element = document.createElement("div");
    element.innerHTML = '<div class="xterm-rows"></div>';
    Object.defineProperty(term, "element", { value: element });
    return draw(term);
  }
  const marks = (name: string) => [...(registry.get(name) ?? [])].map((mark) => {
    const range = document.createRange();
    range.setStart(mark.startContainer, mark.startOffset);
    range.setEnd(mark.endContainer, mark.endOffset);
    const row = mark.startContainer.parentElement!.parentElement!;
    return `${[...(row.parentElement?.children ?? [])].indexOf(row)}:${range.toString()}`;
  });

  it("marks every match on screen, the current one apart, and both parts of a wrapped one", async () => {
    const term = terminal({ cols: 20, rows: 4 });
    await write(term, `needle needle\r\n${"x".repeat(17)}needle`);
    await drawn(term);
    const { find } = search(term);
    find.find("NEEDLE");
    expect(marks("zeros-find-match")).toEqual(["0:needle", "0:needle"]);
    expect(marks("zeros-find-current")).toEqual(["1:nee", "2:dle"]);
    find.step(1);
    expect(marks("zeros-find-current")).toEqual(["0:needle"]);
  });

  it("follows each redraw, and leaves nothing behind when it closes", async () => {
    const term = terminal({ cols: 20, rows: 4 });
    await write(term, "needle\r\nplain");
    await drawn(term);
    const { find } = search(term);
    const beside = search(term);
    find.find("needle");
    beside.find.find("plain");
    await write(term, "\x1b[H\x1b[2Jplain\r\na needle");
    await draw(term);
    expect(marks("zeros-find-match")).toEqual(["1:needle", "0:plain"]);
    find.dispose();
    await draw(term);
    expect(marks("zeros-find-match")).toEqual(["0:plain"]);
    beside.find.dispose();
    await draw(term);
    expect(registry.size).toBe(0);
  });
});
