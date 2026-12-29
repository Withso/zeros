// @vitest-environment jsdom
import { act, createElement as h, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";

const there = vi.hoisted(() => ({ bridge: null as unknown, said: [] as string[], popup: undefined as boolean | undefined, log: "", extracted: vi.fn() }));
vi.mock("../../../../platform/bridge/remote-host-bridge", async original => ({ ...await original<object>(), activeRemoteHostBridge: () => there.bridge }));
vi.mock("../../../../shared/ui/primitives/elements", async original => {
  const say = (text: string) => { there.said.push(text); };
  return { ...await original<object>(), toast: Object.assign(say, { info: say, error: say, success: say, warning: say }) };
});
vi.mock("../../../../features/agent/composer-editor/video-context-files", () => ({ videoContextFiles: there.extracted }));
vi.mock("../add-to-chat-popup", async original => ({ ...await original<object>(), AddToChatPopup: ({ active }: { active: boolean }) => { there.popup = active; return null; } }));
vi.mock("../../../../platform/git", async original => ({ ...await original<object>(), workspaceSetupInfo: async () => ({ hasCommand: true, command: "pnpm install", state: "failed", log: there.log, truncated: false }) }));
vi.mock("../../../terminal/log-terminal", async () => ({ CUT: "", LogTerminal: (await import("react")).forwardRef(() => null) }));
vi.mock("../../../workspace-file-data-cache", async original => ({
  ...await original<object>(),
  useWorkspaceFileReadSnapshot: () => ({ loading: false, refreshing: false, error: null, updatedAt: 1, data: { kind: "text", path: "src/a.ts", bytes: 1, content: "b" } }),
  useWorkspaceFileDiffSnapshot: () => ({ loading: false, refreshing: false, error: null, updatedAt: 1, data: "" }),
  loadWorkspaceFileRead: async () => undefined, loadWorkspaceFileDiff: async () => "",
}));
vi.mock("@/renderer/features/code-review/use-workspace-review-status", () => ({ useWorkspaceReviewStatus: () => ({ data: undefined }) }));
vi.mock("@/renderer/features/code-review/use-code-review", () => ({ useCodeReview: () => ({ threads: [] }) }));
vi.mock("../code-editor/source-editor", () => ({ SourceEditor: () => null }));
import { TooltipProvider } from "../../../../shared/ui/primitives/tooltip";
import { useWorkspaceStore } from "../../../../state/store";
import { clearPendingFileDeliveriesForTesting, registerLiveChatFileStager } from "../../../../features/agent/composer-file-attachment-delivery";
import { FileMediaPreview } from "../file-media-preview";
import { FileViewer } from "../file-viewer";
import { TerminalAddToChat } from "../../../terminal/terminal-add-to-chat";
import { SetupView } from "../setup-tab";
import { AttachRunOutput } from "../terminal-tab";

const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const target = { hostId: id(1), workspaceId: id(2) }, remote = { chatId: remoteScopedId(target, id(3)), folder: remoteWorkspaceKey(target) };
const local = { chatId: "chat-1", folder: "/fixture/project" };
const computer = ({ rights = ["read", "run-agent"], takes = true, connected = true } = {}) => ({
  host: () => ({ grant: { repositories: { web: rights } } }), connected: () => connected, takesFiles: () => takes, readTakesFiles: async () => takes,
  rows: { view: () => [{ ...target, repository: { repositoryId: "web" } }], subscribe: () => () => {} },
});
const chat = ({ chatId, folder }: typeof local, bridge: unknown = null) => {
  there.bridge = bridge;
  useWorkspaceStore.setState({ activeChatId: chatId, activeChatByFolder: { [folder]: chatId }, chats: [{ id: chatId, folder, agentId: "claude", title: "Menu" }] as never });
};
const roots: Root[] = [], close = () => { act(() => { for (const root of roots.splice(0)) root.unmount(); }); document.body.replaceChildren(); };
async function show(element: ReactElement) {
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  roots.push(root);
  await act(async () => root.render(h(TooltipProvider, null, element)));
  return parent;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.assign(HTMLMediaElement.prototype, { pause() {}, load() {} });
  Object.assign(Element.prototype, { hasPointerCapture: () => false, scrollIntoView() {} });
  Object.assign(there, { said: [], popup: undefined, log: "" });
  useWorkspaceStore.setState({ pendingComposerAppend: null });
  there.extracted.mockReset().mockResolvedValue([new File(["a"], "frame 1.jpg", { type: "image/jpeg" })]);
  clearPendingFileDeliveriesForTesting();
});
afterEach(close);

it.each([
  ["a chat on this Mac", local, null, true, true],
  ["a computer that takes files", remote, computer(), true, true],
  ["an older computer", remote, computer({ takes: false }), true, false],
  ["someone who may only read there", remote, computer({ rights: ["read"] }), false, false],
])("offers lines of a file and a run's output to %s only as far as they can arrive", async (_name, to, bridge, lines, output) => {
  chat(to, bridge);
  await show(h(FileViewer, { tabId: "files-1", active: true, cwd: to.folder, path: "src/a.ts", fileEditor: true, workspaceId: to.folder, refreshKey: 0 }));
  const row = await show(h(AttachRunOutput, { sessionId: "run", title: "Check" }));
  expect([there.popup, !!row.querySelector('[aria-label="Attach Check output to chat"]')]).toEqual([lines, output]);
});

it.each([
  ["a chat on this Mac", local, null, true],
  ["a computer that takes files", remote, computer(), true],
  ["an older computer", remote, computer({ takes: false }), false],
  ["someone who may only read there", remote, computer({ rights: ["read"] }), false],
])("shows Add to chat over a terminal's selection for %s only where it can arrive", async (_name, to, bridge, offered) => {
  chat(to, bridge);
  let selected = () => {};
  const element = document.body.appendChild(document.createElement("div"));
  await show(h(TerminalAddToChat, { sessionId: "run", active: true, finding: false, term: {
    element, hasSelection: () => true, getSelection: () => "1 failed", getSelectionPosition: () => undefined, onSelectionChange: (listener: () => void) => { selected = listener; return { dispose() { selected = () => {}; } }; },
  } as never }));
  await act(async () => selected());
  expect([...document.querySelectorAll("button")].some(button => button.textContent?.includes("Add to chat"))).toBe(offered);
});

it.each([["its log", "sh: pnpm: not found"], ["no log", ""]])("asks an agent on another computer to fix a failed setup with %s, and not for someone who may only read there", async (_name, log) => {
  there.log = log;
  const fix = () => [...document.querySelectorAll("button")].find(button => button.textContent === "Fix with agent");
  const setup = () => show(h(SetupView, { workspace: { id: remote.folder, path: remote.folder, repoRoot: remote.folder } as never, visible: true, onBusyChange: () => {} }));
  chat(remote, computer());
  await setup();
  await act(async () => fix()!.click());
  expect(useWorkspaceStore.getState().pendingComposerAppend).toMatchObject({ chatId: remote.chatId, text: expect.stringContaining("pnpm install") });
  close();
  chat(remote, computer({ rights: ["read"] }));
  await setup();
  expect([document.body.textContent!.length > 0, fix()]).toEqual([true, undefined]);
});

async function videoMenu({ folder }: typeof local) {
  const actions = document.body.appendChild(document.createElement("div"));
  const parent = await show(h(FileMediaPreview, { kind: "video", cwd: folder, path: "demo.mp4", active: true, actionsContainer: actions, source: "data:video/mp4;base64,AAAA" }));
  await act(async () => { parent.querySelector("video")!.dispatchEvent(new Event("loadeddata", { bubbles: true })); });
  await act(async () => { actions.querySelector('[aria-label="Video actions"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  return () => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(item => item.textContent === "Attach as frames");
}

it("offers a video's frames only where files can arrive", async () => {
  chat(remote, computer({ takes: false }));
  expect((await videoMenu(remote))()).toBeUndefined();
  close();
  chat(local);
  expect((await videoMenu(local))()).toBeDefined();
});

it("hands a video's frames to a chat on another computer, and says so while that is away", async () => {
  const got: string[][] = [];
  onTestFinished(registerLiveChatFileStager(remote.chatId, ({ files }) => { got.push(files.map(file => file.name)); return true; }));
  chat(remote, computer());
  const item = await videoMenu(remote);
  await act(async () => { item()!.click(); await new Promise(resolve => setTimeout(resolve, 20)); });
  expect([got, there.said]).toEqual([[["frame 1.jpg"]], ["Frames and timeline attached"]]);
  close();
  chat(remote, computer({ connected: false }));
  const away = await videoMenu(remote);
  await act(async () => { away()!.click(); await new Promise(resolve => setTimeout(resolve, 20)); });
  expect([got.length, there.extracted.mock.calls.length, there.said.at(-1)]).toEqual([1, 1, "Connect to that computer first."]);
});
