import { describe, expect, it } from "vitest";
import type { ExtensionEntry } from "@zeros/protocol/agent-extensions";

import { copyInput, copyName, frontMatter, skillDraftError, skillLists, skillMetadata, skillLocation, skillRowLine } from "../customize/skills-view-model";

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

  it("puts Metadata in order: Source for a read-only skill, Stored at, Identifier", () => {
    const lists = skillLists(zeros, []);
    // Yours: where it's stored, with ~ for home, and what agents call it (Cust-Skills-More #3).
    expect(skillMetadata(lists.mine[1]!)).toEqual([
      { label: "Stored at", value: "~/.zeros/skills/review/SKILL.md", mono: true, title: "/Users/me/.zeros/skills/review/SKILL.md" },
      { label: "Identifier", value: "zeros:review", mono: true },
    ]);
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
