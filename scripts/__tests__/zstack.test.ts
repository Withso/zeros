import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSkill, renderZstackFiles, zstackEntry, zstackSkills } from "../zstack/render.mjs";
import { readEvalCases, validateEvalCases } from "../zstack/evals.mjs";
import { checkGeneratedDocs } from "../design-system/build-design-docs.mjs";

const root = process.cwd();

describe("zstack pack", () => {
  it("ships the Z0 skills with valid frontmatter", () => {
    expect(zstackSkills(root).map(skill => skill.name)).toEqual(
      ["zstack", "zstack-comments", "zstack-correct", "zstack-drive", "zstack-eval", "zstack-learn", "zstack-reflect", "zstack-review", "zstack-verify"]);
    expect(zstackSkills(root).filter(skill => skill.invocation === "user").map(skill => skill.name)).toEqual(
      ["zstack-correct", "zstack-reflect"]);
    expect(zstackSkills(root).filter(skill => skill.invocation === "model").map(skill => skill.name)).toEqual(["zstack"]);
  });

  it("renders every skill for Claude, Codex/Zeros and Cursor", () => {
    const files = renderZstackFiles(root);
    for (const { name, invocation } of zstackSkills(root)) {
      expect(files[`.claude/skills/${name}/SKILL.md`]).toContain(`name: ${name}`);
      expect(files[`.agents/skills/${name}/SKILL.md`]).toContain(`name: ${name}`);
      expect(files[`.agents/skills/${name}/agents/openai.yaml`]).toBe(
        `policy:\n  allow_implicit_invocation: ${invocation === "model"}\n`);
      if (invocation === "model")
        expect(files[`.cursor/rules/${name}.mdc`]).toMatch(/^---\ndescription: .+\nglobs: .+\nalwaysApply: false\n---/);
      else {
        expect(files[`.claude/skills/${name}/SKILL.md`]).toContain("disable-model-invocation: true");
        expect(files[`.cursor/rules/${name}.mdc`]).toMatch(/^---\ndescription:\nglobs:\nalwaysApply: false\n---/);
      }
    }
  });

  it("uses one shared loop, distinct host entry points, and a portable fallback", () => {
    const files = renderZstackFiles(root);
    const shared = zstackSkills(root).find(skill => skill.name === "zstack")!.body;
    for (const host of ["claude", "codex", "cursor"]) {
      const entry = zstackEntry(host);
      expect(files[entry]).toContain(shared);
      expect(files[entry]).toContain(`--host ${host}`);
    }
    expect(zstackEntry("devin")).toBe("agents/zstack/skills/zstack/SKILL.md");
    expect(zstackEntry("portable")).toBe(zstackEntry("devin"));
    expect(() => zstackEntry("unknown-host")).toThrow("zstack_input_invalid");
  });

  it("applies concise-comment guidance on ordinary task and feature routes", () => {
    const files = renderZstackFiles(root);
    const guidance = [
      "comments are claims",
      "comment-check each diff", "even without `zstack-comments`", "functional/generated/tool/legal comments",
      "type/lint directives", "security or trust boundary", "compatibility contract",
      "ordering, concurrency or lifecycle requirement", "external platform, provider, protocol or browser quirk",
      "concrete constraint behind a deliberate surprise", "state it once where the decision is made",
      "never narrate code, history or dividers", "touch it, clean it: only comments attached to code you edit",
    ];
    const entries = ["portable", "devin"].map(host => readFileSync(join(root, zstackEntry(host)), "utf8"));
    for (const host of ["claude", "codex", "cursor"]) {
      const path = zstackEntry(host), rendered = files[path];
      expect(rendered).toBeDefined();
      if (rendered === undefined) throw new Error(`Missing rendered Zstack entry: ${path}`);
      entries.push(rendered, readFileSync(join(root, path), "utf8"));
    }
    for (const entry of entries) {
      for (const phrase of guidance) expect(entry.toLowerCase()).toContain(phrase);
    }
    const feature = readFileSync(join(root, "agents/zstack/playbooks/feature.md"), "utf8").replace(/\s+/g, " ").toLowerCase();
    for (const phrase of ["cold-scan added or changed comments", "functional, generated, tool and legal comments",
      "type and lint directives", "security, lifecycle, concurrency and compatibility rationale"])
      expect(feature).toContain(phrase);
    expect(feature).toContain("whether or not you invoke `zstack-comments`");
  });

  it("routes review and end-of-loop learning without implicit helper invocation", () => {
    const files = renderZstackFiles(root), skills = zstackSkills(root);
    const router = skills.find(skill => skill.name === "zstack")!.body;
    for (const host of ["portable", "devin", "claude", "codex", "cursor"]) {
      const entry = files[zstackEntry(host)] ?? router;
      expect(entry).toMatch(/^4\. .*Read `agents\/zstack\/skills\/zstack-review\/SKILL\.md`, run the full review/m);
      expect(entry).toMatch(/^7\. .*read `agents\/zstack\/skills\/zstack-learn\/SKILL\.md`/m);
    }
    for (const name of ["zstack-review", "zstack-learn"])
      expect(skills.find(skill => skill.name === name)?.invocation).toBe("router");
  });

  it("keeps user-invoked skills out of every host's automatic selection", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const temp = mkdtempSync(join(tmpdir(), "zstack-skills-"));
    const write = (name: string, extra: string) => {
      mkdirSync(join(temp, "agents/zstack/skills", name), { recursive: true });
      writeFileSync(join(temp, "agents/zstack/skills", name, "SKILL.md"),
        `---\nname: ${name}\ndescription: "Does ${name}."\n${extra}---\n\n# ${name}\n`);
    };
    write("zstack-auto", "globs: \"scripts/**\"\n");
    write("zstack-manual", "invocation: user\n");
    const files = renderZstackFiles(temp);
    expect(files[".claude/skills/zstack-manual/SKILL.md"]).toMatch(
      /^---\nname: zstack-manual\ndescription: "Does zstack-manual."\ndisable-model-invocation: true\n---\n/);
    expect(files[".agents/skills/zstack-manual/SKILL.md"]).toBe(files[".claude/skills/zstack-manual/SKILL.md"]);
    expect(files[".agents/skills/zstack-manual/agents/openai.yaml"]).toBe("policy:\n  allow_implicit_invocation: false\n");
    expect(files[".cursor/rules/zstack-manual.mdc"]).toMatch(/^---\ndescription:\nglobs:\nalwaysApply: false\n---\n\n<!-- GENERATED/);
    expect(files[".claude/skills/zstack-auto/SKILL.md"]).not.toContain("disable-model-invocation");
    expect(files[".agents/skills/zstack-auto/agents/openai.yaml"]).toBe("policy:\n  allow_implicit_invocation: true\n");
    expect(files[".cursor/rules/zstack-auto.mdc"]).toMatch(/^---\ndescription: "Does zstack-auto."\nglobs: scripts\/\*\*\nalwaysApply: false\n---/);
  });

  it("keeps the generated copies current (check:ui)", () => {
    expect(checkGeneratedDocs(root).filter(violation => violation.file.includes("zstack"))).toEqual([]);
  });

  it("refuses malformed canonical skills", () => {
    expect(() => parseSkill("no frontmatter", "x")).toThrow(/frontmatter/);
    expect(() => parseSkill("---\nname: other\ndescription: d\n---\n\nbody", "x")).toThrow(/name must match/);
    expect(() => parseSkill("---\nname: zstack-x\n---\n\nbody", "x")).toThrow(/description is required/);
    expect(() => parseSkill("---\nname: zstack-x\ndescription: d\ninvocation: never\n---\n\nbody", "x")).toThrow(/invocation must be model, router or user/);
    expect(() => parseSkill("---\nname: zstack-x\ndescription: d\ninvocaton: user\n---\n\nbody", "x")).toThrow(/unknown frontmatter field invocaton/);
  });

  it("has valid eval cases and rejects malformed ones", () => {
    expect(validateEvalCases(readEvalCases(root))).toEqual([]);
    const bad = { schema: "zeros.zstack-evals/v1", cases: [
      { id: "Bad_ID", kind: "guess", area: "", fixedBy: "abc", symptom: "s", rule: "r", check: "c", extra: true },
    ] };
    expect(validateEvalCases(bad)).toEqual(expect.arrayContaining([
      expect.stringMatching(/id must be kebab-case/), expect.stringMatching(/kind must be/),
      expect.stringMatching(/fixedBy must be/), expect.stringMatching(/area is required/), expect.stringMatching(/unknown fields extra/),
    ]));
  });

  it("reads one-case-per-file eval cases and flags a file whose id does not match its name", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, cpSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const temp = mkdtempSync(join(tmpdir(), "zstack-evals-"));
    mkdirSync(join(temp, "agents/zstack/evals/cases"), { recursive: true });
    cpSync(join(root, "agents/zstack/evals/cases.json"), join(temp, "agents/zstack/evals/cases.json"));
    const entry = { id: "new-case", kind: "replay", area: "zstack", fixedBy: "pr:1", symptom: "s", rule: "r", check: "c" };
    writeFileSync(join(temp, "agents/zstack/evals/cases/new-case.json"), JSON.stringify(entry));
    writeFileSync(join(temp, "agents/zstack/evals/cases/wrong-name.json"), JSON.stringify({ ...entry, id: "other" }));
    const cases = readEvalCases(temp).cases;
    expect(cases.some((c: { id: string }) => c.id === "new-case")).toBe(true);
    expect(validateEvalCases(readEvalCases(temp))).toEqual([expect.stringMatching(/file-name-mismatch:wrong-name\.json.*kebab-case/)]);
  });

  it("accepts a pending fixedBy only when explicitly allowed", () => {
    const pending = { schema: "zeros.zstack-evals/v1", cases: [
      { id: "pending-case", kind: "replay", area: "zstack", fixedBy: "pending", symptom: "s", rule: "r", check: "c" },
    ] };
    expect(validateEvalCases(pending)).toEqual([expect.stringMatching(/fixedBy must be a full commit SHA or pr:<number>$/)]);
    expect(validateEvalCases(pending, { allowPending: true })).toEqual([]);
  });
});
