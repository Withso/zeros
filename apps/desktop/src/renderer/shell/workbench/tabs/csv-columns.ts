import { isCsvNumber, shownCell, type CsvTable } from "./csv-table";

export interface CsvColumn {
  /** What its header and first rows need. */
  width: number;
  /** All its values in the first rows are numbers. */
  number: boolean;
}

export const NARROWEST = 40;
/** The space beside a cell's text, and its line on the right. */
const AROUND = 17;
const MEASURED_ROWS = 200;
const MEASURED_LENGTH = 200;
/** The longest by letters is not always the widest. */
const MEASURED_TEXTS = 3;
/** A long column gives way to the others down to this, */
const SQUEEZED = 100;
/** and takes this much when the table is wider than the view anyway. */
const UNSQUEEZED = 240;

type Measure = (text: string, header: boolean) => number;

const widthOf = (texts: readonly string[], header: string, measure: Measure) =>
  Math.max(NARROWEST, Math.ceil(Math.max(measure(header.slice(0, MEASURED_LENGTH), true), ...texts.map((text) => measure(text, false)))) + AROUND);

/** What one column needs, with `rows` measured on top of the first ones. */
export function measureColumn(table: CsvTable, column: number, rows: readonly number[], measure: Measure): number {
  const texts: string[] = [];
  const add = (row: number) => { if (row > 0 && row < table.rows) longest(texts, table.row(row)[column] ?? ""); };
  for (let row = 1; row <= MEASURED_ROWS; row++) add(row);
  rows.forEach(add);
  return widthOf(texts, shownCell(table.row(0)[column] ?? ""), measure);
}

function longest(texts: string[], value: string): void {
  if (!value) return;
  const text = shownCell(value).slice(0, MEASURED_LENGTH);
  if ((texts.length === MEASURED_TEXTS && text.length <= texts[MEASURED_TEXTS - 1].length) || texts.includes(text)) return;
  texts.push(text);
  texts.sort((a, b) => b.length - a.length);
  if (texts.length > MEASURED_TEXTS) texts.pop();
}

export function measureColumns(table: CsvTable, measure: Measure): CsvColumn[] {
  const columns = Array.from({ length: table.columns }, () => ({ texts: [] as string[], number: true }));
  for (let row = 1; row < Math.min(table.rows, MEASURED_ROWS + 1); row++) {
    table.row(row).forEach((value, index) => {
      if (!value) return;
      const column = columns[index];
      longest(column.texts, value);
      column.number &&= isCsvNumber(value);
    });
  }
  const header = table.row(0);
  return columns.map(({ texts, number }, index) => ({
    width: widthOf(texts, shownCell(header[index] ?? ""), measure),
    number: number && texts.length > 0,
  }));
}

/** The columns' widths in a view: as wide as they need, else the longest ones give way until all fit, else as wide as
 * they can be read. `set` are the widths a person chose. */
export function fitColumns(needed: readonly number[], view: number, set: ReadonlyMap<number, number>): number[] {
  const free = needed.filter((_, index) => !set.has(index)).sort((a, b) => a - b);
  let room = view;
  for (const [index, width] of set) if (index < needed.length) room -= width;
  let most = Infinity;
  for (let index = 0; index < free.length; index++) {
    const share = room / (free.length - index);
    if (free[index] > share) {
      most = share >= SQUEEZED ? Math.floor(share) : UNSQUEEZED;
      break;
    }
    room -= free[index];
  }
  return needed.map((width, index) => set.get(index) ?? Math.min(width, most));
}
