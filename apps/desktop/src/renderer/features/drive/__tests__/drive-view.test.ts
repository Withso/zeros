// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DriveFile, DriveUpload } from "../../../platform/drive";
import type { Project } from "../../../state/projects-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no layout; the dialog asks what is visible.
HTMLElement.prototype.checkVisibility ??= () => true;

const engine = vi.hoisted(() => {
  const answer = () => vi.fn();
  return {
    get: answer(), list: answer(), search: answer(), bin: answer(), changes: answer(), upload: answer(), delete: answer(), undoDelete: answer(), export: answer(),
    changed: new Set<() => void>(),
  };
});
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), warning: vi.fn() }));
vi.mock("../../../platform/drive", () => ({ drive: {
  ...engine,
  sourceForFile: (file: File) => `/Users/sam/${file.name}`,
  subscribe: (refresh: () => void) => { engine.changed.add(refresh); return () => engine.changed.delete(refresh); },
} }));
vi.mock("../../../platform/app", () => ({ revealInFinder: vi.fn() }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast }));

const project = { id: "p", name: "Lantern", repoRoot: "/r" } as Project;
const file = (path: string, more: Partial<DriveFile> = {}): DriveFile => ({
  fileId: path, versionId: `${path}@1`, path, bytes: 10, when: Date.now(), who: "claude", chatId: null, versions: 1, ...more,
});
const info = { available: true, id: "d", name: "Lantern", finder: "/f", files: 1, current: 10, history: 0, bin: 0, counter: 1 };
const listed = (files: DriveFile[], more = false) => ({ available: true, pinned: [], files, more });
const later = <T,>() => { let settle!: (value: T) => void; return { promise: new Promise<T>((resolve) => { settle = resolve; }), settle }; };

let DriveView: typeof import("../drive-view").DriveView;
let TooltipProvider: typeof import("../../../shared/ui/primitives/tooltip").TooltipProvider;
let host: HTMLElement, root: Root;
const open = vi.fn();
const show = (active = true) => act(async () => root.render(
  createElement(TooltipProvider, null, createElement(DriveView, { project, active, onOpenFile: open }))));
const rows = () => [...host.querySelectorAll("[data-drive-file]")].map((row) => row.getAttribute("data-drive-file"));
const button = (name: string) => [...document.querySelectorAll("button")].find((entry) => entry.textContent!.trim() === name)!;
const add = (...names: string[]) => act(async () => {
  const input = host.querySelector<HTMLInputElement>("input[type=file]")!;
  Object.defineProperty(input, "files", { configurable: true, value: names.map((name) => new File(["x"], name)) });
  input.dispatchEvent(new Event("change", { bubbles: true }));
});
const type = async (value: string) => {
  const input = host.querySelector<HTMLInputElement>("input[type=search]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(130); });
};

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  engine.changed.clear();
  engine.get.mockResolvedValue(info);
  engine.list.mockResolvedValue(listed([file("a.md")]));
  engine.bin.mockResolvedValue({ available: true, files: [], more: false });
  engine.changes.mockResolvedValue({ available: true, files: [], more: false, next: 1, reset: false });
  engine.search.mockResolvedValue({ available: true, files: [], after: null });
  ({ DriveView } = await import("../drive-view"));
  ({ TooltipProvider } = await import("../../../shared/ui/primitives/tooltip"));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("the list", () => {
  it("asks nothing while hidden", async () => {
    await show(false);
    expect(engine.get).not.toHaveBeenCalled();
    expect(engine.changed.size).toBe(0);
  });

  it.each([["cloud", "in the cloud"], ["organization", "organization"], ["remote", "another computer"]])(
    "says in one sentence that a project in “%s” has none", async (reason, words) => {
      engine.get.mockResolvedValue({ available: false, reason });
      await show();
      expect(host.textContent).toContain(words);
      expect(host.querySelector("button, input")).toBeNull();
      expect(engine.list).not.toHaveBeenCalled();
    });

  it("reads only what changed, and keeps its files when that fails", async () => {
    await show();
    engine.changes.mockResolvedValue({ available: true, files: [file("b.md")], more: false, next: 2, reset: false });
    await act(async () => engine.changed.forEach((refresh) => refresh()));
    expect(engine.changes).toHaveBeenLastCalledWith({ repoRoot: "/r", since: 1 });
    expect(rows().sort()).toEqual(["a.md", "b.md"]);
    engine.get.mockResolvedValue({ available: false, reason: "io" });
    await act(async () => engine.changed.forEach((refresh) => refresh()));
    expect(rows().sort()).toEqual(["a.md", "b.md"]);
    expect(engine.list).toHaveBeenCalledTimes(1);
  });

  it("lists again when the Drive started over", async () => {
    await show();
    engine.changes.mockResolvedValue({ available: true, files: [], more: false, next: 0, reset: true });
    engine.list.mockResolvedValue(listed([file("new.md")]));
    await act(async () => engine.changed.forEach((refresh) => refresh()));
    expect(rows()).toEqual(["new.md"]);
  });

  it("deletes with an Undo that brings the file back", async () => {
    engine.delete.mockResolvedValue({ available: true, groupId: "g", count: 1, skipped: [] });
    engine.undoDelete.mockResolvedValue({ available: true });
    await show();
    await act(async () => { host.querySelector("[data-drive-file] [role=button]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    await act(async () => { [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((item) => item.textContent === "Delete")!.click(); });
    expect(engine.delete).toHaveBeenCalledWith({ files: [{ fileId: "a.md", versionId: "a.md@1" }] });
    const [title, options] = toast.mock.lastCall as [string, { action: { onClick: () => void } }];
    expect(title).toBe("Deleted a.md");
    await act(async () => options.action.onClick());
    expect(engine.undoDelete).toHaveBeenCalledWith({ groupId: "g" });
  });
});

describe("adding files", () => {
  const answers = (...results: DriveUpload[]) => ({ available: true, results });

  it.each([["Replace", { replace: "v1" }], ["Keep both", { keepBoth: true }]])(
    "answers “%s” inside the folder that was dropped", async (choice, answer) => {
      const source = "/Users/sam/src/a.md";
      engine.upload.mockResolvedValueOnce(answers({ source, path: "src/a.md", code: "taken", versionId: "v1" }, { source: "/Users/sam/src/b.md", path: "src/b.md" }));
      engine.upload.mockResolvedValueOnce(answers({ source, path: "src/a.md" }));
      await show();
      await add("src");
      expect(engine.upload).toHaveBeenCalledWith({ repoRoot: "/r", sources: [{ source: "/Users/sam/src" }] });
      await act(async () => button(choice).click());
      expect(engine.upload).toHaveBeenLastCalledWith({ repoRoot: "/r", folder: "src", sources: [{ source, ...answer }] });
      expect(document.querySelector("[role=dialog]")).toBeNull();
    });

  it("says which of three files stayed out", async () => {
    engine.upload.mockResolvedValue(answers({ source: "1", path: "ok.md" }, { source: "2", path: "server.txt", code: "key" }, { source: "3", path: "film.mov", code: "size" }));
    await show();
    await add("ok.md", "server.txt", "film.mov");
    const [title, { description }] = toast.warning.mock.lastCall as [string, { description: { props: { children: string } }[] }];
    expect(title).toBe("2 files weren’t added");
    expect(description.map((line) => line.props.children)).toEqual(["server.txt looks like it holds a key or password.", "film.mov is over 100 MB."]);
  });

  it("shows it's busy, and says when the Drive is full", async () => {
    const wait = later<unknown>();
    engine.upload.mockReturnValue(wait.promise);
    await show();
    await add("big");
    expect(button("Upload").getAttribute("aria-busy")).toBe("true");
    await act(async () => wait.settle({ available: false, reason: "full" }));
    expect(button("Upload").getAttribute("aria-busy")).toBeNull();
    expect(toast.error).toHaveBeenCalledWith("Couldn’t add the files", { description: "The Drive holds up to 10,000 files." });
  });
});

describe("deleted files", () => {
  const gone = (path: string, groupId: string, groupCount: number, age = 0) =>
    file(path, { groupId, groupCount, when: Date.now() - age, who: "codex" });

  it("offers many files deleted at once back as one, for a day", async () => {
    engine.undoDelete.mockResolvedValue({ available: true });
    engine.bin.mockResolvedValue({ available: true, files: [gone("run-1.csv", "many", 34), gone("old.csv", "old", 40, 2 * 86_400_000)], more: false });
    await show();
    expect(host.textContent).toContain("Codex deleted 34 files.");
    expect(host.textContent).not.toContain("40 files");
    await act(async () => button("Undo").click());
    expect(engine.undoDelete).toHaveBeenCalledWith({ groupId: "many" });
  });

  it("lists them only when asked, one entry for each deletion", async () => {
    engine.bin.mockResolvedValue({ available: true, files: [gone("plan.md", "one", 1), gone("run-1.csv", "two", 2), gone("run-2.csv", "two", 2)], more: false });
    await show();
    expect(host.querySelector("[data-drive-deletion]")).toBeNull();
    await act(async () => host.querySelector<HTMLElement>("[role=switch]")!.click());
    expect([...host.querySelectorAll("[data-drive-deletion]")].map((row) => row.querySelector("span")!.textContent)).toEqual(["plan.md", "2 files"]);
  });
});

describe("search", () => {
  it("shows names at once and lines as they come", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const first = later<unknown>(), second = later<unknown>();
    engine.search.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await show();
    engine.list.mockResolvedValue(listed([file("price.csv")]));
    await type("price");
    expect(rows()).toEqual(["price.csv"]);
    await act(async () => first.settle({ available: true, files: [file("price.csv", { line: 1, text: "price" }), file("plan.md", { line: 2, text: "the price" })], after: "next" }));
    expect(rows()).toEqual(["price.csv", "plan.md"]);
    expect(engine.search).toHaveBeenLastCalledWith({ repoRoot: "/r", search: "price", after: "next" });
    await act(async () => second.settle({ available: true, files: [file("memory.md", { line: 9, text: "Price" })], after: null }));
    expect(rows()).toEqual(["price.csv", "plan.md", "memory.md"]);
    expect(host.querySelector("[aria-label=Searching]")).toBeNull();
  });

  it("drops a late answer for words that were typed over, and stops asking", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const late = later<unknown>();
    engine.search.mockReturnValueOnce(late.promise);
    await show();
    engine.list.mockResolvedValue(listed([]));
    await type("pri");
    await type("map");
    await act(async () => late.settle({ available: true, files: [file("late.md", { line: 1, text: "pri" })], after: "more" }));
    expect(rows()).toEqual([]);
    expect(host.textContent).toContain("No files match “map”.");
    expect(engine.search.mock.calls.map(([sent]) => sent.search)).toEqual(["pri", "map"]);
  });

  it("finishes a search before a changed Drive starts it over", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const slow = later<unknown>();
    engine.search.mockReturnValueOnce(slow.promise);
    await show();
    engine.list.mockResolvedValue(listed([]));
    await type("pri");
    for (const next of [2, 3]) {
      engine.changes.mockResolvedValue({ available: true, files: [], more: false, next, reset: false });
      await act(async () => engine.changed.forEach((refresh) => refresh()));
    }
    expect(engine.search).toHaveBeenCalledTimes(1);
    engine.search.mockResolvedValue({ available: true, files: [file("new.md", { line: 1, text: "pri" })], after: null });
    await act(async () => slow.settle({ available: true, files: [], after: null }));
    expect(engine.search).toHaveBeenCalledTimes(2);
    expect(rows()).toEqual(["new.md"]);
  });
});
