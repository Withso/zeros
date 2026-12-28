// @vitest-environment jsdom
import { Terminal } from "@xterm/headless";
import type { ILinkHandler, ILinkProvider } from "@xterm/xterm";
import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalHistoryEntry, TerminalHistoryKey, TerminalHistoryOutput, TerminalHistorySnapshot } from "../../../../../shared/terminal-history";
import { TerminalMirror } from "../../../../engine/pty/mirror";
import { TerminalSessionView } from "../terminal-session-view";
import { clearSavedTerminalHistory, clearTerminalFolders, startTerminalHistory, useTerminalStore } from "../terminal-store";

const transport = vi.hoisted(() => ({
  create: vi.fn(),
  exit: undefined as ((event: { sessionId: string; exitCode: number | null; signal: null; idle?: boolean }) => void) | undefined,
  replies: vi.fn(),
  clear: vi.fn(),
  data: undefined as ((event: { sessionId: string; data: string; clear?: true }) => void) | undefined,
  openUrl: vi.fn(),
  info: vi.fn(() => "notice"),
}));

vi.mock("../../../shared/ui/primitives/elements/toast", async (original) => ({
  ...await original<typeof import("../../../shared/ui/primitives/elements/toast")>(),
  toast: { info: transport.info, isShown: () => true },
}));

vi.mock("@xterm/xterm", async () => {
  const { Terminal: Headless } = await import("@xterm/headless");
  return {
    Terminal: class extends Headless {
      private readonly keys = new Set<() => void>();
      private keyHandler?: (event: KeyboardEvent) => boolean;
      private linkProvider?: ILinkProvider;
      host!: HTMLElement;
      open(host: HTMLElement) { this.host = host; }
      attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
        this.keyHandler = handler;
      }
      registerLinkProvider(provider: ILinkProvider) {
        this.linkProvider = provider;
        return { dispose: () => { this.linkProvider = undefined; } };
      }
      linksAt(line: number) {
        return new Promise((resolve) => {
          if (this.linkProvider) this.linkProvider.provideLinks(line, resolve);
          else resolve(undefined);
        });
      }
      pressEnter(options: KeyboardEventInit = {}) {
        const event = new KeyboardEvent("keydown", { key: "Enter", cancelable: true, ...options });
        if (this.keyHandler?.(event) !== false) this.sendKey("\r");
        return event;
      }
      keepsKey(options: KeyboardEventInit) {
        const event = new KeyboardEvent("keydown", { cancelable: true, ...options });
        let forwarded = false;
        const shell = () => { forwarded = this.keyHandler?.(event) !== false; };
        this.host.addEventListener("keydown", shell);
        this.host.dispatchEvent(event);
        this.host.removeEventListener("keydown", shell);
        return { forwarded, event };
      }
      refresh() {}
      focus() {}
      hasSelection() { return false; }
      onKey(listener: () => void) {
        this.keys.add(listener);
        return { dispose: () => this.keys.delete(listener) };
      }
      sendKey(value: string) {
        for (const callback of this.keys) callback();
        this.input(value);
      }
    },
  };
});

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    activate() {}
    dispose() {}
    fit() {}
    proposeDimensions() {
      return { cols: 80, rows: 24 };
    }
  },
}));

vi.mock("../../../platform/pty", () => ({
  ptyCreate: transport.create,
  ptyKill: async () => {},
  ptyResize: async () => {},
  ptyWrite: transport.replies,
  ptyClear: transport.clear,
  onPtyExit: async (listener: typeof transport.exit) => {
    transport.exit = listener;
    return () => {};
  },
  onPtyData: async (listener: typeof transport.data) => {
    transport.data = listener;
    return () => {};
  },
}));

vi.mock("../../../features/agent/renderers/syntax", () => ({
  ensureThemeColors: async () => undefined,
  getThemeColorsSync: () => undefined,
}));

vi.mock("../../../platform/app", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../platform/app")>(),
  shellOpenUrl: transport.openUrl,
}));

vi.mock("../../../state/cloud-workspace-catalog", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../state/cloud-workspace-catalog")>(),
  cloudWorkspaceDocument: () => ({ status: "ready", capabilities: { canWrite: true } }),
}));

const restoreLine = "── Restored from your last session ──";
const local = "/terminal-fixture/local";
const other = "/terminal-fixture/organization-local";
const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const placements = [
  ["Local Personal", local],
  ["organization Local fixture", other],
  ["Cloud fixture", cloud],
] as const;
const quitPreparers = new Set<() => Promise<void>>();
const records = new Map<string, TerminalHistoryOutput>();
const mirrors = new Map<string, TerminalHistorySnapshot>();
const recordKey = (folder: string, id: string) => JSON.stringify([folder, id]);
type InputTerminal = Terminal & {
  host: HTMLElement;
  linksAt(line: number): Promise<import("@xterm/xterm").ILink[] | undefined>;
  pressEnter(options?: KeyboardEventInit): KeyboardEvent;
  keepsKey(options: KeyboardEventInit): { forwarded: boolean; event: KeyboardEvent };
  sendKey(value: string): void;
};
let root: Root | undefined;
let stopHistory: () => void;

function createSession(folder: string) {
  return useTerminalStore.getState().createSession(folder).id;
}

function unmount() {
  if (root) flushSync(() => root?.unmount());
  root = undefined;
}

function write(id: string, data: string) {
  transport.data?.({ sessionId: id, data });
}

async function mount(
  folder: string,
  id: string,
  shell?: { pid: number; replay?: string; prompt?: string; replayObservedAt?: number; initialCommand?: string },
  observeReady?: (value: InputTerminal) => void,
) {
  unmount();
  const createCount = transport.create.mock.calls.length + 1;
  transport.create.mockImplementationOnce(async () => {
    const prompt = shell?.prompt ?? "fresh prompt $ ";
    if (prompt) write(id, prompt);
    return {
      sessionId: id, pid: shell?.pid ?? createCount, cwd: folder, cols: 80, rows: 24,
      ...(shell?.replay !== undefined ? { reattached: true, replay: shell.replay } : {}),
      ...(shell?.replayObservedAt !== undefined ? { replayObservedAt: shell.replayObservedAt } : {}),
    };
  });
  let term: Terminal | undefined;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() =>
    root?.render(h(TerminalSessionView, {
      sessionId: id,
      cwd: folder,
      visible: true,
      persistLocalOutput: true,
      initialCommand: shell?.initialCommand,
      onTerminalReady: (value) => {
        term = value as unknown as Terminal;
        if (term) observeReady?.(term as InputTerminal);
      },
    })),
  );
  await vi.waitFor(() => expect(transport.create).toHaveBeenCalledTimes(createCount));
  return term! as InputTerminal;
}

async function rendered(term: Terminal) {
  await new Promise<void>((resolve) => term.write("", resolve));
  const buffer = term.buffer.normal;
  return Array.from({ length: buffer.length }, (_, line) =>
    buffer.getLine(line)?.translateToString(true),
  ).join("\n").trimEnd();
}

async function quit() {
  await prepareToQuit();
  unmount();
}

async function prepareToQuit() {
  await Promise.all([...quitPreparers].map((prepare) => prepare()));
}

const remote = cloud.replace("cloud:", "remote:");
describe.each([...placements, ["Remote fixture", remote] as const])("terminal links in %s", (_placement, folder) => {
  it("routes wrapped links and hidden destinations from the terminal’s own workspace", async () => {
    const id = createSession(folder);
    const term = await mount(folder, id, { pid: 1, prompt: "" });
    const url = `http://localhost:5173/${"path/".repeat(16)}page`;
    await new Promise<void>((resolve) => term.write(`\r\n${url}\r\n`, resolve));
    const links = await term.linksAt(2);
    expect(links?.[0]).toMatchObject({ text: url, range: { start: { y: 2 }, end: { y: 3 } } });
    links![0].activate(new MouseEvent("click"), url);
    expect(transport.openUrl).not.toHaveBeenCalled();
    const click = new MouseEvent("click", { metaKey: true });
    links![0].activate(click, url);
    const handler = (term.options as unknown as { linkHandler: ILinkHandler }).linkHandler;
    const range = { start: { x: 1, y: 4 }, end: { x: 4, y: 4 } };
    handler.activate(click, "https://example.org/docs", range);
    handler.activate(click, "file:///Users/test/private", range);
    handler.activate(click, "https://user:secret@example.org/", range);
    handler.activate(click, "http://[::1]:5173/private?query", range);
    handler.activate(new MouseEvent("mouseup", { button: 1 }), "http://0.0.0.0:5173/", range);
    const elsewhere = folder === cloud || folder === remote;
    expect(transport.openUrl.mock.calls).toEqual(elsewhere ? [["https://example.org/docs"]] :
      [[url], ["https://example.org/docs"], ["http://[::1]:5173/private?query"]]);
    if (elsewhere) {
      const machine = folder === cloud ? "the cloud machine" : "another computer";
      const description = folder === cloud ? "Previews aren’t available in cloud workspaces yet" : "Previews aren’t available on other computers yet";
      const options = expect.objectContaining({ description });
      expect(transport.info).toHaveBeenCalledWith(`localhost:5173 runs on ${machine}`, options);
      expect(transport.info).toHaveBeenCalledWith(`[::1]:5173 runs on ${machine}`, options);
      expect(transport.info).toHaveBeenCalledWith(`0.0.0.0:5173 runs on ${machine}`, options);
      expect(transport.info).toHaveBeenLastCalledWith(`0.0.0.0:5173 runs on ${machine}`, { description, id: "notice" });
    } else expect(transport.info).not.toHaveBeenCalled();
  });
});

describe.each(placements)("terminal interactions in %s", (_placement, folder) => {
  it("shows the destination of an OSC 8 link while hovering", async () => {
    const id = createSession(folder);
    const term = await mount(folder, id, { pid: 1, prompt: "" });
    const handler = (term.options as unknown as { linkHandler: ILinkHandler }).linkHandler;
    const range = { start: { x: 1, y: 1 }, end: { x: 4, y: 1 } };
    const url = "https://example.org/real-destination";
    flushSync(() => handler.hover?.(new MouseEvent("mousemove"), url, range));
    expect(document.body.textContent).toContain(url);
    expect(transport.openUrl).not.toHaveBeenCalled();
    flushSync(() => handler.leave?.(new MouseEvent("mousemove"), url, range));
    expect(document.body.textContent).not.toContain(url);
  });

  it("hands Control+Tab and Control+Shift+Tab to xterm for the shell or TUI", async () => {
    const term = await mount(folder, createSession(folder));
    for (const shiftKey of [false, true]) {
      const { forwarded, event } = term.keepsKey({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey });
      expect(forwarded).toBe(true);
      expect(event.defaultPrevented).toBe(false);
    }
  });

  it("copies the selected output on Command+C and leaves Control+Command+C to Copy link", async () => {
    const term = await mount(folder, createSession(folder));
    Object.assign(term, { hasSelection: () => true, getSelection: () => "selected output" });
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    try {
      const press = (modifiers: KeyboardEventInit) => term.keepsKey({ key: "c", code: "KeyC", ...modifiers });
      expect(press({ metaKey: true, ctrlKey: true }).event.defaultPrevented).toBe(false);
      expect(writeText).not.toHaveBeenCalled();
      expect(press({ metaKey: true }).forwarded).toBe(false);
      expect(press({ ctrlKey: true }).forwarded).toBe(false);
      expect(writeText.mock.calls).toEqual([["selected output"], ["selected output"]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses legacy Enter until the program enables disambiguation, and restores it on pop", async () => {
    const id = createSession(folder);
    const term = await mount(folder, id);
    transport.replies.mockClear();
    const send = async (sequence: string) => {
      write(id, sequence);
      await rendered(term);
    };
    term.pressEnter({ shiftKey: true });
    await send("\x1b[?u\x1b[>1u\x1b[?u");
    term.pressEnter({ shiftKey: true });
    term.pressEnter();
    await send("\x1b[<u\x1b[?u");
    term.pressEnter({ shiftKey: true });
    expect(transport.replies.mock.calls.map(([message]) => message)).toEqual(
      ["\r", "\x1b[?0u", "\x1b[?1u", "\x1b[13;2u", "\r", "\x1b[?0u", "\r"]
        .map((data) => ({ sessionId: id, data, inputSource: data.startsWith("\x1b[?") ? "auto" : "user" })),
    );
  });

  it("applies set modes and keeps independent keyboard stacks for each screen", async () => {
    const id = createSession(folder);
    const term = await mount(folder, id);
    transport.replies.mockClear();
    for (const sequence of [
      "\x1b[=1u\x1b[>0u\x1b[=1;2u\x1b[?u",
      "\x1b[?1049h\x1b[?u\x1b[>1u\x1b[=1;3u\x1b[?u",
      "\x1b[?1049l\x1b[?u\x1b[<2u\x1b[?u",
    ]) {
      write(id, sequence);
      await rendered(term);
    }
    expect(transport.replies.mock.calls.map(([message]) => message)).toEqual(
      [1, 0, 0, 1, 0].map((flags) => ({ sessionId: id, data: `\x1b[?${flags}u`, inputSource: "auto" })),
    );
  });

  it("separates xterm replies from typed, pasted, and IME input without changing the bytes", async () => {
    const id = createSession(folder);
    const term = await mount(folder, id);
    transport.replies.mockClear();
    term.sendKey("x");
    term.host.dispatchEvent(new Event("paste", { bubbles: true }));
    await new Promise<void>(resolve => term.write("\x1b[2;3H\x1b[6n\x1b[c", resolve));
    term.input("\x1b[200~pasted\x1b[201~", true);
    term.host.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "入力" }));
    await new Promise<void>(resolve => term.write("\x1b[6n", resolve));
    term.input("入力", true);
    expect(transport.replies.mock.calls.map(([message]) => message)).toEqual([
      { sessionId: id, data: "x", inputSource: "user" },
      { sessionId: id, data: "\x1b[2;3R", inputSource: "auto" },
      { sessionId: id, data: "\x1b[?1;2c", inputSource: "auto" },
      { sessionId: id, data: "\x1b[200~pasted\x1b[201~", inputSource: "user" },
      { sessionId: id, data: "\x1b[2;3R", inputSource: "auto" },
      { sessionId: id, data: "入力", inputSource: "user" },
    ]);
  });

  it("tags the app-generated terminal start command as automatic", async () => {
    const id = createSession(folder);
    await mount(folder, id, { pid: 1, initialCommand: "printf hello" });
    await vi.waitFor(() => expect(transport.replies).toHaveBeenCalledExactlyOnceWith({
      sessionId: id, data: " printf hello\r", inputSource: "auto",
    }));
  });

  it("restores the live program's keyboard stack on reattach", async () => {
    const id = createSession(folder);
    const mirror = new TerminalMirror(80, 24);
    try {
      mirror.write("shell\r\n\x1b[>1u\x1b[?1049h\x1b[H\x1b[>1uagent");
      const replay = (await mirror.snapshot()).data;
      const term = await mount(folder, id, { pid: 1, replay, prompt: "" });
      await rendered(term);
      expect(term.buffer.active.type).toBe("alternate");
      expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("agent");
      transport.replies.mockClear();
      term.pressEnter({ shiftKey: true });
      write(id, "\x1b[<u");
      await rendered(term);
      term.pressEnter({ shiftKey: true });
      write(id, "\x1b[?1049l");
      await rendered(term);
      term.pressEnter({ shiftKey: true });
      write(id, "\x1b[<u");
      await rendered(term);
      term.pressEnter({ shiftKey: true });
      expect(transport.replies.mock.calls.map(([message]) => message.data)).toEqual(
        ["\x1b[13;2u", "\r", "\x1b[13;2u", "\r"],
      );
    } finally {
      mirror.dispose();
    }
  });

  it("clears both keyboard stacks when the prompt returns, including on reattach", async () => {
    const id = createSession(folder);
    const term = await mount(folder, id);
    const mirror = new TerminalMirror(80, 24);
    try {
      const negotiation = "\x1b[>1u\x1b[>1u\x1b[?1049h\x1b[>1u";
      const prompt = "\x1b]133;A\x07shell prompt $ ";
      write(id, negotiation);
      mirror.write(negotiation);
      await rendered(term);
      term.pressEnter({ shiftKey: true });
      write(id, prompt);
      mirror.write(prompt);
      await rendered(term);
      term.pressEnter({ shiftKey: true });
      write(id, "\x1b[?1049l\x1b[<u");
      await rendered(term);
      term.pressEnter({ shiftKey: true });
      const replay = (await mirror.snapshot()).data;
      const reattached = await mount(folder, id, { pid: 1, replay, prompt: "" });
      await rendered(reattached);
      reattached.pressEnter({ shiftKey: true });
      expect(transport.replies.mock.calls.map(([message]) => message.data)).toEqual(
        ["\x1b[13;2u", "\r", "\r", "\r"],
      );
    } finally {
      mirror.dispose();
    }
  });

  it("keeps fish keyboard mode after its annotated prompt mark", async () => {
    const id = createSession(folder);
    const term = await mount(folder, id);
    write(id, "\x1b]133;A\x07\x1b[=5u\x1b]133;A;click_events=1\x07");
    await rendered(term);
    term.pressEnter({ shiftKey: true });
    expect(transport.replies).toHaveBeenCalledExactlyOnceWith({ sessionId: id, data: "\x1b[13;2u", inputSource: "user" });
  });

  it("clears queued keyboard negotiation on PTY exit before restarting the shell", async () => {
    const id = createSession(folder);
    const term = await mount(folder, id);
    write(id, "\x1b[>1u");
    await rendered(term);
    term.pressEnter({ shiftKey: true });
    write(id, "\x1b[>1u");
    transport.exit?.({ sessionId: id, exitCode: 9, signal: null });
    expect(await rendered(term)).toContain("process exited with code 9");
    transport.create.mockImplementationOnce(async () => {
      write(id, "new shell prompt $ ");
      return { sessionId: id, pid: 2, cwd: folder, cols: 80, rows: 24 };
    });
    term.sendKey("x");
    await vi.waitFor(async () => expect(await rendered(term)).toContain("new shell prompt"));
    term.pressEnter({ shiftKey: true });
    expect(transport.replies.mock.calls.map(([message]) => message.data)).toEqual(["\x1b[13;2u", "\r"]);
  });
});

const clearKey = { key: "k", code: "KeyK", metaKey: true };

describe.each(placements)("clearing a terminal in %s", (_placement, folder) => {
  it("keeps only the line being typed, tells the machine that keeps the terminal, and leaves Control+K to the shell", async () => {
    const id = createSession(folder);
    const term = await mount(folder, id, { pid: 7, prompt: "" });
    for (let line = 0; line < 60; line++) write(id, `secret ${line}\r\n`);
    write(id, "$ git st");
    await rendered(term);
    transport.replies.mockClear();
    expect(term.keepsKey({ key: "k", code: "KeyK", ctrlKey: true }).forwarded).toBe(true);
    expect(term.keepsKey({ ...clearKey, repeat: true }).forwarded).toBe(true);
    expect(transport.clear).not.toHaveBeenCalled();
    expect(await rendered(term)).toContain("secret");

    const { forwarded, event } = term.keepsKey(clearKey);
    write(id, "atus\r\nclean");
    expect([forwarded, event.defaultPrevented]).toEqual([false, true]);
    expect(transport.clear).toHaveBeenCalledExactlyOnceWith({ sessionId: id });
    expect(await rendered(term)).toBe("$ git status\nclean");
    expect(term.buffer.active.baseY).toBe(0);
    expect(transport.replies).not.toHaveBeenCalled();
  });

  it("follows a clear made in another view", async () => {
    const id = createSession(folder);
    const term = await mount(folder, id, { pid: 7, prompt: "" });
    write(id, "secret\r\n$ ");
    transport.data?.({ sessionId: id, data: "", clear: true });
    write(id, "ls\r\nREADME");
    expect(await rendered(term)).toBe("$ ls\nREADME");
    expect(transport.clear).not.toHaveBeenCalled();
  });
});

describe("clearing a Local terminal", () => {
  it.each([local, other])("brings nothing back after a reload or an app restart in %s", async (folder) => {
    const id = createSession(folder), key = recordKey(folder, id), mirror = new TerminalMirror(80, 24);
    const print = (data: string) => { mirror.write(data); write(id, data); };
    const reload = async () => mount(folder, id, { pid: 7, prompt: "", replay: (await mirror.snapshot()).data });
    let term = await mount(folder, id, { pid: 7, prompt: "" });
    transport.clear.mockImplementation(async () => { mirror.clear(); transport.data?.({ sessionId: id, data: "", clear: true }); });
    print("secret\r\n$ ");
    await rendered(term);
    await quit();
    expect(records.get(key)?.text).toContain("secret");

    term = await reload();
    await vi.waitFor(async () => expect(await rendered(term)).toContain("secret"));
    term.keepsKey(clearKey);
    await vi.waitFor(() => expect(records.has(key)).toBe(false));
    print("ls\r\nREADME\r\n$ ");
    expect(await rendered(term)).toBe("$ ls\nREADME\n$");
    await quit();
    term = await reload();
    await vi.waitFor(async () => expect(await rendered(term)).toBe("$ ls\nREADME\n$"));
    await quit();
    expect(records.get(key)?.text).toBe("$ ls\nREADME\n$ ");

    const restarted = await rendered(await mount(folder, id, { pid: 8 }));
    expect(restarted).toContain("README");
    expect(restarted).not.toContain("secret");
    mirror.dispose();
  });

  it("applies in turn with output held back while the view attaches", async () => {
    const id = createSession(local);
    transport.create.mockImplementationOnce(async () => {
      write(id, "secret\r\n$ ");
      transport.data?.({ sessionId: id, data: "", clear: true });
      write(id, "ls");
      return { sessionId: id, pid: 7, cwd: local, cols: 80, rows: 24, reattached: true, replay: "older secret\r\n" };
    });
    const term = await mount(local, id);
    await vi.waitFor(async () => expect(await rendered(term)).toBe("$ ls"));
  });

  it("saves what the terminal shows again after the saved history was cleared in Settings", async () => {
    const id = createSession(local), key = recordKey(local, id);
    const term = await mount(local, id, { pid: 7, prompt: "" });
    write(id, "secret\r\n$ ");
    await rendered(term);
    await clearSavedTerminalHistory();
    term.keepsKey(clearKey);
    write(id, "ls\r\nREADME\r\n");
    await rendered(term);
    await quit();
    expect(records.get(key)?.text).toBe("$ ls\nREADME");
  });

  it("leaves Command+K to the command palette in a sign-in or one-time terminal", async () => {
    for (const props of [{ ephemeral: true }, { ephemeral: true, loginProvider: "claude" as const }]) {
      unmount();
      const id = createSession(local);
      transport.create.mockResolvedValueOnce({ sessionId: id, pid: 7, cwd: local, cols: 80, rows: 24 });
      let term: InputTerminal | undefined;
      root = createRoot(document.body.appendChild(document.createElement("div")));
      flushSync(() => root?.render(h(TerminalSessionView, { sessionId: id, cwd: local, visible: true, ...props,
        onTerminalReady: (value) => { term ??= value as unknown as InputTerminal; } })));
      expect(term!.keepsKey(clearKey).forwarded).toBe(true);
      expect(term!.host.matches("[data-clearable-terminal]")).toBe(false);
    }
    expect(transport.clear).not.toHaveBeenCalled();
  });
});

beforeEach(() => {
  localStorage.clear();
  records.clear();
  mirrors.clear();
  const cleared = new Map<string, number>();
  let generation = 0;
  transport.create.mockReset();
  transport.replies.mockReset().mockResolvedValue(undefined);
  transport.clear.mockReset().mockResolvedValue(undefined);
  transport.info.mockClear();
  transport.openUrl.mockReset().mockResolvedValue(undefined);
  window.__ZEROS_NATIVE__ = {
    invoke: vi.fn(async (_command, args) => {
      const argsWithKeys = args as { key: TerminalHistoryKey; keys: TerminalHistoryKey[] };
      if (args?.action === "read") {
        const key = recordKey(argsWithKeys.key.folder, argsWithKeys.key.id);
        return { output: records.get(key), clearGeneration: cleared.get(key) };
      }
      if (args?.action === "clear") {
        records.clear();
        generation++;
        for (const { folder, id } of argsWithKeys.keys) cleared.set(recordKey(folder, id), generation);
        return generation;
      }
      if (args?.action === "snapshot") return argsWithKeys.keys.flatMap(({ folder, id }) => {
        const mirror = mirrors.get(recordKey(folder, id));
        return mirror ? [mirror] : [];
      });
      if (args?.action === "remove") {
        for (const { folder, id } of argsWithKeys.keys) {
          records.delete(recordKey(folder, id));
          cleared.delete(recordKey(folder, id));
        }
      }
      if (args?.action === "retain") {
        const keys = new Set(argsWithKeys.keys.map(({ folder, id }) => recordKey(folder, id)));
        for (const key of records.keys()) {
          if (!keys.has(key)) records.delete(key);
        }
      }
      if (args?.action === "save") {
        for (const { key, output, clearGeneration } of args.entries as TerminalHistoryEntry[]) {
          const identity = recordKey(key.folder, key.id);
          if (cleared.get(identity) === clearGeneration) records.set(identity, output);
        }
      }
    }) as NonNullable<Window["__ZEROS_NATIVE__"]>["invoke"],
    on: () => () => {},
    beforeQuit: (prepare) => {
      quitPreparers.add(prepare);
      return () => { quitPreparers.delete(prepare); };
    },
  };
  stopHistory = startTerminalHistory();
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});

afterEach(() => {
  unmount();
  stopHistory();
  document.body.replaceChildren();
  delete window.__ZEROS_NATIVE__;
  useTerminalStore.setState({ sessions: [], activeTerminalTabByFolder: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Local terminal output at app restart", () => {
  it.each([local, other])("keeps live scrollback and saves only new output after clearing %s", async (folder) => {
    const id = createSession(folder);
    const term = await mount(folder, id, { pid: 7, prompt: "" });
    const key = recordKey(folder, id);
    write(id, "old visible text");
    expect(await rendered(term)).toContain("old visible text");
    records.set(key, { text: "old saved text", pid: 7, prefixLength: 0, hasInput: true });
    await clearSavedTerminalHistory();
    expect(records.has(key)).toBe(false);
    expect(await rendered(term)).toContain("old visible text");
    write(id, " and new output\r\n");
    await vi.waitFor(async () => expect(await rendered(term)).toContain("old visible text and new output"));
    mirrors.set(key, { folder, id, pid: 7, text: "old visible text and new output", observedAt: Date.now() });
    await quit();
    expect(records.get(key)?.text).toBe(" and new output");
    const reattached = await mount(folder, id, { pid: 7, replay: "old visible text and new output\r\n", prompt: "" });
    await vi.waitFor(async () => expect(await rendered(reattached)).toContain("old visible text and new output"));
    write(id, "more output\r\n");
    await quit();
    expect(records.get(key)?.text).toBe(" and new output\nmore output");
  });

  it("saves output after a clear at the renderer's Unicode 11 emoji widths", async () => {
    const id = createSession(local);
    const term = await mount(local, id, { pid: 7, prompt: "" });
    const key = recordKey(local, id);
    await clearSavedTerminalHistory();
    write(id, "\u{1F680}ab\x1b[1;19Hrp\r\n");
    await vi.waitFor(async () => expect(await rendered(term)).toContain("rp"));
    mirrors.set(key, { folder: local, id, pid: 7, text: "", observedAt: Date.now() });
    await quit();
    expect(records.get(key)?.text).toBe(`\u{1F680}ab${" ".repeat(14)}rp`);
  });

  it("puts bounded dimmed history before an early fresh prompt, with only one separator after successive restarts", async () => {
    const id = createSession(local);
    await mount(local, id);
    write(id, Array.from({ length: 300 }, (_, index) => `line ${index}\r\n`).join(""));
    write(id, "\x1b[31mtest passed\x1b[0m\r\n");
    await prepareToQuit();
    expect(records.get(recordKey(local, id))?.text).toContain("test passed");
    expect(Object.values(localStorage).join()).not.toContain("test passed");
    await quit();

    const reopened = await mount(local, id);
    const visible = await rendered(reopened);
    expect(visible).toContain(`test passed\n${restoreLine}\nfresh prompt $`);
    expect(visible).not.toContain("line 0\n");
    expect(reopened.buffer.normal.getLine(0)?.getCell(0)?.isDim()).toBeTruthy();
    expect(reopened.buffer.normal.getLine(reopened.buffer.normal.baseY + reopened.buffer.normal.cursorY)?.getCell(0)?.isDim()).toBeFalsy();

    await quit();
    const again = await rendered(await mount(local, id));
    expect(again.match(/Restored from your last session/g)).toHaveLength(1);
    expect(again.match(/test passed/g)).toHaveLength(1);
  });

  it("keeps exact owners separate and removes closed and deleted workspace history", async () => {
    const first = createSession(local);
    const second = createSession(other);
    await mount(local, first);
    write(first, "\r\nlocal A output\r\n");
    await quit();
    await mount(other, second);
    write(second, "\r\norganization-local B output\r\n");
    await quit();
    expect(await rendered(await mount(local, first))).toContain("local A output");
    expect(await rendered(await mount(other, second))).not.toContain("local A output");
    records.set(recordKey(local, "unlinked"), { text: "fixture", pid: 1, prefixLength: 0, hasInput: false });
    clearTerminalFolders([local]);
    expect(records.has(recordKey(local, first))).toBe(false);
    expect(records.has(recordKey(local, "unlinked"))).toBe(false);
    expect(await rendered(await mount(other, second))).toContain("organization-local B output");
    useTerminalStore.getState().forceCloseSession(second);
    await quit();
    expect(records.has(recordKey(other, second))).toBe(false);
    expect(Object.values(localStorage).join()).not.toMatch(/local A output|organization-local B output/);
  });

  it.each([0, 2])("keeps earlier history through a live reattach with initial PID %i", async (pid) => {
    const id = createSession(local);
    await mount(local, id);
    write(id, "\r\nold shell output\r\n");
    await quit();
    await mount(local, id, { pid });
    write(id, "\r\ncurrent shell output\r\n");
    await quit();

    const invoke = vi.mocked(window.__ZEROS_NATIVE__!.invoke);
    const originalInvoke = invoke.getMockImplementation()!;
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>((resolve) => { releaseHistory = resolve; });
    invoke.mockImplementation(async (...args) => {
      if (args[1]?.action === "read") await historyGate;
      return originalInvoke(...args);
    });
    const term = await mount(local, id, {
      pid: 2,
      replay: "current shell output\r\ncurrent shell prompt $",
    });
    releaseHistory();
    await vi.waitFor(async () => {
      const visible = await rendered(term);
      expect(visible).toContain(`old shell output\n${restoreLine}\ncurrent shell output`);
      expect(visible.match(/current shell output/g)).toHaveLength(1);
    });
  });

  it("does not add another copy of a multiline prompt after an idle restart", async () => {
    const id = createSession(local);
    const prompt = "workspace main\r\nfresh prompt $ ";
    await mount(local, id, { pid: 1, prompt });
    write(id, `printf example\r\nuseful output\r\n${prompt}`);
    await quit();
    await mount(local, id, { pid: 2, prompt });
    await quit();
    const visible = await rendered(await mount(local, id, { pid: 3, prompt }));
    expect(visible.match(/^workspace main$/gm)).toHaveLength(3);
    expect(visible).toContain("useful output");
  });

  it.each([false, true])("preserves repeated command output with live reattach=%s", async (reattach) => {
    const id = createSession(local);
    const output = "printf example\r\nsame result\r\nfresh prompt $ ";
    await mount(local, id);
    write(id, output);
    await quit();
    const term = await mount(local, id);
    term.sendKey("printf example\r");
    write(id, output);
    if (reattach) {
      await rendered(term);
      await mount(local, id, { pid: 2, replay: `fresh prompt $ ${output}` });
    }
    await quit();
    const visible = await rendered(await mount(local, id));
    expect(visible.match(/^same result$/gm)).toHaveLength(2);
  });

  it("updates the history boundary and PID after exit, key restart and live reload", async () => {
    const id = createSession(local);
    const term = await mount(local, id, { pid: 7 });
    write(id, `\r\nlive scrollback above the persistence limit\r\n${"line\r\n".repeat(201)}`);
    write(id, "\r\nold shell output\r\n");
    transport.exit?.({ sessionId: id, exitCode: 0, signal: null });
    transport.create.mockImplementationOnce(async () => {
      write(id, "new prompt $ ");
      return { sessionId: id, pid: 8, cwd: local, cols: 80, rows: 24 };
    });
    term.sendKey("x");
    await vi.waitFor(() => expect(transport.create).toHaveBeenCalledTimes(2));
    write(id, "\r\nnew shell output\r\n");
    expect(await rendered(term)).toContain("live scrollback above the persistence limit");
    const record = records.get(recordKey(local, id));
    expect(record?.pid).toBe(8);
    expect(record?.text.slice(0, record.prefixLength)).toContain("old shell output");
    expect(record?.text).not.toMatch(/process exited|restarting/);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const { SerializeAddon } = await import("@xterm/addon-serialize");
    const mirror = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    const addon = new SerializeAddon();
    mirror.loadAddon(addon);
    await new Promise<void>((resolve) => mirror.write("new prompt $ \r\nnew shell output\r\n", resolve));
    const replay = addon.serialize();
    mirror.dispose();
    const reloaded = await mount(local, id, { pid: 8, replay });
    await vi.waitFor(async () => {
      const visible = await rendered(reloaded);
      expect(visible).toContain(`old shell output\n${restoreLine}\nnew prompt $`);
      expect(visible.match(/new shell output/g)).toHaveLength(1);
    });
  });

  it("saves a reattach replay when the shell exits without sending new output", async () => {
    const id = createSession(local);
    const term = await mount(local, id, {
      pid: 7, replay: "output while detached\r\n", replayObservedAt: Date.now(), prompt: "",
    });
    expect(await rendered(term)).toContain("output while detached");
    transport.exit?.({ sessionId: id, exitCode: 0, signal: null });
    await prepareToQuit();
    expect(records.get(recordKey(local, id))?.text).toBe("output while detached");
  });

  it("restarts an exited full-screen shell in the normal buffer", async () => {
    const id = createSession(local);
    const term = await mount(local, id, { pid: 7 });
    write(id, "\r\nprevious normal output\r\n\x1b[?1049hfull-screen output");
    await rendered(term);
    expect(term.buffer.active.type).toBe("alternate");
    transport.exit?.({ sessionId: id, exitCode: 0, signal: null });
    transport.create.mockImplementationOnce(async () => {
      write(id, "new normal prompt $ ");
      return { sessionId: id, pid: 8, cwd: local, cols: 80, rows: 24 };
    });
    term.sendKey("x");
    await vi.waitFor(() => expect(transport.create).toHaveBeenCalledTimes(2));
    await prepareToQuit();
    expect(term.buffer.active.type).toBe("normal");
    expect(await rendered(term)).toContain("previous normal output");
    expect(records.get(recordKey(local, id))?.text).toContain("new normal prompt $");
    expect(records.get(recordKey(local, id))?.text).not.toContain("full-screen output");
  });

  it.each([
    ["paste", () => new Event("paste"), "pasted text"],
    ["IME composition", () => new CompositionEvent("compositionend", { bubbles: true, data: "日本語" }), "日本語"],
  ] as const)("restarts an exited Local shell on %s and forwards the input to the new PTY", async (label, event, data) => {
    const id = createSession(local);
    const term = await mount(local, id);
    transport.exit?.({ sessionId: id, exitCode: 0, signal: null });
    await new Promise<void>((resolve) => term.write("\x1b[6n", resolve));
    expect(transport.create).toHaveBeenCalledTimes(1);
    expect(transport.replies).not.toHaveBeenCalled();
    let completeRestart!: () => void;
    transport.create.mockImplementationOnce(() => new Promise((resolve) => {
      completeRestart = () => resolve({ sessionId: id, pid: 2, cwd: local, cols: 80, rows: 24 });
    }));
    const textarea = term.host.appendChild(document.createElement("textarea"));
    if (label === "IME composition") {
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", data }));
      await Promise.resolve();
    }
    textarea.addEventListener(event().type, () => {
      // An automatic reply can arrive while the browser-input marker is set.
      term.input("\x1b[1;1R", false);
      // Chromium can drain microtasks between the capture listener and xterm's
      // compositionend listener, which schedules the committed text for a timer.
      if (label === "IME composition") {
        queueMicrotask(() => setTimeout(() => term.input(data, true), 0));
      } else {
        term.input(data, true);
      }
    }, { once: true });
    textarea.dispatchEvent(event());
    await vi.waitFor(() => expect(transport.create).toHaveBeenCalledTimes(2));
    expect(transport.replies).not.toHaveBeenCalled();
    completeRestart();
    await vi.waitFor(() => expect(transport.replies.mock.calls).toEqual([[{ sessionId: id, data, inputSource: "user" }]]));
  });

  it("deletes history when the engine registry reports a remote close", async () => {
    const id = createSession(local);
    await mount(local, id);
    write(id, "\r\nremote close fixture\r\n");
    await prepareToQuit();
    useTerminalStore.getState().syncEngineTerminals(local, [{ sessionId: id, createdAt: 1 }], [id]);
    useTerminalStore.getState().syncEngineTerminals(local, [], []);
    expect(records.has(recordKey(local, id))).toBe(false);
    await prepareToQuit();
    expect(records.has(recordKey(local, id))).toBe(false);
  });

  it("collects the engine's latest output after the Local terminal view is evicted", async () => {
    const id = createSession(local);
    const term = await mount(local, id, { pid: 1 });
    write(id, "\r\nlast mounted output\r\n");
    await rendered(term);
    unmount();
    expect(records.get(recordKey(local, id))?.text).toContain("last mounted output");
    mirrors.set(recordKey(local, id), {
      folder: local, id, pid: 1, text: "last mounted output\nlatest background output", observedAt: Date.now(),
    });
    await prepareToQuit();
    expect(records.get(recordKey(local, id))?.text).toContain("latest background output");
    mirrors.clear();
    const reopened = await rendered(await mount(local, id, { pid: 2 }));
    expect(reopened).toContain(`latest background output\n${restoreLine}\nfresh prompt $`);
  });

  it.each([false, true])("never replays control sequences (tampered=%s)", async (tampered) => {
    const id = createSession(local);
    const controls = "\x1b]0;title\x07\x1b]2;title\x1b\\\x1b]52;c;ZmFrZQ==\x07" +
      "\x1b[c\x1b[6n\x9b6n\x9d2;title\x07";
    if (tampered) {
      records.set(recordKey(local, id), { text: `marker\n${controls}`, prefixLength: 0, pid: 1, hasInput: false });
    } else {
      await mount(local, id);
      write(id, `\r\nmarker\r\n${controls}`);
      await quit();
      const record = records.get(recordKey(local, id));
      expect(record?.text.replaceAll("\n", "")).not.toMatch(/\p{Cc}/u);
      expect(record?.hasInput).toBe(false);
    }
    transport.replies.mockClear();
    const title = vi.fn();
    const clipboard = vi.fn(() => true);
    const reopened = await mount(local, id, undefined, (term) => {
      term.onTitleChange(title);
      term.parser.registerOscHandler(52, clipboard);
    });
    expect(await rendered(reopened)).toContain("marker");
    expect(transport.replies).not.toHaveBeenCalled();
    expect(title).not.toHaveBeenCalled();
    expect(clipboard).not.toHaveBeenCalled();
  });

  it("does not add another copy of an unchanged idle prompt on a second restart", async () => {
    const id = createSession(local);
    await mount(local, id);
    write(id, "printf example\r\nuseful output\r\nfresh prompt $ ");
    await quit();
    await mount(local, id);
    await quit();
    const lines = (await rendered(await mount(local, id))).split("\n").map((line) => line.trimEnd());
    expect(lines).toEqual([
      "fresh prompt $ printf example",
      "useful output",
      "fresh prompt $",
      restoreLine,
      "fresh prompt $",
    ]);
  });

  it("preserves a divider-shaped row printed by the shell", async () => {
    const id = createSession(local);
    await mount(local, id);
    write(id, `\r\n${restoreLine}\r\nuser output\r\n`);
    await quit();
    const term = await mount(local, id);
    expect((await rendered(term)).match(/Restored from your last session/g)).toHaveLength(2);
    await prepareToQuit();
    expect(records.get(recordKey(local, id))?.text.match(/Restored from your last session/g)).toHaveLength(1);
  });

  it.each([
    { folder: cloud, native: true },
    { folder: local, native: false },
  ])("keeps app-private output storage disabled for $folder (native=$native)", async ({ folder, native }) => {
    if (!native) delete window.__ZEROS_NATIVE__;
    const id = createSession(folder);
    await mount(folder, id);
    write(id, "\r\nexclusion marker\r\n");
    await quit();
    expect(Object.values(localStorage).join()).not.toContain("exclusion marker");
    expect(await rendered(await mount(folder, id))).toBe("fresh prompt $");
    expect(transport.create.mock.lastCall?.[0].restore).toBe(folder === cloud ? true : undefined);
  });
});

it("shows only the dim closure line after a remote idle exit", async () => {
  const folder = cloud.replace("cloud:", "remote:");
  const id = createSession(folder);
  const term = await mount(folder, id);
  transport.exit?.({ sessionId: id, exitCode: null, signal: null, idle: true });
  const output = await rendered(term);
  expect(output).toContain("Zeros closed this idle terminal.");
  expect(output).not.toContain("process exited");
});
