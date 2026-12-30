/** A CSV or TSV file as rows of plain text. Only the rows' starts are read at once; a row is cut into cells when it is
 * needed, so that a large file neither blocks the window nor fills the memory. */
export interface CsvTable {
  /** The first one is the header. */
  readonly rows: number;
  /** The most that any row has. */
  readonly columns: number;
  row(index: number): readonly string[];
}

/** A place in what the table shows: `at` characters into the shown text of a cell. */
export interface CsvPoint {
  row: number;
  column: number;
  at: number;
}

const QUOTE = 34;
const LF = 10;
const CR = 13;
const SPACE = 32;
const TAB = 9;
const SEMICOLON = 59;
const COMMA = 44;
const BOM = 0xfeff;

/** Browsers draw nothing below some 33 million pixels, which is 1.1 million rows. */
const MOST_ROWS = 1_100_000;
const MOST_COLUMNS = 32_000;
const FIRST_ROWS = 20;
const FIRST_LENGTH = 65_536;
const SHOWN_LENGTH = 2_000;
const KEPT_ROWS = 256;

export const isCsvPath = (path: string) => /\.[ct]sv$/i.test(path);

/** An empty file has no table to show. */
export const csvHasRows = (text: string) => /\S/.test(text);

/** After the quote that closes the one at `at`, or -1. */
function afterClosingQuote(text: string, at: number): number {
  for (let quote = text.indexOf('"', at + 1); quote >= 0; quote = text.indexOf('"', quote + 2)) {
    if (text.charCodeAt(quote + 1) !== QUOTE) return quote + 1;
  }
  return -1;
}

const isLineEnd = (code: number) => code === LF || code === CR;

/** Where the cell that starts at `at` ends: at a separator, a line end or the end of the text. -1 when its quotes don't match. */
function cellEnd(text: string, at: number, separator: number): number {
  if (text.charCodeAt(at) !== QUOTE) {
    for (; at < text.length; at++) {
      const code = text.charCodeAt(at);
      if (code === separator || code === LF || code === CR) break;
    }
    return at;
  }
  at = afterClosingQuote(text, at);
  if (at < 0) return -1;
  while (text.charCodeAt(at) === SPACE) at++;
  const code = text.charCodeAt(at);
  return at === text.length || code === separator || isLineEnd(code) ? at : -1;
}

function cellText(text: string, start: number, end: number): string {
  if (text.charCodeAt(start) !== QUOTE) return text.slice(start, end);
  return text.slice(start + 1, text.lastIndexOf('"', end - 1)).replaceAll('""', '"');
}

/** Tells `row` where each row starts and ends until it returns false. Returns where quotes don't match, or -1. */
function walkRows(text: string, separator: number, row: (start: number, end: number, columns: number) => boolean): number {
  let at = text.charCodeAt(0) === BOM ? 1 : 0;
  while (at < text.length) {
    const start = at;
    let columns = 1;
    for (;;) {
      const end = cellEnd(text, at, separator);
      if (end < 0) return at;
      at = end;
      if (at === text.length || text.charCodeAt(at) !== separator) break;
      columns++;
      at++;
    }
    const end = at;
    at += text.charCodeAt(at) === CR && text.charCodeAt(at + 1) === LF ? 2 : 1;
    if (!row(start, end, columns)) break;
  }
  return -1;
}

/** Better than no separator, worse than any that fits. */
const BARELY = Number.MIN_VALUE;

/** How many of the first rows agree on their number of columns, from 0 to 1. The first line must have the separator: a
 * file with one column may well have commas in its text. */
function agreement(text: string, separator: number, length = FIRST_LENGTH): number {
  const first = text.slice(0, length);
  const cut = first.length < text.length;
  const counts: number[] = [];
  const broken = walkRows(first, separator, (start, end, columns) => {
    if (end > start) counts.push(columns);
    return counts.length < FIRST_ROWS;
  });
  const quoteCut = cut && broken >= 0 && afterClosingQuote(first, broken) < 0;
  if (quoteCut && !counts.length) return agreement(text, separator, text.length);
  // Nothing fits broken quotes. The separator of the first line says best which quotes they are.
  if (broken >= 0 && !quoteCut) return counts.length ? (counts[0] > 1 ? BARELY : 0) : first.includes(String.fromCharCode(separator)) ? BARELY : 0;
  if (cut && !quoteCut && counts.length > 1 && counts.length < FIRST_ROWS) counts.pop();
  if (!(counts[0] > 1)) return 0;
  const agreeing = new Map<number, number>();
  for (const count of counts) agreeing.set(count, (agreeing.get(count) ?? 0) + 1);
  const [columns, rows] = [...agreeing].reduce((most, next) => (next[1] > most[1] ? next : most));
  return columns > 1 ? rows / counts.length : 0;
}

/** 0 when the file has one column. Of those that fit equally a comma comes last: it is also a decimal comma. */
function separatorOf(text: string, path: string): number {
  if (/\.tsv$/i.test(path)) return TAB;
  let best = 0;
  let most = 0;
  for (const separator of [TAB, SEMICOLON, COMMA]) {
    const agrees = agreement(text, separator);
    if (agrees > most) [best, most] = [separator, agrees];
  }
  return best;
}

function lineAt(text: string, at: number): number {
  let line = 1;
  for (let i = 0; i < at; i++) {
    const code = text.charCodeAt(i);
    if (code === LF || (code === CR && text.charCodeAt(i + 1) !== LF)) line++;
  }
  return line;
}

/** The table, or one line that says why the file's text is shown instead. */
export function readCsv(text: string, path: string): { table: CsvTable; notice: null } | { table: null; notice: string } {
  const separator = separatorOf(text, path);
  let starts = new Uint32Array(1_024);
  let rows = 0;
  let columns = 0;
  const broken = walkRows(text, separator, (start, _end, count) => {
    if (rows === starts.length) {
      const longer = new Uint32Array(rows * 2);
      longer.set(starts);
      starts = longer;
    }
    starts[rows++] = start;
    if (count > columns) columns = count;
    return rows <= MOST_ROWS && columns <= MOST_COLUMNS;
  });
  if (rows > MOST_ROWS || columns > MOST_COLUMNS) return { table: null, notice: "Shown as text. This file has too many rows or columns." };
  if (broken >= 0) return { table: null, notice: `Shown as text. The quotes in line ${lineAt(text, broken)} don't match.` };

  const kept = new Map<number, readonly string[]>();
  const row = (index: number): readonly string[] => {
    const known = kept.get(index);
    if (known) return known;
    const cells: string[] = [];
    if (index >= 0 && index < rows) {
      for (let at = starts[index]; ; at++) {
        const end = cellEnd(text, at, separator);
        cells.push(cellText(text, at, end));
        at = end;
        if (at === text.length || text.charCodeAt(at) !== separator) break;
      }
    }
    if (kept.size === KEPT_ROWS) kept.delete(kept.keys().next().value!);
    kept.set(index, cells);
    return cells;
  };
  return { table: { rows, columns, row }, notice: null };
}

const NUMBER = /^[+\-−]?(?:\d{1,3}(?:[.,'’ \u00a0\u202f]\d{3})+|\d+)?(?:[.,]\d+)?(?:e[+-]?\d+)?\s?%?$/i;

/** Only decides on which side a column stands; the text stays as it is. */
export const isCsvNumber = (text: string) => text.length <= 40 && /\d/.test(text) && NUMBER.test(text);

/** A cell shows its first line. */
export function shownCell(value: string): string {
  const start = value.slice(0, SHOWN_LENGTH);
  const end = start.search(/[\r\n]/);
  return end < 0 ? start : start.slice(0, end);
}

const quoted = (value: string) => (/["\t\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);

/** What a selection from `from` to `to` copies, so that it pastes into a spreadsheet: a tab between two cells, a line for
 * each row, and the first row under its own columns. Part of one cell is copied as it is. */
export function copiedCells(table: CsvTable, from: CsvPoint, to: CsvPoint): string {
  let end = to;
  // A selection that ends where a cell starts doesn't reach into it.
  if (end.at === 0 && (end.row > from.row || end.column > from.column)) {
    end = end.column > 0
      ? { row: end.row, column: end.column - 1, at: Infinity }
      : { row: end.row - 1, column: table.columns - 1, at: Infinity };
  }
  const part = (row: number, column: number): string => {
    const value = table.row(row)[column] ?? "";
    const start = row === from.row && column === from.column ? from.at : 0;
    const stop = row === end.row && column === end.column ? end.at : Infinity;
    const shown = shownCell(value);
    return start === 0 && stop >= shown.length ? value : shown.slice(start, stop);
  };
  if (from.row === end.row && from.column === end.column) return from.at === end.at ? "" : part(from.row, from.column);
  const lines: string[] = [];
  for (let row = from.row; row <= end.row; row++) {
    const first = row === from.row ? from.column : 0;
    const last = Math.min(row === end.row ? end.column : Infinity, table.row(row).length - 1);
    const cells: string[] = [];
    for (let column = first; column <= last; column++) cells.push(quoted(part(row, column)));
    lines.push("\t".repeat(from.row === end.row ? 0 : first) + cells.join("\t"));
  }
  return lines.join("\n");
}
