// @vitest-environment jsdom
// Download lives in the menu every file list shares: Changes rows, file tabs,
// the file header and chat links. It is for Cloud files that are still there.
import { act, createElement as h, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ read: vi.fn(), native: true, status: "ready" as string | undefined }));
vi.mock("@/renderer/platform/files", async (original) => ({
  ...await original<typeof import("@/renderer/platform/files")>(),
  readWorkspaceFile: platform.read,
}));
vi.mock("@/renderer/platform/runtime", async (original) => ({
  ...await original<typeof import("@/renderer/platform/runtime")>(),
  isNativeRuntime: () => platform.native,
  nativeInvoke: vi.fn(async () => null),
  nativeListen: vi.fn(async () => () => {}),
}));
vi.mock("@/renderer/state/cloud-workspace-catalog", async (original) => ({
  ...await original<typeof import("@/renderer/state/cloud-workspace-catalog")>(),
  cloudWorkspaceDocument: () => (platform.status ? { status: platform.status } : undefined),
}));

import { toast } from "@/renderer/shared/ui/primitives/elements";
import { FileItemContextMenu } from "../file-item-menu";
import { PathBreadcrumbs } from "../tabs/file-viewer";
import { ChangesList, type RowActions, type Section } from "../tabs/changes-tab";
import type { ChangedFile } from "../tabs/changes-parse";
import { primeWorkspaceFileRead, resetWorkspaceFileDataCacheForTests } from "../../workspace-file-data-cache";

const PERSONAL = "/Users/fixture/project";
const ORGANIZATION = "/Users/fixture/zeros/organization-project/w-3";
const REMOTE = "remote://33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444";
const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

let root: Root;
let host: HTMLElement;
const saved: { name: string; href: string }[] = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLElement.prototype.checkVisibility ??= () => true;
  Object.assign(URL, { createObjectURL: vi.fn(() => "blob:file"), revokeObjectURL: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    saved.push({ name: this.download, href: this.href });
  });
  platform.read.mockImplementation(async (_cwd: string, path: string) => ({ kind: "text", path, bytes: 2, content: "ok" }));
  platform.native = true;
  platform.status = "ready";
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  resetWorkspaceFileDataCacheForTests();
  saved.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  platform.read.mockReset();
  document.body.replaceChildren();
});

const render = (element: ReactElement) => act(async () => root.render(element));

async function rightClick(target: Element) {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 4, clientY: 4 }));
  });
}

const labels = () => [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);

async function choose(label: string) {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((row) => row.textContent === label);
  expect(item, `${label} in ${labels().join(", ")}`).toBeDefined();
  await act(async () => { item!.click(); });
}

const change = (path: string, status: ChangedFile["status"], oldPath?: string): ChangedFile =>
  ({ path, status, oldPath, additions: 1, deletions: 0, patch: "", binary: false });

function changes(itemFolder: string, files: ChangedFile[]) {
  const rowActions: RowActions = {
    itemFolder, selected: null, busy: false, committed: false, interactive: false,
    viewedKey: itemFolder, viewedVersion: 0, onSelect: () => {}, onDiscard: () => {},
  };
  return h(ChangesList, {
    sections: [{ kind: "changes", title: null, files } as Section],
    detailEmptyStateVisible: false, view: "flat", loading: false, error: null, turnFilterActive: false, rowActions,
  });
}

const row = (path: string) => host.querySelector(`[data-change-file="${path}"]`)!;
const menuFor = (cwd: string, path: string, folder = false) =>
  h(FileItemContextMenu, { cwd, path, folder, children: h("span", { "data-file": "" }, path) });

describe("Download in a Cloud workspace's Changes", () => {
  it.each([
    ["new", change("reports/summary.md", "untracked")],
    ["changed", change("src/app.ts", "modified")],
    ["renamed", change("docs/guide.md", "renamed", "docs/old-guide.md")],
  ])("saves a %s file as it is now, from where it is now", async (_name, file) => {
    await render(changes(CLOUD, [file]));
    await rightClick(row(file.path));
    expect(labels()).toEqual(["Copy relative path", "Download"]);
    await choose("Download");
    expect(platform.read).toHaveBeenCalledExactlyOnceWith(CLOUD, file.path, { includeVideo: true, streamMedia: true });
    expect(saved).toEqual([{ name: file.path.split("/").pop(), href: "blob:file" }]);
  });

  it("reads the row's own repository in a workspace of several", async () => {
    await render(changes(`${CLOUD}/website`, [change("src/app.ts", "modified")]));
    await rightClick(row("src/app.ts"));
    await choose("Download");
    expect(platform.read).toHaveBeenCalledExactlyOnceWith(`${CLOUD}/website`, "src/app.ts", expect.anything());
  });

  it("offers nothing to save for a deleted file or a folder", async () => {
    await render(changes(CLOUD, [change("src/gone.ts", "deleted"), change("vendor/nested/", "untracked")]));
    for (const path of ["src/gone.ts", "vendor/nested/"]) {
      await rightClick(row(path));
      expect(labels()).toEqual(["Copy relative path"]);
      await choose("Copy relative path");
    }
  });
});

describe("Download on file tabs, the file header and links", () => {
  it("is there for a Cloud file, not for a folder", async () => {
    await render(h("div", null, menuFor(CLOUD, "notes.md"), h("div", { "data-folder": "" }, menuFor(CLOUD, "docs", true))));
    await rightClick(host.querySelector("[data-file]")!);
    expect(labels()).toEqual(["Copy relative path", "Download"]);
    await choose("Copy relative path");
    await rightClick(host.querySelector("[data-folder] [data-file]")!);
    expect(labels()).toEqual(["Copy relative path"]);
  });

  it("is in the file header", async () => {
    await render(h(PathBreadcrumbs, { path: "src/notes.md", cwd: CLOUD }));
    await rightClick([...host.querySelectorAll("span")].find((span) => span.textContent === "notes.md")!);
    await choose("Download");
    expect(platform.read).toHaveBeenCalledExactlyOnceWith(CLOUD, "src/notes.md", expect.anything());
  });

  it("goes away once a read found the file gone", async () => {
    primeWorkspaceFileRead({ cwd: CLOUD, path: "notes.md" },
      { kind: "error", path: "notes.md", bytes: 0, error: "file no longer exists on disk" });
    await render(menuFor(CLOUD, "notes.md"));
    await rightClick(host.querySelector("[data-file]")!);
    expect(labels()).toEqual(["Copy relative path"]);
  });

  it.each([["Personal", PERSONAL], ["organization-owned Local", ORGANIZATION], ["another computer's", REMOTE]])(
    "stays out of a %s file's menu", async (_owner, cwd) => {
      await render(h("div", null, menuFor(cwd, "notes.md"), changes(cwd, [change("src/app.ts", "modified")])));
      for (const target of [host.querySelector("[data-file]")!, row("src/app.ts")]) {
        await rightClick(target);
        expect(labels()).toContain("Copy relative path");
        expect(labels()).not.toContain("Download");
        await choose("Copy relative path");
      }
    });

  it("stays out of a browser tab, where nothing can be saved", async () => {
    platform.native = false;
    await render(menuFor(CLOUD, "notes.md"));
    await rightClick(host.querySelector("[data-file]")!);
    expect(labels()).toEqual(["Copy relative path"]);
  });
});

describe("a download that fails says why", () => {
  it.each([
    ["is too large", async () => ({ kind: "too-large", path: "a.bin", bytes: 9 }), "ready", "This file is too large to download."],
    ["is gone by now", async () => ({ kind: "error", path: "a.bin", bytes: 0, error: "file no longer exists on disk" }), "ready",
      "This file no longer exists."],
    ["is on a sleeping machine", async () => { throw new Error("The cloud workspace is stopped"); }, "stopped",
      "This cloud workspace is sleeping. Continue it to download this file."],
    ["cannot be read", async () => { throw new Error("/home/user/private detail"); }, "ready", "Couldn't download this file."],
  ])("when the file %s", async (_name, read, status, message) => {
    const error = vi.spyOn(toast, "error").mockReturnValue("toast");
    platform.read.mockImplementation(read);
    platform.status = status;
    await render(menuFor(CLOUD, "a.bin"));
    await rightClick(host.querySelector("[data-file]")!);
    await choose("Download");
    expect(error).toHaveBeenCalledExactlyOnceWith(message);
    expect(saved).toEqual([]);
  });
});
