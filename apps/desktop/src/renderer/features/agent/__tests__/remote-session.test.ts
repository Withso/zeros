import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { REMOTE_UNAVAILABLE_MESSAGE } from "../../../platform/bridge/cloud-runtime-wire";
import { useWorkspaceStore } from "../../../state/workspace-store";
import type { ChatThread } from "../../../state/store";

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("@/renderer/shared/ui/primitives/elements", () => ({ toast }));
const { isRemoteSession, refuseRemoteSession } = await import("../remote-session");

const REMOTE = "remote://44444444-4444-4444-8444-444444444444/55555555-5555-4555-8555-555555555555";
const row = (patch: Partial<ChatThread> = {}): ChatThread => ({ id: "chat", folder: "/repo", agentId: "codex", agentName: "Codex",
  model: null, effort: "medium", permissionMode: "auto", title: "Fixture chat", createdAt: 1, updatedAt: 1, ...patch });
const originalChats = useWorkspaceStore.getState().chats;
// The workspace store schedules draft persistence on a renderer timer.
beforeEach(() => { vi.stubGlobal("window", globalThis); });
afterEach(() => { useWorkspaceStore.setState({ chats: originalChats }); vi.unstubAllGlobals(); toast.error.mockReset(); });

it.each(["/personal/repo", "/organization/repo", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"])(
  "keeps an ordinary %s session Local- or Cloud-owned", (cwd) => {
    useWorkspaceStore.setState({ chats: [row({ folder: cwd })] });
    expect(isRemoteSession("chat", cwd)).toBe(false);
    expect(refuseRemoteSession("chat", cwd, undefined, null)).toBe(false);
    expect(toast.error).not.toHaveBeenCalled();
  });

it("reads session ownership from the chat id and every candidate cwd", () => {
  expect(isRemoteSession(`remote:host:ws:chat`, "/repo")).toBe(true);
  expect(isRemoteSession("chat", "/repo", REMOTE)).toBe(true);
  expect(isRemoteSession(undefined, REMOTE)).toBe(true);
});

it.each([
  ["id", { id: "remote:host:ws:chat" }], ["folder", { folder: REMOTE }], ["source", { sourceChatId: `${REMOTE}/source` }],
  ["parent", { parentChatId: `${REMOTE}/parent` }], ["root", { rootChatId: `${REMOTE}/root` }],
] as Array<[string, Partial<ChatThread>]>)("reads stored chat ownership from the row's %s behind an ordinary id and Local cwd", (_field, patch) => {
  useWorkspaceStore.setState({ chats: [row(patch)] });
  const id = patch.id ?? "chat";
  expect(isRemoteSession(id, "/repo")).toBe(true);
});

it("surfaces one keyed REMOTE_UNAVAILABLE toast per refusal", () => {
  expect(refuseRemoteSession("chat", REMOTE)).toBe(true);
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(REMOTE_UNAVAILABLE_MESSAGE, { id: "remote-unavailable-chat" });
  expect(refuseRemoteSession(undefined, REMOTE)).toBe(true);
  expect(toast.error).toHaveBeenCalledOnce();
});
