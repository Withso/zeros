// @vitest-environment jsdom
import { createElement as h, useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scheduleComposerFocus } from "../../../features/agent/composer-focus-handoff";
import { TerminalSessionView } from "../terminal-session-view";
import { useTerminalStore } from "../terminal-store";

const pty = vi.hoisted(() => ({ create: vi.fn(), write: vi.fn(async () => {}), id: "" }));
type Term = { textarea?: HTMLTextAreaElement; input(data: string, wasUserInput?: boolean): void };

vi.mock("@xterm/xterm", async () => {
  const { Terminal: Headless } = await import("@xterm/headless");
  return {
    Terminal: class extends Headless {
      textarea?: HTMLTextAreaElement;
      open(parent: HTMLElement) { this.textarea = document.createElement("textarea"); parent.appendChild(this.textarea); }
      focus() { this.textarea?.focus(); }
      attachCustomKeyEventHandler() {}
      registerLinkProvider() { return { dispose() {} }; }
      refresh() {}
      onKey() { return { dispose() {} }; }
    },
  };
});
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class { activate() {} dispose() {} fit() {} proposeDimensions() { return { cols: 80, rows: 24 }; } },
}));
vi.mock("../../../platform/pty", () => ({
  ptyCreate: pty.create,
  ptyKill: async () => {},
  ptyResize: async () => {},
  ptyWrite: pty.write,
  ptyTerminals: async () => [{ sessionId: pty.id, workspaceId: null, cwd: "", createdAt: 0 }],
  onPtyExit: async () => () => {},
  onPtyData: async () => () => {},
}));
vi.mock("../../../platform/bridge/direct-terminals", () => ({ isDirectPty: () => false, onDirectPtyReconnected: () => () => {},
  watchCloudTerminalView: () => () => {} }));
vi.mock("../../../features/agent/renderers/syntax", () => ({ ensureThemeColors: async () => undefined, getThemeColorsSync: () => undefined }));

const folderB = "/Users/me/b";
let root: Root | undefined;
let term: Term | undefined;
let sessionId = "";

/** Workspace B's terminal (hidden in place, as the decks hide it) beside workspace A's composer, which takes
 *  the keyboard through the real handoff when A becomes active. */
function Surfaces({ workspace }: { workspace: "A" | "B" }) {
  const composer = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const editor = composer.current;
    if (workspace !== "A" || !editor) return;
    return scheduleComposerFocus(editor, () => true, () => editor.focus());
  }, [workspace]);
  return h("div", null,
    h("div", { "data-pane-root": "", ...(workspace === "A" ? {} : { inert: "" }) },
      h("div", { ref: composer, contentEditable: true, tabIndex: 0, "data-testid": "composer" })),
    h("div", { ...(workspace === "B" ? {} : { inert: "" }), className: workspace === "B" ? "visible" : "invisible" },
      h(TerminalSessionView, { sessionId, cwd: folderB, visible: workspace === "B",
        onTerminalReady: (value: unknown) => { term = value as Term; } })));
}

async function show(workspace: "A" | "B") {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(h(Surfaces, { workspace })));
}
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));

beforeEach(() => {
  pty.create.mockReset(); pty.write.mockClear();
  sessionId = pty.id = useTerminalStore.getState().createSession(folderB).id;
  pty.create.mockImplementation(async () => ({ sessionId, pid: 1, cwd: folderB, cols: 80, rows: 24 }));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = undefined; term = undefined; document.body.innerHTML = "";
  useTerminalStore.setState({ sessions: [], activeTerminalTabByFolder: {} });
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("a terminal hidden by a workspace switch", () => {
  it("releases focus it held before the switch, and the destination composer takes the keyboard", async () => {
    await show("B");
    await vi.waitFor(() => expect(pty.create).toHaveBeenCalled());
    term!.textarea!.focus();
    expect(document.activeElement).toBe(term!.textarea);

    await show("A");
    // Released in the switch's own commit, before any passive effect reads the focus.
    expect(document.activeElement).not.toBe(term!.textarea);
    await settle();
    expect(document.activeElement).toBe(document.querySelector("[data-testid='composer']"));
  });

  it("never takes focus while hidden", async () => {
    await show("B");
    await vi.waitFor(() => expect(pty.create).toHaveBeenCalled());
    await show("A");
    term!.textarea!.focus();
    expect(document.activeElement).not.toBe(term!.textarea);
  });

  it("never sends typing to its shell while hidden", async () => {
    await show("B");
    await vi.waitFor(() => expect(pty.create).toHaveBeenCalled());
    await settle();
    term!.input("ls\r", true);
    expect(pty.write).toHaveBeenCalledWith(expect.objectContaining({ sessionId, data: "ls\r" }));
    pty.write.mockClear();

    await show("A");
    term!.input("rm -rf build\r", true);
    expect(pty.write).not.toHaveBeenCalled();
  });
});
