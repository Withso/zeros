// ============================================
// MODULE: Design system edits
// PURPOSE: Applies one edit from the Design system view to tokens.json:
//          a token's value for a theme, its usage note, a new token, or a
//          delete. The file is people's and agents' text, so an edit changes
//          only the entry it names and keeps the file's key order and indent.
// USED IN: useDesignSystemEdits
// ============================================

export type DesignSystemTokenEdit =
  /** `theme` null sets the token's single value. */
  | { kind: "value"; section: string; token: string; theme: string | null; value: string }
  | { kind: "usage"; section: string; token: string; usage: string | null }
  | { kind: "add"; section: string; name: string; group?: string | null }
  | { kind: "delete"; section: string; token: string }
  /** Undo of a delete: the entry as the file held it, back at its place. */
  | { kind: "restore"; section: string; entry: Record<string, unknown>; index: number };

export type DesignSystemEditResult = { ok: true; source: string } | { ok: false; message: string };

/** The entry a delete removes, as the file holds it, so Undo can put it back. */
export function designSystemTokenEntry(source: string, section: string, token: string): { entry: Record<string, unknown>; index: number } | null {
  try {
    const root: unknown = JSON.parse(source);
    const raw = isRecord(root) ? root[section] : null;
    const list = Array.isArray(raw) ? raw : isRecord(raw) ? raw.tokens : null;
    if (!Array.isArray(list)) return null;
    const index = list.findIndex((entry) => nameOf(entry) === token);
    return index >= 0 ? { entry: list[index] as Record<string, unknown>, index } : null;
  } catch {
    return null;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The indent the file already uses, so a one-token edit is a one-line
 * diff; a file on one line stays on one line. */
function indentOf(source: string): string | number {
  const match = /\r?\n([ \t]+)"/.exec(source);
  if (match) return match[1];
  return source.trim().includes("\n") ? 2 : 0;
}

/** A token's name as the view shows it: the parser trims names and reads
 * numbers as text. */
const nameOf = (entry: unknown) =>
  isRecord(entry) && (typeof entry.name === "string" || typeof entry.name === "number") ? String(entry.name).trim() : null;

/** The section's themes as the view reads them: declared, or else the theme
 * keys its tokens use, in first-seen order. */
function themeIds(section: Record<string, unknown>, tokens: readonly unknown[]): string[] {
  const declared = Array.isArray(section.themes)
    ? section.themes
      .map((theme) => (isRecord(theme) ? theme.id : theme))
      .filter((id): id is string => typeof id === "string" && id.trim() !== "")
    : [];
  if (declared.length) return declared;
  const seen: string[] = [];
  for (const entry of tokens) {
    if (!isRecord(entry) || !isRecord(entry.value)) continue;
    for (const key of Object.keys(entry.value)) if (key !== "default" && !seen.includes(key)) seen.push(key);
  }
  return seen;
}

/** A new token's name: lower case, digits and dashes, no spaces. */
export function designSystemTokenNameProblem(name: string): string | null {
  if (!name.trim()) return "Give the token a name.";
  if (!/^[A-Za-z0-9][\w.-]*$/.test(name.trim())) return "Use letters, digits, dashes and dots.";
  return null;
}

export function applyDesignSystemTokenEdit(source: string, edit: DesignSystemTokenEdit): DesignSystemEditResult {
  let root: unknown;
  try {
    root = JSON.parse(source);
  } catch {
    return { ok: false, message: "tokens.json changed and isn't valid JSON now." };
  }
  if (!isRecord(root)) return { ok: false, message: "tokens.json isn't a design system file." };
  const raw = root[edit.section];
  // A section may be written as a bare list of tokens.
  const section = Array.isArray(raw) ? { tokens: raw } : raw;
  if (!isRecord(section) || !Array.isArray(section.tokens)) {
    return { ok: false, message: `tokens.json has no "${edit.section}" section.` };
  }
  const tokens = section.tokens as unknown[];
  if (edit.kind === "restore") {
    const taken = tokens.some((other) => nameOf(other) === nameOf(edit.entry));
    if (taken) return { ok: false, message: `${String(edit.entry.name)} is already back.` };
    tokens.splice(Math.min(Math.max(0, edit.index), tokens.length), 0, edit.entry);
    return { ok: true, source: write(root, source) };
  }
  const name = edit.kind === "add" ? edit.name.trim() : edit.token;
  const index = tokens.findIndex((entry) => nameOf(entry) === name);

  if (edit.kind === "add") {
    const problem = designSystemTokenNameProblem(name);
    if (problem) return { ok: false, message: problem };
    if (index >= 0) return { ok: false, message: `${name} is already in this section.` };
    // A new token copies the last one's value so the row shows something
    // real; the person edits it next.
    const last = [...tokens].reverse().find((other) => isRecord(other) && other.value !== undefined && other.value !== "") as Record<string, unknown> | undefined;
    if (!last) return { ok: false, message: "This section has no value to start from. Ask the agent to add it." };
    const entry: Record<string, unknown> = { name, value: last.value };
    if (edit.group) entry.group = edit.group;
    let after = -1;
    if (edit.group) tokens.forEach((other, at) => { if (isRecord(other) && other.group === edit.group) after = at; });
    tokens.splice(after >= 0 ? after + 1 : tokens.length, 0, entry);
    return { ok: true, source: write(root, source) };
  }

  if (index < 0) return { ok: false, message: `${name} isn't in tokens.json any more.` };
  const entry = tokens[index] as Record<string, unknown>;

  if (edit.kind === "delete") {
    tokens.splice(index, 1);
  } else if (edit.kind === "usage") {
    const usage = edit.usage?.replace(/\s+/g, " ").trim();
    if (usage) entry.usage = usage;
    else delete entry.usage;
  } else {
    const value = edit.value.trim();
    const themes = themeIds(section, tokens);
    const first = themes[0] ?? null;
    if (edit.theme === null || edit.theme === "default" || (edit.theme === first && typeof entry.value === "string")) {
      if (!value) return { ok: false, message: "A token needs a value." };
      if (edit.theme === null || edit.theme === "default" || !isRecord(entry.value)) entry.value = value;
      else entry.value = { ...entry.value, [edit.theme]: value };
    } else {
      // A single value stands for every theme: it becomes the first theme's
      // value, and only the edited theme gets its own.
      const values: Record<string, unknown> = isRecord(entry.value)
        ? { ...entry.value }
        : entry.value !== undefined && first ? { [first]: entry.value } : {};
      if (value) values[edit.theme] = value;
      else if (edit.theme === first) return { ok: false, message: "The first theme needs a value." };
      else delete values[edit.theme];
      entry.value = values;
    }
  }
  return { ok: true, source: write(root, source) };
}

function write(root: Record<string, unknown>, source: string): string {
  let text = JSON.stringify(root, null, indentOf(source));
  if (source.includes("\r\n")) text = text.replace(/\n/g, "\r\n");
  const ending = /\r?\n$/.exec(source)?.[0] ?? "";
  return text + ending;
}
