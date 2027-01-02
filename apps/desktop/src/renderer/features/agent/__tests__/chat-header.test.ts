// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { ChatHeader, type ChatHeaderProps } from "../chat-header";

vi.mock("../project-context-chip", () => ({ ProjectContextChip: () => null }));
vi.mock("../renderers/tool-subagent", () => ({ SubagentCard: ({ message }: { message: { title: string } }) => createElement("p", null, `Steps of ${message.title}`) }));
vi.mock("../permission-card", () => ({ PermissionCard: () => createElement("p", null, "May I?") }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
const host = document.createElement("div");
document.body.append(host);
const show = (props: ChatHeaderProps) => {
  root ??= createRoot(host);
  act(() => root!.render(createElement(TooltipProvider, null, createElement(ChatHeader, props))));
};
afterEach(() => { act(() => root?.unmount()); root = undefined; });

const opened = (over: Partial<NonNullable<ChatHeaderProps["opened"]>> = {}): ChatHeaderProps => ({
  own: null,
  opened: { tabId: "x", tool: { title: "Check the plan" } as never, active: true, onSelect: vi.fn(), tabRef: null, ctx: {} as never, permission: null, ...over },
});

describe("the top of a chat", () => {
  it("draws nothing where the window has the header and no agent is opened", () => {
    show({ own: null, opened: null });
    expect(host.innerHTML).toBe("");
  });

  it("goes back from a header of its own", () => {
    const onBack = vi.fn();
    show({ own: { title: "Fix the login", agentId: "codex", cwd: null, onBack }, opened: null });
    expect(host.querySelector("header")?.textContent).toContain("Fix the login");
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Back to agents"]')!.click());
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("shows an opened agent's steps and what it asks only while its tab is in front", () => {
    const props = opened({ permission: {} as never });
    show(props);
    const tabs = [...host.querySelectorAll('[role="tab"]')], panel = host.querySelector("#x-child")!;
    expect(tabs.map((tab) => [tab.textContent, tab.getAttribute("aria-controls"), tab.getAttribute("aria-selected")]))
      .toEqual([["Conversation", "x-parent", "false"], ["Check the plan", "x-child", "true"]]);
    expect(panel.textContent).toBe("Steps of Check the planMay I?");
    act(() => tabs[0].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
    expect(props.opened!.onSelect).toHaveBeenCalledWith(false);
    show(opened({ active: false, ctx: null, permission: {} as never }));
    expect(panel.isConnected).toBe(true);
    expect(panel.className).toBe("hidden");
    expect(panel.textContent).toBe("");
  });
});
