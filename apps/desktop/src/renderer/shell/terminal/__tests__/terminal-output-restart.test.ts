// @vitest-environment jsdom
import { Terminal } from "@xterm/headless";
import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalSessionView } from "../terminal-session-view";
import { clearTerminalFolders, useTerminalStore } from "../terminal-store";

const transport = vi.hoisted(() => ({
  create: vi.fn(),
  data: undefined as ((event: { sessionId: string; data: string }) => void) | undefined,
}));

vi.mock("@xterm/xterm", async () => {
  const { Terminal: Headless } = await import("@xterm/headless");
  return {
    Terminal: class extends Headless {
      open() {}
      attachCustomKeyEventHandler() {}
      refresh() {}
      focus() {}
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
  ptyWrite: async () => {},
  onPtyExit: async () => () => {},
  onPtyData: async (listener: typeof transport.data) => {
    transport.data = listener;
    return () => {};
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

const restoreLine = "── Restored from your last session ──";
const local = "/terminal-fixture/local";
const other = "/terminal-fixture/organization-local";
const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const quitPreparers = new Set<() => Promise<void>>();
let root: Root | undefined;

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
  shell?: { pid: number; replay?: string; prompt?: string },
) {
  unmount();
  const createCount = transport.create.mock.calls.length + 1;
  transport.create.mockImplementationOnce(async () => {
    write(id, shell?.prompt ?? "fresh prompt $ ");
    return {
      sessionId: id, pid: shell?.pid ?? createCount, cwd: folder, cols: 80, rows: 24,
      ...(shell?.replay !== undefined ? { reattached: true, replay: shell.replay } : {}),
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
      onTerminalReady: (value) => { term = value as unknown as Terminal; },
    })),
  );
  await vi.waitFor(() => expect(transport.create).toHaveBeenCalledTimes(createCount));
  return term!;
}

async function rendered(term: Terminal) {
  await new Promise<void>((resolve) => term.write("", resolve));
  const buffer = term.buffer.normal;
  return Array.from({ length: buffer.length }, (_, line) =>
    buffer.getLine(line)?.translateToString(true),
  ).join("\n").trimEnd();
}

async function quit() {
  await Promise.all([...quitPreparers].map((prepare) => prepare()));
  unmount();
}

beforeEach(() => {
  localStorage.clear();
  transport.create.mockReset();
  window.__ZEROS_NATIVE__ = {
    invoke: vi.fn(),
    on: () => () => {},
    beforeQuit: (prepare) => {
      quitPreparers.add(prepare);
      return () => { quitPreparers.delete(prepare); };
    },
  };
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});

afterEach(() => {
  unmount();
  document.body.replaceChildren();
  delete window.__ZEROS_NATIVE__;
  useTerminalStore.setState({ sessions: [], activeTerminalTabByFolder: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Local terminal output at app restart", () => {
  it("puts bounded dimmed history before an early fresh prompt, with only one separator after successive restarts", async () => {
    const id = createSession(local);
    await mount(local, id);
    write(id, Array.from({ length: 300 }, (_, index) => `line ${index}\r\n`).join(""));
    write(id, "\x1b[31mtest passed\x1b[0m\r\n");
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
    clearTerminalFolders([local]);
    expect(await rendered(await mount(other, second))).toContain("organization-local B output");
    useTerminalStore.getState().forceCloseSession(second);
    await quit();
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

    const visible = await rendered(await mount(local, id, {
      pid: 2,
      replay: "current shell output\r\ncurrent shell prompt $",
    }));
    expect(visible).toContain(`old shell output\n${restoreLine}\ncurrent shell output`);
    expect(visible.match(/current shell output/g)).toHaveLength(1);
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
    term.input("printf example\r");
    write(id, output);
    if (reattach) {
      await rendered(term);
      await mount(local, id, { pid: 2, replay: `fresh prompt $ ${output}` });
    }
    await quit();
    const visible = await rendered(await mount(local, id));
    expect(visible.match(/^same result$/gm)).toHaveLength(2);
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
