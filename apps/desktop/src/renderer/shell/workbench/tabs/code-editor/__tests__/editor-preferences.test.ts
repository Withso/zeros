// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "zeros:file-editor:v1";

async function load() {
  vi.resetModules();
  return import("../editor-preferences");
}

describe("file editor preferences", () => {
  beforeEach(() => localStorage.clear());

  it("defaults to numbered, wrapped source with no blame", async () => {
    const { getFileEditorPreferences } = await load();
    expect(getFileEditorPreferences()).toEqual({
      autoSave: true,
      diffView: false,
      lineNumbers: true,
      wordWrap: true,
      gitBlame: false,
      keybindings: "default",
    });
  });

  it("reads a stored value written before the view options existed", async () => {
    localStorage.setItem(KEY, JSON.stringify({ autoSave: false, diffView: true }));
    const { getFileEditorPreferences } = await load();
    expect(getFileEditorPreferences()).toEqual({
      autoSave: false,
      diffView: true,
      lineNumbers: true,
      wordWrap: true,
      gitBlame: false,
      keybindings: "default",
    });
  });

  it("ignores malformed fields and storage", async () => {
    localStorage.setItem(KEY, JSON.stringify({ lineNumbers: "no", wordWrap: 0, gitBlame: true }));
    expect((await load()).getFileEditorPreferences()).toMatchObject({
      lineNumbers: true,
      wordWrap: true,
      gitBlame: true,
    });
    localStorage.setItem(KEY, "{");
    expect((await load()).getFileEditorPreferences().lineNumbers).toBe(true);
  });

  it("keeps Vim keybindings and reads anything else as the default keys", async () => {
    localStorage.setItem(KEY, JSON.stringify({ keybindings: "vim" }));
    const { getFileEditorPreferences, setFileEditorPreferences } = await load();
    expect(getFileEditorPreferences().keybindings).toBe("vim");
    setFileEditorPreferences({ keybindings: "default" });
    expect(JSON.parse(localStorage.getItem(KEY)!).keybindings).toBe("default");
    for (const stored of ["emacs", true, null]) {
      localStorage.setItem(KEY, JSON.stringify({ keybindings: stored }));
      expect((await load()).getFileEditorPreferences().keybindings).toBe("default");
    }
  });

  it("persists each option and notifies once per real change", async () => {
    const { getFileEditorPreferences, setFileEditorPreferences, subscribeFileEditorPreferences } = await load();
    const listener = vi.fn();
    const stop = subscribeFileEditorPreferences(listener);
    setFileEditorPreferences({ lineNumbers: false });
    setFileEditorPreferences({ lineNumbers: false });
    setFileEditorPreferences({ wordWrap: false, gitBlame: true });
    stop();
    setFileEditorPreferences({ gitBlame: false });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(getFileEditorPreferences()).toMatchObject({ lineNumbers: false, wordWrap: false, gitBlame: false });
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({
      autoSave: true,
      diffView: false,
      lineNumbers: false,
      wordWrap: false,
      gitBlame: false,
      keybindings: "default",
    });
    expect((await load()).getFileEditorPreferences()).toMatchObject({ lineNumbers: false, wordWrap: false });
  });
});
