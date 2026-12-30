// @vitest-environment jsdom
// Annotate in the preview of an HTML file. What a person types and how it looks is in the browser scenario `html-notes`.
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";

const main = vi.hoisted(() => ({ asked: [] as Array<[string, Record<string, unknown>]>, events: new Map<string, (payload: unknown) => void>() }));
vi.mock("../../../../platform/runtime", async original => ({
  ...await original<object>(),
  isElectron: () => true, useNativeRuntime: () => ({ ready: true }),
  nativeInvoke: async (command: string, args: Record<string, unknown> = {}) => { main.asked.push([command, args]); return { ok: true }; },
  nativeListen: async (event: string, hears: (payload: unknown) => void) => { main.events.set(event, hears); return () => { main.events.delete(event); }; },
}));
const files = vi.hoisted(() => ({ texts: new Map<string, string>(), reads: [] as Array<[string, object | undefined]> }));
const shown = (path: string) => files.texts.has(path) ? { kind: "text", path, bytes: 9, content: files.texts.get(path) } : undefined;
vi.mock("../../../workspace-file-data-cache", async original => ({
  ...await original<object>(),
  useWorkspaceFileReadSnapshot: ({ path }: { path: string }) => ({ data: shown(path), loading: false, refreshing: false, error: null, updatedAt: 0 }),
  useWorkspaceFileDiffSnapshot: () => ({ data: undefined, loading: false, refreshing: false, error: null, updatedAt: 0 }),
  loadWorkspaceFileRead: async ({ path }: { path: string }, options?: object) => { files.reads.push([path, options]); return shown(path); },
  loadWorkspaceFileDiff: async () => "",
}));
vi.mock("../code-editor/source-editor", () => ({ SourceEditor: ({ content }: { content: string }) => h("pre", { "data-testid": "source" }, content) }));
const opens = vi.hoisted(() => vi.fn());
vi.mock("../../use-open-file", async original => ({ ...await original<object>(), useOpenFileInWorkbench: () => opens }));
const takes = vi.hoisted(() => ({ files: true }));
vi.mock("../../../../features/remote-hosts/adds-to-chat", async original => ({ ...await original<object>(), useAddsToChat: (_: string | null, as: string) => as !== "file" || takes.files }));

import { registerLiveChatFileStager } from "../../../../features/agent/composer-file-attachment-delivery";
import { HTML_NOTES } from "../../../../features/browser/annotate-html-notes";
import { htmlFileNotesScope, htmlPageUrl } from "../../../../features/browser/annotate-html-page";
import { addAnnotateNote, annotateNotesFor } from "../../../../features/browser/annotate-notes-store";
import { TooltipProvider } from "../../../../shared/ui/primitives/tooltip";
import { useWorkspaceStore } from "../../../../state/workspace-store";
import type { ViewerMode } from "../../tab-model";
import { FileViewer } from "../file-viewer";

const REPORT = "reports/bakery.html", PLAN = "reports/plan.html";
const REMOTE = remoteWorkspaceKey({ hostId: "3f0f3a1e-6f0b-4a55-9b0e-0d5b7a1c2d3e", workspaceId: "7a1c2d3e-6f0b-4a55-9b0e-0d5b3f0f3a1e" });
let root: Root, host: HTMLDivElement, cwd: string;

const show = async (path = REPORT, viewerMode: ViewerMode = "preview", more: object = {}) => {
  await act(async () => root.render(h(TooltipProvider, null, h(FileViewer, {
    tabId: "files-1", active: true, cwd, path, workspaceId: null, refreshKey: 0, viewerMode, onViewerModeChange: () => {}, ...more }))));
};
const one = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const button = () => one("Toggle Annotate Mode");
const bar = () => host.querySelector("[data-annotate-toolbar]");
const frame = () => host.querySelector<HTMLIFrameElement>('[data-testid="html-preview"] iframe')!;
const loads = () => act(async () => { frame().dispatchEvent(new Event("load")); });
const press = (element: Element | null | undefined) => act(async () => (element as HTMLElement).click());
const keys = (element: HTMLElement, key: string) => act(async () => { element.focus(); element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
const placed = () => main.asked.filter(([command]) => command === "html-frame:place-picker").map(([, { frameName }]) => frameName);
const note = (path: string, text: string) => addAnnotateNote(htmlFileNotesScope(cwd), { pageUrl: htmlPageUrl({ kind: "file", path }), segments: [{ type: "text", text }], items: [] }, HTML_NOTES);
const start = async () => { await show(); await loads(); await press(button()); };
const menu = async (name: string, row: string) => {
  await keys(one(name)!, "Enter");
  await press([...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent!.includes(row)));
};
const editor = () => document.querySelector<HTMLElement & { editor: { commands: { insertContentAt: (at: number, text: string) => void } } }>("[data-annotate-note] .ProseMirror");
const writes = (text: string) => act(async () => editor()!.editor.commands.insertContentAt(1, text));
const picker = (op: string, more: object) => act(async () => { window.dispatchEvent(new MessageEvent("message", { data: { type: `zeros:picker:${op}`, ...more }, origin: "null", source: frame().contentWindow })); });
const picked = (reason: string, more: object = {}) => picker("picks-changed", { reason, active: 0, picks: [{ selector: "h1", tag: "h1", componentName: null, rect: { x: 1, y: 2, width: 30, height: 9 }, click: { x: 5, y: 5 }, altKey: false, hasShadowRoot: false, href: "about:srcdoc", colorIndex: 0, text: "Bakery", ...more }] });

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
  Object.assign(Range.prototype, { getClientRects: () => [], getBoundingClientRect: () => new DOMRect() });
  Element.prototype.scrollIntoView ??= () => {};
  localStorage.clear();
  HTML_NOTES.use.setState({ byScope: {} });
  main.asked = []; files.reads = []; takes.files = true; cwd = "/projects/bakery";
  opens.mockReset();
  files.texts = new Map([[REPORT, '<link rel="stylesheet" href="a.css"><h1>Bakery</h1>'], ["reports/a.css", "h1{color:brown}"], [PLAN, "<h1>Plan</h1>"], ["README.md", "# Hi"]]);
  useWorkspaceStore.setState({ activeChatId: "chat-in-front" } as never);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { vi.restoreAllMocks(); await act(async () => root.unmount()); document.body.innerHTML = ""; });

describe("where Annotate is offered", () => {
  it("is left of Show code, in the preview of an HTML file only", async () => {
    await show();
    expect(button()!.compareDocumentPosition(one("Show code")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await show(REPORT, "edit");
    expect([button(), one("Show preview") !== null]).toEqual([null, true]);
    await show("README.md");
    expect([button(), one("Show code") !== null]).toEqual([null, true]);
  });

  it("is not in Changes, whose rows are its own", async () => {
    await show(REPORT, "preview", { headerContainer: document.body.appendChild(document.createElement("div")) });
    expect([frame().srcdoc.includes("Bakery"), button()]).toEqual([true, null]);
  });

  it("is hidden while the chat's computer takes no files, and ends then", async () => {
    await start();
    expect(bar()).not.toBeNull();
    takes.files = false;
    await show();
    expect([bar(), button(), one("Show code") !== null]).toEqual([null, null, true]);
  });
});

describe("while Annotate is on", () => {
  it("has the row of the file, and gives it back", async () => {
    await start();
    expect([placed(), bar() !== null, one("Show code")]).toEqual([[frame().name], true, null]);
    await press(one("Leave Annotate mode"));
    expect([bar(), button() !== null, one("Show code") !== null]).toEqual([null, true, true]);
  });

  it("speaks with the page in its frame, and with no other", async () => {
    await start();
    const said = vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(() => {});
    const says = (source: Window) => act(async () => { window.dispatchEvent(new MessageEvent("message", { data: { type: "zeros:picker:ready" }, origin: "null", source })); });
    await says(window);
    expect(said).not.toHaveBeenCalled();
    await says(frame().contentWindow!);
    expect(said).toHaveBeenCalledWith(expect.objectContaining({ type: "zeros:picker:activate" }), "*");
  });

  it("follows the keys that main read in this page, and no other", async () => {
    await show();
    await loads();
    const pressed = (frameName: string) => act(async () => main.events.get("html-frame-toggle-annotate")!({ frameName }));
    await pressed(`${frame().name}x`);
    expect(bar()).toBeNull();
    await pressed(frame().name);
    expect(bar()).not.toBeNull();
    await pressed(frame().name);
    expect(bar()).toBeNull();
  });

  it("ends when the file is shown as code, or another file is", async () => {
    await start();
    await show(REPORT, "edit");
    expect([bar(), host.querySelector('[data-testid="source"]') !== null, one("Show preview") !== null]).toEqual([null, true, true]);
    await show();
    await loads();
    expect([bar(), button() !== null]).toEqual([null, true]);
    await press(button());
    await show(PLAN);
    await loads();
    expect([bar(), button() !== null, frame().srcdoc.includes("Plan")]).toEqual([null, true, true]);
  });

  it("goes on in the page the agent has just changed, in the same frame", async () => {
    await start();
    const before = frame();
    files.texts.set(REPORT, "<h1>Bakery, better</h1>");
    await show();
    expect([frame() === before, frame().srcdoc.includes("better"), placed().length]).toEqual([true, true, 1]);
    await loads();
    expect([bar() !== null, placed().length]).toEqual([true, 2]);
  });

  it("leaves the note a person writes open over an edit of the file, and looks for its part in the changed page", async () => {
    await start();
    Object.defineProperties(frame(), { clientWidth: { value: 300 }, clientHeight: { value: 200 } });
    await picked("click");
    await vi.waitFor(() => expect(editor()?.editor).toBeDefined());
    const box = editor();
    await writes("Bigger");
    const said = vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(() => {});
    files.texts.set(REPORT, "<h2>Bakery, better</h2>");
    await show();
    await writes("Much ");
    await loads();
    await vi.waitFor(() => expect(said).toHaveBeenCalledWith(expect.objectContaining({ type: "zeros:picker:set-picks", picks: [expect.objectContaining({ selector: "h1" })] }), "*"));
    const gone = () => editor()!.querySelectorAll("[data-annotate-pill] svg").length;
    expect([editor() === box, editor()!.textContent, gone()]).toEqual([true, expect.stringContaining("Much Bigger"), 0]);
    await picked("resolved", { missing: true });
    await vi.waitFor(() => expect(gone()).toBe(1));
    expect([editor() === box, editor()!.textContent]).toEqual([true, expect.stringContaining("Much Bigger")]);
  });

  it("keeps what was changed in a saved note, over an edit of the file, as code and in another file", async () => {
    note(REPORT, "Bigger");
    await start();
    await keys(one("Notes")!, "Enter");
    await press(document.querySelector('[role="menu"] [aria-label="Edit note"]'));
    await vi.waitFor(() => expect(editor()?.editor).toBeDefined());
    await writes("Much ");
    files.texts.set(REPORT, "<h1>Bakery, better</h1>");
    await show();
    await loads();
    expect([bar() !== null, editor()?.textContent]).toEqual([true, "Much Bigger"]);
    const back = async (words: string) => {
      expect([bar(), editor()]).toEqual([null, null]);
      await show();
      await loads();
      await press(button());
      await vi.waitFor(() => expect(editor()?.textContent).toBe(words));
    };
    await show(REPORT, "edit");
    await back("Much Bigger");
    await writes("Very ");
    await show(PLAN);
    await loads();
    await back("Very Much Bigger");
    expect(annotateNotesFor(htmlFileNotesScope(cwd), HTML_NOTES)[0]!.segments).toEqual([{ type: "text", text: "Bigger" }]);
  });

  it("reads the file and what belongs to it again on Reload", async () => {
    await start();
    const before = frame();
    files.reads = [];
    await menu("More page actions", "Reload");
    expect(files.reads).toEqual(expect.arrayContaining([[REPORT, { force: true }], ["reports/a.css", { maxAgeMs: 0 }]]));
    expect(frame()).not.toBe(before);
    // A new frame loads by itself.
    await vi.waitFor(() => expect(placed()).toEqual([frame().name, frame().name]));
    expect(bar()).not.toBeNull();
  });

  it("opens the file of a note in the list, and goes on there", async () => {
    note(PLAN, "Hire two");
    await start();
    await menu("Notes", "Hire two");
    expect(opens).toHaveBeenCalledWith(PLAN, { viewerMode: "preview" });
    await show(PLAN);
    await loads();
    expect(bar()).not.toBeNull();
    // It was for that one time.
    await show(REPORT);
    await loads();
    expect(bar()).toBeNull();
  });

  it("doesn't start by itself where the file took too long to come", async () => {
    note(PLAN, "Hire two");
    await start();
    await menu("Notes", "Hire two");
    const later = performance.now() + 11_000;
    vi.spyOn(performance, "now").mockReturnValue(later);
    await show(PLAN);
    await loads();
    expect([bar(), button() !== null]).toEqual([null, true]);
  });
});

it.each([["Local", "/projects/bakery"], ["Cloud", "cloud://org-1/ws-1"], ["another computer", REMOTE]])("keeps a list per workspace and sends it to the chat in front: %s", async (_, folder) => {
  const sent: Array<[string, string]> = [];
  const stop = registerLiveChatFileStager("chat-in-front", ({ files: staged }) => {
    for (const file of staged) { const reader = new FileReader(); reader.onload = () => sent.push([file.name, String(reader.result)]); reader.readAsText(file); }
    return true;
  });
  cwd = "/projects/other";
  note(REPORT, "Of another workspace");
  cwd = folder;
  note(REPORT, "Name the week");
  note(PLAN, "Hire two");
  await start();
  await press([...bar()!.querySelectorAll("button")].find(each => each.textContent!.includes("Send")));
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]![1]).toMatch(/^2 notes from HTML pages\n\nNote 1 · reports\/bakery\.html\nName the week/);
  expect(sent[0]![1]).not.toContain("another workspace");
  expect([annotateNotesFor(htmlFileNotesScope(folder), HTML_NOTES).length, annotateNotesFor(htmlFileNotesScope("/projects/other"), HTML_NOTES).length]).toEqual([0, 1]);
  stop();
});
