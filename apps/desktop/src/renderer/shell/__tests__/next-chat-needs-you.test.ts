import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";
import type { ChatThread } from "../../state/store";

const harness = vi.hoisted(() => ({
  organizationId: null as string | null,
  workspace: { activePage: "workspace", activeChatId: null as string | null, chats: [] as unknown[] },
  sessions: {} as Record<string, { awaiting: "input" | "approval" | "plan" | null }>,
  askingChats: new Set<string>(),
  unread: new Set<string>(),
  live: {} as Record<string, Record<string, { state: string }>>,
  readers: new Set<string>(),
}));
vi.mock("../../features/team/team-store", () => ({
  getActiveOrganizationIdSnapshot: () => harness.organizationId,
}));
vi.mock("../../state/store", () => ({
  useWorkspaceStore: { getState: () => harness.workspace },
}));
vi.mock("../../features/agent/sessions-store", () => ({
  useSessionsStore: { getState: () => harness },
  awaitingKindOfChat: (state: typeof harness, id: string) => state.sessions[id]?.awaiting ?? (state.askingChats.has(id) ? "approval" : null),
}));
vi.mock("../../features/agent/chat-unread", () => ({
  chatUnread: (id: string) => harness.unread.has(id),
}));
vi.mock("../../state/cloud-account-stream", () => ({ accountStreamLive: () => harness.live }));
vi.mock("../../state/cloud-workspace-creators", () => ({
  cloudFolderIsReader: (path: string) => harness.readers.has(path),
}));

import {
  chatAwaitingYou,
  chatsNeedingYou,
  connectNextChatNeedingYou,
  nextChatNeedingYou,
  openNextChatNeedingYou,
} from "../next-chat-needs-you";

const ORG = "00000000-0000-4000-8000-000000000001";
const CLOUD_WS = "00000000-0000-4000-8000-000000000002";
const chat = (id: string, folder: string, updatedAt: number, extra: Partial<Pick<ChatThread, "archived" | "kind">> = {}) =>
  ({ id, folder, updatedAt, archived: false, kind: "chat" as ChatThread["kind"], ...extra });

beforeEach(() => {
  harness.organizationId = null;
  harness.workspace = { activePage: "workspace", activeChatId: null, chats: [] };
  harness.sessions = {};
  harness.askingChats = new Set();
  harness.unread = new Set();
  harness.live = {};
  harness.readers = new Set();
  connectNextChatNeedingYou(null);
});

describe("next chat that needs you", () => {
  for (const placement of ["Local", "organization-local", "cloud"] as const) {
    const root = placement === "cloud" ? `cloud://${ORG}` : `/fixtures/${placement}`;
    const a = { id: "a", path: `${root}/a` } as Workspace;
    const b = { id: "b", path: `${root}/b` } as Workspace;

    it(`${placement}: questions and approvals first, then unread, oldest first, across workspaces, wrapping`, () => {
      harness.organizationId = placement === "Local" ? null : ORG;
      harness.workspace.chats = [
        chat("unread-new", a.path, 40), chat("unread-old", b.path, 10),
        chat("question", b.path, 30), chat("approval", a.path, 20),
        chat("quiet", a.path, 1), chat("other-owner", "/elsewhere/c", 0),
      ];
      harness.sessions = { question: { awaiting: "input" }, approval: { awaiting: "approval" }, quiet: { awaiting: null } };
      harness.unread = new Set(["unread-new", "unread-old", "other-owner"]);
      const open = vi.fn((workspace: Workspace, chatId: string) => {
        harness.workspace.activeChatId = chatId;
        harness.unread.delete(chatId);
        void workspace;
      });
      connectNextChatNeedingYou({ organizationId: harness.organizationId, workspaces: [a, b], open });

      const visited: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        expect(openNextChatNeedingYou()).toBe(true);
        visited.push(open.mock.lastCall![1]);
      }
      // Opening an unread chat reads it; the next press still moves on to the
      // next unread one before wrapping to the chats that stay waiting.
      expect(visited).toEqual(["approval", "question", "unread-old", "unread-new", "approval"]);
      expect(open.mock.calls[0]![0]).toBe(a);
      expect(open.mock.calls[1]![0]).toBe(b);
    });
  }

  it("does nothing when no chat needs you or only the open one does", () => {
    const a = { id: "a", path: "/fixtures/a" } as Workspace;
    const open = vi.fn();
    connectNextChatNeedingYou({ organizationId: null, workspaces: [a], open });
    harness.workspace.chats = [chat("one", a.path, 1)];
    expect(openNextChatNeedingYou()).toBe(false);
    harness.sessions = { one: { awaiting: "input" } };
    harness.workspace.activeChatId = "one";
    expect(openNextChatNeedingYou()).toBe(false);
    harness.workspace.activePage = "dashboard";
    expect(openNextChatNeedingYou()).toBe(true);
    expect(open).toHaveBeenCalledOnce();
  });

  it("only searches the selected owner's workspaces", () => {
    const a = { id: "a", path: "/fixtures/a" } as Workspace;
    harness.workspace.chats = [chat("one", a.path, 1)];
    harness.unread = new Set(["one"]);
    const open = vi.fn();
    connectNextChatNeedingYou({ organizationId: "organization-a", workspaces: [a], open });
    harness.organizationId = "organization-b";
    expect(openNextChatNeedingYou()).toBe(false);
    connectNextChatNeedingYou(null);
    harness.organizationId = "organization-a";
    expect(openNextChatNeedingYou()).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("skips chats the open-workspace call cannot land on", () => {
    const live = { id: "live", path: "/fixtures/live" } as Workspace;
    const archived = { id: "archived", path: "/fixtures/archived", archivedAt: "2026-01-01" } as unknown as Workspace;
    const reader = { id: "reader", path: `cloud://${ORG}/reader` } as Workspace;
    const design = { id: "design", path: "/fixtures/design", kind: "design" } as Workspace;
    harness.readers.add(reader.path);
    const rows = chatsNeedingYou({
      workspaces: [live, archived, reader, design],
      chats: [
        chat("closed", live.path, 1, { archived: true }), chat("terminal", live.path, 2, { kind: "terminal" }),
        chat("subfolder", `${live.path}/pkg`, 3), chat("in-archived", archived.path, 4),
        chat("in-reader", reader.path, 5), chat("side", live.path, 6, { kind: "side" }),
        chat("in-design", design.path, 7),
      ],
      awaiting: () => false,
      unread: () => true,
    });
    expect(rows.map(row => row.chatId)).toEqual(["side"]);
  });

  it("counts a cloud chat waiting on another Mac", () => {
    const scoped = `cloud:${ORG}:${CLOUD_WS}:chat-1`;
    expect(chatAwaitingYou(scoped)).toBe(false);
    harness.live = { [CLOUD_WS]: { "chat-1": { state: "working" } } };
    expect(chatAwaitingYou(scoped)).toBe(false);
    harness.live = { [CLOUD_WS]: { "chat-1": { state: "waiting" } } };
    expect(chatAwaitingYou(scoped)).toBe(true);
    expect(chatAwaitingYou("local-chat")).toBe(false);
    harness.sessions = { "local-chat": { awaiting: "plan" } };
    expect(chatAwaitingYou("local-chat")).toBe(true);
  });

  it("counts a cloud chat whose person is asked for one of their computers, before its session is read", () => {
    const scoped = `cloud:${ORG}:${CLOUD_WS}:chat-1`;
    expect(chatAwaitingYou(scoped)).toBe(false);
    harness.askingChats = new Set([scoped]);
    expect(chatAwaitingYou(scoped)).toBe(true);
    expect(chatAwaitingYou(`cloud:${ORG}:${CLOUD_WS}:chat-2`)).toBe(false);
  });

  it("starts from the top when the open chat is not in the list", () => {
    const w = { id: "w", path: "/w" } as Workspace;
    const rows = [
      { chatId: "x", workspace: w, tier: 0 as const, updatedAt: 1 },
      { chatId: "y", workspace: w, tier: 1 as const, updatedAt: 2 },
    ];
    expect(nextChatNeedingYou(rows, null)?.chatId).toBe("x");
    expect(nextChatNeedingYou(rows, "gone")?.chatId).toBe("x");
    expect(nextChatNeedingYou(rows, "x")?.chatId).toBe("y");
    expect(nextChatNeedingYou(rows, "y")?.chatId).toBe("x");
    expect(nextChatNeedingYou([], null)).toBeNull();
    const read = { chatId: "read", workspace: w, tier: 1 as const, updatedAt: 1 };
    expect(nextChatNeedingYou(rows, "read", read)?.chatId).toBe("y");
    expect(nextChatNeedingYou(rows, "read", { ...read, updatedAt: 3 })?.chatId).toBe("x");
  });
});
