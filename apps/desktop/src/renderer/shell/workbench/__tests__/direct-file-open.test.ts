import { describe, expect, it } from "vitest";

import {
  buildDirectFileOpenAction,
  chatFileOpenCwd,
} from "../direct-file-open";
import type { WorkbenchTab } from "../tab-model";

const file = (
  id: string,
  filePath?: string,
  fileTreeVisible = true,
  fixed = false,
): WorkbenchTab => ({
  id,
  type: "files",
  title: filePath?.split("/").at(-1) ?? "Open file",
  filePath,
  fileTreeVisible,
  ...(fixed ? { fixed: true } : {}),
});

describe("buildDirectFileOpenAction", () => {
  it("does not focus a library source as an ordinary repository file", () => {
    const source = { ...file("skill", "skills/review/SKILL.md"), skillSource: {
      agentId: "claude" as const, path: "/home/.claude/skills/review/SKILL.md", name: "review",
    } };
    expect(buildDirectFileOpenAction([source], source.filePath!, { preferredExistingTabId: source.id }))
      .toMatchObject({ type: "ADD_WORKBENCH_TAB" });
  });
  it.each([
    ["expanded extra", file("extra", "src/mcp/tools.ts", true)],
    ["collapsed extra", file("extra", "src/mcp/tools.ts", false)],
    ["expanded fixed", file("home", "src/mcp/tools.ts", true, true)],
    ["collapsed fixed", file("home", "src/mcp/tools.ts", false, true)],
  ])(
    "focuses an existing %s tab without rewriting its tree state",
    (_label, tab) => {
      expect(buildDirectFileOpenAction([tab], "src/mcp/tools.ts")).toEqual({
        type: "ACTIVATE_WORKBENCH_TAB",
        id: tab.id,
      });
    },
  );

  it("fills an existing blank tab without collapsing its expanded tree", () => {
    const home = file("home", undefined, true, true);

    expect(buildDirectFileOpenAction([home], "src/mcp/tools.ts")).toEqual({
      type: "OPEN_WORKBENCH_TAB",
      id: home.id,
      updates: {
        filePath: "src/mcp/tools.ts",
        title: "tools.ts",
        viewerMode: undefined,
      },
    });
  });

  it("prefers the active blank for quick-open without changing its tree choice", () => {
    const home = file("home", undefined, true, true);
    const activeBlank = file("extra", undefined, true);

    expect(
      buildDirectFileOpenAction([home, activeBlank], "src/mcp/tools.ts", {
        preferredBlankId: activeBlank.id,
      }),
    ).toMatchObject({
      type: "OPEN_WORKBENCH_TAB",
      id: activeBlank.id,
      updates: { filePath: "src/mcp/tools.ts" },
    });
    expect(
      buildDirectFileOpenAction([home, activeBlank], "src/mcp/tools.ts", {
        preferredBlankId: activeBlank.id,
      }),
    ).not.toHaveProperty("updates.fileTreeVisible");
  });

  it("keeps the active duplicate instead of jumping to an earlier matching tab", () => {
    const fixedDuplicate = file("home", "src/mcp/tools.ts", true, true);
    const activeDuplicate = file("extra", "src/mcp/tools.ts", false);

    expect(
      buildDirectFileOpenAction(
        [fixedDuplicate, activeDuplicate],
        "src/mcp/tools.ts",
        { preferredExistingTabId: activeDuplicate.id },
      ),
    ).toEqual({ type: "ACTIVATE_WORKBENCH_TAB", id: activeDuplicate.id });
  });

  it("collapses only a newly allocated File tab", () => {
    const action = buildDirectFileOpenAction([], "src/mcp/tools.ts");

    expect(action).toMatchObject({
      type: "ADD_WORKBENCH_TAB",
      tab: {
        type: "files",
        filePath: "src/mcp/tools.ts",
        fileTreeVisible: false,
      },
    });
  });

  it("carries the exact workspace through every transition kind", () => {
    const scope = "/repo/worktree-a";
    const existing = file("existing", "src/mcp/tools.ts", true, true);
    const blank = file("blank", undefined, true, true);

    expect(
      buildDirectFileOpenAction([existing], "src/mcp/tools.ts", { scope }),
    ).toEqual({
      type: "ACTIVATE_WORKBENCH_TAB",
      id: existing.id,
      scope,
    });
    expect(
      buildDirectFileOpenAction([blank], "src/mcp/tools.ts", { scope }),
    ).toMatchObject({ type: "OPEN_WORKBENCH_TAB", id: blank.id, scope });
    expect(
      buildDirectFileOpenAction([], "src/mcp/tools.ts", { scope }),
    ).toMatchObject({ type: "ADD_WORKBENCH_TAB", scope });
  });
});

describe("buildDirectFileOpenAction with a cited line", () => {
  const line = { line: 42, column: 3 };
  const reveal = (action: ReturnType<typeof buildDirectFileOpenAction>) =>
    action.type === "ADD_WORKBENCH_TAB" ? action.tab : action.type === "OPEN_WORKBENCH_TAB" ? action.updates : undefined;

  it("asks an open, blank or new tab for source scrolled to the line", () => {
    const actions = [
      buildDirectFileOpenAction([{ ...file("open", "docs/guide.md"), viewerMode: "preview", diffView: true }], "docs/guide.md", { line }),
      buildDirectFileOpenAction([file("home", undefined, true, true)], "docs/guide.md", { line }),
      buildDirectFileOpenAction([], "docs/guide.md", { line }),
    ];
    expect(actions.map(action => action.type)).toEqual(["OPEN_WORKBENCH_TAB", "OPEN_WORKBENCH_TAB", "ADD_WORKBENCH_TAB"]);
    for (const action of actions)
      expect(reveal(action)).toMatchObject({ viewerMode: "edit", diffView: undefined, fileReveal: { path: "docs/guide.md", line: 42, column: 3 } });
    const nonces = actions.map(action => reveal(action)?.fileReveal?.nonce ?? 0);
    expect(new Set(nonces).size).toBe(3);
  });

  it("keeps a plain open free of reveal intent", () => {
    expect(reveal(buildDirectFileOpenAction([], "docs/guide.md"))).not.toHaveProperty("fileReveal");
  });
});

describe("chatFileOpenCwd", () => {
  it("uses the chat's workspace owner when a session cwd diverges", () => {
    expect(
      chatFileOpenCwd("/repo/worktree", "/repo/worktree/packages/app"),
    ).toBe("/repo/worktree");
  });

  it("falls back to the session cwd before the chat thread resolves", () => {
    expect(chatFileOpenCwd(undefined, "/repo/worktree")).toBe(
      "/repo/worktree",
    );
    expect(chatFileOpenCwd(null, null)).toBeUndefined();
  });
});
