// @vitest-environment jsdom
import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ViewerMode } from "../../tab-model";
import { FileViewer } from "../file-viewer";

const read = vi.hoisted(() => ({
  results: new Map<string, unknown>(),
  loads: [] as Array<{ path: string; source?: boolean }>,
}));
const snapshot = (data: unknown) => ({ data, loading: false, refreshing: false, error: null, updatedAt: 0 });

vi.mock("../../../workspace-file-data-cache", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../workspace-file-data-cache")>(),
  useWorkspaceFileReadSnapshot: (query: { path: string; source?: boolean }) =>
    snapshot(read.results.get(`${query.path}${query.source ? ":source" : ""}`)),
  useWorkspaceFileDiffSnapshot: () => snapshot(undefined),
  loadWorkspaceFileRead: vi.fn(async (query: { path: string; source?: boolean }) => { read.loads.push(query); }),
  loadWorkspaceFileDiff: async () => "",
}));
vi.mock("../code-editor/source-editor", () => ({
  SourceEditor: ({ content }: { content: string }) => h("pre", { "data-testid": "source" }, content),
}));
vi.mock("../file-media-preview", () => ({
  FileMediaPreview: ({ path }: { path: string }) => h("div", { "data-testid": "media" }, path),
}));
vi.mock("../html-preview", () => ({
  HtmlPreview: ({ html }: { html: string }) => h("div", { "data-testid": "html-preview" }, html),
}));

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>';
let root: Root | undefined;

function show(path: string, viewerMode?: ViewerMode, onViewerModeChange = vi.fn()) {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(h(FileViewer, { tabId: "files-1", active: true, cwd: "/repo", path, workspaceId: null, refreshKey: 0, viewerMode, onViewerModeChange })));
  const button = document.querySelector<HTMLButtonElement>("[aria-label='Show code'], [aria-label='Show preview']");
  return {
    media: document.querySelector("[data-testid='media']") !== null,
    source: document.querySelector("[data-testid='source']")?.textContent ?? null,
    html: document.querySelector("[data-testid='html-preview']")?.textContent ?? null,
    button: button?.getAttribute("aria-label") ?? null,
    click: () => button?.click(),
    onViewerModeChange,
  };
}

afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = undefined; document.body.innerHTML = "";
  read.results.clear(); read.loads = [];
});

describe("File viewer preview and code", () => {
  it("opens an SVG as its picture with a Show code switch", () => {
    read.results.set("art/logo.svg", { kind: "image", path: "art/logo.svg", bytes: 40, dataUrl: "data:image/svg+xml;base64,AA==" });
    const view = show("art/logo.svg");
    expect(view).toMatchObject({ media: true, source: null, button: "Show code" });
    view.click();
    expect(view.onViewerModeChange).toHaveBeenCalledWith("edit");
    expect(read.loads.every(query => !query.source)).toBe(true);
  });

  it("shows an SVG's source in Code from its own text read", () => {
    read.results.set("art/logo.svg", { kind: "image", path: "art/logo.svg", bytes: 40, dataUrl: "data:image/svg+xml;base64,AA==" });
    read.results.set("art/logo.svg:source", { kind: "text", path: "art/logo.svg", bytes: 40, content: SVG });
    const view = show("art/logo.svg", "edit");
    expect(view).toMatchObject({ media: false, source: SVG, button: "Show preview" });
    expect(read.loads).toContainEqual(expect.objectContaining({ path: "art/logo.svg", source: true }));
    view.click();
    expect(view.onViewerModeChange).toHaveBeenCalledWith("preview");
  });

  it("opens HTML as code and previews it on request", () => {
    read.results.set("public/offline.html", { kind: "text", path: "public/offline.html", bytes: 20, content: "<h1>Offline</h1>" });
    expect(show("public/offline.html")).toMatchObject({ source: "<h1>Offline</h1>", html: null, button: "Show preview" });
    if (root) flushSync(() => root!.unmount());
    root = undefined;
    expect(show("public/offline.html", "preview")).toMatchObject({ html: "<h1>Offline</h1>", button: "Show code" });
  });

  it("flips Markdown, SVG and HTML with ⌘E, only while active", () => {
    read.results.set("README.md", { kind: "text", path: "README.md", bytes: 2, content: "# Hi" });
    const view = show("README.md");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", code: "KeyE", metaKey: true }));
    expect(view.onViewerModeChange).toHaveBeenCalledWith("edit");

    const hidden = vi.fn();
    flushSync(() => root!.render(h(FileViewer, { tabId: "files-1", active: false, cwd: "/repo", path: "README.md", workspaceId: null, refreshKey: 0, onViewerModeChange: hidden })));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", code: "KeyE", metaKey: true }));
    expect(hidden).not.toHaveBeenCalled();
  });

  it("gives an ordinary source file no preview switch or ⌘E", () => {
    read.results.set("src/app.ts", { kind: "text", path: "src/app.ts", bytes: 2, content: "x" });
    const view = show("src/app.ts");
    expect(view.button).toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", code: "KeyE", metaKey: true }));
    expect(view.onViewerModeChange).not.toHaveBeenCalled();
  });
});
