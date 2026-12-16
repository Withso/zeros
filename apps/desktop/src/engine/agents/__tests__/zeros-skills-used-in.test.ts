import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  builtinZerosSkillEnabled,
  builtinZerosSkills,
  deliveredDesignSkillFile,
  deliveredDesignSkillPackage,
  deliveredLocalCliSkillFile,
  effectiveZerosSkills,
  listZerosSkills,
  removeZerosSkill,
  saveZerosSkill,
  setBuiltinZerosSkillEnabled,
  setZerosSkillUsedIn,
  zerosSkillsRoot,
} from "../zeros-skills";
import { designSkillFile, designSkillPackage } from "../../design/design-skill";
import { localCliSkillFile } from "../../local-orchestration/skill";
import { personalRepoRoot } from "../../settings/personal-repo";
import { resolveSpawnEnv } from "../../settings/spawn-env";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, stdio: "ignore" });

describe("Zeros skills: repositories, Used in and built-ins", () => {
  let root: string, repo: string, other: string;
  const input = { name: "release-notes", description: "Draft release notes", body: "Read the merged PRs." };
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "zeros-skills-used-in-"));
    repo = path.join(root, "repo");
    other = path.join(root, "other");
    for (const folder of [repo, other]) {
      mkdirSync(folder);
      git(folder, "init", "-q");
      git(folder, "commit", "-q", "--allow-empty", "-m", "init");
    }
    process.env.ZEROS_USER_SETTINGS_DIR = path.join(root, "user");
  });
  afterEach(() => {
    delete process.env.ZEROS_USER_SETTINGS_DIR;
    rmSync(root, { recursive: true, force: true });
  });

  it("delivers a repository's skills to a chat in a linked worktree of it", () => {
    const local = saveZerosSkill({ ...input, name: "review-ui", description: "Review UI" }, repo, null);
    const worktree = path.join(root, "worktree");
    git(repo, "worktree", "add", "-q", worktree);
    const prompt = resolveSpawnEnv(worktree).env.ZEROS_PROMPTS_GENERAL ?? "";
    expect(prompt).toContain("zeros:review-ui");
    expect(prompt).toContain(local.sourcePath);
    // Another repository doesn't get it.
    expect(resolveSpawnEnv(other).env.ZEROS_PROMPTS_GENERAL ?? "").not.toContain("zeros:review-ui");
  });

  it("lists a skill's Used in and delivers it only to chats in those repositories", () => {
    saveZerosSkill(input, undefined, null);
    saveZerosSkill({ ...input, name: "changelog" }, undefined, null);
    expect(listZerosSkills().map((skill) => skill.usedIn)).toEqual([undefined, undefined]);

    setZerosSkillUsedIn(input.name, [repo]);
    const key = personalRepoRoot(repo);
    expect(listZerosSkills().find((skill) => skill.id === input.name)?.usedIn).toEqual([key]);
    expect(effectiveZerosSkills(repo).map((skill) => skill.id)).toEqual(["changelog", input.name]);
    expect(effectiveZerosSkills(other).map((skill) => skill.id)).toEqual(["changelog"]);
    // A chat outside any repository gets only the skills for every repository.
    expect(effectiveZerosSkills().map((skill) => skill.id)).toEqual(["changelog"]);
    expect(resolveSpawnEnv(other).env.ZEROS_PROMPTS_GENERAL).not.toContain(`zeros:${input.name}`);
    expect(resolveSpawnEnv(repo).env.ZEROS_PROMPTS_GENERAL).toContain(`zeros:${input.name}`);
    // A linked worktree is the same repository.
    const worktree = path.join(root, "worktree");
    git(repo, "worktree", "add", "-q", worktree);
    expect(resolveSpawnEnv(worktree).env.ZEROS_PROMPTS_GENERAL).toContain(`zeros:${input.name}`);
    expect(JSON.parse(readFileSync(path.join(zerosSkillsRoot(), ".state.json"), "utf8"))).toEqual({
      off: [],
      usedIn: { [input.name]: [key] },
    });

    // Every repository again.
    setZerosSkillUsedIn(input.name, null);
    expect(listZerosSkills().find((skill) => skill.id === input.name)?.usedIn).toBeUndefined();
    expect(effectiveZerosSkills(other).map((skill) => skill.id)).toEqual(["changelog", input.name]);
  });

  it("refuses Used in for a missing skill or with no repositories, and forgets it when the skill is removed", () => {
    expect(() => setZerosSkillUsedIn("missing", [repo])).toThrow(/isn’t in this library/);
    const skill = saveZerosSkill(input, undefined, null);
    expect(() => setZerosSkillUsedIn(input.name, [])).toThrow(/at least one repository/);
    setZerosSkillUsedIn(input.name, [repo, repo]);
    expect(listZerosSkills()[0]!.usedIn).toEqual([personalRepoRoot(repo)]);
    removeZerosSkill(input.name, undefined, skill.revision!);
    saveZerosSkill(input, undefined, null);
    expect(listZerosSkills()[0]!.usedIn).toBeUndefined();
  });

  it("ignores a damaged Used in entry instead of hiding the skill", () => {
    saveZerosSkill(input, undefined, null);
    writeFileSync(path.join(zerosSkillsRoot(), ".state.json"), JSON.stringify({ off: [], usedIn: { [input.name]: "nope" } }));
    expect(listZerosSkills()[0]!.usedIn).toBeUndefined();
    expect(effectiveZerosSkills(other).map((skill) => skill.id)).toEqual([input.name]);
  });

  it("turns a built-in skill off and on: listed as off, and its delivery checks the switch", () => {
    const design = path.join(root, "builtin", "zeros-design", "SKILL.md");
    mkdirSync(path.dirname(design), { recursive: true });
    writeFileSync(design, "---\nname: zeros-design\ndescription: Design frames\n---\n\nUse frames.");
    expect(builtinZerosSkillEnabled("zeros-design")).toBe(true);
    setBuiltinZerosSkillEnabled("zeros-design", false, [design]);
    expect(builtinZerosSkillEnabled("zeros-design")).toBe(false);
    expect(builtinZerosSkills([design])[0]!.status).toBe("disabled");
    // Turning a built-in off leaves your skill of the same name alone.
    saveZerosSkill({ ...input, name: "zeros-design" }, undefined, null);
    expect(effectiveZerosSkills().map((skill) => skill.id)).toEqual(["zeros-design"]);
    expect(JSON.parse(readFileSync(path.join(zerosSkillsRoot(), ".state.json"), "utf8"))).toEqual({
      off: [],
      builtinOff: ["zeros-design"],
    });
    // Chats get no Design skill package or SKILL.md pointer while it's off.
    expect(deliveredDesignSkillPackage()).toBeNull();
    expect(deliveredDesignSkillFile()).toBeNull();
    expect(deliveredLocalCliSkillFile()).toBe(localCliSkillFile());
    setBuiltinZerosSkillEnabled("zeros-design", true, [design]);
    expect(deliveredDesignSkillPackage()).toBe(designSkillPackage());
    expect(deliveredDesignSkillFile()).toBe(designSkillFile());
    expect(builtinZerosSkillEnabled("zeros-design")).toBe(true);
    expect(builtinZerosSkills([design])[0]!.status).toBe("available");
    expect(() => setBuiltinZerosSkillEnabled("missing", false, [design])).toThrow(/isn’t built into Zeros/);
  });
});
