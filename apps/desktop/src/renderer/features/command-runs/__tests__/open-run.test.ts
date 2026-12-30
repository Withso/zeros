// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { PtyCommandReply } from "../../../platform/pty";

const engine = vi.hoisted(() => ({ ended: [] as string[], forgotten: [] as string[] }));
vi.mock("../runs", async () => {
  const { CommandRuns } = await import("../command-runs");
  return { commandRuns: new CommandRuns({
    command: async ({ sessionId }): Promise<PtyCommandReply> => ({ sessionId, state: { output: "ready on 3000\r\n" } }),
    stop: () => {}, session: (_cwd, name) => name, online: () => true, gone: () => false, follow: () => () => {}, wake: async () => true, save: () => {},
    hidden: { add: () => {}, forget: id => { engine.forgotten.push(id); }, end: id => { engine.ended.push(id); } },
  }) };
});

import { CloudTerminalIndicator } from "../../../shell/terminal/cloud-terminal-indicator";
import { selectTerminalPanelLayout, useTerminalPanelLayoutStore } from "../../../shell/terminal/terminal-panel-layout";
import { useTerminalStore } from "../../../shell/terminal/terminal-store";
import { workbenchScopeForFolder } from "../../../state/workspace-store";
import { useWorkspaceStore } from "../../../state/store";
import { commandBlockKey, type CommandPlace } from "../command-runs";
import { openRunTerminal } from "../open-run";
import { commandRuns } from "../runs";

const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", block = { source: "chat", part: "reply", index: 0, text: "pnpm dev" }, key = commandBlockKey(block);
const terminals = () => useTerminalStore.getState().sessions;
const tabs = (folder: string) => useWorkspaceStore.getState().workbenchByScope[workbenchScopeForFolder(folder)]?.tabs.filter(tab => tab.type === "terminal") ?? [];
async function run(place: CommandPlace): Promise<string> {
  commandRuns.start(block, place, { cols: 80, rows: 18 });
  await vi.waitFor(() => expect(commandRuns.get(key)?.phase).toBe("running"));
  return commandRuns.get(key)!.sessionId!;
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, CSS: { escape: (value: string) => value } });
beforeEach(() => { useTerminalStore.setState(useTerminalStore.getInitialState(), true); engine.ended = []; engine.forgotten = []; });
afterEach(() => { commandRuns.forget(() => true); });

it("opens the run's own terminal at the bottom, once, and leaves it to the person", async () => {
  const id = await run({ folder: "/repo", cwd: "/repo" }), scope = workbenchScopeForFolder("/repo");
  expect(terminals()).toEqual([]);
  useTerminalPanelLayoutStore.getState().setExpanded(false, scope);
  openRunTerminal(key);
  openRunTerminal(key);
  expect(terminals()).toMatchObject([{ id, folder: "/repo", title: "Terminal", adopting: { output: "ready on 3000\r\n" } }]);
  expect(tabs("/repo").filter(tab => tab.terminalId === id)).toMatchObject([{ terminalPlacement: "panel" }]);
  expect(selectTerminalPanelLayout(useTerminalPanelLayoutStore.getState(), scope).expanded).toBe(true);
  expect(commandRuns.get(key)).toMatchObject({ phase: "running", opened: true });
  commandRuns.forget(() => true);
  expect(engine).toEqual({ ended: [], forgotten: [id, id, id] });
});

it("marks the terminal of a command that runs on this Mac for a workspace that is somewhere else", async () => {
  const id = await run({ folder: CLOUD, cwd: "/repo", here: true });
  openRunTerminal(key);
  expect(terminals()).toMatchObject([{ id, folder: CLOUD, cwd: "/repo" }]);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render([id, "another", undefined].map((terminalId, key) => createElement(CloudTerminalIndicator, { key, folder: CLOUD, terminalId }))));
  const icons = [...document.querySelectorAll("[role=img]")].map(icon => icon.getAttribute("aria-label"));
  act(() => root.unmount());
  expect(icons).toEqual(["Local terminal", "Cloud terminal", "Cloud terminal"]);
});
