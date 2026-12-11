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
import { designSkillFile } from "../design/design-skill";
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

/** Reads one SKILL.md. A readable file whose front matter is never closed is
 * broken: its raw text and revision are kept so it can be repaired. */
function inspectSkillFile(
  file: string,
):
  | { ok: true; skill: SkillFile }
  | { ok: false; error: string; raw?: string; revision?: string } {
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
  const revision = createHash("sha256").update(raw).digest("hex");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match && /^---\r?\n/.test(raw))
    return { ok: false, error: "The front matter has no closing ---.", raw, revision };
  const fields: Record<string, string> = {};
  const lines = match?.[1].split(/\r?\n/) ?? [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const entry = /^(name|description):\s*(.*)$/.exec(line);
    if (!entry) continue;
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
      revision,
    },
  };
}

/** Compare-and-save reads: any readable file has a revision, broken or not. */
export function readSkillFile(file: string): SkillFile | null {
  const read = inspectSkillFile(file);
  if (read.ok) return read.skill;
  if (read.raw === undefined || read.revision === undefined) return null;
  return {
    name:
      path.basename(file) === "SKILL.md"
        ? path.basename(path.dirname(file))
        : path.basename(file, ".md"),
    description: "",
    body: read.raw.trim(),
    revision: read.revision,
  };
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
          // Native inventories read a broken file as before and report an
          // unreadable one as incomplete.
          const legacy = readSkillFile(file);
          if (!legacy) {
            onIncomplete?.();
            return [];
          }
          return [
            { id, ...legacy, sourcePath: file, status: "available" as const },
          ];
        }
        return [
          {
            id,
            name: id,
            description: "",
            sourcePath: file,
            status: "invalid" as const,
            statusDetail: read.error,
            ...(read.raw !== undefined ? { body: read.raw } : {}),
            ...(read.revision ? { revision: read.revision } : {}),
          },
        ];
      }
      return [
        {
          id,
          ...read.skill,
          sourcePath: file,
          status: "available" as const,
        },
      ];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function listZerosSkills(repoRoot?: string): ExtensionEntry[] {
  if (repoRoot && existsSync(zerosSkillsRoot(repoRoot)))
    ensureLocalSettingsIgnored(personalRepoRoot(repoRoot), ".zeros/skills/");
  return listSkillDirectory(zerosSkillsRoot(repoRoot), undefined, {
    includeInvalid: true,
  });
}

/** The Zeros skills agents receive. A broken SKILL.md is listed for repair
 * but never delivered; a broken repository override leaves the user skill. */
export function effectiveZerosSkills(repoRoot?: string): ExtensionEntry[] {
  const usable = (skills: ExtensionEntry[]) =>
    skills.filter((skill) => skill.status !== "invalid");
  const byId = new Map(
    usable(listZerosSkills()).map((skill) => [skill.id, skill]),
  );
  if (repoRoot)
    for (const skill of usable(listZerosSkills(repoRoot)))
      byId.set(skill.id, skill);
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The skills Zeros ships (zeros-design, zeros-local-cli), listed read-only.
 * Agents receive them through their own delivery, unchanged by this list. */
export function builtinZerosSkills(
  files: readonly (string | null)[] = [designSkillFile(), localCliSkillFile()],
): ExtensionEntry[] {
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
        status: "available" as const,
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
  // Preserve supporting files the user may have added to the skill directory.
  try {
    rmdirSync(path.dirname(file));
  } catch {
    /* nonempty directories stay */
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
