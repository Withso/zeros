// Create's project and repository menus: rows by name, and a search field
// once a menu is long enough to need one.
import { useEffect, useState } from "react";

export const CREATE_PICKER_SEARCH_MIN = 5;

const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

export function sortByName<T>(rows: readonly T[], name: (row: T) => string): T[] {
  return [...rows].sort((a, b) => collator.compare(name(a), name(b)));
}

export function nameMatches(name: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || name.toLowerCase().includes(q);
}

/** The menu's search text; a closed menu forgets it. */
export function useCreatePickerQuery(open: boolean) {
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);
  return [query, setQuery] as const;
}
