// ──────────────────────────────────────────────────────────
// Customize redesign: the Skills tab's view model (no React, unit-tested)
// ──────────────────────────────────────────────────────────
//
// "Skills on this computer" (D27, D14): the Zeros skills of the current
// layer (the user library, or a repository's personal library), then the
// read-only groups (D15): Built in (zeros-design, zeros-local-cli) and From
// other tools (their skills on disk, read without a provider process). A
// SKILL.md the engine can't read, or one agents still receive with a
// warning (front matter that isn't closed), goes to Needs attention.

import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import {
  zerosSkillSchema,
  type ExtensionEntry,
  type ExtensionInventory,
  type ExtensionProvider,
  type ZerosSkillInput,
} from "@zeros/protocol/agent-extensions";

export type SkillGroup = "mine" | "builtin" | "other";

export interface SkillRow {
  /** Unique across groups and providers; stable while the skill exists. */
  key: string;
  group: SkillGroup;
  provider: ExtensionProvider;
  entry: ExtensionEntry;
  /** The tool another tool's skill comes from, such as "Claude Code". */
  tool?: string;
  /** Metadata › Source, and the read-only drawer's lock pill. */
  source: string;
  readOnly: boolean;
  /** Agents don't receive it: the SKILL.md can't be read or is too large. */
  invalid: boolean;
  /** Listed under Needs attention: invalid, or carrying a warning. */
  attention: boolean;
}

export interface SkillLists {
  attention: SkillRow[];
  mine: SkillRow[];
  builtIn: SkillRow[];
  other: SkillRow[];
}

export function mineKey(id: string): string {
  return `mine:${id}`;
}

export function toolName(provider: ExtensionProvider): string {
  return provider === "zeros" ? "Zeros" : AGENT_PROVIDERS[provider].productName;
}

const byName = (a: SkillRow, b: SkillRow) => a.entry.name.localeCompare(b.entry.name) || a.key.localeCompare(b.key);

/** Groups one layer's Zeros inventory and the other tools' inventories. A
 * provider whose read failed or hasn't arrived is simply absent. */
export function skillLists(
  zeros: ExtensionInventory | undefined,
  natives: readonly { provider: ExtensionProvider; inventory: ExtensionInventory | undefined }[],
): SkillLists {
  const lists: SkillLists = { attention: [], mine: [], builtIn: [], other: [] };
  for (const entry of zeros?.entries ?? []) {
    if (entry.readOnly || entry.sourceId === "builtin") {
      lists.builtIn.push({ key: `builtin:${entry.id}`, group: "builtin", provider: "zeros", entry, source: "Built into Zeros", readOnly: true, invalid: false, attention: false });
      continue;
    }
    const invalid = entry.status === "invalid";
    const row: SkillRow = {
      key: mineKey(entry.id), group: "mine", provider: "zeros", entry, source: "Added by you", readOnly: false, invalid, attention: invalid || !!entry.warning,
    };
    (row.attention ? lists.attention : lists.mine).push(row);
  }
  for (const { provider, inventory } of natives) {
    if (provider === "zeros") continue;
    const tool = toolName(provider);
    for (const entry of inventory?.entries ?? [])
      lists.other.push({ key: `other:${provider}:${entry.id}`, group: "other", provider, entry, tool, source: `From ${tool}`, readOnly: true, invalid: false, attention: false });
  }
  lists.attention.sort(byName);
  lists.mine.sort(byName);
  lists.builtIn.sort(byName);
  lists.other.sort(byName);
  return lists;
}

/** A path with the home folder as ~ ("~/.zeros/skills/x/SKILL.md"). */
export function homeRelative(path: string): string {
  return path.replace(/\\/g, "/").replace(/^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(?=\/|$)/, "~");
}

/** Where another tool keeps its skills, from one SKILL.md path: the folder
 * that holds the skill's folder, with the home folder as ~
 * ("~/.claude/skills"). */
export function skillLocation(sourcePath: string): string {
  const parts = sourcePath.replace(/\\/g, "/").split("/");
  if (/^skill\.md$/i.test(parts.at(-1) ?? "")) parts.pop();
  parts.pop();
  return homeRelative(parts.join("/") || "/");
}

/** The row's one line (Set-Prop-customize-skills): what needs attention,
 * where another tool's skill lives, or what the skill is for. */
export function skillRowLine(row: SkillRow): string {
  if (row.invalid) return "SKILL.md can’t be read";
  if (row.attention && row.entry.warning) return row.entry.warning;
  if (row.group === "other") return `From ${row.tool} · ${skillLocation(row.entry.sourcePath)}`;
  return row.entry.description || "No description";
}

export interface SkillFact {
  label: string;
  value: string;
  mono?: boolean;
  /** The full value when `value` shortens it. */
  title?: string;
}

/** Metadata, as card rows (Cust-Skills-More #1, #3): Source for a read-only
 * skill, Stored at (a built-in lives inside the app), Identifier. Agents call
 * a Zeros skill `zeros:<name>`. */
export function skillMetadata(row: SkillRow): SkillFact[] {
  const path = row.entry.sourcePath;
  return [
    ...(row.readOnly ? [{ label: "Source", value: row.source }] : []),
    { label: "Stored at", value: row.group === "builtin" ? "Inside the app" : homeRelative(path), mono: true, title: path },
    { label: "Identifier", value: row.group === "mine" ? `zeros:${row.entry.id}` : row.entry.name, mono: true },
  ];
}

/** The front matter at the top of a SKILL.md's text, closed or not: the
 * opening `---` through the closing one, or up to the first blank line, at
 * most 8 lines. Null when the text doesn't open with front matter. */
export function frontMatter(text: string | undefined): string | null {
  const lines = (text ?? "").replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") return null;
  const block = [lines[0]];
  for (const line of lines.slice(1)) {
    if (block.length === 8 || !line.trim()) break;
    block.push(line);
    if (line.trim() === "---") break;
  }
  return block.join("\n");
}

/** A Zeros skill name for a copy: lowercase letters, numbers and hyphens, not
 * taken by a skill in this library. */
export function copyName(name: string, taken: ReadonlySet<string>): string {
  const base = (name.split(":").at(-1) ?? name)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56) || "skill";
  if (!taken.has(base)) return base;
  for (let index = 2; ; index++) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** What "Copy to mine" saves, or why it can't. */
export function copyInput(row: SkillRow, taken: ReadonlySet<string>): { input: ZerosSkillInput } | { error: string } {
  if (!row.entry.body?.trim()) return { error: "Its instructions are too long to copy." };
  const parsed = zerosSkillSchema.safeParse({
    name: copyName(row.entry.name, taken),
    description: (row.entry.description.trim() || `Copied from ${row.tool ?? row.source}`).slice(0, 1000),
    body: row.entry.body,
  });
  return parsed.success ? { input: parsed.data } : { error: parsed.error.issues[0]?.message ?? "This skill can’t be copied." };
}

export type SkillField = "name" | "description" | "body";

/** The first problem with a skill draft, on the field it belongs to. */
export function skillDraftError(draft: { name: string; description: string; body: string }):
  { field: SkillField | null; message: string } | null {
  const parsed = zerosSkillSchema.safeParse(draft);
  if (parsed.success) return null;
  const issue = parsed.error.issues[0];
  const field = issue?.path[0];
  return {
    field: field === "name" || field === "description" || field === "body" ? field : null,
    message: issue?.message ?? "Check the skill fields.",
  };
}
