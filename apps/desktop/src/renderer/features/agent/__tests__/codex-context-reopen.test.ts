import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProviderBinding } from "@zeros/protocol/identities";
import { bindAccountPresentationOwner } from "../../../platform/account-presentation-cache";
import { cloudScopedId, cloudWorkspaceKey, isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { useWorkspaceStore } from "../../../state/workspace-store";
import type { ChatThread } from "../../../state/store";
import { BLANK, useSessionsStore } from "../sessions-store";

const binding: ProviderBinding = { version: 1, providerId: "codex", kind: "native", resumeId: "thread-a" };
const target = {
  organizationId: "10000000-0000-4000-8000-000000000001",
  workspaceId: "10000000-0000-4000-8000-000000000002",
};
const accountA = '["https://example.test","account-a"]';
const accountB = '["https://example.test","account-b"]';
const originalChats = useWorkspaceStore.getState().chats;

beforeEach(() => {
  vi.stubGlobal("window", { setTimeout, clearTimeout, dispatchEvent: () => true });
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, String(value)),
    removeItem: (key: string) => storage.delete(key),
  });
  bindAccountPresentationOwner(accountA);
});

afterEach(() => {
  useSessionsStore.getState().clearAll();
  useWorkspaceStore.setState({ chats: originalChats });
  bindAccountPresentationOwner(null);
  vi.unstubAllGlobals();
});

it.each([
  { placement: "Personal Local", folder: "/personal/workspace", id: "personal-chat" },
  { placement: "organization Local", folder: "/organization/workspace", id: "legacy-org-chat" },
  { placement: "organization Cloud", folder: cloudWorkspaceKey(target), id: cloudScopedId(target, "10000000-0000-4000-8000-000000000003") },
])("restores context for the exact $placement Codex conversation after restart", ({ folder, id }) => {
  const chat: ChatThread = {
    id, folder, providerBinding: binding, agentId: "codex", agentName: "Codex",
    model: null, effort: "medium", permissionMode: "auto", title: "Fixture chat", createdAt: 1, updatedAt: 2,
  };
  const store = useSessionsStore.getState;
  const read = () => store().sessions[id].usage;
  const reportUsage = (sessionId: string, used: number, size: number) => {
    const update = { sessionUpdate: "usage_update" as const, used, size };
    const notification = { sessionId, chatId: id, update };
    store().applyBridgeUpdate(notification);
  };
  const reopen = () => {
    store().clearAll();
    store().setSession(id, { ...BLANK, transcriptState: "loading" });
  };
  useWorkspaceStore.setState({ chats: [chat] });
  store().setSession(id, { ...BLANK, cwd: folder, agentId: "codex", sessionId: "execution-a", providerBinding: binding });
  reportUsage("execution-a", 61_000, 258_000);
  expect(read()).toMatchObject({ used: 61_000, size: 258_000 });
  reopen();
  expect(read()).toMatchObject({ used: 61_000, size: 258_000 });
  reportUsage("execution-a", 90_000, 258_000);
  expect(read().used).toBe(61_000);
  store().patchSession(id, { cwd: folder, agentId: "codex", executionId: "execution-b", providerBinding: binding });
  reportUsage("execution-b", 0, 0);
  expect(read().used).toBe(61_000);

  useWorkspaceStore.setState({ chats: [{ ...chat, folder: folder + "-other" }] });
  reopen();
  expect(read()).toEqual(BLANK.usage);
  useWorkspaceStore.setState({ chats: [{ ...chat, providerBinding: { ...binding, resumeId: "thread-b" } }] });
  reopen();
  expect(read()).toEqual(BLANK.usage);
  useWorkspaceStore.setState({ chats: [chat] });
  reopen();
  expect(read().used).toBe(61_000);
  store().patchSession(id, { cwd: folder, agentId: "codex", executionId: "execution-b", providerBinding: binding });

  bindAccountPresentationOwner(accountB);
  store().retireCodexContext();
  expect(read()).toMatchObject({ used: 0, size: 0 });
  const cloud = isCloudWorkspace(folder);
  if (cloud) {
    // Account replacement removes these slots and revokes the old Cloud route.
    reportUsage("execution-b", 90_000, 258_000);
    expect(read()).toMatchObject({ used: 0, size: 0 });
    store().removeSession(id);
    reopen();
    expect(read()).toEqual(BLANK.usage);
    store().patchSession(id, { cwd: folder, agentId: "codex", executionId: "execution-c", providerBinding: binding });
    reportUsage("execution-b", 90_000, 258_000);
    expect(read()).toEqual(BLANK.usage);
  } else {
    reportUsage("execution-a", 90_000, 258_000);
    reportUsage("execution-b", 0, 0);
    expect(read()).toEqual(BLANK.usage);
  }
  reportUsage(cloud ? "execution-c" : "execution-b", 72_000, 258_000);
  expect(read()).toMatchObject({ used: 72_000, size: 258_000 });
  reopen();
  expect(read()).toMatchObject({ used: 72_000, size: 258_000 });
  bindAccountPresentationOwner(accountA);
  reopen();
  expect(read()).toEqual(BLANK.usage);
});
