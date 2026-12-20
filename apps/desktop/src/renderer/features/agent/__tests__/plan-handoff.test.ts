import { describe, expect, it, vi } from "vitest";

import type { ChatThread } from "../../../state/store";
import type { AgentMessage } from "../use-agent-session";
import { IMPLEMENT_PLAN_PROMPT, implementPlanInNewChat, latestPlanText, loadLatestPlan, planAttachment } from "../plan-handoff";

const parent: ChatThread = {
  id: "parent",
  folder: "/repo",
  agentId: "claude-code",
  agentName: "Claude Code",
  model: "opus",
  effort: "high",
  permissionMode: "tool-approval",
  lastModeId: "default",
  title: "Plan the parser",
  createdAt: 1,
  updatedAt: 2,
};

const tool = (id: string, rawInput: unknown, over: Record<string, unknown> = {}) =>
  ({ kind: "tool", id, toolCallId: id, toolKind: "switch_mode", title: "ExitPlanMode", status: "completed", rawInput, createdAt: 1, ...over }) as unknown as AgentMessage;
const text = (id: string, body: string, over: Record<string, unknown> = {}) =>
  ({ kind: "text", id, role: "agent", text: body, createdAt: 1, ...over }) as unknown as AgentMessage;

describe("latestPlanText", () => {
  it("returns the newest Claude, Cursor or Codex plan", () => {
    expect(latestPlanText([])).toBeNull();
    expect(latestPlanText([tool("a", { plan: "first" }), text("b", "chat"), tool("c", { plan: "second" })])).toBe("second");
    expect(latestPlanText([tool("a", { plan: "claude" }), text("b", "codex plan", { codexPlanReady: true })])).toBe("codex plan");
    expect(latestPlanText([tool("a", { plan: "cursor" }, { toolKind: "other", title: "Creating plan" })])).toBe("cursor");
  });

  it("skips bodiless escalations, retracted plans and other tools", () => {
    expect(latestPlanText([
      tool("a", { plan: "kept" }),
      tool("b", { permissions: ["net"] }),
      tool("c", { plan: "not a plan tool" }, { toolKind: "edit" }),
      text("d", "gone", { codexPlanReady: true, retracted: true }),
      text("e", "nested", { codexPlanReady: true, parentToolId: "x" }),
    ])).toBe("kept");
  });

  it("keeps links and images as plain text", () => {
    const plan = "See ![shot](./a.png) and [docs](https://example.com)";
    expect(latestPlanText([tool("a", { plan })])).toBe(plan);
  });
});

describe("loadLatestPlan", () => {
  it("reads another chat's latest plan", async () => {
    const load = vi.fn().mockResolvedValue({ messages: [tool("a", { plan: "old" }), tool("b", { plan: "new" })] });
    await expect(loadLatestPlan("other", load)).resolves.toBe("new");
    expect(load).toHaveBeenCalledWith("other");
    await expect(loadLatestPlan("empty", vi.fn().mockResolvedValue({ messages: [] }))).resolves.toBeNull();
  });
});

describe("implementPlanInNewChat", () => {
  it("uses the Local child session with plan.md", () => {
    const addChild = vi.fn().mockReturnValue({ id: "child" });
    const deps = { publishChat: vi.fn(), send: vi.fn(), deliver: vi.fn(), addChild };
    expect(implementPlanInNewChat(parent, "# Plan", deps)).toEqual({ id: "child" });
    const childDeps = addChild.mock.calls[0][1];
    expect(childDeps.approvedPlan).toEqual({ text: "# Plan", send: deps.send });
    childDeps.publishChat({ id: "child" });
    expect(deps.publishChat).toHaveBeenCalledWith({ id: "child" }, IMPLEMENT_PLAN_PROMPT);
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it.each([
    ["a cloud chat", { folder: "cloud://org-1/ws-1" }],
    ["a side chat", { kind: "side" as const }],
  ])("opens a plain new chat for %s with plan.md and sends it", (_, over) => {
    const addChild = vi.fn();
    const deps = { publishChat: vi.fn(), send: vi.fn(), deliver: vi.fn(), addChild };
    const source = { ...parent, ...over };
    const chat = implementPlanInNewChat(source, "# Plan", deps)!;
    expect(addChild).not.toHaveBeenCalled();
    expect(chat).toMatchObject({ folder: source.folder, agentId: "claude-code", sourceChatId: "parent", lastModeId: "default" });
    expect(chat.kind).toBeUndefined();
    expect(deps.publishChat).toHaveBeenCalledWith(chat, IMPLEMENT_PLAN_PROMPT);
    expect(deps.deliver).toHaveBeenCalledWith(chat.id, planAttachment("parent", "# Plan"));
    expect(planAttachment("parent", "# Plan")).toMatchObject({ name: "plan.md", text: "# Plan" });
    expect(deps.send).toHaveBeenCalledWith(chat.id);
  });

  it("refuses terminal and archived chats", () => {
    const deps = { publishChat: vi.fn(), send: vi.fn(), deliver: vi.fn(), addChild: vi.fn() };
    expect(implementPlanInNewChat({ ...parent, folder: "cloud://o/w", kind: "terminal" }, "p", deps)).toBeNull();
    expect(implementPlanInNewChat({ ...parent, folder: "cloud://o/w", archived: true }, "p", deps)).toBeNull();
    expect(deps.publishChat).not.toHaveBeenCalled();
  });
});
