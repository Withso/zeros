// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";

vi.mock("../../features/auth/auth-store", () => ({
  getSession: async () => ({ access_token: "synthetic", user: { sub: "account-1", provider: "workos" } }),
  onAuthStateChange: () => () => {},
}));
vi.mock("../../features/team/control-plane", () => ({ CONTROL_PLANE_URL: "https://api.example.test" }));
vi.mock("../../platform/runtime", async original => ({ ...await original<object>(), isLocalDevelopment: () => false }));
import type { ChatRowWire } from "../../features/agent/agent-history-client";
import { startChatTitleRequest } from "../../features/agent/chat-title";
import { hasUntitledChatName } from "../../features/agent/pristine-chat";
import { ChatEngineMirror } from "../chat-engine-mirror";
import { threadToRow } from "../chat-row-wire";
import type { ChatThread } from "../store";
import { useWorkspaceStore } from "../workspace-store";

const FOLDER = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", ID = "chat-1";
const made: ChatThread = { id: ID, folder: FOLDER, kind: "chat", agentId: "claude", agentName: "Claude", model: "sonnet", effort: "high", fast: false,
  additionalDirectories: [], permissionMode: "auto", title: "Untitled", createdAt: 100, updatedAt: 100, pinned: false, archived: false };
const shown = () => useWorkspaceStore.getState().chats.find(chat => chat.id === ID)!;

/** The window's list of chats and what it writes back, as the app's own persistence joins them. */
function open(chat: ChatThread) {
  const written: Array<{ title: string; updatedAt: number }> = [];
  const mirror = new ChatEngineMirror({ persist: async rows => { written.push(...rows.map(({ title, updatedAt }) => ({ title, updatedAt }))); }, deleteChat: async () => {},
    hasPendingEdit: () => false, canSyncCloud: () => true, metrics: { pushed: () => {} }, warn: () => {} });
  useWorkspaceStore.setState({ chats: [chat] });
  onTestFinished(useWorkspaceStore.subscribe((state, before) => { if (state.chats !== before.chats) queueMicrotask(() => mirror.pushAhead(useWorkspaceStore.getState().chats)); }));
  const arrives = (row: Partial<ChatRowWire>) => {
    const { chats, rowsToPush } = mirror.reconcile(useWorkspaceStore.getState().chats, { chats: [{ ...threadToRow(chat), ...row }], chatDeletions: [], confirmedCloudWorkspaces: [FOLDER] });
    useWorkspaceStore.getState().dispatch({ type: "HYDRATE_CHATS", chats, activeChatId: ID, confirmedCloudWorkspaces: [FOLDER] });
    mirror.push(rowsToPush);
  };
  return { arrives, written };
}

let answer: (title: string) => void;
beforeEach(() => { vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { answer = title => resolve(Response.json({ title })); }))); });
afterEach(() => { vi.unstubAllGlobals(); });

it("names a Cloud chat although the row that its first message made there comes before the name", async () => {
  const at = open(made);
  onTestFinished(startChatTitleRequest({ chatId: ID, messageId: "one", prompt: "List the files here", expectedTitle: shown().title, dispatch: useWorkspaceStore.getState().dispatch }));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  // What the control plane saves with the message: no name, and the time of the message.
  at.arrives({ title: "", createdAt: 200, updatedAt: 200 });
  expect([shown().createdAt, hasUntitledChatName(shown())]).toEqual([200, true]);
  answer("List the files here");
  await vi.waitFor(() => expect(shown().title).toBe("List the files here"));
  expect(at.written.at(-1)?.title).toBe("List the files here");
});

it("shows a Cloud chat without a name as any other one, so that it can still get one", () => {
  const at = open({ ...made, title: "" });
  at.arrives({ title: "", updatedAt: 200 });
  expect(shown().title).toBe("Untitled");
  expect(at.written).toEqual([]);
});

it("keeps a Cloud chat's name when a newer row from there has none, and brings it there", () => {
  const at = open({ ...made, title: "List the files here", updatedAt: 150 });
  at.arrives({ title: "", model: "opus", updatedAt: 200 });
  // Everything else is as it is there. The cloud computer takes a row that is as new as its own.
  expect(shown()).toMatchObject({ title: "List the files here", model: "opus", updatedAt: 200 });
  expect(at.written).toEqual([{ title: "List the files here", updatedAt: 200 }]);
  at.arrives({ title: "A name from another Mac", model: "opus", updatedAt: 200 });
  expect(shown().title).toBe("A name from another Mac");
});
