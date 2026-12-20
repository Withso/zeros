// @vitest-environment jsdom

import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { JSONContent } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useComposerEditor, type ComposerEditorApi } from "../composer-editor/use-composer-editor";
import {
  MAX_FOLDER_FILES,
  WORKSPACE_PATH_DRAG_TYPE,
  readFolderFiles,
  readWorkspacePathDrag,
  tagWorkspaceRowDrag,
  workspaceRelativeFolder,
  writeWorkspacePathDrag,
} from "../composer-editor/folder-drop";

const paths = vi.hoisted(() => new Map<File, string>());
const toasts = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock("@/renderer/state/workspace-store", () => ({ useBrowserPickerSelection: () => null }));
vi.mock("../composer-editor/suggestion-popup", () => ({ ComposerSuggestionPopup: () => null }));
vi.mock("@/renderer/platform/runtime", async (original) => ({
  ...await original<typeof import("@/renderer/platform/runtime")>(),
  nativePathForFile: (file: File) => paths.get(file) ?? null,
}));
vi.mock("@/renderer/shared/ui/primitives/elements", async (original) => ({
  ...await original<typeof import("@/renderer/shared/ui/primitives/elements")>(),
  toast: toasts,
}));

const local = "/Users/fixture/project";
const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

// A minimal FileSystem entry tree, as Chromium hands one over for a drop.
type Node = { name: string; children?: Node[]; size?: number };
function entry(node: Node): FileSystemEntry {
  if (!node.children) {
    return { name: node.name, isFile: true, isDirectory: false,
      file: (resolve: (file: File) => void) => resolve(new File(["x".repeat(node.size ?? 1)], node.name)) } as unknown as FileSystemEntry;
  }
  const children = node.children;
  return {
    name: node.name, isFile: false, isDirectory: true,
    createReader: () => {
      let read = false;
      return { readEntries: (resolve: (entries: FileSystemEntry[]) => void) => {
        resolve(read ? [] : children.map(entry));
        read = true;
      } };
    },
  } as unknown as FileSystemEntry;
}

function transfer(items: { file: File; entry: FileSystemEntry }[], data: Record<string, string> = {}): DataTransfer {
  return {
    types: [...(items.length ? ["Files"] : []), ...Object.keys(data)],
    files: items.map(item => item.file),
    items: items.map(item => ({ kind: "file", getAsFile: () => item.file, webkitGetAsEntry: () => item.entry })),
    getData: (type: string) => data[type] ?? "",
  } as unknown as DataTransfer;
}

function folder(node: Node, path?: string) {
  const file = new File([], node.name);
  if (path) paths.set(file, path);
  return { file, entry: entry(node) };
}

let root: Root;
let host: HTMLDivElement;
let api: ComposerEditorApi;
function Composer({ cwd }: { cwd: string }) {
  api = useComposerEditor({
    agentId: null, agentName: null, agentSupportsImage: true, modelId: null, cwd,
    originUrl: null, availableCommands: [], placeholder: "Message", onSubmit: () => {},
    discoverSkills: false, stageIntoContextGraph: false,
  });
  return createElement(Fragment, null, api.editorContent);
}
async function render(cwd: string) { await act(async () => root.render(createElement(Composer, { cwd }))); }
async function drop(data: DataTransfer) {
  await act(async () => {
    api.dragHandlers.onDrop({ dataTransfer: data, clientX: 0, clientY: 0, preventDefault() {} } as unknown as React.DragEvent);
  });
  await act(async () => {});
}
function nodes(): JSONContent[] {
  return (api.editor!.getJSON().content ?? []).flatMap(block => block.content ?? []).filter(node => node.type !== "text");
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => null });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  paths.clear();
  vi.clearAllMocks();
});

describe("Files tree rows dropped on the composer", () => {
  it.each([local, cloud])("insert the @ menu's mention for a file or folder in %s", async (cwd) => {
    await render(cwd);
    const row = (path: string, kind: "file" | "folder") => {
      const data: Record<string, string> = {};
      writeWorkspacePathDrag({ setData: (type: string, value: string) => { data[type] = value; } } as unknown as DataTransfer, { owner: cwd, path, kind });
      return transfer([], data);
    };
    await drop(row("src/components/", "folder"));
    await drop(row("src/app.tsx", "file"));
    // Each lands at its drop point; jsdom resolves both to the start.
    expect(nodes().map(node => node.attrs)).toHaveLength(2);
    expect(nodes().map(node => node.attrs)).toEqual(expect.arrayContaining([
      { token: "`src/components/`", label: "components/", path: "src/components", kind: "folder" },
      { token: "`src/app.tsx`", label: "app.tsx", path: "src/app.tsx", kind: "file" },
    ]));
  });

  it("tags a dragged tree row with its workspace, path and kind", () => {
    const row = document.createElement("button");
    row.setAttribute("data-item-path", "src/components/");
    row.setAttribute("data-item-type", "folder");
    const data: Record<string, string> = {};
    const dataTransfer = { effectAllowed: "move", setData: (type: string, value: string) => { data[type] = value; } } as unknown as DataTransfer;
    expect(tagWorkspaceRowDrag(local, [document.createElement("span"), row, document.body], dataTransfer)).toBe(true);
    expect(dataTransfer.effectAllowed).toBe("copyMove");
    expect(readWorkspacePathDrag(transfer([], data))).toEqual({ owner: local, path: "src/components", kind: "folder" });
    expect(tagWorkspaceRowDrag(null, [row], dataTransfer)).toBe(false);
    expect(tagWorkspaceRowDrag(local, [document.body], dataTransfer)).toBe(false);
  });

  it("ignores a row from another workspace or a malformed path", async () => {
    await render(local);
    await drop(transfer([], { [WORKSPACE_PATH_DRAG_TYPE]: JSON.stringify({ owner: "/elsewhere", path: "a.ts", kind: "file" }) }));
    expect(nodes()).toEqual([]);
    for (const path of ["../a.ts", "/etc/hosts", "a//b"]) {
      expect(readWorkspacePathDrag(transfer([], { [WORKSPACE_PATH_DRAG_TYPE]: JSON.stringify({ owner: local, path, kind: "file" }) }))).toBeNull();
    }
  });
});

describe("Finder folders dropped on the composer", () => {
  it("mention a folder inside the Local workspace", async () => {
    await render(local);
    await drop(transfer([folder({ name: "components", children: [{ name: "a.ts" }] }, `${local}/src/components`)]));
    expect(nodes().map(node => [node.type, node.attrs?.path])).toEqual([["mention", "src/components"]]);
  });

  it.each([
    ["outside the Local workspace", local, "/Users/fixture/Desktop/notes"],
    ["in a cloud workspace", cloud, `${local}/notes`],
  ])("attach a folder %s as one group, skipping hidden and dependency folders", async (_case, cwd, path) => {
    await render(cwd);
    await drop(transfer([folder({ name: "notes", children: [
      { name: "b.md" }, { name: "a.md" }, { name: ".secret" },
      { name: "node_modules", children: [{ name: "dep.js" }] },
      { name: "deep", children: [{ name: "c.md" }] },
    ] }, path)]));
    const [group] = nodes();
    expect(nodes()).toHaveLength(1);
    expect(group).toMatchObject({ type: "attachment", attrs: { name: "notes" } });
    expect(group.attrs?.attachmentIds).toHaveLength(3);
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("says so when a folder has nothing to attach", async () => {
    await render(cloud);
    await drop(transfer([folder({ name: "empty", children: [{ name: ".git", children: [{ name: "HEAD" }] }] })]));
    expect(nodes()).toEqual([]);
    expect(toasts.error).toHaveBeenCalledExactlyOnceWith("Couldn't attach empty", { description: "It has no files to attach." });
  });

  it("treats a pasted folder like a dropped one", async () => {
    await render(local);
    const pasted = transfer([folder({ name: "lib", children: [] }, `${local}/lib`)]);
    const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData: pasted });
    await act(async () => { api.editor!.view.dom.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(nodes().map(node => [node.type, node.attrs?.path])).toEqual([["mention", "lib"]]);
  });
});

describe("folder bounds", () => {
  it("stops at the file count and reports that the folder was cut short", async () => {
    const children = Array.from({ length: MAX_FOLDER_FILES + 5 }, (_, index) => ({ name: `f${String(index).padStart(3, "0")}.txt` }));
    const read = await readFolderFiles(entry({ name: "big", children }) as FileSystemDirectoryEntry);
    expect(read.files).toHaveLength(MAX_FOLDER_FILES);
    expect(read.complete).toBe(false);
  });

  it("resolves only paths strictly inside a Local workspace", () => {
    expect(workspaceRelativeFolder(local, `${local}/src`)).toBe("src");
    expect(workspaceRelativeFolder(local, local)).toBeNull();
    expect(workspaceRelativeFolder(local, `${local}-other/src`)).toBeNull();
    expect(workspaceRelativeFolder(cloud, `${local}/src`)).toBeNull();
    expect(workspaceRelativeFolder(local, null)).toBeNull();
  });
});
