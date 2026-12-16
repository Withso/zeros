import { describe, expect, it } from "vitest";

import {
  CodexCommandOutputTails,
  MAX_CODEX_OUTPUT_ROUTES,
  MAX_CODEX_OUTPUT_TAIL_CHARS,
  MAX_CODEX_OUTPUT_TAILS,
} from "../background-output";

describe("Codex command output tails", () => {
  it("reads only routed tasks and appends deltas in order", () => {
    const tails = new CodexCommandOutputTails();
    tails.append("thread", "item", "ready ");
    expect(tails.read("task")).toBeUndefined();
    tails.route("task", "thread", "item");
    tails.append("thread", "item", "on :3000\n");
    expect(tails.read("task")).toEqual({ output: "ready on :3000\n", totalBytes: 15, truncated: false });
  });

  it("returns an empty tail for a routed task that printed nothing", () => {
    const tails = new CodexCommandOutputTails();
    tails.route("task", "thread", "item");
    expect(tails.read("task")).toEqual({ output: "", totalBytes: 0, truncated: false });
  });

  it("keys items by thread so a child thread's item id cannot leak", () => {
    const tails = new CodexCommandOutputTails();
    tails.route("task", "parent", "item");
    tails.append("child", "item", "child output");
    expect(tails.read("task")?.output).toBe("");
  });

  it("keeps only the newest part and counts every byte", () => {
    const tails = new CodexCommandOutputTails();
    tails.route("task", "thread", "item");
    tails.append("thread", "item", "é".repeat(MAX_CODEX_OUTPUT_TAIL_CHARS));
    tails.append("thread", "item", "tail");
    const read = tails.read("task")!;
    expect(read.output).toHaveLength(MAX_CODEX_OUTPUT_TAIL_CHARS);
    expect(read.output.endsWith("étail")).toBe(true);
    expect(read.totalBytes).toBe(MAX_CODEX_OUTPUT_TAIL_CHARS * 2 + 4);
    expect(read.truncated).toBe(true);
  });

  it("never starts the tail on half of a surrogate pair", () => {
    const tails = new CodexCommandOutputTails();
    tails.route("task", "thread", "item");
    tails.append("thread", "item", "😀".repeat(MAX_CODEX_OUTPUT_TAIL_CHARS));
    tails.append("thread", "item", "x");
    const code = tails.read("task")!.output.charCodeAt(0);
    expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
  });

  it("drops the least recently written item and reports it as gone", () => {
    const tails = new CodexCommandOutputTails();
    tails.route("old", "thread", "item-old");
    tails.route("busy", "thread", "item-busy");
    tails.append("thread", "item-old", "old");
    tails.append("thread", "item-busy", "busy");
    for (let index = 0; index < MAX_CODEX_OUTPUT_TAILS - 1; index += 1) {
      tails.append("thread", `item-${index}`, "x");
      tails.append("thread", "item-busy", ".");
    }
    expect(tails.read("old")).toBeUndefined();
    expect(tails.read("busy")?.output.startsWith("busy")).toBe(true);
    tails.append("thread", "item-old", "again");
    expect(tails.read("old")).toEqual({ output: "again", totalBytes: 5, truncated: true });
  });

  it("bounds task routes", () => {
    const tails = new CodexCommandOutputTails();
    for (let index = 0; index <= MAX_CODEX_OUTPUT_ROUTES; index += 1) {
      tails.route(`task-${index}`, "thread", `item-${index}`);
    }
    expect(tails.read("task-0")).toBeUndefined();
    expect(tails.read(`task-${MAX_CODEX_OUTPUT_ROUTES}`)).toBeDefined();
  });
});
