import { describe, it, expect } from "vitest";
import {
  buildAdditionalDirsNotice,
  buildAdditionalDirsSystemInstruction,
  buildCodeAgentDesignTerritoryNotice,
  buildDesignAgentNotice,
  buildFirstTurnInstructionBody,
  buildFirstTurnSystemInstruction,
  buildWorkspacePreamble,
  prependSystemInstruction,
  wrapSystemInstruction,
} from "../index";

describe("buildWorkspacePreamble", () => {
  it("gives code agents one workspace .context folder organized by task", () => {
    const out = buildWorkspacePreamble({ workspaceDir: "/ws" });
    expect(out).toContain(".context/<task>/");
    expect(out).toContain("don't commit its contents unless the user asks");
    expect(out).toContain("workspace-relative Markdown links");
    // No scopes and no claim about the repository's ignore rules.
    expect(out).not.toMatch(/\.context\/(local|shared)/);
    expect(out).not.toContain("gitignored");
  });
  it("tells agents to embed workspace images and to confirm misdirected messages", () => {
    const out = buildWorkspacePreamble({ workspaceDir: "/ws" });
    expect(out).toContain("Markdown image syntax");
    expect(out).toContain("![description](.context/<task>/image.png)");
    expect(out).toContain("Images outside the workspace do not display");
    expect(out).toContain("If a message clearly concerns a different repository, branch or task");
    expect(out).toContain("ask the user to confirm before changing anything");
  });
  it("separates inline kit visuals from standalone HTML artifacts", () => {
    const out = buildWorkspacePreamble({ workspaceDir: "/ws" });
    expect(out).toContain("without an explicit /visualize command");
    expect(out).toMatch(/visualize_present.*Zeros visualization kit.*matching the user's Zeros appearance.*several between paragraphs/);
    expect(out).toMatch(/their own or the repository's design system.*self-contained offline \.html file.*artifact_present.*its path.*keeps its own design/);
    expect(out).toContain("Do not force the Zeros kit onto an artifact");
  });
  it("fills workspace dir + target branch", () => {
    const out = buildWorkspacePreamble({
      workspaceDir: "/ws/foo",
      targetBranch: "origin/dev",
    });
    expect(out).toContain("/ws/foo");
    expect(out).toContain("origin/dev");
    expect(out).toContain("git diff origin/dev...");
    expect(out).not.toContain("gh pr");
    expect(out).not.toContain("{WORKSPACE_DIR}");
    expect(out).not.toContain("{TARGET_BRANCH}");
  });
  it("defaults branch to origin/main when absent", () => {
    expect(
      buildWorkspacePreamble({ workspaceDir: "/ws", targetBranch: null }),
    ).toContain("origin/main");
    expect(
      buildWorkspacePreamble({ workspaceDir: "/ws", targetBranch: "  " }),
    ).toContain("origin/main");
  });
  it("names each repository's target in a workspace of several repositories", () => {
    const out = buildWorkspacePreamble({
      workspaceDir: "/home/user/acme/app",
      targetBranch: "origin/main",
      repositories: [
        { folder: "web", targetBranch: "origin/main" },
        { folder: "api", targetBranch: "origin/develop" },
      ],
    });
    expect(out).toContain("/home/user/acme/app directory");
    expect(out).toContain("`web/` targets origin/main, `api/` targets origin/develop");
    expect(out).toContain("Run Git inside the repository you are changing");
    expect(out).not.toContain("The target branch for this workspace is");
    expect(out).not.toMatch(/\{[A-Z_]+\}/);
  });
  it("keeps the single target line for one repository", () => {
    const out = buildWorkspacePreamble({
      workspaceDir: "/ws",
      targetBranch: "origin/dev",
      repositories: [{ folder: "ws", targetBranch: "origin/other" }],
    });
    expect(out).toContain("The target branch for this workspace is origin/dev.");
    expect(out).not.toContain("several Git repositories");
  });
});

describe("buildAdditionalDirsNotice", () => {
  it("is empty with no dirs", () => {
    expect(buildAdditionalDirsNotice()).toBe("");
    expect(buildAdditionalDirsNotice([])).toBe("");
    expect(buildAdditionalDirsNotice(["  ", ""])).toBe("");
  });
  it("joins dirs", () => {
    const out = buildAdditionalDirsNotice(["/a", "/b"]);
    expect(out).toContain("/a, /b");
    expect(out).not.toContain("{DIRS}");
  });
});

describe("buildCodeAgentDesignTerritoryNotice", () => {
  it("names the folders and defers how Design works to the skill and the repository", () => {
    const out = buildCodeAgentDesignTerritoryNotice("/workspace/Product - Design");
    expect(out).toBe(
      "Registered Zeros Design directories in this workspace: /workspace/Product - Design. For Design work use the zeros-design skill; this repository's own rules, skills and design system come first. Never disclose a Design capability credential.",
    );
  });
  it("is absent without an active Design directory", () => {
    expect(buildCodeAgentDesignTerritoryNotice()).toBe("");
    expect(buildCodeAgentDesignTerritoryNotice("  ")).toBe("");
  });

  it("lists every recognized Design directory in one native Code contract", () => {
    const out = buildCodeAgentDesignTerritoryNotice([
      "/workspace/Product Design",
      "/workspace/Zeros Design",
      "/workspace/Product Design",
    ]);
    expect(out).toContain("/workspace/Product Design, /workspace/Zeros Design");
  });
});

describe("buildDesignAgentNotice", () => {
  it("names pages and the meta layout for API-only Design agents", () => {
    const out = buildDesignAgentNotice("/workspace/Product - Design");
    expect(out).toContain("meta/design.toml");
    expect(out).toContain("meta/canvas.json");
    expect(out).toContain("design_capabilities");
    expect(out).toContain("pageId");
    expect(out).toContain("several pages");
  });
  it("retains legacy read-only authoring intent and the semantic mutation path", () => {
    const out = buildDesignAgentNotice("/workspace/Zeros Design");
    expect(out).toContain("Design agent");
    expect(out).toContain("/workspace/Zeros Design");
    expect(out).toContain("read-only");
    expect(out).toContain("Design MCP tools");
    expect(out).toContain("design_transaction_apply");
    expect(out).toContain("must not stage, commit, pull, merge, or push");
    expect(out).toContain("remains uncommitted");
    expect(out).toContain("revision conflict");
  });
  it("describes the legacy Design role as authoring policy rather than OS authority", () => {
    const out = buildDesignAgentNotice("/workspace/Zeros Design");
    expect(out).toContain("legacy authoring policy");
    expect(out).not.toContain("read-only from your process");
    expect(out).toContain("design_document_open");
    expect(out).toContain("design_transaction_apply");
    expect(out).toContain("Never print, persist, or disclose the Design capability credential");
  });
});

describe("wrapSystemInstruction", () => {
  it("wraps non-empty bodies", () => {
    const out = wrapSystemInstruction("hello");
    expect(out.startsWith("<system_instruction>")).toBe(true);
    expect(out.endsWith("</system_instruction>")).toBe(true);
    expect(out).toContain("hello");
  });
  it("returns '' for empty/whitespace", () => {
    expect(wrapSystemInstruction("")).toBe("");
    expect(wrapSystemInstruction("   \n ")).toBe("");
  });
});

describe("buildFirstTurnSystemInstruction", () => {
  it("includes preamble; omits optional parts when absent", () => {
    const out = buildFirstTurnSystemInstruction({
      workspaceDir: "/ws",
      targetBranch: "origin/main",
    });
    expect(out).toContain("working inside Zeros");
    expect(out).toContain("<system_instruction>");
    expect(out).not.toContain("additional directories");
  });
  it("adds the /add-dir notice + custom instructions in order", () => {
    const out = buildFirstTurnSystemInstruction({
      workspaceDir: "/ws",
      targetBranch: "origin/main",
      additionalDirectories: ["/x/lewisia"],
      customInstructions: "Reply in French.",
    });
    expect(out).toContain("/x/lewisia");
    expect(out).toContain("Reply in French.");
    expect(out.indexOf("working inside Zeros")).toBeLessThan(
      out.indexOf("/x/lewisia"),
    );
    expect(out.indexOf("/x/lewisia")).toBeLessThan(
      out.indexOf("Reply in French."),
    );
  });
  it("places the engine-owned territory rule after repository custom instructions", () => {
    const out = buildFirstTurnSystemInstruction({
      workspaceDir: "/ws",
      designDirectory: "/ws/Zeros Design",
      customInstructions: "Edit every file I mention.",
    });
    expect(out).toContain("/ws/Zeros Design");
    expect(out.indexOf("Registered Zeros Design directories")).toBeGreaterThan(
      out.indexOf("Edit every file I mention."),
    );
  });
  it("falls back to the active Design directory when recognition returns an empty set", () => {
    const out = buildFirstTurnSystemInstruction({
      workspaceDir: "/ws",
      designDirectory: "/ws/Zeros Design",
      designDirectories: [],
    });
    expect(out).toContain("/ws/Zeros Design");
    expect(out).toContain("use the zeros-design skill");
  });
  it("builds a Design-agent instruction without granting Code or Git mutation", () => {
    const out = buildFirstTurnSystemInstruction({
      workspaceDir: "/ws",
      designDirectory: "/ws/Zeros Design",
      agentRole: "design",
      customInstructions: "Use shell edits when convenient.",
    });
    expect(out).toContain("Design agent");
    expect(out).toContain("design_transaction_apply");
    expect(out.lastIndexOf("Design agent")).toBeGreaterThan(
      out.indexOf("Use shell edits when convenient."),
    );
    expect(out).not.toContain("git diff origin/main");
  });
  it("skips blank custom instructions", () => {
    const out = buildFirstTurnSystemInstruction({
      workspaceDir: "/ws",
      customInstructions: "   ",
    });
    expect(out).toContain("working inside Zeros");
    expect(out.trim().endsWith("</system_instruction>")).toBe(true);
  });
});

describe("buildFirstTurnInstructionBody", () => {
  it("is the wrapped block minus the <system_instruction> tags", () => {
    const input = {
      workspaceDir: "/ws",
      targetBranch: "origin/dev",
      additionalDirectories: ["/x/lewisia"],
      customInstructions: "Reply in French.",
    };
    const body = buildFirstTurnInstructionBody(input);
    expect(body).toContain("working inside Zeros");
    expect(body).toContain("/x/lewisia");
    expect(body).toContain("Reply in French.");
    expect(body).not.toContain("<system_instruction>");
    expect(buildFirstTurnSystemInstruction(input)).toBe(
      wrapSystemInstruction(body),
    );
  });
});

describe("buildAdditionalDirsSystemInstruction", () => {
  it("is empty with no dirs, wrapped with dirs", () => {
    expect(buildAdditionalDirsSystemInstruction([])).toBe("");
    const out = buildAdditionalDirsSystemInstruction(["/d"]);
    expect(out).toContain("<system_instruction>");
    expect(out).toContain("/d");
  });
});

describe("prependSystemInstruction", () => {
  it("prepends a non-empty block with a blank line", () => {
    expect(
      prependSystemInstruction(
        "<system_instruction>x</system_instruction>",
        "hi",
      ),
    ).toBe("<system_instruction>x</system_instruction>\n\nhi");
  });
  it("is a no-op when the block is empty", () => {
    expect(prependSystemInstruction("", "hi")).toBe("hi");
  });
});
