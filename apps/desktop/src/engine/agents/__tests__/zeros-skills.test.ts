import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
} from "../zeros-skills";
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
    root = mkdtempSync(path.join(os.tmpdir(), "zeros-skills-"));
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
  it("lists a broken SKILL.md as invalid with its parse error and never delivers it to agents", () => {
    const good = saveZerosSkill(input, undefined, null);
    const unclosed = path.join(root, "user", "skills", "unclosed", "SKILL.md");
    mkdirSync(path.dirname(unclosed), { recursive: true });
    writeFileSync(unclosed, "---\nname: unclosed\ndescription: Missing end\n\nBody");
    const large = path.join(root, "user", "skills", "large", "SKILL.md");
    mkdirSync(path.dirname(large), { recursive: true });
    writeFileSync(large, "x".repeat(129 * 1024));
    const listed = listZerosSkills();
    expect(listed.map((skill) => [skill.id, skill.status])).toEqual([
      ["large", "invalid"],
      ["review-changes", "available"],
      ["unclosed", "invalid"],
    ]);
    const broken = listed.find((skill) => skill.id === "unclosed")!;
    expect(broken).toMatchObject({
      name: "unclosed",
      sourcePath: unclosed,
      statusDetail: "The front matter has no closing ---.",
    });
    // A readable broken file keeps its text and revision so it can be repaired here.
    expect(broken.body).toContain("Missing end");
    expect(broken.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(listed.find((skill) => skill.id === "large")).toMatchObject({
      statusDetail: "SKILL.md is larger than 128 KB.",
    });
    expect(listed.find((skill) => skill.id === "large")!.revision).toBeUndefined();
    expect(effectiveZerosSkills()).toEqual([good]);
    const prompt = resolveSpawnEnv(repo).env.ZEROS_PROMPTS_GENERAL ?? "";
    expect(prompt).toContain(good.sourcePath);
    expect(prompt).not.toContain("unclosed");
    expect(prompt).not.toContain(large);
    // Repairing saves a well-formed file over the broken one.
    const repaired = saveZerosSkill(
      { name: "unclosed", description: "Fixed", body: "Body" },
      undefined,
      broken.revision!,
    );
    expect(repaired.status).toBe("available");
    expect(listZerosSkills().find((skill) => skill.id === "unclosed")?.status).toBe("available");
  });
  it("falls back to the user skill when a repository override is broken", () => {
    const user = saveZerosSkill(input, undefined, null);
    const file = path.join(repo, ".zeros", "skills", input.name, "SKILL.md");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "---\nname: broken");
    expect(listZerosSkills(repo)[0]).toMatchObject({ id: input.name, status: "invalid" });
    expect(effectiveZerosSkills(repo)).toEqual([user]);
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
