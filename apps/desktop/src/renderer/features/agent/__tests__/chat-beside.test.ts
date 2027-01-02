// @vitest-environment jsdom
import { act, createElement, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatBeside, type ChatBesideProps } from "../chat-beside";

const ended = vi.hoisted(() => [] as string[]);
vi.mock("../embedded-terminal-command", () => ({
  EmbeddedTerminalCommand: function Terminal({ command }: { command: string }) {
    const [started] = useState(command);
    useEffect(() => () => void ended.push(started), [started]);
    return createElement("p", null, command);
  },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
const host = document.createElement("div");
document.body.append(host);
const nothing: ChatBesideProps = { chatId: "a", terminal: null, goal: null, tasks: { tasks: [], onStop: vi.fn() } };
const show = (props: Partial<ChatBesideProps>) => {
  root ??= createRoot(host);
  act(() => root!.render(createElement(ChatBeside, { ...nothing, ...props })));
};
const terminal = (command: string): ChatBesideProps["terminal"] => ({ command, cwd: "/fixture", agentId: "claude", onClose: vi.fn() });
const task = { taskId: "t", name: "Build the app", startedAt: 1, updatedAt: 1 };
afterEach(() => { act(() => root?.unmount()); root = undefined; ended.length = 0; });

describe("what goes on beside the chat", () => {
  it("draws nothing while nothing goes on", () => {
    show({});
    expect(host.innerHTML).toBe("");
  });

  it("keeps a terminal while the chat changes, and ends it with its command", () => {
    show({ terminal: terminal("/mcp") });
    show({ terminal: terminal("/mcp"), tasks: { ...nothing.tasks, tasks: [task] } });
    expect(ended).toEqual([]);
    expect(host.textContent).toContain("/mcp");
    expect(host.textContent).toContain("1 background task");
    show({ terminal: terminal("/login") });
    expect(ended).toEqual(["/mcp"]);
    show({});
    expect(ended).toEqual(["/mcp", "/login"]);
  });
});
