// Tests for the @-mention path model — the fuzzy ranking the file
// picker depends on. Pure functions, no DOM.

import { describe, it, expect } from "vitest";
import {
  buildAgentMentions,
  buildPathMentions,
  deriveWorkspaceEntries,
  detectMentionTrigger,
} from "../mentions";

const FILES = [
  "src/features/agent/agent-chat.tsx",
  "src/features/agent/mentions.ts",
  "src/engine/agents/registry.ts",
  "docs/how-auth-works.md",
  "README.md",
];

describe("deriveWorkspaceEntries", () => {
  it("emits every file plus each unique directory prefix", () => {
    const entries = deriveWorkspaceEntries(["src/features/agent/x.ts"]);
    const folders = entries
      .filter((e) => e.kind === "folder")
      .map((e) => e.path);
    const fileEntries = entries
      .filter((e) => e.kind === "file")
      .map((e) => e.path);
    expect(folders).toEqual(
      expect.arrayContaining(["src", "src/features", "src/features/agent"]),
    );
    expect(fileEntries).toEqual(["src/features/agent/x.ts"]);
  });

  it("dedupes shared directory prefixes", () => {
    const entries = deriveWorkspaceEntries([
      "a/b/one.ts",
      "a/b/two.ts",
      "a/c.ts",
    ]);
    const folders = entries
      .filter((e) => e.kind === "folder")
      .map((e) => e.path);
    // "a" and "a/b" appear once each despite multiple children.
    expect(folders.filter((f) => f === "a")).toHaveLength(1);
    expect(folders.filter((f) => f === "a/b")).toHaveLength(1);
  });

  it("preserves explicit empty folders without creating file duplicates", () => {
    expect(
      deriveWorkspaceEntries([
        ".context/",
        ".context/empty/",
        ".context/rollout.jsonl",
        ".context/rollout.jsonl",
      ]),
    ).toEqual([
      { path: ".context/rollout.jsonl", kind: "file" },
      { path: ".context", kind: "folder" },
      { path: ".context/empty", kind: "folder" },
    ]);
  });
});

describe("buildPathMentions", () => {
  const entries = deriveWorkspaceEntries(FILES);

  it("ranks a basename match above a path-only match", () => {
    const out = buildPathMentions(entries, "mentions", 8);
    expect(out[0].query).toBe("src/features/agent/mentions.ts");
    expect(out[0].kind).toBe("file");
  });

  it("matches fuzzily across path segments (subsequence)", () => {
    // "agentchat" is a subsequence of "agent/agent-chat" — should match.
    const out = buildPathMentions(entries, "agentchat", 8);
    expect(
      out.some((m) => m.query === "src/features/agent/agent-chat.tsx"),
    ).toBe(true);
  });

  it("fuzzy-matches filenames containing characters outside the BMP", () => {
    const out = buildPathMentions(
      deriveWorkspaceEntries([".context/🐈-rollout.jsonl"]),
      "🐈rollout",
    );
    expect(out[0]?.query).toBe(".context/🐈-rollout.jsonl");
  });

  it("wraps files in backticks and folders with a trailing slash", () => {
    const file = buildPathMentions(entries, "readme", 8)[0];
    expect(file.token).toBe("`README.md`");

    const folder = buildPathMentions(entries, "docs", 8).find(
      (m) => m.kind === "folder",
    );
    expect(folder?.token).toBe("`docs/`");
    expect(folder?.label).toBe("docs/");
  });

  it("returns no more than the limit, empty query included", () => {
    expect(buildPathMentions(entries, "", 3).length).toBeLessThanOrEqual(3);
  });

  it("leads the bare-@ view with files even in a folder-heavy tree", () => {
    // 10 distinct top-level folders, each holding one file. Under the old
    // folders-first ordering the empty-query early-out (first limit*3 = 9
    // entries) filled entirely with directory prefixes, so bare @ surfaced
    // NO files at all. Files-first ordering keeps files the primary result.
    const files = Array.from({ length: 10 }, (_, i) => `pkg${i}/index.ts`);
    const folderHeavy = deriveWorkspaceEntries(files);
    const bare = buildPathMentions(folderHeavy, "", 3);
    expect(bare).toHaveLength(3);
    expect(bare.every((m) => m.kind === "file")).toBe(true);
  });

  it("still matches a folder by name on a non-empty query", () => {
    // Files-first reorder must not regress folder discoverability: `@docs`
    // should still surface the docs/ directory prefix.
    const folder = buildPathMentions(entries, "docs", 8).find(
      (m) => m.kind === "folder",
    );
    expect(folder?.query).toBe("docs");
  });

  it("returns nothing for a query that matches no path", () => {
    expect(buildPathMentions(entries, "zzzznomatch", 8)).toEqual([]);
  });

  it("matches an explicitly typed dot-relative folder path", () => {
    const out = buildPathMentions(
      deriveWorkspaceEntries([
        ".context/",
        ".context/attachments/",
        ".context/attachments/my screenshot.png",
      ]),
      "./.context/attachments/",
    );
    expect(out[0]?.token).toBe("`.context/attachments/`");
    expect(out.some((item) => item.query.endsWith("my screenshot.png"))).toBe(
      true,
    );
  });
});

describe("detectMentionTrigger", () => {
  it("captures a path query that contains slashes", () => {
    const text = "look at @src/features";
    const t = detectMentionTrigger(text, text.length);
    expect(t).not.toBeNull();
    expect(t?.query).toBe("src/features");
  });

  it("does not trigger mid-word (email-style @)", () => {
    const text = "ping me@example";
    expect(detectMentionTrigger(text, text.length)).toBeNull();
  });
});

describe("buildAgentMentions", () => {
  const agents = [
    { name: "general-purpose", description: "Researches questions" },
    { name: "reviewer", description: "Reviews a diff\nThoroughly." },
    { name: "code-reviewer", description: "" },
  ];
  it("lists agents whose name holds the query, closest first", () => {
    expect(buildAgentMentions(agents, "rev").map(item => item.label)).toEqual(["reviewer", "code-reviewer"]);
    expect(buildAgentMentions(agents, "rev")[0]).toMatchObject({
      kind: "agent", hint: "Reviews a diff", token: "use the reviewer agent",
    });
  });
  it("stays out of a bare @ and an unmatched query", () => {
    expect(buildAgentMentions(agents, "")).toEqual([]);
    expect(buildAgentMentions(agents, "zzz")).toEqual([]);
  });
});
