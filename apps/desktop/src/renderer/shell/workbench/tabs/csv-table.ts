/** A CSV or TSV file as rows of plain text. Only the rows' starts are read at once; a row is cut into cells when it is
 * needed, so that a large file neither blocks the window nor fills the memory. */
export interface CsvTable {
  /** The first one is the header. */
  readonly rows: number;
  /** The header's row in the file: a line that names the separator counts, but isn't a row of the table. */
  readonly header: 1 | 2;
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

function skipBlanks(text: string, at: number): number {
  while (text.charCodeAt(at) === SPACE) at++;
  return at;
}

function onOneLine(text: string, from: number, to: number): boolean {
  while (from < to && !isLineEnd(text.charCodeAt(from))) from++;
  return from === to;
}

interface Format {
  /** 0 when the file has one column. */
  separator: number;
  /** No cell has a line break: a quote that doesn't close on its line is text. */
  oneLine?: boolean;
}

/** Where the cell that starts at `at` ends: at a separator, a line end or the end of the text. -1 when its quotes don't match. */
function cellEnd(text: string, at: number, { separator, oneLine = false }: Format): number {
  const quote = skipBlanks(text, at);
  if (text.charCodeAt(quote) === QUOTE) {
    const closed = afterClosingQuote(text, quote);
    const end = closed < 0 ? -1 : skipBlanks(text, closed);
    const code = text.charCodeAt(end);
    const closes = end >= 0 && (end === text.length || code === separator || isLineEnd(code));
    if (closes && !oneLine) return end;
    const here = end >= 0 && onOneLine(text, quote, closed);
    if (closes && here) return end;
    // Quotes around a part of the text are text, unless they start a cell among others: there they were meant to hold it.
    if (!oneLine && !(here && (quote > at || !separator))) return -1;
  }
  for (; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code === separator || code === LF || code === CR) break;
  }
  return at;
}

function cellText(text: string, start: number, end: number): string {
  const quote = skipBlanks(text, start);
  if (quote >= end || text.charCodeAt(quote) !== QUOTE) return text.slice(start, end);
  const closed = afterClosingQuote(text, quote);
  if (closed < 0 || skipBlanks(text, closed) !== end) return text.slice(start, end);
  return text.slice(quote + 1, closed - 1).replaceAll('""', '"');
}

/** Tells `cell` where each cell of the row at `at` starts and ends. */
function walkCells(text: string, at: number, format: Format, cell: (start: number, end: number) => void): void {
  for (; ; at++) {
    const end = cellEnd(text, at, format);
    cell(at, end);
    at = end;
    if (at === text.length || text.charCodeAt(at) !== format.separator) return;
  }
}

/** Tells `row` where each row starts and ends until it returns false. Returns where quotes don't match, or -1. */
function walkRows(text: string, at: number, format: Format, row: (start: number, end: number, columns: number) => boolean): number {
  while (at < text.length) {
    const start = at;
    let columns = 1;
    for (;;) {
      const end = cellEnd(text, at, format);
      if (end < 0) return at;
      at = end;
      if (at === text.length || text.charCodeAt(at) !== format.separator) break;
      columns++;
      at++;
    }
    const end = at;
    at += text.charCodeAt(at) === CR && text.charCodeAt(at + 1) === LF ? 2 : 1;
    if (!row(start, end, columns)) break;
  }
  return -1;
}

/** In text a comma or semicolon has a space behind it. Between cells it has none, or a quote after that. */
const SEPARATES = /[,;\t](?!\s)|[,;\t]\s*"/;

/** Whether nothing in it asks to be split any further. */
const isWhole = (text: string) => isCsvNumber(text) || !SEPARATES.test(text);

/** Better than no separator, worse than any that fits. */
const BARELY = Number.MIN_VALUE;

/** How well the separator fits the first rows, 0 when it doesn't. What counts is how many rows agree on their number of
 * columns, how many that are, and how many of the cells are whole. Titles above the header may lack the separator. */
function fit(text: string, from: number, separator: number, length = FIRST_LENGTH): number {
  const first = text.slice(from, from + length);
  const cut = from + first.length < text.length;
  const format = { separator };
  const rows: { start: number; end: number; columns: number }[] = [];
  const broken = walkRows(first, 0, format, (start, end, columns) => {
    if (end > start) rows.push({ start, end, columns });
    return rows.length < FIRST_ROWS;
  });
  const quoteCut = cut && broken >= 0 && afterClosingQuote(first, skipBlanks(first, broken)) < 0;
  if (quoteCut && !rows.length) return fit(text, from, separator, text.length);
  // Nothing fits broken quotes. The separator that got furthest says best which quotes they are.
  if (broken >= 0 && !quoteCut) return BARELY * (rows.filter((row) => row.columns > 1).length + Number(first.charCodeAt(broken - 1) === separator));
  if (cut && !quoteCut && rows.length > 1 && rows.length < FIRST_ROWS) rows.pop();

  const titles = rows.findIndex((row) => row.columns > 1);
  if (titles < 0) return 0;
  const below = rows.slice(titles);
  const agreeing = new Map<number, number>();
  for (const { columns } of below) agreeing.set(columns, (agreeing.get(columns) ?? 0) + 1);
  const [columns, agree] = [...agreeing].reduce((most, next) => (next[1] > most[1] ? next : most));
  if (columns === 1) return 0;
  // One column of text or decimal commas looks like that too: there each line is whole.
  const split = below.filter((row) => row.columns === columns && !isWhole(first.slice(row.start, row.end))).length;
  if (titles && split < below.length * 0.75) return 0;

  let cells = 0, whole = 0;
  for (const row of rows) {
    walkCells(first, row.start, format, (start, end) => {
      cells++;
      const cell = first.slice(start, end);
      if (first.charCodeAt(skipBlanks(first, start)) === QUOTE || isWhole(cell)) whole++;
    });
  }
  const agreement = agree / (below.length + titles / 2), wholeness = whole / cells;
  const surely = wholeness === 1 || (agreement === 1 && wholeness >= 0.5);
  return Number(surely) + agreement * (1 - 1 / columns) * wholeness;
}

/** Of separators that fit equally a comma comes last: it is also a decimal comma. */
function separatorOf(text: string, from: number): number {
  let best = 0;
  let most = 0;
  for (const separator of [TAB, SEMICOLON, COMMA]) {
    const fits = fit(text, from, separator);
    if (fits > most) [best, most] = [separator, fits];
  }
  return best;
}

/** Some programs write TSV without quotes for cells, so that a quote is text. Then each line has as many tabs. */
function linesAgree(text: string): boolean {
  let tabs = 0, most = 0, start = 0;
  for (let at = 0; at <= text.length; at++) {
    if (text.charCodeAt(at) === TAB) tabs++;
    if (at < text.length && !isLineEnd(text.charCodeAt(at))) continue;
    if (at > start) {
      if (!tabs || (most && tabs !== most)) return false;
      most = tabs;
    }
    tabs = 0;
    start = at + 1;
  }
  return most > 0;
}

/** The first line may name the separator. A file with nothing else shows it. */
const NAMED = /^\uFEFF?"?sep=([^\w\s"]|\t)"?(?:\r\n|\r|\n)(?=\s*\S)/i;

function formatOf(text: string, path: string): Format & { from: number; header: 1 | 2 } {
  const named = NAMED.exec(text);
  if (named) return { separator: named[1].charCodeAt(0), from: named[0].length, header: 2 };
  const from = text.charCodeAt(0) === BOM ? 1 : 0;
  if (/\.tsv$/i.test(path)) return { separator: TAB, oneLine: text.includes('"') && linesAgree(text), from, header: 1 };
  return { separator: separatorOf(text, from), from, header: 1 };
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
  const { from, header, ...format } = formatOf(text, path);
  let starts = new Uint32Array(1_024);
  let rows = 0;
  let columns = 0;
  const broken = walkRows(text, from, format, (start, _end, count) => {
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
      walkCells(text, starts[index], format, (start, end) => cells.push(cellText(text, start, end)));
    }
    if (kept.size === KEPT_ROWS) kept.delete(kept.keys().next().value!);
    kept.set(index, cells);
    return cells;
  };
  return { table: { rows, columns, header, row }, notice: null };
}

const NUMBER = /^\s*[+\-−]?(?:\d{1,3}(?:[.,'’ \u00a0\u202f]\d{3})+|\d+)?(?:[.,]\d+)?(?:e[+-]?\d+)?\s?%?$/i;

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
