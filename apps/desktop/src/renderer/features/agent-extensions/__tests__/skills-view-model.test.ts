import { describe, expect, it } from "vitest";
import type { ExtensionEntry } from "@zeros/protocol/agent-extensions";

import { copyInput, copyName, frontMatter, skillDraftError, skillLists, skillMetadata, skillLocation, skillRowLine, skillWhere, toggleUsedIn, usedInChoices, usedInLabel } from "../customize/skills-view-model";

const entry = (id: string, extra: Partial<ExtensionEntry> = {}): ExtensionEntry => ({
  id, name: id, description: `${id} description`, sourcePath: `/Users/me/.zeros/skills/${id}/SKILL.md`, status: "available", ...extra,
});

describe("the Skills tab view model", () => {
  const zeros = {
    entries: [
      entry("review"),
      entry("broken", { warning: "Front matter isn’t closed.", description: "", body: "---\nname: broken", revision: "r1" }),
      entry("large", { status: "invalid", statusDetail: "SKILL.md is larger than 128 KB.", description: "" }),
      entry("builtin:zeros-design", { name: "zeros-design", sourceId: "builtin", readOnly: true, sourcePath: "/App/zeros-design/SKILL.md" }),
      entry("alpha"),
    ],
    warnings: [],
  };
  const claude = { entries: [entry("/Users/me/.claude/skills/pdf/SKILL.md", { name: "pdf", description: "Read PDFs", status: "configured", body: "Use pdftotext." })], warnings: [] };

  it("groups Needs attention, your skills, Built in and From other tools", () => {
    const lists = skillLists(zeros, [{ provider: "claude", inventory: claude }, { provider: "codex", inventory: undefined }]);
    expect(lists.attention.map((row) => [row.key, row.invalid])).toEqual([["mine:broken", false], ["mine:large", true]]);
    expect(lists.mine.map((row) => row.key)).toEqual(["mine:alpha", "mine:review"]);
    expect(lists.builtIn.map((row) => [row.key, row.readOnly, row.source])).toEqual([["builtin:builtin:zeros-design", true, "Built into Zeros"]]);
    expect(lists.other.map((row) => [row.entry.name, row.tool, row.source, row.readOnly])).toEqual([["pdf", "Claude Code", "From Claude Code", true]]);
    expect(skillRowLine(lists.attention[0]!)).toBe("Front matter isn’t closed.");
    // The row says agents skip it; the drawer says why (Cust-Skills-More #3).
    expect(skillRowLine(lists.attention[1]!)).toBe("SKILL.md can’t be read");
    expect(skillRowLine(lists.other[0]!)).toBe(`From Claude Code · ${skillLocation(lists.other[0]!.entry.sourcePath)}`);
  });

  it("lists the repository's .zeros/skills first under Also on this computer, saying which override yours (Set-Prop-customize-skills)", () => {
    const repository = { entries: [
      entry("review", { sourcePath: "/r/.zeros/skills/review/SKILL.md" }),
      entry("review-ui", { sourcePath: "/r/.zeros/skills/review-ui/SKILL.md" }),
      entry("alpha", { status: "disabled", sourcePath: "/r/.zeros/skills/alpha/SKILL.md" }),
      entry("builtin:zeros-design", { name: "zeros-design", sourceId: "builtin", readOnly: true }),
    ], warnings: [] };
    const lists = skillLists(zeros, [{ provider: "claude", inventory: claude }], repository);
    expect(lists.other.map((row) => [row.key, row.group, row.readOnly])).toEqual([
      ["repo:alpha", "repo", true], ["repo:review", "repo", true], ["repo:review-ui", "repo", true], ["other:claude:/Users/me/.claude/skills/pdf/SKILL.md", "other", true],
    ]);
    expect(lists.builtIn).toHaveLength(1);
    expect(skillRowLine(lists.other[1]!)).toBe("From Zeros · .zeros/skills, overrides yours for this repository");
    expect(skillRowLine(lists.other[2]!)).toBe("From Zeros · .zeros/skills");
    // Off in the repository, it doesn't take your skill's place.
    expect(skillRowLine(lists.other[0]!)).toBe("From Zeros · .zeros/skills");
    expect(skillWhere(lists.other[1]!, [])).toBe("Zeros");
    expect(skillMetadata(lists.other[1]!)).toEqual([
      { label: "Source", value: "From this repository" },
      { label: "Stored at", value: "/r/.zeros/skills/review/SKILL.md", mono: true, title: "/r/.zeros/skills/review/SKILL.md" },
      { label: "Identifier", value: "zeros:review", mono: true },
    ]);
  });

  it("says where each skill is used: Used in for yours, the Design tab for zeros-design (Set-Prop-customize-skills)", () => {
    const repositories = [{ repoRoot: "/code/0kit", name: "0kit" }, { repoRoot: "/code/atlanta", name: "atlanta" }];
    const lists = skillLists({ entries: [entry("a"), entry("b", { usedIn: ["/code/0kit"] }), entry("c", { usedIn: ["/code/0kit", "/gone/old"] }), entry("d", { usedIn: ["/1", "/2", "/3"] }),
      entry("builtin:zeros-design", { name: "zeros-design", readOnly: true, sourceId: "builtin" }), entry("builtin:zeros-local-cli", { name: "zeros-local-cli", readOnly: true, sourceId: "builtin" })], warnings: [] }, []);
    expect(lists.mine.map((row) => skillWhere(row, repositories))).toEqual(["All repositories", "0kit", "0kit and old", "3 repositories"]);
    expect(lists.builtIn.map((row) => skillWhere(row, repositories))).toEqual(["Design tab", "All repositories"]);
    expect(usedInLabel(undefined, repositories)).toBe("All repositories");
    expect(usedInChoices(["/code/atlanta", "/gone/old"], repositories)).toEqual([
      { repoRoot: "/code/0kit", label: "0kit", used: false },
      { repoRoot: "/code/atlanta", label: "atlanta", used: true },
      { repoRoot: "/gone/old", label: "old", used: true },
    ]);
    expect(toggleUsedIn(undefined, "/code/0kit", true)).toEqual(["/code/0kit"]);
    expect(toggleUsedIn(["/code/0kit"], "/code/atlanta", true)).toEqual(["/code/0kit", "/code/atlanta"]);
    // Unticking the last one uses it in every repository again.
    expect(toggleUsedIn(["/code/0kit"], "/code/0kit", false)).toBeNull();
  });

  it("puts Metadata in order: Source for a read-only skill, Stored at, Identifier", () => {
    const lists = skillLists(zeros, []);
    // Yours: where it's stored, with ~ for home, and what agents call it (Cust-Skills-More #3).
    expect(skillMetadata(lists.mine[1]!)).toEqual([
      { label: "Stored at", value: "~/.zeros/skills/review/SKILL.md", mono: true, title: "/Users/me/.zeros/skills/review/SKILL.md" },
      { label: "Identifier", value: "zeros:review", mono: true },
    ]);
    // Another tool's: found there (Cust-Skills-More #2).
    expect(skillMetadata(skillLists(zeros, [{ provider: "claude", inventory: { entries: [{ id: "pdf", name: "pdf", description: "", sourcePath: "/Users/me/.claude/skills/pdf/SKILL.md", status: "configured" }], warnings: [] } }]).other[0]!)[0])
      .toEqual({ label: "Source", value: "Found in Claude Code" });
    // Built in: inside the app (Cust-Skills-More #1).
    expect(skillMetadata(lists.builtIn[0]!)).toEqual([
      { label: "Source", value: "Built into Zeros" },
      { label: "Stored at", value: "Inside the app", mono: true, title: "/App/zeros-design/SKILL.md" },
      { label: "Identifier", value: "zeros-design", mono: true },
    ]);
  });

  it("picks the front matter out of a SKILL.md's text, closed or not", () => {
    expect(frontMatter("---\nname: x\ndescription: y\n---\n\nBody")).toBe("---\nname: x\ndescription: y\n---");
    expect(frontMatter("---\nname: release-notes\ndescription: Draft\n\nSummarize.")).toBe("---\nname: release-notes\ndescription: Draft");
    expect(frontMatter("No front matter")).toBeNull();
    expect(frontMatter(undefined)).toBeNull();
    expect(frontMatter(`---\n${Array.from({ length: 20 }, (_, i) => `k${i}: v`).join("\n")}`)?.split("\n")).toHaveLength(8);
  });

  it("names a copy within the Zeros rules and away from taken names", () => {
    expect(copyName("My Plugin:Review PDFs!", new Set())).toBe("review-pdfs");
    expect(copyName("review", new Set(["review", "review-2"]))).toBe("review-3");
    expect(copyName("!!!", new Set())).toBe("skill");
    const [row] = skillLists(undefined, [{ provider: "claude", inventory: claude }]).other;
    expect(copyInput(row!, new Set(["pdf"]))).toEqual({ input: { name: "pdf-2", description: "Read PDFs", body: "Use pdftotext." } });
    expect(copyInput({ ...row!, entry: { ...row!.entry, description: "" } }, new Set())).toMatchObject({ input: { description: "Copied from Claude Code" } });
    expect(copyInput({ ...row!, entry: { ...row!.entry, body: undefined } }, new Set())).toEqual({ error: "Its instructions are too long to copy." });
  });

  it("reports a draft's first problem on its field", () => {
    expect(skillDraftError({ name: "Bad Name", description: "x", body: "y" })).toEqual({ field: "name", message: "Use lowercase letters, numbers, and hyphens." });
    expect(skillDraftError({ name: "ok", description: " ", body: "y" })?.field).toBe("description");
    expect(skillDraftError({ name: "ok", description: "x", body: "y" })).toBeNull();
  });
});

describe("skillLocation", () => {
  it("names the folder that holds the skill, with ~ for home", () => {
    expect(skillLocation("/Users/me/.claude/skills/pdf/SKILL.md")).toBe("~/.claude/skills");
    expect(skillLocation("/home/me/.codex/skills/a/SKILL.md")).toBe("~/.codex/skills");
    expect(skillLocation("/repo/.zeros/skills/x/SKILL.md")).toBe("/repo/.zeros/skills");
    expect(skillLocation("C:\\Users\\me\\.claude\\skills\\pdf\\SKILL.md")).toBe("~/.claude/skills");
  });
});
