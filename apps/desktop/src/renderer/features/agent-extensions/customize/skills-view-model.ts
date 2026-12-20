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

/** Yours, Built into Zeros, and Also on this computer: the current
 * repository's `.zeros/skills` ("repo") and other tools' skills ("other"). */
export type SkillGroup = "mine" | "builtin" | "repo" | "other";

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
  /** A repository skill agents get in place of your skill of the same name. */
  overrides?: boolean;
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
  /** The current repository's Zeros skills (its `.zeros/skills`), listed read-only. */
  repository?: ExtensionInventory,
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
  const mine = new Set([...lists.mine, ...lists.attention].filter((row) => !row.invalid).map((row) => row.entry.id));
  const repoRows: SkillRow[] = [];
  for (const entry of repository?.entries ?? []) {
    if (entry.readOnly || entry.sourceId === "builtin") continue;
    const invalid = entry.status === "invalid";
    repoRows.push({
      key: `repo:${entry.id}`, group: "repo", provider: "zeros", entry, tool: "Zeros", source: "From this repository", readOnly: true, invalid, attention: false,
      overrides: !invalid && entry.status !== "disabled" && mine.has(entry.id),
    });
  }
  repoRows.sort(byName);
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
  lists.other.unshift(...repoRows);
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
  if (row.group === "repo") return `From Zeros · .zeros/skills${row.overrides ? ", overrides yours for this repository" : ""}`;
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
    // Another tool's skill was found there (Cust-Skills-More #2).
    ...(row.readOnly ? [{ label: "Source", value: row.group === "other" && row.tool ? `Found in ${row.tool}` : row.source }] : []),
    { label: "Stored at", value: row.group === "builtin" ? "Inside the app" : homeRelative(path), mono: true, title: path },
    { label: "Identifier", value: row.group === "mine" || row.group === "repo" ? `zeros:${row.entry.id}` : row.entry.name, mono: true },
  ];
}

export interface SkillRepository {
  /** The repository's main checkout on this computer. */
  repoRoot: string;
  name: string;
}

/** A repository's name for Used in: the project's, or its folder's. */
function repositoryName(repoRoot: string, repositories: readonly SkillRepository[]): string {
  const clean = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  return repositories.find((repository) => clean(repository.repoRoot) === clean(repoRoot))?.name
    ?? clean(repoRoot).split("/").at(-1) ?? repoRoot;
}

/** Used in, in one line: every repository, or the ones it's used in. */
export function usedInLabel(usedIn: readonly string[] | undefined, repositories: readonly SkillRepository[]): string {
  if (!usedIn?.length) return "All repositories";
  const names = usedIn.map((repoRoot) => repositoryName(repoRoot, repositories));
  return names.length <= 2 ? names.join(" and ") : `${names.length} repositories`;
}

/** Where a row's skill applies, on its row (Set-Prop-customize-skills): Used
 * in for yours, the Design tab for zeros-design, the tool for the others. */
export function skillWhere(row: SkillRow, repositories: readonly SkillRepository[]): string {
  if (row.group === "mine") return usedInLabel(row.entry.usedIn, repositories);
  if (row.group === "builtin") return row.entry.name === "zeros-design" ? "Design tab" : "All repositories";
  return row.tool ?? row.source;
}

export interface UsedInChoice {
  repoRoot: string;
  label: string;
  used: boolean;
}

/** Used in's choices: every repository on this computer, then any the skill
 * names that isn't listed any more. */
export function usedInChoices(usedIn: readonly string[] | undefined, repositories: readonly SkillRepository[]): UsedInChoice[] {
  const chosen = new Set(usedIn ?? []);
  const choices = repositories.map((repository) => ({ repoRoot: repository.repoRoot, label: repository.name, used: chosen.has(repository.repoRoot) }));
  for (const repoRoot of usedIn ?? [])
    if (!repositories.some((repository) => repository.repoRoot === repoRoot))
      choices.push({ repoRoot, label: repositoryName(repoRoot, repositories), used: true });
  return choices;
}

/** Used in after ticking or unticking one repository: null (every repository)
 * once none is left. */
export function toggleUsedIn(usedIn: readonly string[] | undefined, repoRoot: string, used: boolean): string[] | null {
  const next = (usedIn ?? []).filter((root) => root !== repoRoot);
  if (used) next.push(repoRoot);
  return next.length ? next : null;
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
