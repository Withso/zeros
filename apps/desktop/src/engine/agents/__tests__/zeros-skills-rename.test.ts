import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  effectiveZerosSkills,
  listZerosSkills,
  renameZerosSkill,
  saveZerosSkill,
  setZerosSkillEnabled,
  zerosSkillsRoot,
} from "../zeros-skills";

describe("renaming a Zeros skill", () => {
  let root: string, repo: string;
  const input = { name: "release-notes", description: "Draft release notes", body: "Read the merged PRs." };
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "zeros-skills-rename-"));
    repo = path.join(root, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    process.env.ZEROS_USER_SETTINGS_DIR = path.join(root, "user");
  });
  afterEach(() => {
    delete process.env.ZEROS_USER_SETTINGS_DIR;
    rmSync(root, { recursive: true, force: true });
  });

  it("moves the folder with its supporting files, renames it in SKILL.md, and keeps it off", () => {
    const saved = saveZerosSkill(input, undefined, null);
    const folder = path.dirname(saved.sourcePath);
    writeFileSync(path.join(folder, "template.md"), "# Notes");
    setZerosSkillEnabled(input.name, undefined, false);
    const state = path.join(zerosSkillsRoot(), ".state.json");
    // Other state (a later PR's Used in, built-in switches) moves or stays as it is.
    writeFileSync(state, JSON.stringify({ off: [input.name], usedIn: { [input.name]: ["/r"] }, builtinOff: [input.name] }));

    const renamed = renameZerosSkill(input.name, "changelog", undefined, saved.revision!);
    expect(renamed).toMatchObject({ id: "changelog", name: "changelog", description: input.description, body: input.body, status: "disabled" });
    expect(renamed.sourcePath).toBe(path.join(zerosSkillsRoot(), "changelog", "SKILL.md"));
    expect(existsSync(folder)).toBe(false);
    expect(readFileSync(path.join(zerosSkillsRoot(), "changelog", "template.md"), "utf8")).toBe("# Notes");
    expect(readFileSync(renamed.sourcePath, "utf8")).toMatch(/^---\nname: "changelog"\ndescription: "Draft release notes"\n---/);
    expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({ off: ["changelog"], usedIn: { changelog: ["/r"] }, builtinOff: [input.name] });
    expect(listZerosSkills().map((skill) => [skill.id, skill.status])).toEqual([["changelog", "disabled"]]);
    // Undo: the same rename back, against the new revision.
    renameZerosSkill("changelog", input.name, undefined, renamed.revision!);
    expect(listZerosSkills().map((skill) => skill.id)).toEqual([input.name]);
  });

  it("refuses a name that's taken, a changed file, a bad name and a missing skill, changing nothing", () => {
    const saved = saveZerosSkill(input, undefined, null);
    saveZerosSkill({ ...input, name: "changelog" }, undefined, null);
    expect(() => renameZerosSkill(input.name, "changelog", undefined, saved.revision!)).toThrow("A skill named changelog already exists.");
    expect(() => renameZerosSkill(input.name, "Bad Name", undefined, saved.revision!)).toThrow();
    expect(() => renameZerosSkill(input.name, "other", undefined, "stale")).toThrow(/changed/);
    expect(() => renameZerosSkill("missing", "other", undefined, "r")).toThrow(/changed/);
    expect(listZerosSkills().map((skill) => skill.id)).toEqual(["changelog", input.name]);
    // A loose changelog.md file takes the name too.
    writeFileSync(path.join(zerosSkillsRoot(), "notes.md"), "---\nname: notes\ndescription: Notes\n---\n\nWrite.");
    expect(() => renameZerosSkill(input.name, "notes", undefined, saved.revision!)).toThrow("A skill named notes already exists.");
  });

  it("renames in a repository's library and refuses a link out of it", () => {
    const saved = saveZerosSkill(input, repo, null);
    const renamed = renameZerosSkill(input.name, "review-ui", repo, saved.revision!);
    expect(effectiveZerosSkills(repo).map((skill) => skill.id)).toEqual(["review-ui"]);
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, path.join(zerosSkillsRoot(repo), "linked"));
    expect(() => renameZerosSkill("review-ui", "linked", repo, renamed.revision!)).toThrow();
    expect(existsSync(path.join(zerosSkillsRoot(repo), "review-ui", "SKILL.md"))).toBe(true);
  });
});
