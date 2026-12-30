import { useMemo, useState } from "react";
import { readCsv, type CsvTable } from "./csv-table";

/** The table of a CSV or TSV file in Preview, or its text with a notice that says why. Such a text stays until the
 * table is asked for again: the person may be repairing it right there, and must not lose the editor.
 * @param text Null while the file isn't in Preview. */
export function useCsvFile(cwd: string | undefined, path: string, text: string | null): {
  table: CsvTable | null;
  notice: string | null;
  asText: boolean;
  askAgain(): void;
} {
  const file = JSON.stringify([cwd, path]);
  const read = useMemo(() => (text === null ? null : readCsv(text, path)), [text, path]);
  const [refused, setRefused] = useState<string | null>(null);
  if (read?.notice && refused !== file) setRefused(file);
  const asText = read !== null && (read.notice !== null || refused === file);
  return { table: asText ? null : read?.table ?? null, notice: read?.notice ?? null, asText, askAgain: () => setRefused(null) };
}
