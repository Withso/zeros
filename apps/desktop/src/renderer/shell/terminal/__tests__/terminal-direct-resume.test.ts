// @vitest-environment jsdom
import type { Terminal } from "@xterm/headless";
import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalSessionView } from "../terminal-session-view";
import { useTerminalStore } from "../terminal-store";

const transport = vi.hoisted(() => ({
  create: vi.fn(),
  data: undefined as ((event: { sessionId: string; data: string; outputOffset?: number }) => void) | undefined,
  reconnect: undefined as (() => void) | undefined,
  direct: true,
  id: "",
  views: [] as string[],
}));

vi.mock("@xterm/xterm", async () => {
  const { Terminal: Headless } = await import("@xterm/headless");
  return {
    Terminal: class extends Headless {
      open() {}
      attachCustomKeyEventHandler() {}
      registerLinkProvider() { return { dispose() {} }; }
      refresh() {}
      focus() {}
      onKey() { return { dispose() {} }; }
    },
  };
});
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class { activate() {} dispose() {} fit() {} proposeDimensions() { return { cols: 80, rows: 24 }; } },
}));
vi.mock("../../../platform/pty", () => ({
  ptyCreate: transport.create,
  ptyKill: async () => {},
  ptyResize: async () => {},
  ptyWrite: async () => {},
  ptyTerminals: async () => [{ sessionId: transport.id, workspaceId: null, cwd: "", createdAt: 0 }],
  onPtyExit: async () => () => {},
  onPtyData: async (listener: typeof transport.data) => { transport.data = listener; return () => {}; },
}));
vi.mock("../../../platform/bridge/direct-terminals", () => ({
  isDirectPty: () => transport.direct,
  onDirectPtyReconnected: (_folder: string, handler: () => void) => { transport.reconnect = handler; return () => {}; },
  watchCloudTerminalView: (folder: string, shown: boolean) => {
    transport.views.push(`${folder === cloud ? "cloud" : folder} ${shown ? "shown" : "hidden"}`);
    return () => { transport.views.push(`${folder === cloud ? "cloud" : folder} gone`); };
  },
}));
vi.mock("../../../features/agent/renderers/syntax", () => ({
  ensureThemeColors: async () => undefined,
  getThemeColorsSync: () => undefined,
}));
vi.mock("../../../state/cloud-workspace-catalog", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../state/cloud-workspace-catalog")>(),
  cloudWorkspaceDocument: () => ({ status: "ready", capabilities: { canWrite: true } }),
}));

const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
let root: Root | undefined;
let currentId = "";

async function mount(): Promise<Terminal> {
  currentId = transport.id = useTerminalStore.getState().createSession(cloud).id;
  transport.create.mockImplementationOnce(async () => ({
    sessionId: currentId, pid: 1, cwd: cloud, cols: 80, rows: 24, outputStream: "stream-1", outputOffset: 0,
  }));
  let term: Terminal | undefined;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root?.render(h(TerminalSessionView, {
    sessionId: currentId, cwd: cloud, visible: true, onTerminalReady: (value) => { term = value as unknown as Terminal; },
  })));
  await vi.waitFor(() => expect(transport.create).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(transport.reconnect).toBeTypeOf("function"));
  return term!;
}
async function screen(term: Terminal) {
  await new Promise<void>(resolve => term.write("", resolve));
  const buffer = term.buffer.normal;
  return Array.from({ length: buffer.length }, (_, line) => buffer.getLine(line)?.translateToString(true)).join("\n").trimEnd();
}
async function reconnect(reply: Record<string, unknown>) {
  transport.create.mockImplementationOnce(async () => ({ sessionId: currentId, pid: 1, cwd: cloud, cols: 80, rows: 24, reattached: true, ...reply }));
  transport.reconnect!();
  await vi.waitFor(() => expect(transport.create).toHaveBeenCalledTimes(2));
}

beforeEach(() => {
  transport.create.mockReset(); transport.direct = true; transport.reconnect = undefined; transport.views = [];
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  if (root) flushSync(() => root?.unmount());
  root = undefined; document.body.innerHTML = "";
  useTerminalStore.setState({ sessions: [], activeTerminalTabByFolder: {} });
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("a direct cloud terminal reattaching after its socket dropped", () => {
  it("resumes from the last output it applied and appends only what it missed", async () => {
    const term = await mount();
    transport.data?.({ sessionId: currentId, data: "one\r\n", outputOffset: 5 });
    transport.data?.({ sessionId: currentId, data: "two\r\n", outputOffset: 10 });
    await reconnect({ resumed: true, replay: "three\r\n", outputStream: "stream-1", outputOffset: 17 });
    expect(transport.create.mock.calls[1]![0]).toMatchObject({ sessionId: currentId, resumeFrom: { outputStream: "stream-1", outputOffset: 10 } });
    await vi.waitFor(async () => expect(await screen(term)).toBe("one\ntwo\nthree"));
  });

  it("repaints from the snapshot when the worker cannot resume", async () => {
    const term = await mount();
    transport.data?.({ sessionId: currentId, data: "one\r\n", outputOffset: 5 });
    await reconnect({ replay: "snapshot", outputStream: "stream-2", outputOffset: 3 });
    await vi.waitFor(async () => expect(await screen(term)).toBe("snapshot"));
  });

  it("does not ask to resume after output that skips past what the view applied", async () => {
    await mount();
    transport.data?.({ sessionId: currentId, data: "one\r\n", outputOffset: 5 });
    // Another view's resume reply carried offsets 5..12; this view only hears the live output after it.
    transport.data?.({ sessionId: currentId, data: "after\r\n", outputOffset: 19 });
    await reconnect({ replay: "snapshot" });
    expect(transport.create.mock.calls[1]![0]).not.toHaveProperty("resumeFrom");
  });

  it("does not ask to resume after output without an offset (an older worker)", async () => {
    await mount();
    transport.data?.({ sessionId: currentId, data: "one\r\n" });
    await reconnect({ replay: "snapshot" });
    expect(transport.create.mock.calls[1]![0]).not.toHaveProperty("resumeFrom");
  });

  // Main renews the workspace's terminal grant only while a view of it is shown.
  it("reports whether it is shown, for the grant renewal", async () => {
    await mount();
    flushSync(() => root?.render(h(TerminalSessionView, { sessionId: currentId, cwd: cloud, visible: false, onTerminalReady: () => {} })));
    flushSync(() => root?.unmount()); root = undefined;
    expect(transport.views).toEqual(["cloud shown", "cloud gone", "cloud hidden", "cloud gone"]);
  });
});
