import { describe, expect, it, vi } from "vitest";
import {
  WORKSPACE_READ_TOOL_DEFINITIONS, WORKSPACE_READ_TOOL_LIMITS, callWorkspaceReadTool, isWorkspaceReadTool,
  type WorkspaceReadToolPorts,
} from "../workspace-read-tools";

const text = (result: { content: Array<{ text: string }> }) => result.content[0]!.text;
function ports(overrides: Partial<WorkspaceReadToolPorts> = {}) {
  return {
    assertCurrent: vi.fn(),
    terminalOutput: vi.fn(async (input: { terminalId?: string }) => input.terminalId === "gone" ? undefined
      : { terminalId: input.terminalId ?? "recent", lines: ["$ pnpm dev", "Error: port in use"], truncated: false }),
    diff: vi.fn(async () => ({ text: "", truncated: false })),
    ...overrides,
  };
}

describe("shared workspace read tools", () => {
  it("names the two tools, their sources and their limits once for Local and cloud", () => {
    expect(WORKSPACE_READ_TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual(["GetTerminalOutput", "GetWorkspaceDiff"]);
    const terminal = WORKSPACE_READ_TOOL_DEFINITIONS[0]!.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(terminal.source!.enum).toEqual(["auto", "terminal", "run_script", "setup"]);
    expect(terminal.maxLines).toMatchObject({ maximum: 2000, default: 1000 });
    expect(WORKSPACE_READ_TOOL_LIMITS.outputBytes).toBe(256 * 1024);
    expect(isWorkspaceReadTool("GetWorkspaceDiff")).toBe(true);
    expect(isWorkspaceReadTool("code_review_list")).toBe(false);
  });

  it("validates input before reading and reports bounded results", async () => {
    const p = ports();
    expect(text(await callWorkspaceReadTool("GetTerminalOutput", {}, p))).toBe("$ pnpm dev\nError: port in use");
    expect(p.terminalOutput).toHaveBeenLastCalledWith({ maxLines: 1000, source: "auto" });
    expect((await callWorkspaceReadTool("GetTerminalOutput", { maxLines: 2001 }, p)).isError).toBe(true);
    expect((await callWorkspaceReadTool("GetTerminalOutput", { source: "setup", terminalId: "x" }, p)).isError).toBe(true);
    expect((await callWorkspaceReadTool("GetTerminalOutput", { extra: 1 }, p)).isError).toBe(true);
    expect(text(await callWorkspaceReadTool("GetTerminalOutput", { terminalId: "gone" }, p))).toContain("TERMINAL_NOT_FOUND");
    expect(p.terminalOutput).toHaveBeenCalledTimes(2);
    expect(text(await callWorkspaceReadTool("GetWorkspaceDiff", {}, p))).toBe("No changes.");
    const truncated = ports({ diff: async () => ({ text: "+a\n", truncated: true }) });
    expect(text(await callWorkspaceReadTool("GetWorkspaceDiff", { stat: true }, truncated))).toBe("+a\n\n[Output truncated to the tool's size limit.]");
  });

  it("names a path outside the workspace and hides other failures", async () => {
    const outside = ports({ diff: async () => { throw Object.assign(new Error("x"), { code: "VALIDATION_FAILED" }); } });
    expect(text(await callWorkspaceReadTool("GetWorkspaceDiff", { file: "../x" }, outside))).toContain("outside this workspace");
    const broken = ports({ diff: async () => { throw new Error("/private/path exploded"); } });
    const result = text(await callWorkspaceReadTool("GetWorkspaceDiff", {}, broken));
    expect(result).toContain("WORKSPACE_TOOL_UNAVAILABLE");
    expect(result).not.toContain("/private/path");
  });

  it("refuses a result once the grant is retired", async () => {
    const p = ports({ assertCurrent: () => { throw new Error("retired"); } });
    await expect(callWorkspaceReadTool("GetTerminalOutput", {}, p)).rejects.toThrow("retired");
  });
});
