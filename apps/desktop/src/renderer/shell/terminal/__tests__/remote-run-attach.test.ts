// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";

const readRunLog = vi.hoisted(() => vi.fn());
const there = vi.hoisted(() => ({ connected: true, bridge: { connected: (): boolean => there.connected, takesFiles: () => true, readTakesFiles: async () => true, host: () => undefined, rows: { view: () => [], subscribe: () => () => {} } } }));
// The same screen without drawing, which jsdom can't do.
vi.mock("@xterm/xterm", async () => {
  const { Terminal } = await import("@xterm/headless");
  return { Terminal: class extends Terminal { constructor(options: object) { super({ ...options, allowProposedApi: true }); } open() {} refresh() {} hasSelection() { return false; } onSelectionChange() { return { dispose() {} }; } } };
});
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { activate() {} dispose() {} proposeDimensions() { return undefined; } fit() {} } }));
vi.mock("../../../platform/bridge/remote-host-bridge", async original => ({
  ...await original<object>(), activeRemoteHostBridge: () => there.bridge,
}));
vi.mock("../../../platform/git", async original => ({ ...await original<object>(), workspaceRunLog: readRunLog }));
const said = vi.hoisted(() => [] as string[]);
vi.mock("../../../shared/ui/primitives/elements", async original => {
  const say = (text: string) => { said.push(text); };
  return { ...await original<object>(), toast: Object.assign(say, { info: say, error: say, success: say, warning: say }) };
});
import { clearPendingTextAttachmentsForTesting, registerLiveChatTextAttachmentStager, type LiveTextAttachmentInput } from "../../../features/agent/composer-text-attachment-delivery";
import { runSessionId } from "../../../platform/workspace-run-identity";
import { useWorkspaceStore } from "../../../state/store";
import { RemoteRunLog } from "../remote-run-log";
import { addTerminalOutputToChat, addTerminalSelectionToChat } from "../terminal-chat-attach";
import { clearTerminalOutputForTesting, setTerminalRuns } from "../terminal-chat-output";

const target = { hostId: "33333333-3333-4333-8333-333333333333", workspaceId: "44444444-4444-4444-8444-444444444444" };
const folder = remoteWorkspaceKey(target), chatId = remoteScopedId(target, "55555555-5555-4555-8555-555555555555"), session = runSessionId(folder, "check");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  said.length = 0;
  clearTerminalOutputForTesting();
  clearPendingTextAttachmentsForTesting();
  useWorkspaceStore.setState({ activeChatId: chatId });
});

it("attaches the log that stands in the Run tab of another computer, with the name of the run", async () => {
  const got: LiveTextAttachmentInput[] = [];
  onTestFinished(registerLiveChatTextAttachmentStager(chatId, input => { got.push(input); return true; }));
  // Which command it runs that computer doesn't say.
  setTerminalRuns([[session, { name: "Type check", command: "" }]]);
  readRunLog.mockResolvedValue({ log: "one\ntwo\n", truncated: false });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(h(RemoteRunLog, { workspaceId: folder, actionId: "check", operationId: "first", running: false })));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(addTerminalOutputToChat(session)).toBe(true);
  expect([said, got.splice(0)]).toMatchObject([[], [{ text: "one\ntwo", label: "Type check", name: "type-check-output.txt" }]]);
  const marked = { getSelection: () => "two", getSelectionPosition: () => ({ start: { x: 0, y: 1 }, end: { x: 3, y: 1 } }), buffer: {} };
  expect([addTerminalSelectionToChat(session, marked as never), said, got]).toMatchObject([true, [], [{ text: "two", label: "Type check", name: "type-check-output.txt" }]]);
  // Its computer went away while the log stands there.
  there.connected = false;
  expect([addTerminalOutputToChat(session), said.splice(0), got]).toMatchObject([false, ["Connect to that computer first."], [{}]]);
  there.connected = true;
  // Without a log on screen there is nothing to attach.
  act(() => root.unmount());
  expect([addTerminalOutputToChat(session), said]).toEqual([false, ["No output to attach yet."]]);
});
