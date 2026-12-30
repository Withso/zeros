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

interface Cell {
  start: number;
  end: number;
  quoted: boolean;
}

/** The first rows as one separator cuts them. */
interface Look {
  separator: number;
  text: string;
  /** Lines above them, without the separator. */
  titles: number;
  rows: Cell[][];
  /** How many columns most rows have, and the share of rows that do. */
  columns: number;
  agreement: number;
  /** How far it got before quotes that don't match, or null when all match. */
  broken: number | null;
}

function mostCommon(rows: Cell[][]): Pick<Look, "columns" | "agreement"> {
  const counts = new Map<number, number>();
  for (const { length } of rows) counts.set(length, (counts.get(length) ?? 0) + 1);
  const [columns, agree] = [...counts].reduce((most, next) => (next[1] > most[1] ? next : most), [1, 0]);
  return { columns, agreement: agree / rows.length };
}

function look(text: string, from: number, separator: number, length = FIRST_LENGTH): Look {
  const first = text.slice(from, from + length);
  const cut = from + first.length < text.length;
  const format = { separator };
  const rows: Cell[][] = [];
  const at = walkRows(first, 0, format, (start, end) => {
    if (end === start) return true;
    const cells: Cell[] = [];
    walkCells(first, start, format, (start, end) => cells.push({ start, end, quoted: first.charCodeAt(skipBlanks(first, start)) === QUOTE }));
    rows.push(cells);
    return rows.length < FIRST_ROWS;
  });
  const quoteCut = cut && at >= 0 && afterClosingQuote(first, skipBlanks(first, at)) < 0;
  if (quoteCut && !rows.length) return look(text, from, separator, text.length);
  if (cut && !quoteCut && rows.length > 1 && rows.length < FIRST_ROWS) rows.pop();
  let broken: number | null = null;
  if (at >= 0 && !quoteCut) {
    const isAfterIt = rows.length ? first.charCodeAt(at - 1) === separator : /^.*/.exec(first)![0].includes(String.fromCharCode(separator));
    broken = rows.filter((row) => row.length > 1).length + Number(isAfterIt);
  }
  return { separator, text: first, titles: 0, rows, ...mostCommon(rows), broken };
}

const LETTER = /\p{L}/u;
const isDigit = (code: number) => code >= 48 && code <= 57;
/** Between two numbers, as in "2,80" and "52.5,-13.4". */
const isInNumbers = (text: string, at: number) => isDigit(text.charCodeAt(at - 1)) && isDigit(text.charCodeAt(/[+\-−]/.test(text.charAt(at + 1)) ? at + 2 : at + 1));

/** Whether the separator at `at` may as well be a part of the text, as in "2,80 €", "Lee,Ann", "red;green" and "yes, please". */
function isText(text: string, at: number): boolean {
  if (text.charCodeAt(at + 1) === SPACE) return text.charCodeAt(skipBlanks(text, at + 1)) !== QUOTE;
  return isInNumbers(text, at) || (LETTER.test(text.charAt(at - 1)) && LETTER.test(text.charAt(at + 1)));
}

const isBeforeSpace = (text: string, at: number) => text.charCodeAt(at + 1) === SPACE && isText(text, at);
/** As in "&amp;". */
const endsEntity = (text: string, at: number) => text.charCodeAt(at) === SEMICOLON && /&#?\w+$/.test(text.slice(Math.max(0, at - 10), at));

/** Of all places where the separator splits the rows, the share for which `test` holds. */
function share({ text, rows }: Look, test: (text: string, at: number) => boolean): number {
  let all = 0, held = 0;
  for (const row of rows) {
    for (let cell = 0; cell < row.length - 1; cell++) {
      all++;
      if (test(text, row[cell].end)) held++;
    }
  }
  return all ? held / all : 0;
}

/** The share of cells in which nothing asks to be split any further. */
function wholeness({ text, rows }: Look): number {
  let cells = 0, whole = 0;
  for (const row of rows) {
    for (const { start, end, quoted } of row) {
      let at = quoted ? end : start;
      for (; at < end - 1; at++) {
        const code = text.charCodeAt(at);
        if ((code === TAB || code === SEMICOLON || code === COMMA) && !isText(text, at)) break;
      }
      cells++;
      if (at >= end - 1) whole++;
    }
  }
  return whole / cells;
}

const LONGEST_NUMBER = 40;
/** A number, date or time, with a unit or currency or without. */
const NUMERIC = /^(?:[A-Z]{3} )?[^\p{L}]*\d(?:T?[^\p{L}])*\p{L}{0,3}$/u;
const NAME = /^[#$€%_ ]*\p{L}[^\d:=@/\\]*$/u;

const cellValue = (text: string, { start, end }: Cell) => cellText(text, start, end).trim();

/** Which columns have numbers in all of these rows. */
function numeric({ text, columns }: Look, rows: Cell[][]): boolean[] {
  return Array.from({ length: columns }, (_, column) => {
    const values = rows.flatMap((row) => (row.length > column ? cellValue(text, row[column]) || [] : []));
    return values.length > 0 && values.every((value) => value.length <= LONGEST_NUMBER && NUMERIC.test(value));
  });
}

const quotes = ({ rows }: Look) => rows.reduce((sum, row) => sum + row.filter(({ quoted }) => quoted).length, 0);

/** Which of two that both split the first line is the separator: the one with quotes behind it, then the one more rows
 * agree on, then `one`, which is a tab or a semicolon: a comma is also a decimal comma. */
function better(one: Look, next: Look): Look {
  if (quotes(one) !== quotes(next)) return quotes(next) > quotes(one) ? next : one;
  if (one.separator === SEMICOLON && isInText(one, next)) return next;
  return next.agreement > one.agreement ? next : one;
}

/** Names above at least one column of numbers. */
const hasHeader = (table: Look) =>
  table.rows[0].every((cell) => NAME.test(cellValue(table.text, cell))) && numeric(table, table.rows.slice(1)).includes(true);

/** Whether semicolons that fit are only a part of the text in a table with commas. A log has a "text/html; charset=utf-8"
 * in each row, but its commas give more columns, some of them with numbers, and leave nothing to split. Commas that tear
 * numbers or names, as in "2,80 €;3,00 €", don't count. */
function isInText(semicolons: Look, commas: Look): boolean {
  const { rows } = commas;
  const times = Math.min(...rows.map((row, index) => row.length / (semicolons.rows[index]?.length ?? 1)));
  if (times <= 1 || wholeness(commas) < 1 || wholeness(semicolons) === 1) return false;
  const numbers = numeric(commas, rows.slice(1)).filter(Boolean).length;
  if (times >= 2 && numbers > 1) return true;
  const torn = share(commas, isText);
  return share(semicolons, isBeforeSpace) === 1 ? numbers > 0 && torn < 1 : hasHeader(commas) && torn < 0.5;
}

/** The rows below titles, when they look like each other. */
function belowTitle(all: Look): Look | null {
  const titles = all.rows.findIndex((row) => row.length > 1);
  if (titles < 1) return null;
  const rows = all.rows.slice(titles);
  const table = { ...all, titles, rows, ...mostCommon(rows) };
  return rows.length > 1 && table.columns > 1 && rows[0].length === table.columns && table.agreement >= 0.75 ? table : null;
}

/** Whether the rows below a line without the separator are a table. Text in one column looks like that too, so it takes a
 * sign: a tab, cells in quotes, a header above numbers, or columns of numbers below a title of several words. */
function isTable(table: Look): boolean {
  const { text, separator, rows, columns } = table;
  if (separator === TAB) return true;
  const isProse = share(table, isBeforeSpace) > 0;
  if (!isProse && quotes(table)) return true;
  if (separator === COMMA && share({ ...table, rows: rows.slice(1) }, isInNumbers) === 1) return false;
  const title = /^.*/.exec(text)![0];
  const hasTitle = / \S/.test(title.trimStart()) && !NUMERIC.test(title.slice(0, LONGEST_NUMBER));
  if (hasHeader(table) && (hasTitle || !rows[0].some(({ start, end }) => /[,;]/.test(text.slice(start, end))))) return true;
  if (isProse || !hasTitle || table.agreement < 1) return false;
  const numbers = numeric(table, rows);
  return numbers.every(Boolean) ? separator === SEMICOLON : columns > 2 && numbers.includes(true);
}

const AMOUNT = /^(?:[A-Z]{3} |[$€£¥])?([+\-−]?\d[\d.,'’ ]*?)(?: ?(?:[$€£¥%]|°?\p{L}{1,3}))?$/u;

/** A number with its unit or currency: "$1,234" or "2,80 €". */
function isAmount(text: string): boolean {
  const number = text.length <= LONGEST_NUMBER ? AMOUNT.exec(text)?.[1] : undefined;
  return number !== undefined && number !== text && isCsvNumber(number);
}

/** Whether the first line, which `first` splits, is a title with a comma in it, above rows that `table` splits better. */
function isBelowSentence(table: Look, first: Look): boolean {
  const between = first.rows.slice(1, table.titles);
  const below = { ...first, rows: first.rows.slice(table.titles) };
  if (between.some((row) => row.length > 1) || quotes(below) > quotes(table)) return false;
  if (table.separator === TAB) return wholeness(table) >= wholeness(below);
  if (wholeness(table) < 1) return false;
  if (!between.length && first.rows[1]?.length === 1) return true;
  return (wholeness(below) < 1 || share(below, isText) === 1) && numeric(table, table.rows.slice(1)).includes(true);
}

/** A separator that splits the first line comes before one that takes the first line for a title. 0 for one column, also
 * when in doubt: a file that isn't split is easy to understand, one that is split wrongly misleads. */
function separatorOf(text: string, from: number): number {
  const looks = [TAB, SEMICOLON, COMMA].map((separator) => look(text, from, separator));
  const sound = looks.filter((all) => all.broken === null && share(all, endsEntity) < 0.5);
  const below = sound.map(belowTitle).filter((table) => table !== null);
  const fits = sound.filter(({ rows, columns }) => columns > 1 && rows[0].length > 1);
  if (fits.length) {
    const first = fits.reduce(better);
    const { separator, rows, columns } = first;
    const lines = rows.map((row) => first.text.slice(row[0].start, row[row.length - 1].end));
    if (separator === COMMA && lines.every(isAmount)) return 0;
    const spaced = share(first, isBeforeSpace);
    // Another separator, which isn't known here, with commas in the text.
    if (spaced === 1 && lines.every((line) => line.includes("|"))) return 0;
    // The first line of a table looks like the others. When it doesn't, it may be a title with a comma in it.
    const isSentence = spaced < 1 && share({ ...first, rows: rows.slice(0, 1) }, isBeforeSpace) === 1;
    if (rows[0].length === columns && rows[1]?.length !== 1 && !isSentence) return separator;
    const table = below.find((table) => isBelowSentence(table, first));
    if (table) return table.separator;
    return spaced === 1 && rows.some((row) => row.length === 1) ? 0 : separator;
  }
  const tables = below.filter(isTable);
  if (tables.length) return tables.reduce((one, next) => (next.titles === one.titles ? better(one, next) : next.titles < one.titles ? next : one)).separator;
  // Nothing fits broken quotes. The separator that got furthest says best which quotes they are.
  const furthest = looks.reduce((most, next) => ((next.broken ?? 0) > (most.broken ?? 0) ? next : most));
  return furthest.broken ? furthest.separator : 0;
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
