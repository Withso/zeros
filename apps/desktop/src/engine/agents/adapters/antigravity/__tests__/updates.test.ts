import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { enrichAntigravityUpdate } from "../updates";

const nativeId = "13500da3-bfbf-4fe3-9fa1-4917c165cfbd";
const home = "/fixture/home";
const target = join(
  home,
  ".gemini",
  "antigravity-cli",
  "brain",
  nativeId,
  "implementation_plan.md",
);
function plan(path = target) {
  return {
    sessionUpdate: "tool_call_update",
    name: "write_file",
    status: "completed",
    rawInput: {
      Path: path,
      Content: "# Native plan",
      ArtifactMetadata: { UserFacing: true },
    },
    content: [{ type: "diff", path, newText: "# Final plan" }],
  };
}

describe("Antigravity tool enrichment", () => {
  it("preserves the diff and embeds the final Markdown from the bound session's completed write", () => {
    const update = plan();
    enrichAntigravityUpdate(update, nativeId, home);
    expect(update.content).toEqual([
      { type: "diff", path: target, newText: "# Final plan" },
      {
        type: "content",
        content: {
          type: "resource",
          resource: {
            uri: pathToFileURL(target).href,
            mimeType: "text/markdown",
            text: "# Final plan",
          },
        },
      },
    ]);
  });
  it("rejects sibling sessions, other roots, path traversal, failed writes and arbitrary files", () => {
    for (const update of [
      plan(target.replace(nativeId, "e34d95c1-d0fe-4e64-a9c9-e136bc2d3c90")),
      plan(target.replace(home, "/other")),
      plan(target.replace(nativeId, "other/../" + nativeId)),
      plan(target + ".txt"),
      { ...plan(), status: "failed" },
      { ...plan(), name: "read_file" },
    ]) {
      const before = structuredClone(update);
      enrichAntigravityUpdate(update, nativeId, home);
      expect(update).toEqual(before);
    }
  });
  it("labels child calls from their native role and keeps unbound rows free of navigation IDs", () => {
    const update = {
      sessionUpdate: "tool_call",
      name: "invoke_subagent",
      kind: "other",
      title: "Run invoke_subagent",
      rawInput: { Role: "Review notes" },
    };
    enrichAntigravityUpdate(update, nativeId, home);
    expect(update).toMatchObject({ kind: "subagent", title: "Review notes" });
    expect(update).not.toHaveProperty("childSessionId");
  });
});
