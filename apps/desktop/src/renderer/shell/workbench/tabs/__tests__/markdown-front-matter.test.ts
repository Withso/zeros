import { describe, expect, it } from "vitest";

import { splitFrontMatter } from "../markdown-front-matter";

describe("Markdown front matter", () => {
  it("reads a skill's YAML header as properties and keeps the page body", () => {
    const parsed = splitFrontMatter([
      "---",
      "name: typescript-best-practices",
      "description: TypeScript best practices. Use when reading or editing any .ts or .tsx file.",
      'paths: ["**/*.ts", "**/*.tsx"]',
      "disable-model-invocation: true",
      "---",
      "# Rules",
      "",
    ].join("\n"));
    expect(parsed?.format).toBe("yaml");
    expect(parsed?.body).toBe("# Rules\n");
    expect(parsed?.properties).toEqual([
      { key: "name", value: { kind: "text", text: "typescript-best-practices" } },
      { key: "description", value: { kind: "text", text: "TypeScript best practices. Use when reading or editing any .ts or .tsx file." } },
      { key: "paths", value: { kind: "list", items: ["**/*.ts", "**/*.tsx"] } },
      { key: "disable-model-invocation", value: { kind: "boolean", value: true } },
    ]);
  });

  it("reads block lists, block text, dates, numbers, quotes and comments", () => {
    const parsed = splitFrontMatter([
      "---\r",
      "# a comment",
      "title: 'It''s here' # note",
      "date: 2026-12-08",
      "order: 3",
      "tags:",
      "  - checkout",
      "  - \"pay, ments\"",
      "summary: |",
      "  First line",
      "  Second line",
      "folded: >",
      "  one",
      "  two",
      "url: https://example.com/a#b",
      "empty:",
      "---\r",
      "Body",
    ].join("\n"));
    expect(parsed?.properties).toEqual([
      { key: "title", value: { kind: "text", text: "It's here" } },
      { key: "date", value: { kind: "date", text: "2026-12-08" } },
      { key: "order", value: { kind: "number", text: "3" } },
      { key: "tags", value: { kind: "list", items: ["checkout", "pay, ments"] } },
      { key: "summary", value: { kind: "text", text: "First line\nSecond line" } },
      { key: "folded", value: { kind: "text", text: "one two" } },
      { key: "url", value: { kind: "text", text: "https://example.com/a#b" } },
      { key: "empty", value: { kind: "text", text: "" } },
    ]);
    expect(parsed?.body).toBe("Body");
  });

  it("keeps a nested mapping's lines as one raw value", () => {
    const parsed = splitFrontMatter("---\nname: x\nmetadata:\n  owner: docs\n  level: 2\n---\n");
    expect(parsed?.properties).toEqual([
      { key: "name", value: { kind: "text", text: "x" } },
      { key: "metadata", value: { kind: "raw", text: "owner: docs\nlevel: 2" } },
    ]);
  });

  it("reads a TOML header, tables as raw TOML", () => {
    const parsed = splitFrontMatter('+++\ntitle = "Multi-currency"\ndate = 2026-12-08\ndraft = false\ntags = ["a", "b"]\n[extra]\nk = 1\n+++\n\n# Page');
    expect(parsed?.format).toBe("toml");
    expect(parsed?.properties).toEqual([
      { key: "title", value: { kind: "text", text: "Multi-currency" } },
      { key: "date", value: { kind: "date", text: "2026-12-08" } },
      { key: "draft", value: { kind: "boolean", value: false } },
      { key: "tags", value: { kind: "list", items: ["a", "b"] } },
      { key: "extra", value: { kind: "raw", text: "k = 1" } },
    ]);
    expect(parsed?.body).toBe("\n# Page");
  });

  it("shows an unreadable TOML header as code", () => {
    expect(splitFrontMatter("+++\nnot toml\n+++\nBody")?.properties).toBeNull();
  });

  it("leaves a thematic break, an unclosed fence and ordinary pages alone", () => {
    expect(splitFrontMatter("---\nSome prose here.\n---\n")).toBeNull();
    expect(splitFrontMatter("---\nname: x\n")).toBeNull();
    expect(splitFrontMatter("# Title\n---\nname: x\n---\n")).toBeNull();
    expect(splitFrontMatter("")).toBeNull();
  });
});
