// @vitest-environment jsdom
// What a press does where the app is: which chat, page or terminal it reaches.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  chat: vi.fn(),
  terminal: vi.fn(),
  fork: vi.fn(),
  copy: vi.fn(),
  child: vi.fn(),
  terminalAgents: true,
  folder: "/repo" as string | null,
  state: { activePage: "workspace", activeChatId: "a" as string | null, chats: [{ id: "a", folder: "/repo", title: "A" }] },
}));
vi.mock("../../state/store", () => ({
  useWorkspaceDispatch: () => mocks.dispatch,
  useWorkspaceStore: { getState: () => mocks.state },
}));
vi.mock("../../state/workspace-store", () => ({ selectActiveFolder: () => mocks.folder }));
vi.mock("../../state/spawn-default-chat", () => ({ spawnNewChatTab: mocks.chat }));
vi.mock("../../state/spawn-terminal-tab", () => ({ spawnTerminalTab: mocks.terminal }));
vi.mock("../../features/agent/sessions-hooks", () => ({ useAgentSessions: () => ({}) }));
vi.mock("../../features/settings/experimental-features", () => ({ useExperimentalFeature: () => [mocks.terminalAgents] }));
vi.mock("../../features/agent/fork-chat-tab", () => ({ canForkChat: () => true, forkChatFromLatestTurn: mocks.fork }));
vi.mock("../../features/agent/add-child-session", () => ({ addChildSession: mocks.child }));
vi.mock("../../features/agent/side-chat", () => ({ sessionViewChatId: (_: unknown, id: string) => id }));
vi.mock("../copy-chat-transcript", () => ({ copyChatTranscript: mocks.copy }));

import { useAddChildSessionHotkey } from "../use-add-child-session-hotkey";
import { useCopyChatHotkey } from "../use-copy-chat-hotkey";
import { useForkChatHotkey } from "../use-fork-chat-hotkey";
import { useGoHomeHotkey } from "../use-go-home-hotkey";
import { useNewTabHotkeys } from "../use-new-chat-hotkey";
import { usePreviewHotkey } from "../workbench/tabs/use-preview-hotkey";
import { useViewedHotkey } from "../workbench/tabs/use-viewed-hotkey";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
beforeEach(() => {
  for (const mock of [mocks.dispatch, mocks.chat, mocks.terminal, mocks.fork, mocks.copy, mocks.child]) mock.mockClear();
  Object.assign(mocks, { terminalAgents: true, folder: "/repo" });
  Object.assign(mocks.state, { activePage: "workspace", activeChatId: "a" });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function mount(...hooks: (() => void)[]) {
  function App() {
    for (const hook of hooks) hook();
    return null;
  }
  act(() => root.render(createElement(App)));
}
function press(key: string, code: string, init: KeyboardEventInit = {}, target: Element = document.body) {
  const event = new KeyboardEvent("keydown", { key, code, metaKey: true, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

describe("commands that run once while their keys are held", () => {
  const toggle = vi.fn();
  it.each<[string, (enabled: boolean) => void, Parameters<typeof press>, ReturnType<typeof vi.fn>]>([
    ["Home", () => useGoHomeHotkey(), ["H", "KeyH", { shiftKey: true }], mocks.dispatch],
    ["fork", useForkChatHotkey, ["Enter", "Enter", { altKey: true }], mocks.fork],
    ["copy", useCopyChatHotkey, ["c", "KeyC", { altKey: true }], mocks.copy],
    ["add child", useAddChildSessionHotkey, ["t", "KeyT", { altKey: true }], mocks.child],
    ["preview", (enabled) => usePreviewHotkey(enabled, toggle), ["e", "KeyE"], toggle],
    ["viewed", (enabled) => useViewedHotkey(enabled, toggle), ["v", "KeyV", { altKey: true }], toggle],
  ])("%s", (name, hook, [key, code, init], action) => {
    action.mockClear();
    mount(() => hook(true));
    expect(press(key, code, init)).toBe(true);
    press(key, code, { ...init, repeat: true });
    expect(action).toHaveBeenCalledOnce();
    if (name === "Home") return;
    mount(() => hook(false));
    expect(press(key, code, init)).toBe(false);
    expect(action).toHaveBeenCalledOnce();
  });
});

describe("chat commands without a chat", () => {
  it.each([{ activePage: "home" }, { activeChatId: null }])("leave their keys to others (%o)", (state) => {
    Object.assign(mocks.state, state);
    mount(() => useForkChatHotkey(true), () => useCopyChatHotkey(true));
    expect(press("Enter", "Enter", { altKey: true })).toBe(false);
    expect(press("c", "KeyC", { altKey: true })).toBe(false);
    expect(mocks.fork).not.toHaveBeenCalled();
    expect(mocks.copy).not.toHaveBeenCalled();
  });

  it("copy only the chat they were pressed in while the layout is read", async () => {
    const map = Promise.resolve(new Map([["KeyC", "c"]]));
    vi.stubGlobal("navigator", { platform: "MacIntel", keyboard: { getLayoutMap: () => map } });
    mount(() => useCopyChatHotkey(true));
    press("ç", "KeyC", { altKey: true });
    mocks.state.activeChatId = "b";
    await map;
    await Promise.resolve();
    expect(mocks.copy).not.toHaveBeenCalled();
  });
});

describe("new tabs", () => {
  it("leaves the terminal agent shortcut alone after switching to another computer", () => {
    mount(useNewTabHotkeys);
    mocks.folder = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    expect(press("T", "KeyT", { shiftKey: true })).toBe(false);
    expect(mocks.terminal).not.toHaveBeenCalled();
    mocks.folder = "/repo";
    expect(press("T", "KeyT", { shiftKey: true })).toBe(true);
  });

  it("open a chat and a terminal agent", () => {
    mount(useNewTabHotkeys);
    expect(press("t", "KeyT")).toBe(true);
    expect(press("T", "KeyT", { shiftKey: true })).toBe(true);
    expect(mocks.chat).toHaveBeenCalledOnce();
    expect(mocks.terminal).toHaveBeenCalledOnce();
  });

  it("leave the keys alone while terminal agents are off, and outside a workspace", () => {
    mocks.terminalAgents = false;
    mount(useNewTabHotkeys);
    expect(press("T", "KeyT", { shiftKey: true })).toBe(false);
    expect(press("t", "KeyT")).toBe(true);
    expect(mocks.chat).toHaveBeenCalledOnce();
    mocks.chat.mockClear();
    mocks.folder = null;
    expect(press("t", "KeyT")).toBe(false);
    mocks.folder = "/repo";
    mocks.terminalAgents = true;
    mount(() => useNewTabHotkeys(false));
    expect(press("t", "KeyT")).toBe(false);
    expect(press("T", "KeyT", { shiftKey: true })).toBe(false);
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.terminal).not.toHaveBeenCalled();
  });

  it("leave ⌘T in a workbench terminal to New terminal", () => {
    const host = document.body.appendChild(document.createElement("div"));
    host.innerHTML = '<div data-terminal-session="pty-1"><textarea></textarea></div>';
    mount(useNewTabHotkeys);
    press("t", "KeyT", {}, host.querySelector("textarea")!);
    expect(mocks.chat).not.toHaveBeenCalled();
  });
});
