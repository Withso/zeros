// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTerminalStore } from "../../terminal/terminal-store";
import { useWorkspaceStore, workbenchScopeForFolder } from "../../../state/workspace-store";
import { addWorkbenchTerminal, openWorkbenchTerminal, readyWorkbenchTerminal } from "../open-terminal";

const shells = (folder: string) => useTerminalStore.getState().sessions.filter(session => session.folder === folder);
const tabs = (folder: string) => (useWorkspaceStore.getState().workbenchByScope[workbenchScopeForFolder(folder)]?.tabs ?? []).filter(tab => tab.type === "terminal").map(tab => tab.terminalId);

describe("the first terminal somebody opens", () => {
  beforeEach(() => { localStorage.clear(); useTerminalStore.setState({ sessions: [], activeTerminalTabByFolder: {} }); });

  it("is the one that is ready, so nothing stands beside it that nobody opened", () => {
    readyWorkbenchTerminal("/tmp/one"); readyWorkbenchTerminal("/tmp/two");
    const [ready] = shells("/tmp/one");
    expect(tabs("/tmp/one")).not.toContain(ready!.id);
    addWorkbenchTerminal("/tmp/one", "tab");
    expect(shells("/tmp/one")).toMatchObject([{ id: ready!.id, title: "Terminal" }]);
    expect(tabs("/tmp/one")).toContain(ready!.id);
    addWorkbenchTerminal("/tmp/one", "tab");
    expect(shells("/tmp/one").map(({ title }) => title)).toEqual(["Terminal 1", "Terminal 2"]);
    expect(shells("/tmp/two")).toHaveLength(1);
  });

  it("is still that one after the app was started again, and no longer once it was opened", async () => {
    readyWorkbenchTerminal("/tmp/five"); readyWorkbenchTerminal("/tmp/six");
    addWorkbenchTerminal("/tmp/six", "tab");
    const ids = [shells("/tmp/five")[0]!.id, shells("/tmp/six")[0]!.id];
    vi.resetModules();
    const { addWorkbenchTerminal: add } = await import("../open-terminal"), { useTerminalStore: store } = await import("../../terminal/terminal-store");
    add("/tmp/five", "tab"); add("/tmp/six", "tab");
    const after = (folder: string) => store.getState().sessions.filter(session => session.folder === folder).map(({ id }) => id);
    expect(after("/tmp/five")).toEqual([ids[0]]);
    expect(after("/tmp/six")).toEqual([ids[1], expect.any(String)]);
  });

  it("makes a new one when the ready one was looked at before, or has ended", () => {
    readyWorkbenchTerminal("/tmp/three");
    const [seen] = shells("/tmp/three");
    openWorkbenchTerminal("/tmp/three", { terminalId: seen!.id, title: seen!.title, placement: "panel" });
    addWorkbenchTerminal("/tmp/three", "panel");
    expect(shells("/tmp/three")).toHaveLength(2);
    readyWorkbenchTerminal("/tmp/four");
    useTerminalStore.setState(state => ({ sessions: state.sessions.map(session => session.folder === "/tmp/four" ? { ...session, alive: false } : session) }));
    addWorkbenchTerminal("/tmp/four", "tab");
    expect(shells("/tmp/four")).toHaveLength(2);
  });
});
