// ⇧⌘C copies the active chat's link, or the workspace's, by the menus' rules.
import { describe, expect, it } from "vitest";

import type { Workspace } from "../../platform/git";
import type { ChatThread } from "../../state/store";
import { copyLinkTarget } from "../use-copy-link-hotkey";
import { workspaceCopyId } from "../conversation/workspace-link-actions";

const org = "5d2f8c1a-3b7e-4f90-a6d4-9c1e2b7f8a35";
const ws = "8b0c5a4e-2f61-4d7a-9e3c-1a2b3c4d5e6f";
const session = "7e2b720c-ab56-441d-b189-6e7d1eb7a628";
const local = { id: "ws_local", path: "/repo/.zeros/w-1", number: 1 } as Workspace;
const cloud = { id: "cloud-row", path: `cloud://${org}/${ws}`, number: 310 } as Workspace;
const chat = (id: string, folder: string, extra: Partial<ChatThread> = {}) =>
  ({ id, folder, title: id, ...extra }) as ChatThread;
const all = { local: true, cloudChat: true, cloudWorkspace: true };

describe("copyLinkTarget", () => {
  it("copies the active Local chat, else the workspace", () => {
    const row = chat("chat-1", "/repo/.zeros/w-1");
    expect(copyLinkTarget({ activeChatId: "chat-1", chats: [row] }, local, all)).toEqual({ kind: "chat", chatId: "chat-1" });
    expect(copyLinkTarget({ activeChatId: null, chats: [row] }, local, all)).toEqual({ kind: "workspace" });
    expect(copyLinkTarget({ activeChatId: "chat-1", chats: [{ ...row, kind: "terminal" }] }, local, all)).toEqual({ kind: "workspace" });
    expect(copyLinkTarget({ activeChatId: "chat-1", chats: [chat("chat-1", "/elsewhere")] }, local, all)).toEqual({ kind: "workspace" });
    expect(copyLinkTarget({ activeChatId: "chat-1", chats: [row] }, local, { ...all, local: false })).toBeNull();
  });

  it("copies the active cloud chat, and nothing when the chat has no link yet", () => {
    const id = `cloud:${org}:${ws}:${session}`;
    const row = chat(id, cloud.path);
    expect(copyLinkTarget({ activeChatId: id, chats: [row] }, cloud, all)).toEqual({ kind: "chat", chatId: id });
    expect(copyLinkTarget({ activeChatId: id, chats: [row] }, cloud, { ...all, cloudChat: false })).toBeNull();
    expect(copyLinkTarget({ activeChatId: null, chats: [row] }, cloud, all)).toEqual({ kind: "workspace" });
    expect(copyLinkTarget({ activeChatId: null, chats: [] }, cloud, { ...all, cloudWorkspace: false })).toBeNull();
  });
});

describe("workspaceCopyId", () => {
  it("is the cloud workspace's id or a managed Local workspace's id", () => {
    expect(workspaceCopyId(cloud)).toBe(ws);
    expect(workspaceCopyId(local)).toBe("ws_local");
    expect(workspaceCopyId({ id: "local-main", path: "/repo" })).toBeNull();
    expect(workspaceCopyId({ id: "x", path: `cloud://${org}/${ws}/sub` })).toBeNull();
    expect(workspaceCopyId(null)).toBeNull();
  });
});
