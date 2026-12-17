import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type {
  ExtensionEntry,
  ZerosSkillInput,
} from "@zeros/protocol/agent-extensions";
import { zerosSkillSchema } from "@zeros/protocol/agent-extensions";
import { userSettingsDir } from "../settings/files";
import { designSkillFile, designSkillPackage } from "../design/design-skill";
import { localCliSkillFile } from "../local-orchestration/skill";
import { readBoundedUtf8FileSync } from "../files/bounded-read-sync";
import {
  ensureLocalSettingsIgnored,
  personalRepoRoot,
} from "../settings/personal-repo";

const MAX_SKILLS = 256;
export function zerosSkillsRoot(repoRoot?: string): string {
  return path.join(
    repoRoot
      ? path.join(personalRepoRoot(repoRoot), ".zeros")
      : userSettingsDir(),
    "skills",
  );
}

const MAX_SKILL_BYTES = 128 * 1024;

interface SkillFile {
  name: string;
  description: string;
  body: string;
  revision: string;
}

/** Reads one SKILL.md as agents always have. A file whose front matter is
 * never closed still parses (no description, the whole text as its body) and
 * carries a warning; only an unreadable or oversized file fails. */
function inspectSkillFile(
  file: string,
):
  | { ok: true; skill: SkillFile; warning?: string }
  | { ok: false; error: string } {
  let raw: string;
  try {
    raw = readBoundedUtf8FileSync(file, MAX_SKILL_BYTES).replace(/^\uFEFF/, "");
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error && error.message === "File is too large."
          ? "SKILL.md is larger than 128 KB."
          : "SKILL.md can’t be read.",
    };
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  const fields: Record<string, string> = {};
  const lines = match?.[1].split(/\r?\n/) ?? [];
  // The file line of each field's key: front matter starts on line 2.
  const keyLines: Record<string, number> = {};
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const entry = /^(name|description):\s*(.*)$/.exec(line);
    if (!entry) continue;
    keyLines[entry[1]!] = index + 2;
    if (/^[|>][-+]?$/.test(entry[2]!)) {
      const block: string[] = [];
      while (index + 1 < lines.length && /^(\s+|$)/.test(lines[index + 1]!))
        block.push(lines[++index]!.trim());
      fields[entry[1]!] = block
        .join(entry[2]!.startsWith(">") ? " " : "\n")
        .trim();
      continue;
    }
    try {
      const value: unknown = JSON.parse(entry[2]!);
      if (typeof value === "string") fields[entry[1]!] = value;
    } catch {
      fields[entry[1]!] = entry[2]!.replace(/^['"]|['"]$/g, "");
    }
  }
  return {
    ok: true,
    skill: {
      name:
        fields.name ||
        (path.basename(file) === "SKILL.md"
          ? path.basename(path.dirname(file))
          : path.basename(file, ".md")),
      description: fields.description || "",
      body: raw.slice(match?.[0].length ?? 0).trim(),
      revision: createHash("sha256").update(raw).digest("hex"),
    },
    ...(skillFileWarning(raw, match !== null, lines, keyLines, fields)),
  };
}

/** What a SKILL.md needs fixed, with the line to look at (Cust-Skills-More #3).
 * Agents still receive it as they always have; Customize says what's wrong. */
function skillFileWarning(raw: string, closed: boolean, lines: readonly string[], keyLines: Readonly<Record<string, number>>,
  fields: Readonly<Record<string, string>>): { warning?: string } {
  if (!closed && /^---\r?\n/.test(raw)) return { warning: "Line 1: Front matter isn’t closed." };
  if (fields.description) return {};
  if (keyLines.description) return { warning: `Line ${keyLines.description}: “description” is empty.` };
  if (!closed) return { warning: "Line 1: “description” is missing." };
  // A misspelt key is where it went missing; otherwise it belongs before the closing line.
  const typo = lines.findIndex((line) => {
    const key = /^([A-Za-z][\w-]*):/.exec(line)?.[1]?.toLowerCase();
    return !!key && key !== "name" && editDistance(key, "description") <= 2;
  });
  return { warning: `Line ${typo >= 0 ? typo + 2 : lines.length + 2}: “description” is missing.` };
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++)
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = current;
  }
  return previous[b.length]!;
}

export function readSkillFile(file: string): SkillFile | null {
  const read = inspectSkillFile(file);
  return read.ok ? read.skill : null;
}

export function listSkillDirectory(
  root: string,
  onIncomplete?: () => void,
  options: { includeInvalid?: boolean } = {},
): ExtensionEntry[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") onIncomplete?.();
    return [];
  }
  if (entries.length > MAX_SKILLS) onIncomplete?.();
  return entries
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_SKILLS)
    .flatMap((entry): ExtensionEntry[] => {
      if (
        !entry.isDirectory() &&
        !entry.isSymbolicLink() &&
        !(entry.isFile() && entry.name.endsWith(".md"))
      )
        return [];
      const file =
        entry.isFile() && entry.name.endsWith(".md")
          ? path.join(root, entry.name)
          : path.join(root, entry.name, "SKILL.md");
      const id = entry.name.replace(/\.md$/, "");
      const read = inspectSkillFile(file);
      if (!read.ok) {
        if (!existsSync(file)) return [];
        if (!options.includeInvalid) {
          onIncomplete?.();
          return [];
        }
        return [
          {
            id,
            name: id,
            description: "",
            sourcePath: file,
            status: "invalid" as const,
            statusDetail: read.error,
          },
        ];
      }
      return [
        {
          id,
          ...read.skill,
          sourcePath: file,
          status: "available" as const,
          ...(options.includeInvalid && read.warning
            ? { warning: read.warning }
            : {}),
        },
      ];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Per-library state beside the skills as `.state.json`, which the library
 * listing skips: which skills are off (Customize's Use switch), and in the
 * user library which repositories a skill is used in and which built-in
 * skills are off. A missing or damaged file (or entry) means every skill is
 * on, everywhere. */
const STATE_FILE = ".state.json";
const MAX_USED_IN = 64;
interface SkillState {
  off: Set<string>;
  /** Skill name → main checkouts it applies to; absent: every repository. */
  usedIn: Map<string, string[]>;
  builtinOff: Set<string>;
}
const skillName = (name: unknown): name is string =>
  typeof name === "string" && zerosSkillSchema.shape.name.safeParse(name).success;
function readState(root: string): SkillState {
  const state: SkillState = { off: new Set(), usedIn: new Map(), builtinOff: new Set() };
  let value: unknown;
  try {
    value = JSON.parse(readBoundedUtf8FileSync(path.join(root, STATE_FILE), 256 * 1024));
  } catch {
    return state;
  }
  const doc = (value ?? {}) as { off?: unknown; usedIn?: unknown; builtinOff?: unknown };
  if (Array.isArray(doc.off)) for (const name of doc.off) if (skillName(name)) state.off.add(name);
  if (Array.isArray(doc.builtinOff)) for (const name of doc.builtinOff) if (skillName(name)) state.builtinOff.add(name);
  if (doc.usedIn && typeof doc.usedIn === "object" && !Array.isArray(doc.usedIn))
    for (const [name, roots] of Object.entries(doc.usedIn as Record<string, unknown>)) {
      if (!skillName(name) || !Array.isArray(roots)) continue;
      const kept = roots.filter((root): root is string => typeof root === "string" && path.isAbsolute(root));
      if (kept.length) state.usedIn.set(name, kept.slice(0, MAX_USED_IN));
    }
  return state;
}
function offSkills(root: string): Set<string> {
  return readState(root).off;
}
function writeState(root: string, state: SkillState): void {
  const file = path.join(root, STATE_FILE);
  for (const part of [path.dirname(root), root, file]) {
    try {
      if (lstatSync(part).isSymbolicLink())
        throw new Error(
          "Zeros skill settings cannot be saved through a symbolic link.",
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  mkdirSync(root, { recursive: true });
  const doc: Record<string, unknown> = { off: [...state.off].sort() };
  if (state.usedIn.size)
    doc.usedIn = Object.fromEntries([...state.usedIn].sort(([a], [b]) => a.localeCompare(b)));
  if (state.builtinOff.size) doc.builtinOff = [...state.builtinOff].sort();
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}
function writeOffSkills(root: string, off: ReadonlySet<string>): void {
  writeState(root, { ...readState(root), off: new Set(off) });
}

export function listZerosSkills(repoRoot?: string): ExtensionEntry[] {
  if (repoRoot && existsSync(zerosSkillsRoot(repoRoot)))
    ensureLocalSettingsIgnored(personalRepoRoot(repoRoot), ".zeros/skills/");
  const root = zerosSkillsRoot(repoRoot);
  const { off, usedIn } = readState(root);
  return listSkillDirectory(root, undefined, { includeInvalid: true }).map(
    (skill) => {
      const roots = repoRoot ? undefined : usedIn.get(skill.id);
      const listed = roots ? { ...skill, usedIn: roots } : skill;
      return off.has(skill.id) && skill.status === "available"
        ? { ...listed, status: "disabled" as const }
        : listed;
    },
  );
}

/** Used in for a skill of the user library: the repositories (any folder
 * inside each; stored as its main checkout) whose chats receive it, or null
 * for every repository. A chat outside those repositories, or outside any
 * repository, doesn't receive it. */
export function setZerosSkillUsedIn(
  name: string,
  repoRoots: readonly string[] | null,
): void {
  const file = writableSkillPath(name);
  if (!existsSync(file))
    throw new Error("This skill isn’t in this library. Refresh and try again.");
  if (repoRoots && !repoRoots.length)
    throw new Error("Pick at least one repository, or use it in every repository.");
  if (repoRoots?.some((folder) => !path.isAbsolute(folder)))
    throw new Error("Pick repositories on this computer.");
  if (repoRoots && repoRoots.length > MAX_USED_IN)
    throw new Error(`Pick at most ${MAX_USED_IN} repositories.`);
  const root = zerosSkillsRoot();
  const state = readState(root);
  if (repoRoots)
    state.usedIn.set(name, [...new Set(repoRoots.map((folder) => personalRepoRoot(folder)))]);
  else if (!state.usedIn.delete(name)) return;
  writeState(root, state);
}

/** Whether a user skill applies to a chat in `repoRoot` (any folder). */
function usedHere(skill: ExtensionEntry, repoKey: string | null): boolean {
  return !skill.usedIn || (repoKey !== null && skill.usedIn.includes(repoKey));
}

const BUILTIN_SKILL_FILES = () => [designSkillFile(), localCliSkillFile()];

/** The Use switch of a skill Zeros ships (zeros-design, zeros-local-cli): off,
 * Zeros stops handing it to agents. */
export function builtinZerosSkillEnabled(name: string): boolean {
  return !readState(zerosSkillsRoot()).builtinOff.has(name);
}

export function setBuiltinZerosSkillEnabled(
  name: string,
  enabled: boolean,
  files: readonly (string | null)[] = BUILTIN_SKILL_FILES(),
): void {
  if (!builtinZerosSkills(files, { ignoreSwitch: true }).some((skill) => skill.name === name))
    throw new Error("This skill isn’t built into Zeros.");
  const root = zerosSkillsRoot();
  const state = readState(root);
  if (enabled ? !state.builtinOff.delete(name) : state.builtinOff.has(name)) return;
  if (!enabled) state.builtinOff.add(name);
  writeState(root, state);
}

/** The Zeros Design skill package for a new chat, unless it's switched off. */
export function deliveredDesignSkillPackage(): string | null {
  return builtinZerosSkillEnabled("zeros-design") ? designSkillPackage() : null;
}

/** The Zeros Design SKILL.md to point agents at, unless it's switched off. */
export function deliveredDesignSkillFile(): string | null {
  return builtinZerosSkillEnabled("zeros-design") ? designSkillFile() : null;
}

/** The Zeros Local CLI SKILL.md to point agents at, unless it's switched off. */
export function deliveredLocalCliSkillFile(): string | null {
  return builtinZerosSkillEnabled("zeros-local-cli") ? localCliSkillFile() : null;
}

/** Turns a skill of one library on or off. Off, agents don't receive it;
 * a repository's skill that is off also keeps the user skill of the same
 * name from taking its place. */
export function setZerosSkillEnabled(
  name: string,
  repoRoot: string | undefined,
  enabled: boolean,
): void {
  const file = writableSkillPath(name, repoRoot);
  if (!existsSync(file))
    throw new Error("This skill isn’t in this library. Refresh and try again.");
  const root = zerosSkillsRoot(repoRoot);
  const off = offSkills(root);
  if (enabled ? !off.delete(name) : off.has(name)) return;
  if (!enabled) off.add(name);
  writeOffSkills(root, off);
}

/** The Zeros skills agents receive, exactly as before Customize listed
 * problems: an unreadable or oversized SKILL.md was never delivered (so a
 * repository override falls back to the user skill), and Customize's warning
 * is not part of the delivered entry. */
export function effectiveZerosSkills(repoRoot?: string): ExtensionEntry[] {
  const usable = (skills: ExtensionEntry[]) =>
    skills.flatMap(({ warning: _warning, ...skill }) =>
      skill.status === "invalid" || skill.status === "disabled" ? [] : [skill],
    );
  const repoKey = repoRoot ? personalRepoRoot(repoRoot) : null;
  const byId = new Map(
    usable(listZerosSkills())
      .filter((skill) => usedHere(skill, repoKey))
      .map(({ usedIn: _usedIn, ...skill }) => [skill.id, skill]),
  );
  if (repoRoot) {
    const local = listZerosSkills(repoRoot);
    // A repository skill turned off is off here, not replaced by the user's.
    for (const skill of local) if (skill.status === "disabled") byId.delete(skill.id);
    for (const skill of usable(local)) byId.set(skill.id, skill);
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The skills Zeros ships (zeros-design, zeros-local-cli), listed read-only.
 * Agents receive them through their own delivery, unchanged by this list. */
export function builtinZerosSkills(
  files: readonly (string | null)[] = BUILTIN_SKILL_FILES(),
  options: { ignoreSwitch?: boolean } = {},
): ExtensionEntry[] {
  const off = options.ignoreSwitch ? new Set<string>() : readState(zerosSkillsRoot()).builtinOff;
  return files.flatMap((file) => {
    if (!file) return [];
    const read = inspectSkillFile(file);
    if (!read.ok) return [];
    return [
      {
        id: `builtin:${read.skill.name}`,
        name: read.skill.name,
        description: read.skill.description,
        body: read.skill.body,
        revision: read.skill.revision,
        sourcePath: file,
        sourceId: "builtin",
        readOnly: true,
        status: off.has(read.skill.name) ? ("disabled" as const) : ("available" as const),
      },
    ];
  });
}

function writableSkillPath(name: string, repoRoot?: string): string {
  zerosSkillSchema.shape.name.parse(name);
  const root = zerosSkillsRoot(repoRoot);
  const file = path.join(root, name, "SKILL.md");
  for (const part of [path.dirname(root), root, path.dirname(file), file]) {
    try {
      if (lstatSync(part).isSymbolicLink())
        throw new Error(
          "A Zeros skill cannot be saved through a symbolic link.",
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (repoRoot)
    ensureLocalSettingsIgnored(personalRepoRoot(repoRoot), ".zeros/skills/");
  return file;
}

export function saveZerosSkill(
  input: ZerosSkillInput,
  repoRoot: string | undefined,
  expectedRevision: string | null,
): ExtensionEntry {
  const skill = zerosSkillSchema.parse(input);
  const file = writableSkillPath(skill.name, repoRoot);
  const current = readSkillFile(file);
  if (
    (current?.revision ?? null) !== expectedRevision ||
    (!current && existsSync(file))
  ) {
    throw new Error(
      "This skill changed or already exists. Refresh it before saving.",
    );
  }
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(
      temporary,
      `---\nname: ${JSON.stringify(skill.name)}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}\n`,
      { mode: 0o600 },
    );
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
  return {
    id: skill.name,
    ...readSkillFile(file)!,
    sourcePath: file,
    status: "available",
  };
}

export function removeZerosSkill(
  name: string,
  repoRoot: string | undefined,
  expectedRevision: string,
): void {
  const file = writableSkillPath(name, repoRoot);
  if (readSkillFile(file)?.revision !== expectedRevision)
    throw new Error("This skill changed. Refresh it before removing it.");
  rmSync(file);
  // A skill added again under this name starts on.
  const root = zerosSkillsRoot(repoRoot);
  const state = readState(root);
  if (state.off.delete(name) || state.usedIn.delete(name)) {
    state.usedIn.delete(name);
    writeState(root, state);
  }
  // Preserve supporting files the user may have added to the skill directory.
  try {
    rmdirSync(path.dirname(file));
  } catch {
    /* nonempty directories stay */
  }
}

/** Renames a skill of one library (Cust-Skills-Drawer #1): its folder moves
 * in one step, supporting files with it, then SKILL.md's `name` follows. The
 * skill's state (off, Used in) moves with it. A taken name, a file that
 * changed since it was read, or a link anywhere on the way changes nothing. */
export function renameZerosSkill(
  name: string,
  newName: string,
  repoRoot: string | undefined,
  expectedRevision: string,
): ExtensionEntry {
  const file = writableSkillPath(name, repoRoot);
  const target = writableSkillPath(newName, repoRoot);
  const root = zerosSkillsRoot(repoRoot);
  const current = inspectSkillFile(file);
  if (!current.ok || current.skill.revision !== expectedRevision)
    throw new Error("This skill changed. Refresh it before renaming it.");
  if (newName === name) return { id: name, ...current.skill, sourcePath: file, status: "available" };
  const taken = (candidate: string) => {
    try {
      lstatSync(candidate);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return false;
    }
  };
  if (taken(path.dirname(target)) || taken(path.join(root, `${newName}.md`)))
    throw new Error(`A skill named ${newName} already exists.`);
  const from = path.dirname(file);
  const to = path.dirname(target);
  renameSync(from, to);
  try {
    const raw = readBoundedUtf8FileSync(target, MAX_SKILL_BYTES);
    const match = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(raw);
    const named = `name: ${JSON.stringify(newName)}`;
    const next = !match
      ? raw
      : /^name:.*$/m.test(match[2]!)
        ? raw.slice(0, match[1]!.length) + match[2]!.replace(/^name:.*$/m, named) + raw.slice(match[1]!.length + match[2]!.length)
        : raw.slice(0, match[1]!.length) + `${named}\n` + raw.slice(match[1]!.length);
    if (next !== raw) {
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, next, { mode: 0o600 });
        renameSync(temporary, target);
      } finally {
        rmSync(temporary, { force: true });
      }
    }
  } catch (error) {
    // Put the folder back so the skill keeps its old name.
    try {
      renameSync(to, from);
    } catch {
      /* the original error is the one to report */
    }
    throw error;
  }
  moveSkillState(root, name, newName);
  const listed = listZerosSkills(repoRoot).find((skill) => skill.id === newName);
  return listed ?? { id: newName, ...readSkillFile(target)!, sourcePath: target, status: "available" };
}

/** Moves a skill's entries in `.state.json` (the off list and, when present,
 * Used in) to its new name; other entries stay as they are. */
function moveSkillState(root: string, from: string, to: string): void {
  let doc: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(readBoundedUtf8FileSync(path.join(root, STATE_FILE), 256 * 1024));
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    doc = value as Record<string, unknown>;
  } catch {
    return;
  }
  let changed = false;
  if (Array.isArray(doc.off) && doc.off.includes(from)) {
    doc.off = [...new Set(doc.off.map((entry) => (entry === from ? to : entry)))].sort();
    changed = true;
  }
  const usedIn = doc.usedIn;
  if (usedIn && typeof usedIn === "object" && !Array.isArray(usedIn) && Object.hasOwn(usedIn, from)) {
    const { [from]: moved, ...rest } = usedIn as Record<string, unknown>;
    doc.usedIn = { ...rest, [to]: moved };
    changed = true;
  }
  if (!changed) return;
  const file = path.join(root, STATE_FILE);
  if (lstatSync(file).isSymbolicLink())
    throw new Error("Zeros skill settings cannot be saved through a symbolic link.");
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function zerosSkillInstructions(repoRoot?: string): string {
  const skills = effectiveZerosSkills(repoRoot).slice(0, 64);
  if (!skills.length) return "";
  return (
    "Zeros skills are available to this session. When a skill is relevant or the user invokes /zeros:<name>, read its SKILL.md and follow its instructions using the tools available in this session.\n" +
    skills
      .map((skill) =>
        JSON.stringify({
          name: `zeros:${skill.id}`,
          description: skill.description.slice(0, 240),
          path: skill.sourcePath,
        }),
      )
      .join("\n")
  );
}
