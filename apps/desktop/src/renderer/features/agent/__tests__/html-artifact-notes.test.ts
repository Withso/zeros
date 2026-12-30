// @vitest-environment jsdom
// Annotate in the large view of an HTML artifact. What a person types, and Esc, is in the browser scenario `html-notes`.
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { htmlArtifactPrefix, visualizationPrefix } from "@zeros/protocol/visualize";

const main = vi.hoisted(() => ({ asked: [] as Array<[string, Record<string, unknown>]>, events: new Map<string, (payload: unknown) => void>() }));
vi.mock("../../../platform/runtime", async original => ({
  ...await original<object>(),
  isElectron: () => true, isNativeRuntime: () => false, useNativeRuntime: () => ({ ready: true }),
  nativeInvoke: async (command: string, args: Record<string, unknown> = {}) => { main.asked.push([command, args]); return { ok: true }; },
  nativeListen: async (event: string, hears: (payload: unknown) => void) => { main.events.set(event, hears); return () => { main.events.delete(event); }; },
}));
const files = vi.hoisted(() => new Map<string, string>());
vi.mock("../../../platform/files", () => ({ readWorkspaceFile: async (_: string, path: string) => ({ kind: "text", path, bytes: 9, content: files.get(path) }) }));
vi.mock("../../../shell/sidebar-cloud-mark", () => ({ useCloudWorkspaceStatus: () => null }));
vi.mock("../../../shared/theme/use-theme-variant", () => ({ useThemeVariant: () => "light", useAppThemeRevision: () => 0 }));
vi.mock("../../../shared/visualize/html", () => ({ htmlArtifactHtml: (html: string, bridge?: boolean) => bridge ? `${html}<!-- bridge -->` : html, visualizationHtml: async () => "<p></p>", liveColors: () => ({}) }));
const refuses = vi.hoisted(() => new Set<string | null>());
vi.mock("../../remote-hosts/adds-to-chat", async original => ({ ...await original<object>(), useAddsToChat: (chat: string | null, as: string) => as !== "file" || !refuses.has(chat), filesPerMessage: (chat: string) => chat === "chat-of-the-card" ? 3 : Infinity }));

import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { loadWorkspaceFileRead } from "../../../shell/workspace-file-data-cache";
import { useWorkspaceStore } from "../../../state/workspace-store";
import { HTML_NOTES } from "../../browser/annotate-html-notes";
import { htmlCardNotesScope, htmlPageUrl, type HtmlPage } from "../../browser/annotate-html-page";
import { addAnnotateNote, annotateNotesFor, rememberAnnotateScreenshot } from "../../browser/annotate-notes-store";
import { registerLiveChatFileStager } from "../composer-file-attachment-delivery";
import type { RendererContext } from "../renderers/types";
import { HtmlArtifactCard, VisualizationCard } from "../renderers/visualization-card";
import type { AgentToolMessage } from "../use-agent-session";

const CWD = "/projects/bakery", MAP: HtmlPage = { kind: "artifact", id: "message-1", title: "Map" }, FILE: HtmlPage = { kind: "file", path: "map.html" };
let root: Root, host: HTMLDivElement;
const message = (doc: object, id = "message-1") => ({ id, rawOutput: htmlArtifactPrefix + JSON.stringify({ version: 1, title: "Map", ...doc }) }) as AgentToolMessage;
const show = async (doc: object = { html: "<h1>Map</h1>" }, ctx: object = {}) => {
  await act(async () => root.render(h(TooltipProvider, null, h(HtmlArtifactCard, { message: message(doc), ctx: { chatId: "chat-of-the-card", attachmentCwd: CWD, ...ctx } as RendererContext }))));
  await vi.waitFor(() => expect(document.querySelector("iframe")).not.toBeNull());
};
const large = () => document.querySelector<HTMLElement>('[role="dialog"]');
const inLarge = (label: string) => large()?.querySelector<HTMLElement>(`[aria-label="${label}"]`) ?? null;
const words = (text: string, within: Element = host) => [...within.querySelectorAll("button")].find(each => each.textContent!.includes(text));
const press = (element: Element | null | undefined) => act(async () => (element as HTMLElement).click());
const bar = () => large()?.querySelector("[data-annotate-toolbar]") ?? null;
const frame = () => large()!.querySelector("iframe")!;
const loads = () => act(async () => { frame().dispatchEvent(new Event("load")); });
const says = (data: unknown) => act(async () => { window.dispatchEvent(new MessageEvent("message", { data, origin: "null", source: frame().contentWindow })); });
const placed = () => main.asked.filter(([command]) => command === "html-frame:place-picker").map(([, { frameName }]) => frameName);
const enlarge = async () => { await press(words("Open")); await loads(); };
const start = async () => { await enlarge(); await press(inLarge("Toggle Annotate Mode")); };
const note = (chat: string, page: HtmlPage, text: string) => addAnnotateNote(htmlCardNotesScope(chat, page), { pageUrl: htmlPageUrl(page), segments: [{ type: "text", text }], items: [] }, HTML_NOTES);
const keys = (element: HTMLElement, key: string) => act(async () => { element.focus(); element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
const editor = () => document.querySelector<HTMLElement & { editor: { commands: { insertContentAt: (at: number, text: string) => void } } }>("[data-annotate-note] .ProseMirror");
/** Opens the one saved note from the list and writes in front of it. */
const changes = async (text: string) => {
  await keys(inLarge("Notes")!, "Enter");
  await press(document.querySelector('[role="menu"] [aria-label="Edit note"]'));
  await vi.waitFor(() => expect(editor()?.editor).toBeDefined());
  await act(async () => editor()!.editor.commands.insertContentAt(1, text));
};
const listed = (chat: string, page: HtmlPage) => annotateNotesFor(htmlCardNotesScope(chat, page), HTML_NOTES).length;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
  Object.assign(Range.prototype, { getClientRects: () => [], getBoundingClientRect: () => new DOMRect() });
  localStorage.clear();
  HTML_NOTES.use.setState({ byScope: {} });
  main.asked = [];
  refuses.clear();
  files.set("map.html", "<h1>Map</h1>");
  useWorkspaceStore.setState({ activeChatId: "chat-in-front" } as never);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { vi.restoreAllMocks(); await act(async () => root.unmount()); document.body.innerHTML = ""; });

it("offers Annotate left of Save HTML, in the large view only", async () => {
  await show();
  expect(document.querySelector('[aria-label="Toggle Annotate Mode"]')).toBeNull();
  await enlarge();
  expect(inLarge("Toggle Annotate Mode")!.compareDocumentPosition(words("Save HTML", large()!)!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(host.querySelector('[aria-label="Toggle Annotate Mode"]')).toBeNull();
});

it.each([
  ["a transcript that is only read", { transcriptReadOnly: true }],
  ["a chat whose computer takes no files", { chatId: "chat-far-away" }],
])("doesn't offer it in %s", async (_, ctx) => {
  refuses.add("chat-far-away");
  await show(undefined, ctx);
  await enlarge();
  expect([inLarge("Toggle Annotate Mode"), words("Save HTML", large()!) !== undefined]).toEqual([null, true]);
});

it("looks at the chat of the card, not at the one in front", async () => {
  refuses.add("chat-in-front");
  await show();
  await enlarge();
  expect(inLarge("Toggle Annotate Mode")).not.toBeNull();
});

it("doesn't offer it in a chart", async () => {
  await act(async () => root.render(h(TooltipProvider, null, h(VisualizationCard, {
    message: { id: "chart", rawOutput: visualizationPrefix + JSON.stringify({ version: 1, title: "Report", columns: ["Count"], rows: [[2]], blocks: [{ kind: "table" }] }) } as AgentToolMessage,
    ctx: { chatId: "chat-of-the-card" } as RendererContext }))));
  await vi.waitFor(() => expect(host.querySelector("iframe")).not.toBeNull());
  expect(words("Expand")!.disabled).toBe(true);
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", {
      source: host.querySelector("iframe")!.contentWindow, data: { type: "zeros-visualization", height: 420, state: {} },
    }));
  });
  await press(words("Expand"));
  expect([large() !== null, inLarge("Toggle Annotate Mode")]).toEqual([true, null]);
});

it("takes the row while it is on, and the page can't close the large view then", async () => {
  await show();
  await start();
  expect([bar() !== null, words("Save HTML", large()!), placed()]).toEqual([true, undefined, [frame().name]]);
  const said = vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(() => {});
  await says({ type: "zeros:picker:ready" });
  expect(said).toHaveBeenCalledWith(expect.objectContaining({ type: "zeros:picker:activate" }), "*");
  await says({ type: "zeros-visualization-close" });
  expect(bar()).not.toBeNull();
  await press(inLarge("Leave Annotate mode"));
  expect([bar(), words("Save HTML", large()!) !== undefined]).toEqual([null, true]);
  await says({ type: "zeros-visualization-close" });
  expect(large()).toBeNull();
});

it("isn't started by what the page says, and ends when the page leaves by itself", async () => {
  await show();
  await enlarge();
  for (const type of ["toggle-request", "ready", "activate"]) await says({ type: `zeros:picker:${type}` });
  expect([bar(), placed()]).toEqual([null, []]);
  await act(async () => main.events.get("html-frame-toggle-annotate")!({ frameName: frame().name }));
  expect(bar()).not.toBeNull();
  await act(async () => main.events.get("html-frame-left")!({ frameName: frame().name }));
  expect([bar(), large() !== null]).toEqual([null, true]);
});

it("sends to the chat of the card, closes the large view and says nothing in its place", async () => {
  const sent: Array<[string, string]> = [];
  const stops = ["chat-of-the-card", "chat-in-front"].map(chat => registerLiveChatFileStager(chat, ({ files: staged }) => {
    for (const file of staged) { const reader = new FileReader(); reader.onload = () => sent.push([chat, String(reader.result)]); reader.readAsText(file); }
    return true;
  }));
  for (const text of ["Bigger", "Bluer"]) note("chat-of-the-card", MAP, text);
  await show();
  await start();
  const before = document.body.innerText;
  await press(words("Send", bar()!));
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toEqual(["chat-of-the-card", expect.stringMatching(/^2 notes from HTML pages\n\nNote 1 · Map\nBigger/)]);
  expect([large(), listed("chat-of-the-card", MAP), document.body.textContent?.includes("Added 2 notes"), before]).toEqual([null, 0, false, before]);
  for (const stop of stops) stop();
});

it("sends no more pictures than the chat of the card takes, and always the words", async () => {
  const sent: string[][] = [], texts: string[] = [];
  const stop = registerLiveChatFileStager("chat-of-the-card", ({ files: staged }) => {
    sent.push(staged.map(({ type }) => type.split("/")[0]!));
    const reader = new FileReader(); reader.onload = () => texts.push(String(reader.result)); reader.readAsText(staged.at(-1)!);
    return true;
  });
  for (const id of ["one", "two", "three", "four"]) {
    rememberAnnotateScreenshot(id, "data:image/png;base64,AAAA");
    addAnnotateNote(htmlCardNotesScope("chat-of-the-card", MAP), { pageUrl: htmlPageUrl(MAP), segments: [{ type: "item", itemId: id }, { type: "text", text: ` Change ${id}` }],
      items: [{ kind: "element", id, colorIndex: 0, selector: `#${id}`, tag: "h1", componentName: null, text: id, hasShadowRoot: false, href: "", rect: { x: 0, y: 0, width: 9, height: 9 } }] }, HTML_NOTES);
  }
  await show();
  await start();
  await press(words("Send", bar()!));
  await vi.waitFor(() => expect(texts).toHaveLength(1));
  expect(sent).toEqual([["image", "image", "text"]]);
  for (const id of ["one", "two", "three", "four"]) expect(texts[0]).toContain(`Change ${id}`);
  stop();
});

it("keeps what was changed in a saved note, however the page or the large view goes", async () => {
  note("chat-of-the-card", MAP, "Bigger");
  await show();
  await start();
  await changes("Much ");
  // The person goes to another chat and comes back.
  await act(async () => root.render(null));
  await show();
  await start();
  await vi.waitFor(() => expect(editor()?.textContent).toBe("Much Bigger"));
  // The artifact replaces its page.
  await act(async () => editor()!.editor.commands.insertContentAt(1, "Very "));
  await act(async () => main.events.get("html-frame-left")!({ frameName: frame().name }));
  expect([bar(), editor()]).toEqual([null, null]);
  await loads();
  await press(inLarge("Toggle Annotate Mode"));
  await vi.waitFor(() => expect(editor()?.textContent).toBe("Very Much Bigger"));
  expect(annotateNotesFor(htmlCardNotesScope("chat-of-the-card", MAP), HTML_NOTES)[0]!.segments).toEqual([{ type: "text", text: "Bigger" }]);
});

it("keeps one list per chat and file, or per card without one", async () => {
  note("chat-of-the-card", FILE, "On the file");
  note("another-chat", FILE, "On the file, elsewhere");
  note("chat-of-the-card", { ...MAP, id: "message-2" } as HtmlPage, "On another card");
  const count = () => bar()!.textContent!.match(/(\d+)\s*Send/)?.[1] ?? "none";
  await show({ path: "map.html" });
  await start();
  expect(count()).toBe("1");
  await act(async () => root.render(null));
  await show();
  await start();
  expect(count()).toBe("none");
});

it("keeps the large view, Annotate and an open note when the agent changes the file, and never shows the loading box in between", async () => {
  await show({ path: "map.html" });
  await start();
  // And the note a person is writing.
  Object.defineProperties(frame(), { clientWidth: { value: 300 }, clientHeight: { value: 200 } });
  await says({ type: "zeros:picker:picks-changed", reason: "click", active: 0, picks: [{ selector: "h1", tag: "h1", componentName: null, rect: { x: 1, y: 2, width: 30, height: 9 }, click: { x: 5, y: 5 }, altKey: false, hasShadowRoot: false, href: "about:srcdoc", colorIndex: 0, text: "Map" }] });
  await vi.waitFor(() => expect(editor()?.editor).toBeDefined());
  const before = frame(), box = editor();
  await act(async () => box!.editor.commands.insertContentAt(1, "Bigger"));
  const said = vi.spyOn(before.contentWindow!, "postMessage").mockImplementation(() => {});
  files.set("map.html", "<h1>Map, better</h1>");
  await act(async () => { await loadWorkspaceFileRead({ cwd: CWD, path: "map.html" }, { force: true }); });
  expect([frame() === before, frame().srcdoc.includes("better"), placed().length, document.querySelector('[aria-label="Loading artifact"]')]).toEqual([true, true, 1, null]);
  await loads();
  expect([bar() !== null, placed().length, editor() === box, box!.textContent]).toEqual([true, 2, true, expect.stringContaining("Bigger")]);
  expect(said).toHaveBeenCalledWith(expect.objectContaining({ type: "zeros:picker:set-picks", picks: [expect.objectContaining({ selector: "h1" })] }), "*");
});

it("starts the page again on Reload, and goes on there", async () => {
  await show();
  await start();
  const before = frame();
  await act(async () => { const menu = inLarge("More page actions")!; menu.focus(); menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  const rows = [...document.querySelectorAll('[role="menuitem"]')];
  expect(rows.map(row => row.textContent!.replace(/[⇧⌘D]+$/, "").trim())).toEqual(["Reload", expect.stringContaining("Leave Annotate mode")]);
  await press(rows[0]);
  expect(frame()).not.toBe(before);
  // A new frame loads by itself.
  await vi.waitFor(() => expect(placed()).toHaveLength(2));
  expect(bar()).not.toBeNull();
});

it("saves the page as the agent wrote it, before and after notes", async () => {
  const saved: Blob[] = [];
  URL.createObjectURL = blob => { saved.push(blob as Blob); return "blob:x"; };
  URL.revokeObjectURL = () => {};
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  await show();
  await start();
  await press(inLarge("Leave Annotate mode"));
  await press(words("Save HTML", large()!));
  const text = await new Promise(resolve => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.readAsText(saved[0]!); });
  expect(text).toBe("<h1>Map</h1>");
});
