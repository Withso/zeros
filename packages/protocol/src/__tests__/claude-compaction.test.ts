import { describe, expect, it } from "vitest";

import { claudeCompactionContent, CLAUDE_COMPACTION_SUMMARY_LIMIT } from "../claude-compaction";

const texts = (raw: unknown) => claudeCompactionContent(raw).map((item) =>
  item.type === "content" && item.content.type === "text" ? item.content.text : item);

describe("claudeCompactionContent", () => {
  it.each([
    ["the summary alone", "<summary>\n1. Goal:\n   Ship it\n</summary>"],
    ["scratch work before it", "<analysis>\nLet me think.\n</analysis>\n\n<summary>\n1. Goal:\n   Ship it\n</summary>\n"],
    ["a closing tag left out", "<analysis>\nLet me think.\n</analysis>\n\n<summary>\n1. Goal:\n   Ship it\n"],
    ["scratch work never closed", "<analysis>\nLet me think.\n<summary>\n1. Goal:\n   Ship it\n</summary>"],
    ["scratch work never closed, the summary on its tag's line", "<analysis>\nLet me think.\n<summary>1. Goal:\n   Ship it</summary>"],
    ["no tags", "1. Goal:\n   Ship it\n"],
  ])("keeps only the useful part: %s", (_name, raw) => {
    expect(texts(raw)).toEqual(["1. Goal:\n   Ship it"]);
  });

  it("keeps tags the summary itself quotes", () => {
    expect(texts("<summary>\nWe parse <summary> and </summary> and <analysis>x</analysis>.\n\nNext: tests.\n</summary>"))
      .toEqual(["We parse <summary> and </summary> and <analysis>x</analysis>.\n\nNext: tests."]);
    expect(texts("Notes:\n<details><summary>Logs</summary>\nnone\n</details>"))
      .toEqual(["Notes:\n<details><summary>Logs</summary>\nnone\n</details>"]);
    expect(texts("Goal: keep this XML.\n<summary>\nexample\n</summary>\nNext: tests."))
      .toEqual(["Goal: keep this XML.\n<summary>\nexample\n</summary>\nNext: tests."]);
  });

  it.each([undefined, null, 42, {}, "", "  \n", "<summary>\n</summary>", "<analysis>only scratch</analysis>", "<analysis>\nonly scratch, cut off"])(
    "has nothing to show for %j", (raw) => {
      expect(claudeCompactionContent(raw)).toEqual([]);
    });

  it("keeps a summary at the limit whole", () => {
    const text = "a".repeat(CLAUDE_COMPACTION_SUMMARY_LIMIT);
    expect(texts(`<summary>${text}</summary>`)).toEqual([text]);
  });

  it("cuts a longer one without splitting a character and says so apart from its text", () => {
    const [kept, note, ...rest] = texts(`<summary>${"a".repeat(CLAUDE_COMPACTION_SUMMARY_LIMIT - 1)}😀 the end</summary>`);
    expect(kept).toBe("a".repeat(CLAUDE_COMPACTION_SUMMARY_LIMIT - 1));
    expect(note).toBe("The rest of this summary is too long to show here.");
    expect(rest).toEqual([]);
  });
});
