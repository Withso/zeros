import { describe, expect, it, vi } from "vitest";
import type { AcpExtensionContext } from "../../acp/descriptor";
import { openCodeEnvironment, openCodeLaunchEnvironment } from "../environment";
import { openCodeRuntime } from "../runtime";
import { openCodePermissionChild, projectOpenCodeTool, receiveOpenCodeChild } from "../updates";

const context = (): AcpExtensionContext => ({
  sessionId: "zeros-execution", nativeSessionId: "root",
  emit: vi.fn(), bindChild: vi.fn(), forwardChildUpdate: vi.fn(), finishChild: vi.fn(),
});
const child = { rootSessionId: "root", childSessionId: "child", parentSessionId: "root" };

describe("OpenCode 2.4.4", () => {
  it("pins each supported npm artifact and its exact archive member", () => {
    expect(Object.keys(openCodeRuntime.targets).sort()).toEqual(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]);
    for (const [platform, entry] of Object.entries(openCodeRuntime.targets)) {
      expect(entry.archiveUrl).toBe(`https://registry.npmjs.org/@opencode/cli-${platform}/-/cli-${platform}-2.4.4.tgz`);
      expect(entry.integrity).toMatch(/^sha512-[a-zA-Z0-9+/]{86}==$/);
      expect(entry.executablePath).toBe("package/bin/opencode");
      expect(entry.executableSha256).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it("allows keyless Big Pickle and layers only catalog keys over the final environment", () => {
    const merged = { ZEROS_OPENCODE_MODEL: "opencode/big-pickle", OPENAI_API_KEY: "ambient", PATH: "/bin" };
    const initial = openCodeLaunchEnvironment(merged, ["file:///verified-plugin"]);
    expect(initial).not.toHaveProperty("ZEROS_OPENCODE_MODEL");
    expect(JSON.parse(initial.OPENCODE_CONFIG_CONTENT)).toMatchObject({
      model: "opencode/big-pickle", plugins: ["file:///verified-plugin"],
    });
    const saved = openCodeEnvironment(initial, { method: "cli", revision: "uuid", keys: {
      openai_api_key: "saved", path: "invalid",
    } });
    expect(saved).toMatchObject({ OPENAI_API_KEY: "saved", PATH: "/bin", OPENCODE_FLAGS: "todo" });
    expect(saved.OPENCODE_CONFIG_CONTENT).not.toContain("saved");
    expect(merged.OPENAI_API_KEY).toBe("ambient");
  });

  it("accepts native JSONC and consumes composer selection without forwarding it to the process", () => {
    const env = openCodeLaunchEnvironment({
      OPENCODE_CONFIG_CONTENT: '{/* native config */ "permission":"deny",}',
      ZEROS_OPENCODE_SELECTED_MODELS: '["opencode/big-pickle"]',
    }, ["file:///verified-plugin"]);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT).permission).toBe("deny");
    expect(env).not.toHaveProperty("ZEROS_OPENCODE_SELECTED_MODELS");
    expect(() => openCodeLaunchEnvironment({ OPENCODE_CONFIG_CONTENT: "{fixture-secret" }, ["file:///verified-plugin"])).toThrow(/^OpenCode's inline configuration must be a JSON object\.$/);
  });

  it("preserves explicit denies and command-specific permissions", () => {
    const permission = { edit: "deny", bash: { "*": "allow", "git push *": "deny" } };
    const env = openCodeLaunchEnvironment({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission, plugins: ["user-plugin"], instructions: ["rules.md"] }) }, ["file:///verified-plugin"]);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT)).toEqual({
      permission, plugins: ["user-plugin", "file:///verified-plugin"], instructions: ["rules.md"],
    });
  });

  it("opts child updates into the matching native root before and after parent binding", () => {
    const ctx = context();
    const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Found fixture" } };
    receiveOpenCodeChild({ ...child, rootSessionId: "other", type: "update", update }, ctx);
    expect(ctx.forwardChildUpdate).not.toHaveBeenCalled();
    receiveOpenCodeChild({ ...child, type: "update", update }, ctx);
    expect(ctx.forwardChildUpdate).toHaveBeenCalledWith("child", update);
    const tool = { sessionUpdate: "tool_call_update", toolCallId: "call", name: "subagent", rawOutput: {
      metadata: { sessionID: "child", status: "running", truncated: false },
    } };
    projectOpenCodeTool(tool, ctx);
    expect(tool).toMatchObject({ kind: "subagent" });
    expect(ctx.bindChild).toHaveBeenCalledWith("child", "call");
    for (const status of ["created", "running", "completed"]) receiveOpenCodeChild({ ...child, type: "status", status }, ctx);
    expect(ctx.finishChild).toHaveBeenCalledExactlyOnceWith("child");
  });

  it("extracts a native child hint only from a well-formed OpenCode permission extension", () => {
    const toolCall = { toolCallId: "child:call", _meta: {
      "opencode/child-session": { id: "child", parentID: "root", depth: 1, title: "Read fixture" },
    } };
    expect(openCodePermissionChild(toolCall)).toBe("child");
    expect(openCodePermissionChild({ toolCallId: "child:call" })).toBeUndefined();
    expect(openCodePermissionChild({ _meta: { "opencode/child-session": { id: "child", depth: 0 } } })).toBeUndefined();
  });

  it("ignores child and todo-shaped metadata returned by unrelated tools", () => {
    const ctx = context();
    const tool = { sessionUpdate: "tool_call_update", toolCallId: "tool", name: "mcp_example",
      rawOutput: { metadata: { sessionID: "other", status: "running", todos: [] } },
    };
    projectOpenCodeTool(tool, ctx);
    expect(ctx.bindChild).not.toHaveBeenCalled();
    expect(tool).not.toHaveProperty("kind");
    expect(tool).not.toHaveProperty("rawInput");
  });

  it("maps the native todo input and completion snapshot to a canonical checklist", () => {
    const entries = [{ content: "Read fixture", status: "completed" }, { content: "Edit fixture", status: "pending" }];
    const tool = { sessionUpdate: "tool_call_update", toolCallId: "t", name: "todowrite", rawOutput: { metadata: { todos: entries } } };
    projectOpenCodeTool(tool, context());
    expect(tool).toMatchObject({ kind: "task", rawInput: { acpPlan: true, todos: entries } });
  });
});
