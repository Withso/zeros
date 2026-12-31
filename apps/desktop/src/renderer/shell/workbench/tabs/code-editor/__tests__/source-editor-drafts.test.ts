// @vitest-environment jsdom

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeWorkspaceFile } from "../../../../../../engine/files/write-file";
import { discardPath } from "../../discard-file";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { SourceEditor } from "../source-editor";
import { createMemoryDraftJournal, editorDraftKey, editorDraftStamp, forgetEditorDraft, setEditorDraftJournalForTests, type EditorDraftJournal } from "../draft-journal";
import { isWorkbenchEditorDirty, markWorkbenchEditorClosing, resetWorkbenchEditorDirtyForTests } from "../editor-state";
import type { FileEditorControls } from "../file-editor-options";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  diff: vi.fn(),
  discard: vi.fn(),
  toast: Object.assign(vi.fn(), { error: vi.fn(), info: vi.fn() }),
  account: "account-a" as string | undefined,
}));
vi.mock("@/renderer/platform/git", async importOriginal => ({
  ...await importOriginal<typeof import("@/renderer/platform/git")>(),
  gitStatus: async () => ({ staged: [], unstaged: [], untracked: [] }),
  gitDiscard: mocks.discard,
}));
vi.mock("@/renderer/platform/files", () => ({ writeWorkspaceFile: mocks.save }));
vi.mock("@/renderer/shell/use-git-refresh-key", () => ({ triggerGitRefresh: vi.fn() }));
vi.mock("@/renderer/state/workspace-store", () => ({ recordWorkspaceActivity: vi.fn() }));
vi.mock("@/renderer/features/code-review/use-editor-code-review", () => ({ useEditorCodeReview: () => ({ extensions: [], portals: null }) }));
vi.mock("@/renderer/shared/ui/primitives/elements", () => ({ toast: mocks.toast }));
vi.mock("@/renderer/shared/theme/use-code-theme", () => ({ useCodeTheme: () => "github-dark" }));
vi.mock("@/renderer/features/team/team-store", () => ({ getTeamStoreState: () => ({ me: mocks.account ? { user: { id: mocks.account } } : null }) }));
vi.mock("@/renderer/features/team/control-plane", () => ({ CONTROL_PLANE_URL: "https://control.example.test" }));
vi.mock("../editable-diff-editor", () => ({ EditableDiffEditor: (props: unknown) => { mocks.diff(props); return null; } }));
vi.mock("../use-code-theme-fg", () => ({ useCodeThemeFg: () => undefined }));
vi.mock("../shiki-highlight", () => ({ shikiColors: () => [] }));
vi.mock("../language", () => ({ resolveLanguage: async () => null }));

let root: Root;
let host: HTMLDivElement;
let journal: EditorDraftJournal;
let controls: FileEditorControls | null;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.account = "account-a";
  mocks.save.mockImplementation(async (_cwd: string, path: string, text: string) => ({ kind: "success", path, bytes: text.length }));
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
  journal = createMemoryDraftJournal();
  setEditorDraftJournalForTests(journal);
  resetWorkbenchEditorDirtyForTests();
  controls = null;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  act(() => vi.advanceTimersByTime(1));
  host.remove();
  setEditorDraftJournalForTests(null);
  vi.useRealTimers();
});

async function settle(ms = 300) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
function insert(view: EditorView, text: string) {
  act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: text } }));
}

it.each([
  "/personal/a", "/organization/a", "cloud://organization/a",
  "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
])("keeps the Diff draft and history revision through a delayed refresh in %s", async cwd => {
  const render = async (content: string, active: boolean) => {
    await act(async () => root.render(createElement(SourceEditor, {
      editorId: "diff", cwd, path: "file.ts", content, review: {} as never,
      editableDiffQuery: { workspaceId: cwd, path: "file.ts" }, onDiffViewChange: vi.fn(),
      autoSave: true, offscreen: !active, onControlsChange: value => { controls = value; },
    })));
    return mocks.diff.mock.calls.at(-1)![0];
  };
  const first = await render("base", true);
  act(() => first.onChange("draft"));
  await render("base", false);
  expect(isWorkbenchEditorDirty("diff")).toBe(true);
  const refreshed = await render("outside", true);
  expect(refreshed).toMatchObject({ value: "draft", savedContent: "outside", revision: first.revision });
  await settle(600);
  expect(mocks.save).not.toHaveBeenCalled();
  act(() => controls!.discard());
  expect(mocks.diff.mock.calls.at(-1)![0]).toMatchObject({ value: "outside", revision: first.revision + 1 });
});

it("saves again after a formatter returns to the last read text before the save echo", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "editor-format-"));
  const file = join(cwd, "file.ts");
  const read = async () => {
    const snapshot = { content: readFileSync(file, "utf8") };
    await act(async () => root.render(createElement(SourceEditor, {
      editorId: "editor", cwd, path: "file.ts", content: snapshot.content, readVersion: snapshot,
      review: {} as never, onControlsChange: value => { controls = value; },
    })));
  };
  try {
    mocks.save.mockImplementation(async (cwd, path, text, options) => writeWorkspaceFile(cwd, path, text, options));
    writeFileSync(file, "base");
    await read();
    const view = EditorView.findFromDOM(host.querySelector(".cm-content")!)!;
    insert(view, " ");
    await act(async () => controls!.save());
    expect(readFileSync(file, "utf8")).toBe("base ");
    writeFileSync(file, "base");
    await read();
    insert(view, " edit");
    await act(async () => controls!.save());
    expect(readFileSync(file, "utf8")).toBe("base edit");
    expect(controls!.dirty).toBe(false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

describe.each(["/personal/a", "/organization/a", "cloud://organization/a"])("unsaved edits in %s", cwd => {
  async function open(content: string, options: { autoSave?: boolean; editorId?: string } = {}) {
    await act(async () => root.render(createElement(SourceEditor, {
      editorId: options.editorId ?? "tab-a", cwd, path: "file.ts", content, review: {} as never,
      autoSave: options.autoSave ?? false, onControlsChange: value => { controls = value; },
    })));
    await settle(0);
    return EditorView.findFromDOM(host.querySelector(".cm-content")!)!;
  }
  async function close() {
    act(() => root.render(createElement("div")));
    await settle(0);
  }
  const key = () => editorDraftKey(cwd, "file.ts")!;

  it("keeps typing after confirmation when the discard reply trails the restored file", async () => {
    let finish!: () => void;
    mocks.discard.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const view = await open("changed");
    insert(view, " old");
    const pending = discardPath("workspace", "file.ts", { cwd });
    await open("restored");
    insert(view, " new");
    await settle();
    await act(async () => { finish(); expect(await pending).toBeNull(); });
    expect(view.state.doc.toString()).toBe("changed old new");
    await close();
    expect(await journal.read(key())).toMatchObject({ draft: "changed old new", base: "changed" });
  });

  it.each([false, true])("keeps the sibling tab's newer recovery entry on discard (outside changes %s)", async outside => {
    const tabs: FileEditorControls[] = [];
    const render = (content: string) => act(async () => root.render(["first", "second"].map((editorId, i) => createElement(SourceEditor, {
      key: editorId, editorId, cwd, path: "file.ts", content, review: {} as never,
      onControlsChange: value => { if (value) tabs[i] = value; },
    }))));
    await render("base");
    const views = Array.from(host.querySelectorAll<HTMLElement>(".cm-content"), el => EditorView.findFromDOM(el)!);
    insert(views[1]!, " second");
    await settle();
    insert(views[0]!, " first");
    await settle();
    if (outside) {
      // Both flush again in mount order, with the older edit last.
      await render("outside");
      await settle();
      await render("outside again");
      await settle();
    }
    act(() => tabs[1]!.discard());
    await settle();
    await close();
    expect(await journal.read(key())).toMatchObject({ base: "base", draft: "base first" });
  });

  it.each([false, true])("keeps ordinary edits across an outside change with autosave %s", async autoSave => {
    const view = await open("base", { autoSave });
    insert(view, " edit");
    await open("outside", { autoSave });
    await settle(1_000);
    expect(view.state.doc.toString()).toBe("base edit");
    expect(controls!.dirty).toBe(true);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("The file changed on disk");
    expect(await journal.read(key())).toMatchObject({ base: "base", draft: "base edit" });
    expect(mocks.save).not.toHaveBeenCalled();
    await act(async () => controls!.save());
    expect(mocks.save).toHaveBeenCalledWith(cwd, "file.ts", "base edit", { expectedContent: "outside" });
    expect(controls!.dirty).toBe(false);
  });

  it("keeps the first base until disk returns to it, then resumes autosave", async () => {
    const options = { autoSave: true };
    const view = await open("base", options);
    insert(view, " edit");
    await open("first", options);
    await open("second", options);
    insert(view, " more");
    await settle(1_000);
    expect(await journal.read(key())).toMatchObject({ base: "base", draft: "base edit more" });
    expect(mocks.save).not.toHaveBeenCalled();
    await open("base", options);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(controls!.dirty).toBe(true);
    await settle(600);
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(cwd, "file.ts", "base edit more", { expectedContent: "base" });
  });

  it("releases the dirty tab when disk catches up exactly", async () => {
    insert(await open("base"), " edit");
    await open("other");
    await settle();
    expect(isWorkbenchEditorDirty("tab-a")).toBe(true);
    await open("base edit");
    await settle();
    expect(isWorkbenchEditorDirty("tab-a")).toBe(false);
    expect(controls!.dirty).toBe(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(await journal.read(key())).toBeUndefined();
  });

  it.each(["restored", "merged", "deleted"])("offers the draft on reopening a file %s by a turn reset", async outcome => {
    const before = await open("base");
    insert(before, " edit");
    if (outcome !== "deleted") {
      await open(outcome);
      expect(before.state.doc.toString()).toBe("base edit");
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("The file changed on disk");
    }
    await close();
    expect(await journal.read(key())).toMatchObject({ base: "base", draft: "base edit" });
    const disk = outcome === "deleted" ? "recreated" : outcome;
    const view = await open(disk, { autoSave: true });
    expect(view.state.doc.toString()).toBe(disk);
    act(() => mocks.toast.info.mock.calls.at(-1)![1].action.onClick());
    await settle(1_000);
    expect(view.state.doc.toString()).toBe("base edit");
    expect(mocks.save).not.toHaveBeenCalled();
    act(() => controls!.discard());
    expect(view.state.doc.toString()).toBe(disk);
  });

  it("resumes autosave for newer typing after explicitly replacing a changed file", async () => {
    let finish!: () => void;
    mocks.save.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ kind: "success", path: "file.ts", bytes: 9 });
    }));
    const view = await open("base", { autoSave: true });
    insert(view, " edit");
    await open("outside", { autoSave: true });
    act(() => controls!.save());
    insert(view, " more");
    await act(async () => finish());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await settle(600);
    expect(mocks.save).toHaveBeenLastCalledWith(cwd, "file.ts", "base edit more", { expectedContent: "base edit" });
  });

  it("adopts formatting published before a successful save reply", async () => {
    let finish!: () => void;
    mocks.save.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ kind: "success", path: "file.ts", bytes: 9 });
    }));
    const view = await open("base");
    insert(view, " edit");
    act(() => controls!.save());
    await open("formatted");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await act(async () => finish());
    expect(view.state.doc.toString()).toBe("formatted");
    expect(controls!.dirty).toBe(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps a refused autosave until an explicit save over the refreshed file", async () => {
    mocks.save.mockResolvedValueOnce({ kind: "error", path: "file.ts", bytes: 0, error: "The file changed. Refresh it before saving; your draft is still available." } as never);
    const view = await open("base", { autoSave: true });
    insert(view, " edit");
    await settle(600);
    expect(mocks.save).toHaveBeenCalledWith(cwd, "file.ts", "base edit", { expectedContent: "base" });
    await open("outside", { autoSave: true });
    await settle(2_000);
    expect(view.state.doc.toString()).toBe("base edit");
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.toast.error).not.toHaveBeenCalled();
    await act(async () => controls!.save());
    expect(mocks.save).toHaveBeenLastCalledWith(cwd, "file.ts", "base edit", { expectedContent: "outside" });
  });

  it("retires both tabs on a confirmed disk discard even if the refresh won the race", async () => {
    const render = async (content: string) => {
      await act(async () => root.render(["first", "second"].map(editorId => createElement(SourceEditor, {
        key: editorId, editorId, cwd, path: "file.ts", content, review: {} as never, offscreen: editorId === "second",
      }))));
      return Array.from(host.querySelectorAll<HTMLElement>(".cm-content"), element => EditorView.findFromDOM(element)!);
    };
    const views = await render("base");
    views.forEach((view, i) => insert(view, String(i)));
    await render("restored");
    expect(views.map(view => view.state.doc.toString())).toEqual(["base0", "base1"]);
    act(() => forgetEditorDraft(cwd, "file.ts", editorDraftStamp()));
    expect(views.map(view => view.state.doc.toString())).toEqual(["restored", "restored"]);
    expect(isWorkbenchEditorDirty()).toBe(false);
    await close();
    expect(await journal.read(key())).toBeUndefined();
  });

  it("keeps unsaved edits through a close and restores them when the file reopens", async () => {
    const view = await open("base");
    insert(view, " edit");
    await settle();
    await close();
    const reopened = await open("base");
    expect(reopened.state.doc.toString()).toBe("base edit");
    expect(controls!.dirty).toBe(true);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("saves a restored draft with autosave and then forgets it", async () => {
    await journal.write({ key: key(), base: "base", draft: "base restored", updatedAt: Date.now() });
    const view = await open("base", { autoSave: true });
    expect(view.state.doc.toString()).toBe("base restored");
    await settle(600);
    expect(mocks.save).toHaveBeenCalledWith(cwd, "file.ts", "base restored", { expectedContent: "base" });
    await settle();
    expect(await journal.read(key())).toBeUndefined();
  });

  it("never restores over a file that changed since the draft and offers Restore instead", async () => {
    await journal.write({ key: key(), base: "old", draft: "old edit", updatedAt: Date.now() });
    const view = await open("new");
    expect(view.state.doc.toString()).toBe("new");
    expect(controls!.dirty).toBe(false);
    const [, options] = mocks.toast.info.mock.calls.at(-1)!;
    expect(options.action.label).toBe("Restore");
    act(() => options.action.onClick());
    await settle(0);
    expect(view.state.doc.toString()).toBe("old edit");
    expect(controls!.dirty).toBe(true);
  });

  it("keeps an offered draft while the reopened file stays clean", async () => {
    await journal.write({ key: key(), base: "old", draft: "old edit", updatedAt: Date.now() });
    await open("new");
    await settle(1_000);
    expect(await journal.read(key())).toMatchObject({ draft: "old edit" });
  });

  it("forgets the draft after an explicit discard", async () => {
    const view = await open("base");
    insert(view, " edit");
    await settle();
    act(() => controls!.discard());
    await settle();
    expect(await journal.read(key())).toBeUndefined();
    await close();
    expect((await open("base")).state.doc.toString()).toBe("base");
  });

  it("finishes writing the draft before the app quits", async () => {
    const preparers = new Set<() => Promise<void>>();
    Object.assign(window, { __ZEROS_NATIVE__: { beforeQuit: (prepare: () => Promise<void>) => {
      preparers.add(prepare);
      return () => { preparers.delete(prepare); };
    } } });
    try {
      const view = await open("base");
      insert(view, " typed just before quit");
      await open("changed just before quit");
      expect(preparers.size).toBe(1);
      await act(async () => { await Promise.all([...preparers].map(prepare => prepare())); });
      expect(await journal.read(key())).toMatchObject({ base: "base", draft: "base typed just before quit" });
    } finally {
      Reflect.deleteProperty(window, "__ZEROS_NATIVE__");
    }
  });

  it("never offers back a draft whose file the user discarded on disk", async () => {
    const view = await open("local change");
    insert(view, " edit");
    await settle();
    act(() => forgetEditorDraft(cwd, "file.ts", editorDraftStamp()));
    await open("committed");
    expect(view.state.doc.toString()).toBe("committed");
    await close();
    const reopened = await open("committed");
    await settle();
    expect(reopened.state.doc.toString()).toBe("committed");
    expect(mocks.toast.info).not.toHaveBeenCalled();
    expect(await journal.read(key())).toBeUndefined();
  });

  it("retries a temporary save failure with backoff and no error toast", async () => {
    mocks.save.mockRejectedValueOnce(new Error("The cloud workspace is stopped"));
    mocks.save.mockRejectedValueOnce(new Error("Cloud connection lost"));
    const view = await open("base", { autoSave: true });
    insert(view, " edit");
    await settle(600);
    expect(mocks.save).toHaveBeenCalledTimes(1);
    await settle(1_100);
    expect(mocks.save).toHaveBeenCalledTimes(2);
    await settle(2_100);
    expect(mocks.save).toHaveBeenCalledTimes(3);
    expect(mocks.save).toHaveBeenLastCalledWith(cwd, "file.ts", "base edit", { expectedContent: "base" });
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(controls!.dirty).toBe(false);
  });

  it.each([
    "Permission denied",
    "Couldn’t load this workspace’s repositories. Try again.",
    "Couldn’t tell which repository this file belongs to. Try again.",
  ])("reports a permanent refusal once and retains the editor text and draft: %s", async error => {
    mocks.save.mockResolvedValue({ kind: "error", path: "file.ts", bytes: 0, error } as never);
    const view = await open("base", { autoSave: true });
    insert(view, " edit");
    await settle(600);
    await settle(60_000);
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.toast.error).toHaveBeenCalledTimes(1);
    expect(mocks.toast.error).toHaveBeenCalledWith("Couldn't save file", { description: error });
    expect(view.state.doc.toString()).toBe("base edit");
    expect(await journal.read(key())).toMatchObject({ base: "base", draft: "base edit" });
    expect(controls!.dirty).toBe(true);
  });

  it("retries an explicit save of the requested text when autosave is off", async () => {
    mocks.save.mockRejectedValueOnce(new Error("Cloud connection lost"));
    const view = await open("base");
    insert(view, " saved");
    await act(async () => controls!.save());
    insert(view, " later");
    await settle(1_100);
    expect(mocks.save).toHaveBeenCalledTimes(2);
    expect(mocks.save).toHaveBeenLastCalledWith(cwd, "file.ts", "base saved", { expectedContent: "base" });
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("never retries a held explicit save over a concurrent outside change", async () => {
    let reject!: (error: Error) => void;
    mocks.save.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    const view = await open("base");
    insert(view, " saved");
    act(() => controls!.save());
    await act(async () => root.render(createElement(SourceEditor, {
      editorId: "tab-a", cwd, path: "file.ts", content: "outside", review: {} as never,
      autoSave: false, onControlsChange: value => { controls = value; },
    })));
    await settle(0);
    expect(view.state.doc.toString()).toBe("base saved");
    await act(async () => { reject(new Error("Cloud connection lost")); });
    await settle(35_000);
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(view.state.doc.toString()).toBe("base saved");
  });

  it("tells the user their changes are kept when they close an unsaved file", async () => {
    const view = await open("base");
    insert(view, " edit");
    await settle();
    markWorkbenchEditorClosing("tab-a");
    await close();
    expect(mocks.toast.info).toHaveBeenCalledWith(expect.stringContaining("kept"), expect.anything());
    expect(await journal.read(key())).toMatchObject({ base: "base", draft: "base edit" });
  });
});

it("keeps cloud drafts with the account that wrote them through A -> B -> A", async () => {
  const cwd = "cloud://organization/a";
  const render = async () => {
    await act(async () => root.render(createElement(SourceEditor, {
      editorId: "tab-a", cwd, path: "file.ts", content: "base", review: {} as never,
    })));
    await settle(0);
    return EditorView.findFromDOM(host.querySelector(".cm-content")!)!;
  };
  insert(await render(), " from A");
  await settle();
  act(() => root.render(createElement("div")));
  mocks.account = "account-b";
  expect((await render()).state.doc.toString()).toBe("base");
  act(() => root.render(createElement("div")));
  mocks.account = "account-a";
  expect((await render()).state.doc.toString()).toBe("base from A");
});

it("keeps a Cloud env draft when Settings refreshes the file during a save", async () => {
  const cwd = "cloud://organization/a", path = "nested/.env.local";
  const render = async (content: string) => {
    await act(async () => root.render(createElement(SourceEditor, {
      editorId: "tab-a", cwd, path, content, review: {} as never,
      autoSave: true, onControlsChange: value => { controls = value; },
    })));
    await settle(0);
    return EditorView.findFromDOM(host.querySelector(".cm-content")!)!;
  };
  let refuseSave!: () => void;
  mocks.save.mockImplementationOnce(() => new Promise(resolve => {
    refuseSave = () => resolve({ kind: "error", path, bytes: 0, error: "The file changed." } as never);
  }));
  const view = await render("base");
  insert(view, " edit");
  act(() => controls!.save());
  insert(view, " while saving");
  await render("new from Settings");
  await act(async () => refuseSave());
  await settle(1_000);

  expect(view.state.doc.toString()).toBe("base edit while saving");
  expect(controls!.dirty).toBe(true);
  expect(await journal.read(editorDraftKey(cwd, path)!)).toMatchObject({ base: "base", draft: "base edit while saving" });
  insert(view, " and after");
  await settle(1_000);
  expect(mocks.save).toHaveBeenCalledTimes(1);
  expect(mocks.save).toHaveBeenCalledWith(cwd, path, "base edit", { expectedContent: "base" });

  act(() => root.render(createElement("div")));
  const reopened = await render("new from Settings");
  expect(reopened.state.doc.toString()).toBe("new from Settings");
  const [, options] = mocks.toast.info.mock.calls.at(-1)!;
  act(() => options.action.onClick());
  await settle(1_000);
  expect(reopened.state.doc.toString()).toBe("base edit while saving and after");
  expect(mocks.save).toHaveBeenCalledTimes(1);

  await act(async () => controls!.save());
  expect(mocks.save).toHaveBeenLastCalledWith(cwd, path, "base edit while saving and after", { expectedContent: "new from Settings" });
  expect(controls!.dirty).toBe(false);
});
