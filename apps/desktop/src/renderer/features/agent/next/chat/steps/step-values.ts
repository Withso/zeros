// Names and values, as somebody reads them. The raw data is only in Copy.

export type StepValue = readonly [name: string, value: string];

const MOST = 40, LONGEST = 2_000;
/** Never on a page that others can look at. */
const KEPT_BACK = /token|secret|password|passphrase|credential|authorization|cookie|api.?key/i;
/** An agent's own fields, and the app's. Nobody asked for them. */
const PLUMBING = /^(?:_|\$schema$|waitForPreviousTools$|toolSummary$|toolAction$)/;

const plain = (value: unknown): boolean => typeof value === "string" || typeof value === "number" || typeof value === "boolean";
const short = (text: string) => (text.length > LONGEST ? `${text.slice(0, LONGEST - 1)}…` : text);
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
/** "dueDate" and "due_date" read "due date". */
const named = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();

/** One value in one line. What is inside of it is said without brackets. */
function said(value: unknown, depth = 0): string {
  if (plain(value)) return String(value).trim();
  if (depth > 3) return "…";
  if (Array.isArray(value)) return value.slice(0, MOST).map((entry) => said(entry, depth + 1)).filter(Boolean).join(", ");
  if (!isObject(value)) return "";
  const entries = Object.entries(value).filter(([key, held]) => !PLUMBING.test(key) && held !== null && held !== undefined);
  const name = entries.find(([key, held]) => /^(?:name|title|label)$/i.test(key) && typeof held === "string");
  if (depth > 0 && name) return String(name[1]);
  return entries.slice(0, 6).map(([key, held]) => KEPT_BACK.test(key) ? "" : said(held, depth + 1)).filter(Boolean).join(" · ");
}

/** The names and values of an object. A list has a number in front of each. */
export function valuesOf(data: unknown): StepValue[] {
  if (Array.isArray(data)) return data.slice(0, MOST).flatMap((entry, index): StepValue[] => {
    const value = said(entry);
    return value ? [[String(index + 1), short(value)]] : [];
  });
  if (!isObject(data)) return [];
  const entries = Object.entries(data).filter(([key]) => !PLUMBING.test(key));
  // "issues": [...] alone is the list itself.
  if (entries.length === 1 && Array.isArray(entries[0]![1]) && entries[0]![1].some(isObject)) return valuesOf(entries[0]![1]);
  return entries.slice(0, MOST).flatMap(([key, value]): StepValue[] => {
    const text = KEPT_BACK.test(key) ? "Kept back" : said(value, 1);
    return text && !/^data:[^,]+;base64,/i.test(text) ? [[named(key), short(text)]] : [];
  });
}

/** Data that came as words, or null for real words. */
export function dataIn(text: string): unknown {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed) || trimmed.length > 200_000) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}
