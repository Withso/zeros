// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { SourceEditor } from "../source-editor";
import { createMemoryDraftJournal, editorDraftKey, setEditorDraftJournalForTests, type EditorDraftJournal } from "../draft-journal";
import { resetWorkbenchEditorDirtyForTests } from "../editor-state";
import type { FileEditorControls } from "../file-editor-options";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  refresh: vi.fn(),
  toast: Object.assign(vi.fn(), { error: vi.fn(), info: vi.fn() }),
}));
vi.mock("@/renderer/platform/files", () => ({ writeWorkspaceFile: mocks.save }));
vi.mock("@/renderer/shell/use-git-refresh-key", () => ({ triggerGitRefresh: mocks.refresh }));
vi.mock("@/renderer/state/workspace-store", () => ({ recordWorkspaceActivity: vi.fn() }));
vi.mock("@/renderer/features/code-review/use-editor-code-review", () => ({ useEditorCodeReview: () => ({ extensions: [], portals: null }) }));
vi.mock("@/renderer/shared/ui/primitives/elements", () => ({ toast: mocks.toast }));
vi.mock("@/renderer/shared/theme/use-code-theme", () => ({ useCodeTheme: () => "github-dark" }));
vi.mock("@/renderer/features/team/team-store", () => ({ getTeamStoreState: () => ({ me: { user: { id: "account-a" } } }) }));
vi.mock("@/renderer/features/team/control-plane", () => ({ CONTROL_PLANE_URL: "https://control.example.test" }));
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

async function settle(ms = 600) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
const PATH = "fr.properties";

describe.each(["/personal/a", "cloud://organization/a"])("a file in an older encoding in %s", cwd => {
  async function open(content: string, encoding: string | null = "windows-1252", autoSave = true) {
    await act(async () => root.render(createElement(SourceEditor, {
      editorId: "tab-a", cwd, path: PATH, content, ...(encoding ? { encoding } : {}), review: {} as never,
      autoSave, onControlsChange: value => { controls = value; },
    })));
    await settle(0);
    return EditorView.findFromDOM(host.querySelector(".cm-content")!)!;
  }
  const insert = (view: EditorView, text: string) => act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: text } }));
  const removeLast = (view: EditorView, count: number) => act(() => view.dispatch({ changes: { from: view.state.doc.length - count, to: view.state.doc.length } }));
  const bars = () => [...host.querySelectorAll('[data-slot="message-row"]')];
  const saveAsUtf8 = () => [...host.querySelectorAll("button")].find(button => button.textContent === "Save as UTF-8")!;
  const key = () => editorDraftKey(cwd, PATH)!;

  it("saves in the file's encoding, over the text that was on screen", async () => {
    const view = await open("café");
    insert(view, " ");
    await settle();
    insert(view, "é");
    await settle();
    expect(mocks.save.mock.calls).toEqual([
      [cwd, PATH, "café ", { expectedContent: "café", encoding: "windows-1252" }],
      [cwd, PATH, "café é", { expectedContent: "café ", encoding: "windows-1252" }],
    ]);
    expect(bars()).toEqual([]);
  });

  it("says which letter doesn't fit, writes nothing, and saves again once it is gone", async () => {
    const view = await open("café");
    insert(view, " →😀");
    await settle();
    expect(bars().map(bar => [bar.textContent, bar.getAttribute("data-tone")])).toEqual([["Windows-1252 can’t save “→”.Save as UTF-8", "warning"]]);
    insert(view, " ok");
    await settle(3_000);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("café →😀 ok");
    expect(controls!.dirty).toBe(true);
    // The first letter that doesn't fit is named, so removing the arrow names the next one.
    act(() => view.dispatch({ changes: { from: 5, to: 6 } }));
    expect(bars()[0]!.textContent).toBe("Windows-1252 can’t save “😀”.Save as UTF-8");
    act(() => view.dispatch({ changes: { from: 5, to: 7 } }));
    expect(bars()).toEqual([]);
    await settle();
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(cwd, PATH, "café  ok", { expectedContent: "café", encoding: "windows-1252" });
  });

  it("makes the file UTF-8 once when asked to, and saves it as UTF-8 from then on", async () => {
    const view = await open("café");
    insert(view, " →");
    await settle();
    await act(async () => saveAsUtf8().click());
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(cwd, PATH, "café →", { expectedContent: "café", encoding: "windows-1252", convert: true });
    expect(bars()).toEqual([]);
    expect(controls!.dirty).toBe(false);
    expect(mocks.refresh).toHaveBeenCalledWith(cwd);
    // The next letter can come before the file has been read again.
    insert(view, " ✓");
    await settle();
    expect(mocks.save).toHaveBeenLastCalledWith(cwd, PATH, "café → ✓", { expectedContent: "café →" });
    await open("café → ✓", null);
    insert(view, "!");
    await settle();
    expect(mocks.save).toHaveBeenLastCalledWith(cwd, PATH, "café → ✓!", { expectedContent: "café → ✓" });
    expect(mocks.save).toHaveBeenCalledTimes(3);
  });

  it.each([["a control character", "\u0001"], ["half a character", "\ud83d"], ["a space with its own width", "\u2003"], ["an accent without a letter", "\u0301"]])("doesn't quote %s, which nobody could see", async (_name, character) => {
    insert(await open("café "), character);
    await settle();
    expect(bars()[0]!.textContent).toBe("Windows-1252 can’t save this text.Save as UTF-8");
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("names the encoding of the file", async () => {
    const view = await open("你好", "gbk");
    insert(view, "😀");
    await settle();
    expect(bars()[0]!.textContent).toBe("GBK can’t save “😀”.Save as UTF-8");
  });

  it("shows the bar only after an explicit save when autosave is off", async () => {
    const view = await open("café", "windows-1252", false);
    insert(view, " →");
    await settle(2_000);
    expect(bars()).toEqual([]);
    act(() => controls!.save());
    expect(bars()).toHaveLength(1);
    removeLast(view, 2);
    insert(view, "!");
    expect(bars()).toEqual([]);
    await act(async () => controls!.save());
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(cwd, PATH, "café!", { expectedContent: "café", encoding: "windows-1252" });
  });

  it("takes the bar away with the edits when they are discarded", async () => {
    insert(await open("café"), " →");
    await settle();
    act(() => controls!.discard());
    expect(bars()).toEqual([]);
    await settle();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("keeps the unsaved text when the file is closed, and brings the bar back with it", async () => {
    insert(await open("café"), " →");
    await settle();
    act(() => root.render(createElement("div")));
    await settle(0);
    expect(await journal.read(key())).toMatchObject({ base: "café", draft: "café →" });
    const reopened = await open("café");
    expect(reopened.state.doc.toString()).toBe("café →");
    await settle();
    expect(bars()).toHaveLength(1);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("believes the workspace when it reports a letter this app can write", async () => {
    mocks.save.mockResolvedValueOnce({ kind: "error", path: PATH, bytes: 0, error: "no", missingCharacter: "€" });
    const view = await open("你", "gbk");
    insert(view, "€");
    await settle();
    expect(bars()[0]!.textContent).toBe("GBK can’t save “€”.Save as UTF-8");
    expect(mocks.toast.error).not.toHaveBeenCalled();
    await settle(3_000);
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });

  it("keeps the edits when the file changed on disk, and replaces it only on request", async () => {
    const view = await open("café");
    insert(view, " edit");
    await open("thé");
    await settle(2_000);
    expect(view.state.doc.toString()).toBe("café edit");
    expect(mocks.save).not.toHaveBeenCalled();
    expect(bars().map(bar => bar.textContent)).toEqual(["The file changed on disk. Your edits are kept. ⌘S replaces the file with your draft."]);
    insert(view, " →");
    await act(async () => controls!.save());
    expect(bars().map(bar => bar.textContent)).toEqual(["Windows-1252 can’t save “→”.Save as UTF-8"]);
    await act(async () => saveAsUtf8().click());
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(cwd, PATH, "café edit →", { expectedContent: "thé", encoding: "windows-1252", convert: true });
  });

  it("keeps a draft that waits for a letter when another program saves the file as UTF-8", async () => {
    const kept = "The file changed on disk. Your edits are kept. ⌘S replaces the file with your draft.";
    const view = await open("café");
    insert(view, " →");
    await settle();
    for (const disk of ["café, thé ✓", "café, thé ✓ ✓"]) {
      await open(disk, null);
      await settle(2_000);
      expect(view.state.doc.toString()).toBe("café →");
      expect(bars().map(bar => bar.textContent)).toEqual([kept]);
      expect(await journal.read(key())).toMatchObject({ base: "café", draft: "café →" });
    }
    expect(controls!.dirty).toBe(true);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.toast.info).not.toHaveBeenCalled();
    await act(async () => controls!.save());
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(cwd, PATH, "café →", { expectedContent: "café, thé ✓ ✓" });
    expect(bars()).toEqual([]);
  });

  it("saves a draft that waits for a letter once the same text is UTF-8", async () => {
    const view = await open("café");
    insert(view, " →");
    await settle();
    await open("café", null);
    expect(bars()).toEqual([]);
    await settle();
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(cwd, PATH, "café →", { expectedContent: "café" });
    expect(mocks.toast.info).not.toHaveBeenCalled();
  });

  it("reports a refused or unreachable conversion like any failed save", async () => {
    mocks.save.mockRejectedValueOnce(new Error("The workspace is stopped"));
    const view = await open("café");
    insert(view, " →");
    await settle();
    await act(async () => saveAsUtf8().click());
    expect(bars().map(bar => bar.textContent)).toEqual([`Couldn't save ${PATH}. Your edits are kept; ⌘S tries again.`]);
    await act(async () => controls!.save());
    expect(bars().map(bar => bar.textContent)).toEqual(["Windows-1252 can’t save “→”.Save as UTF-8"]);
    await settle(3_000);
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });

  it("never offers a draft from before, in which the letters are already lost", async () => {
    await journal.write({ key: key(), base: "caf\ufffd", draft: "caf\ufffd edit", updatedAt: 1 });
    const view = await open("café");
    await settle();
    expect(view.state.doc.toString()).toBe("café");
    expect(mocks.toast.info).not.toHaveBeenCalled();
  });
});
