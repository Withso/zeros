import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  builtinZerosSkills,
  effectiveZerosSkills,
  listZerosSkills,
  removeZerosSkill,
  saveZerosSkill,
  setZerosSkillEnabled,
  zerosSkillInstructions,
  zerosSkillsRoot,
} from "../zeros-skills";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import type { ExtensionEntry } from "@zeros/protocol/agent-extensions";
import { readBoundedUtf8FileSync } from "../../files/bounded-read-sync";
import { resolveSpawnEnv } from "../../settings/spawn-env";
import { nativeExtensionInventory } from "../native-extensions";

describe("Zeros skill library", () => {
  let root: string, repo: string;
  const input = {
    name: "review-changes",
    description: "Review changed code",
    body: "Inspect the diff and check behavior.",
  };
  beforeEach(() => {
    // Repository roots resolve links, and macOS /tmp is a link to /private/tmp.
    root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "zeros-skills-")));
    repo = path.join(root, "repo");
    mkdirSync(repo);
    process.env.ZEROS_USER_SETTINGS_DIR = path.join(root, "user");
    execFileSync("git", ["init", "-q"], { cwd: repo });
  });
  afterEach(() => {
    delete process.env.ZEROS_USER_SETTINGS_DIR;
    rmSync(root, { recursive: true, force: true });
  });
  it("discovers user and repository skills through the common session instruction path", () => {
    saveZerosSkill(input, undefined, null);
    const local = saveZerosSkill(
      { ...input, description: "Local review" },
      repo,
      null,
    );
    expect(effectiveZerosSkills(repo)).toEqual([local]);
    expect(resolveSpawnEnv(repo).env.ZEROS_PROMPTS_GENERAL).toContain(
      local.sourcePath,
    );
    expect(resolveSpawnEnv(repo).env.ZEROS_PROMPTS_GENERAL).toContain(
      "Local review",
    );
    expect(
      execFileSync(
        "git",
        ["check-ignore", "--", ".zeros/skills/review-changes/SKILL.md"],
        { cwd: repo, encoding: "utf8" },
      ).trim(),
    ).toBe(".zeros/skills/review-changes/SKILL.md");
    expect(existsSync(path.join(repo, ".gitignore"))).toBe(false);
  });
  it("detects external metadata edits and preserves supporting files on removal", () => {
    const skill = saveZerosSkill(input, repo, null);
    writeFileSync(
      skill.sourcePath,
      readFileSync(skill.sourcePath, "utf8").replace(
        "Review changed code",
        "Externally changed",
      ),
    );
    expect(() => saveZerosSkill(input, repo, skill.revision!)).toThrow(
      "changed",
    );
    expect(() => removeZerosSkill(input.name, repo, skill.revision!)).toThrow(
      "changed",
    );
    const current = listZerosSkills(repo)[0]!;
    const support = path.join(path.dirname(skill.sourcePath), "reference.md");
    writeFileSync(support, "Keep");
    removeZerosSkill(input.name, repo, current.revision!);
    expect(existsSync(skill.sourcePath)).toBe(false);
    expect(readFileSync(support, "utf8")).toBe("Keep");
  });
  it("rejects traversal, symlink writes, and tracked personal libraries", () => {
    expect(() =>
      saveZerosSkill({ ...input, name: "../escape" }, repo, null),
    ).toThrow();
    const skill = saveZerosSkill(input, repo, null);
    execFileSync("git", ["add", "-f", skill.sourcePath], { cwd: repo });
    expect(() => listZerosSkills(repo)).toThrow("tracked");
    const library = path.join(root, "user", "skills");
    mkdirSync(path.dirname(library), { recursive: true });
    symlinkSync(repo, library);
    expect(() => saveZerosSkill(input, undefined, null)).toThrow(
      "symbolic link",
    );
  });
  it("lists an unreadable SKILL.md as invalid and an unclosed one as a warning, delivering what agents always received", () => {
    const good = saveZerosSkill(input, undefined, null);
    const unclosed = path.join(root, "user", "skills", "unclosed", "SKILL.md");
    mkdirSync(path.dirname(unclosed), { recursive: true });
    writeFileSync(unclosed, "---\nname: unclosed\ndescription: Missing end\n\nBody");
    const large = path.join(root, "user", "skills", "large", "SKILL.md");
    mkdirSync(path.dirname(large), { recursive: true });
    writeFileSync(large, "x".repeat(129 * 1024));
    const listed = listZerosSkills();
    expect(listed.map((skill) => [skill.id, skill.status, skill.warning])).toEqual([
      ["large", "invalid", undefined],
      ["review-changes", "available", undefined],
      ["unclosed", "available", "Line 1: Front matter isn’t closed."],
    ]);
    const broken = listed.find((skill) => skill.id === "unclosed")!;
    // Parsed as agents read it: no description, the whole text as its body.
    expect(broken).toMatchObject({ name: "unclosed", description: "", sourcePath: unclosed });
    expect(broken.body).toContain("Missing end");
    expect(broken.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(listed.find((skill) => skill.id === "large")).toMatchObject({
      statusDetail: "SKILL.md is larger than 128 KB.",
    });
    expect(listed.find((skill) => skill.id === "large")!.revision).toBeUndefined();
    const { warning: _warning, ...delivered } = broken;
    expect(effectiveZerosSkills()).toEqual([good, delivered]);
    const prompt = resolveSpawnEnv(repo).env.ZEROS_PROMPTS_GENERAL ?? "";
    expect(prompt).toContain(good.sourcePath);
    expect(prompt).toContain(unclosed);
    expect(prompt).not.toContain(large);
    // Repairing saves a well-formed file over the unclosed one.
    const repaired = saveZerosSkill(
      { name: "unclosed", description: "Fixed", body: "Body" },
      undefined,
      broken.revision!,
    );
    expect(repaired.status).toBe("available");
    expect(listZerosSkills().find((skill) => skill.id === "unclosed")?.warning).toBeUndefined();
  });
  it("says on which line a SKILL.md needs a fix, still delivering it (Cust-Skills-More #3)", () => {
    const write = (id: string, text: string) => {
      const file = path.join(root, "user", "skills", id, "SKILL.md");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    write("typo", "---\nname: typo\ndescripton: Keep CHANGELOG.md current\n---\nBody");
    write("missing", "---\nname: missing\nlicense: MIT\n---\nBody");
    write("empty", "---\nname: empty\n\ndescription:\n---\nBody");
    write("plain", "Just instructions.");
    write("good", "---\nname: good\ndescription: |\n  Two\n  lines\n---\nBody");
    const warnings = Object.fromEntries(listZerosSkills().map((skill) => [skill.id, skill.warning]));
    expect(warnings).toEqual({
      empty: "Line 4: “description” is empty.",
      good: undefined,
      missing: "Line 4: “description” is missing.",
      plain: "Line 1: “description” is missing.",
      typo: "Line 3: “description” is missing.",
    });
    // Agents still receive each of them, as before.
    expect(effectiveZerosSkills().map((skill) => skill.id)).toEqual(["empty", "good", "missing", "plain", "typo"]);
  });
  it("delivers to agents exactly what the previous skill reader delivered, for every kind of file", () => {
    const user = path.join(root, "user", "skills");
    const write = (file: string, text: string | Buffer) => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    saveZerosSkill(input, undefined, null);
    saveZerosSkill({ ...input, name: "shadowed" }, undefined, null);
    write(path.join(user, "unclosed", "SKILL.md"), "---\nname: other-name\ndescription: Missing end\n\nBody");
    write(path.join(user, "unclosed-crlf", "SKILL.md"), "\uFEFF---\r\ndescription: x\r\nBody");
    write(path.join(user, "bom-crlf", "SKILL.md"), "\uFEFF---\r\nname: bom\r\ndescription: >\r\n  folded\r\n  text\r\n---\r\nBody");
    write(path.join(user, "plain", "SKILL.md"), "No front matter at all.");
    write(path.join(user, "empty", "SKILL.md"), "");
    write(path.join(user, "dashes", "SKILL.md"), "---");
    write(path.join(user, "large", "SKILL.md"), "x".repeat(129 * 1024));
    mkdirSync(path.join(user, "directory", "SKILL.md"), { recursive: true });
    mkdirSync(path.join(user, "no-file"), { recursive: true });
    write(path.join(user, "loose.md"), "---\nname: loose\n");
    write(path.join(user, "ignored.txt"), "Not a skill");
    const repoSkills = path.join(repo, ".zeros", "skills");
    write(path.join(repoSkills, input.name, "SKILL.md"), "---\nname: override\nBody");
    write(path.join(repoSkills, "shadowed", "SKILL.md"), "y".repeat(129 * 1024));
    write(path.join(repoSkills, "repo-only", "SKILL.md"), "---\ndescription: unclosed\n");
    for (const scope of [undefined, repo]) {
      expect(effectiveZerosSkills(scope)).toEqual(previousEffectiveSkills(scope));
      expect(zerosSkillInstructions(scope)).toBe(previousInstructions(scope));
    }
    expect(effectiveZerosSkills(repo).map((skill) => skill.id).sort()).toEqual([
      "bom-crlf",
      "dashes",
      "empty",
      "loose",
      "plain",
      "repo-only",
      "review-changes",
      "shadowed",
      "unclosed",
      "unclosed-crlf",
    ]);
    // The repository's unclosed override replaces the user skill, as before;
    // its oversized one leaves the user skill in place.
    expect(effectiveZerosSkills(repo).find((skill) => skill.id === input.name)?.sourcePath).toBe(
      path.join(repoSkills, input.name, "SKILL.md"),
    );
    expect(effectiveZerosSkills(repo).find((skill) => skill.id === "shadowed")?.sourcePath).toBe(
      path.join(user, "shadowed", "SKILL.md"),
    );
  });
  it("falls back to the user skill when a repository override can't be read", () => {
    const user = saveZerosSkill(input, undefined, null);
    const file = path.join(repo, ".zeros", "skills", input.name, "SKILL.md");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "z".repeat(129 * 1024));
    expect(listZerosSkills(repo)[0]).toMatchObject({ id: input.name, status: "invalid" });
    expect(effectiveZerosSkills(repo)).toEqual([user]);
  });
  it("turns a skill off for its library: listed as disabled, not delivered, and on again", () => {
    saveZerosSkill(input, undefined, null);
    saveZerosSkill({ ...input, name: "notes" }, undefined, null);
    setZerosSkillEnabled("review-changes", undefined, false);
    expect(listZerosSkills().map((skill) => [skill.id, skill.status])).toEqual([
      ["notes", "available"],
      ["review-changes", "disabled"],
    ]);
    expect(effectiveZerosSkills().map((skill) => skill.id)).toEqual(["notes"]);
    expect(resolveSpawnEnv(repo).env.ZEROS_PROMPTS_GENERAL).not.toContain("zeros:review-changes");
    // The state file is private and isn't listed as a skill.
    const state = path.join(zerosSkillsRoot(), ".state.json");
    expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({ off: ["review-changes"] });
    setZerosSkillEnabled("review-changes", undefined, true);
    expect(effectiveZerosSkills().map((skill) => skill.id)).toEqual(["notes", "review-changes"]);
    expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({ off: [] });
  });
  it("keeps a repository's off override from falling back to the user skill", () => {
    saveZerosSkill(input, undefined, null);
    saveZerosSkill({ ...input, description: "Local review" }, repo, null);
    setZerosSkillEnabled(input.name, repo, false);
    expect(effectiveZerosSkills(repo)).toEqual([]);
    // Off in the repository leaves the user library on.
    expect(effectiveZerosSkills().map((skill) => skill.id)).toEqual([input.name]);
  });
  it("refuses an unknown or badly named skill, ignores a damaged state file, and forgets a removed skill", () => {
    expect(() => setZerosSkillEnabled("missing", undefined, false)).toThrow(/isn’t in this library/);
    expect(() => setZerosSkillEnabled("../x", undefined, false)).toThrow();
    const skill = saveZerosSkill(input, undefined, null);
    writeFileSync(path.join(zerosSkillsRoot(), ".state.json"), "{not json");
    expect(listZerosSkills()[0]!.status).toBe("available");
    setZerosSkillEnabled(input.name, undefined, false);
    removeZerosSkill(input.name, undefined, skill.revision!);
    // Undo writes it back, and it comes back on.
    saveZerosSkill(input, undefined, null);
    expect(listZerosSkills()[0]!.status).toBe("available");
  });
  it("lists the built-in skills read-only beside Zeros skills without delivering them as Zeros skills", () => {
    const design = path.join(root, "builtin", "zeros-design", "SKILL.md");
    mkdirSync(path.dirname(design), { recursive: true });
    writeFileSync(design, "---\nname: zeros-design\ndescription: Design frames\n---\n\nUse frames.");
    const builtins = builtinZerosSkills([design, null, path.join(root, "missing", "SKILL.md")]);
    expect(builtins).toEqual([
      expect.objectContaining({
        id: "builtin:zeros-design",
        name: "zeros-design",
        description: "Design frames",
        body: "Use frames.",
        sourceId: "builtin",
        readOnly: true,
        status: "available",
        sourcePath: design,
      }),
    ]);
    saveZerosSkill(input, undefined, null);
    const inventory = nativeExtensionInventory(
      { category: "skills", provider: "zeros" },
      { builtinSkills: () => builtins },
    );
    expect(inventory.entries.map((entry) => entry.id)).toEqual([
      "review-changes",
      "builtin:zeros-design",
    ]);
    // Agents receive the same Zeros skills as before; built-ins arrive through their own path.
    expect(effectiveZerosSkills().map((skill) => skill.id)).toEqual(["review-changes"]);
    expect(resolveSpawnEnv(repo).env.ZEROS_PROMPTS_GENERAL).not.toContain("zeros:zeros-design");
  });
});

// The skill reader agents used before Customize listed problems, kept verbatim
// as the parity reference for what agents receive.
function previousReadSkillFile(file: string) {
  try {
    const raw = readBoundedUtf8FileSync(file, 128 * 1024).replace(/^\uFEFF/, "");
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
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
        fields[entry[1]!] = block.join(entry[2]!.startsWith(">") ? " " : "\n").trim();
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
      name:
        fields.name ||
        (path.basename(file) === "SKILL.md" ? path.basename(path.dirname(file)) : path.basename(file, ".md")),
      description: fields.description || "",
      body: raw.slice(match?.[0].length ?? 0).trim(),
      revision: createHash("sha256").update(raw).digest("hex"),
    };
  } catch {
    return null;
  }
}

function previousListSkills(repoRoot?: string): ExtensionEntry[] {
  const root = zerosSkillsRoot(repoRoot);
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 256)
    .flatMap((entry) => {
      if (!entry.isDirectory() && !entry.isSymbolicLink() && !(entry.isFile() && entry.name.endsWith(".md"))) return [];
      const file = entry.isFile() && entry.name.endsWith(".md") ? path.join(root, entry.name) : path.join(root, entry.name, "SKILL.md");
      const skill = previousReadSkillFile(file);
      if (!skill) return [];
      return [{ id: entry.name.replace(/\.md$/, ""), ...skill, sourcePath: file, status: "available" as const }];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function previousEffectiveSkills(repoRoot?: string): ExtensionEntry[] {
  const byId = new Map(previousListSkills().map((skill) => [skill.id, skill]));
  if (repoRoot) for (const skill of previousListSkills(repoRoot)) byId.set(skill.id, skill);
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function previousInstructions(repoRoot?: string): string {
  const skills = previousEffectiveSkills(repoRoot).slice(0, 64);
  if (!skills.length) return "";
  return (
    "Zeros skills are available to this session. When a skill is relevant or the user invokes /zeros:<name>, read its SKILL.md and follow its instructions using the tools available in this session.\n" +
    skills
      .map((skill) => JSON.stringify({ name: `zeros:${skill.id}`, description: skill.description.slice(0, 240), path: skill.sourcePath }))
      .join("\n")
  );
}
