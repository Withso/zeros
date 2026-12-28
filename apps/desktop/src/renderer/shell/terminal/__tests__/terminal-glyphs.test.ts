// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Terminal as HeadlessTerminal } from "@xterm/headless";
import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  terminalFontFamily,
  TERMINAL_SYMBOLS_FONT_FAMILY,
  loadTerminalFonts,
  remeasureTerminalGlyphs,
} from "../terminal-glyphs";
import { TerminalSessionView } from "../terminal-session-view";
import { useTerminalStore } from "../terminal-store";

const pty = vi.hoisted(() => ({ create: vi.fn(), resize: vi.fn(), cols: 80, id: "" }));

vi.mock("@xterm/xterm", async () => {
  const { Terminal: Headless } = await import("@xterm/headless");
  return {
    Terminal: class extends Headless {
      open() {}
      focus() {}
      attachCustomKeyEventHandler() {}
      registerLinkProvider() { return { dispose() {} }; }
      refresh() {}
      onKey() { return { dispose() {} }; }
    },
  };
});
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    term!: HeadlessTerminal;
    activate(term: HeadlessTerminal) { this.term = term; }
    dispose() {}
    fit() { this.term.resize(pty.cols, 24); }
    proposeDimensions() { return { cols: pty.cols, rows: 24 }; }
  },
}));
vi.mock("../../../platform/pty", () => ({
  ptyCreate: pty.create,
  ptyKill: async () => {},
  ptyResize: pty.resize,
  ptyWrite: async () => {},
  ptyTerminals: async () => [{ sessionId: pty.id, workspaceId: null, cwd: "", createdAt: 0 }],
  onPtyExit: async () => () => {},
  onPtyData: async () => () => {},
}));
vi.mock("../../../platform/bridge/direct-terminals", () => ({ isDirectPty: () => false, onDirectPtyReconnected: () => () => {},
  watchCloudTerminalView: () => () => {} }));
vi.mock("../../../features/agent/renderers/syntax", () => ({ ensureThemeColors: async () => undefined, getThemeColorsSync: () => undefined }));

const repo = (path: string) => resolve(process.cwd(), path);
const families = (stack: string) => stack.split(",").map((family) => family.trim().replace(/^['"]|['"]$/g, ""));
const fontCss = readFileSync(repo("apps/desktop/src/renderer/shell/terminal/terminal-symbols-font.css"), "utf8");

describe("terminal font stack", () => {
  it("is the app's --font-mono stack, then the bundled symbols font last", () => {
    const token = /--font-mono:\s*([^;]+);/.exec(readFileSync(repo("styles/zeros-tokens.css"), "utf8"))?.[1];
    for (const stack of [token!, `"Monaco", ${token}`]) {
      document.documentElement.style.setProperty("--code-stack", stack);
      expect(families(terminalFontFamily())).toEqual([...families(stack), TERMINAL_SYMBOLS_FONT_FAMILY]);
    }
    document.documentElement.style.removeProperty("--code-stack");
  });

  it("loads the symbols face only from the packaged woff2", () => {
    const face = /@font-face\s*{([^}]*)}/.exec(fontCss)?.[1] ?? "";
    expect(face).toContain(`font-family: "${TERMINAL_SYMBOLS_FONT_FAMILY}"`);
    const src = /src:([^;]+);/.exec(face)?.[1] ?? "";
    // An installed v2 copy uses older icon code points, so local() never wins.
    expect(src).not.toContain("local(");
    const urls = [...src.matchAll(/url\("([^"]+)"\)/g)].map((match) => match[1]);
    expect(urls).toEqual(["./fonts/SymbolsNerdFontMono-Regular.woff2"]);
    expect(existsSync(resolve(dirname(repo("apps/desktop/src/renderer/shell/terminal/terminal-symbols-font.css")), urls[0]))).toBe(true);
    // Icons only: emoji such as U+26A1 keep the system emoji font.
    expect(face).toMatch(/unicode-range:\s*U\+23FB-23FE, U\+2B58, U\+E000-F8FF, U\+F0000-FFFFD;/);
  });

  it.each([
    ["arrives during the load", [false, true], false, true],
    ["was already loaded", [true, true], false, false],
    ["fails to load", [false, false], true, false],
  ] as const)("reports the symbols face as arrived only when it %s", async (_case, ready, fail, arrived) => {
    let checks = 0;
    const fonts = {
      check: vi.fn(() => ready[Math.min(checks++, 1)]),
      load: vi.fn((font: string) => fail && font.includes(TERMINAL_SYMBOLS_FONT_FAMILY) ? Promise.reject(new Error("load")) : Promise.resolve([])),
    };
    await expect(loadTerminalFonts(fonts as unknown as FontFaceSet, 12)).resolves.toBe(arrived);
    expect(fonts.load).toHaveBeenCalledWith(`12px "${TERMINAL_SYMBOLS_FONT_FAMILY}"`, "\uE0B0");
    expect(fonts.load).toHaveBeenCalledWith('12px "Geist Mono Variable"');
  });

  it("clears xterm's per-family glyph widths without changing the family", () => {
    const sets: string[] = [];
    let family = terminalFontFamily();
    const term = { options: { get fontFamily() { return family; }, set fontFamily(value: string) { sets.push(value); family = value; } } };
    remeasureTerminalGlyphs(term as never);
    expect(sets).toHaveLength(2);
    expect(sets[0]).not.toBe(terminalFontFamily());
    expect(family).toBe(terminalFontFamily());
  });
});

describe("a mounted terminal", () => {
  let root: Root | undefined;
  let term: HeadlessTerminal | undefined;

  async function mount() {
    const sessionId = pty.id = useTerminalStore.getState().createSession("/Users/me/a").id;
    pty.create.mockImplementation(async () => ({ sessionId, pid: 1, cwd: "/Users/me/a", cols: 80, rows: 24 }));
    root = createRoot(document.body.appendChild(document.createElement("div")));
    flushSync(() => root!.render(h(TerminalSessionView, { sessionId, cwd: "/Users/me/a", visible: true,
      onTerminalReady: (value: unknown) => { if (value) term = value as HeadlessTerminal; } })));
    await vi.waitFor(() => expect(term).toBeDefined());
    return term!;
  }

  beforeEach(() => {
    pty.create.mockReset();
    pty.resize.mockReset().mockResolvedValue(undefined);
    pty.cols = 80;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  });
  afterEach(() => {
    if (root) flushSync(() => root!.unmount());
    root = undefined; term = undefined; document.body.innerHTML = "";
    useTerminalStore.setState({ sessions: [], activeTerminalTabByFolder: {} });
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  });

  it("uses the symbols-backed font stack", async () => {
    expect(((await mount()).options as { fontFamily?: string }).fontFamily).toBe(terminalFontFamily());
  });

  it("refits the same live shell once after a font change and waits for reveal when hidden", async () => {
    const { setCodeFont } = await import("../../../shared/theme/code-font");
    const terminal = await mount();
    const render = (visible: boolean) => flushSync(() => root!.render(h(TerminalSessionView,
      { sessionId: pty.id, cwd: "/Users/me/a", visible })));
    try {
      await vi.waitFor(() => expect(pty.create).toHaveBeenCalledTimes(1));
      document.documentElement.style.setProperty("--code-stack", "Monaco, monospace");
      pty.cols = 90;
      flushSync(() => setCodeFont("Monaco"));
      await vi.waitFor(() => expect(pty.resize).toHaveBeenCalledTimes(1));
      expect(terminal.cols).toBe(90);
      render(false);
      document.documentElement.style.setProperty("--code-stack", "Menlo, monospace");
      pty.cols = 100;
      flushSync(() => setCodeFont("Menlo"));
      expect(terminal.cols).toBe(90);
      render(true);
      await vi.waitFor(() => expect(terminal.cols).toBe(100));
      expect(pty.resize).toHaveBeenCalledTimes(2);
      expect(pty.create).toHaveBeenCalledTimes(1);
    } finally {
      document.documentElement.style.removeProperty("--code-stack");
      flushSync(() => setCodeFont(null));
    }
  });

  it("measures emoji with Unicode 11 widths, so following text keeps its cell", async () => {
    const terminal = await mount();
    expect(terminal.unicode.activeVersion).toBe("11");
    await new Promise<void>((done) => terminal.write("\u{1F680}a", done));
    expect(terminal.buffer.active.getLine(0)?.getCell(2)?.getChars()).toBe("a");
  });

  async function fontFamilySets(readyBefore: boolean) {
    let finish!: () => void;
    let ready = readyBefore;
    const loaded = new Promise<FontFace[]>((done) => { finish = () => { ready = true; done([]); }; });
    Object.defineProperty(document, "fonts", { configurable: true, value: { check: () => ready, load: () => loaded } });
    try {
      const terminal = await mount();
      const families: string[] = [];
      const options = terminal.options;
      Object.defineProperty(terminal, "options", { configurable: true, get: () => new Proxy(options, {
        set: (target, key, value) => { if (key === "fontFamily") families.push(value); return Reflect.set(target, key, value); },
      }) });
      finish();
      await loaded;
      await new Promise((done) => setTimeout(done, 0));
      return families;
    } finally {
      delete (document as { fonts?: unknown }).fonts;
    }
  }

  it("re-measures glyphs once when the symbols font arrives after mount", async () => {
    const families = await fontFamilySets(false);
    expect(families).toHaveLength(2);
    expect(families.at(-1)).toBe(terminalFontFamily());
  });

  it("leaves glyph widths alone when the symbols font was already loaded", async () => {
    expect(await fontFamilySets(true)).toEqual([]);
  });
});
