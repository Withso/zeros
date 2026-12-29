import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";
import type { ChatThread } from "../../state/store";

const harness = vi.hoisted(() => ({
  organizationId: null as string | null,
  workspace: { activePage: "workspace", activeChatId: null as string | null, chats: [] as unknown[], navigationVersion: 0 },
  waitingElsewhere: {} as Record<string, string[]>,
  unreadElsewhere: {} as Record<string, string[]>,
  sessions: {} as Record<string, { awaiting: "input" | "approval" | "plan" | null }>,
  askingChats: new Set<string>(),
  unread: new Set<string>(),
  live: {} as Record<string, Record<string, { state: string }>>,
  readers: new Set<string>(),
  connected: true, expired: false, computers: true, openThere: false,
  saved: [] as { key: string; saved: { key: string }[] }[],
  cloudAccess: vi.fn((_organizationId: string) => true),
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
  remoteUnreadChats: (key: string) => harness.unreadElsewhere[key] ?? [],
}));
vi.mock("../../platform/bridge/remote-host-bridge", () => ({
  activeRemoteHostBridge: () => ({
    waitingChats: (key: string) => harness.waitingElsewhere[key] ?? [],
    connected: () => harness.connected, host: () => ({ expired: harness.expired }),
    rows: { view: () => harness.saved },
  }),
}));
vi.mock("../../features/team/cloud-workspace-account-access", () => ({ hasCloudWorkspaceAccountAccess: harness.cloudAccess }));
vi.mock("../../features/remote-hosts/computers-gate", () => ({ computersActive: () => harness.computers }));
vi.mock("../../state/remote-workspace-catalog", () => ({ remoteProjectForFolder: () => harness.openThere ? {} : null }));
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
  // The last chat asked for outlives a test, as it outlives the sidebar's list; the window has moved since.
  harness.workspace = { activePage: "workspace", activeChatId: null, chats: [], navigationVersion: harness.workspace.navigationVersion + 1 };
  Object.assign(harness, { connected: true, expired: false, computers: true, openThere: false, saved: [] });
  harness.cloudAccess.mockReset().mockReturnValue(true);
  harness.waitingElsewhere = {};
  harness.unreadElsewhere = {};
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

  describe("on another computer", () => {
    const HOST = "00000000-0000-4000-8000-000000000003", id = (n: number) => `00000000-0000-4000-8000-0000000000${n}`;
    const target = (n: number) => ({ hostId: HOST, workspaceId: id(n) });
    const there = (n: number, lastActiveAt: number | null) =>
      ({ id: remoteWorkspaceKey(target(n)), path: remoteWorkspaceKey(target(n)), lastActiveAt, archivedAt: null }) as unknown as Workspace;
    const on = (n: number, of: number) => remoteScopedId(target(n), id(of));
    const here = { id: "here", path: "/fixtures/here" } as Workspace;
    const opens = (reached = true) => vi.fn((_workspace: Workspace, chatId: string) => {
      if (!reached) return;
      harness.workspace.activeChatId = chatId;
      harness.workspace.navigationVersion += 1;
    });
    const press = (open: ReturnType<typeof opens>, times: number) =>
      Array.from({ length: times }, () => openNextChatNeedingYou() ? open.mock.lastCall![1] : null);

    it.each([null, ORG])("offers just the exact saved chat while offline for owner %s", organizationId => {
      const row = there(10, 1), open = opens();
      harness.organizationId = organizationId;
      harness.connected = false;
      harness.waitingElsewhere[row.path] = [on(10, 21)];
      harness.unreadElsewhere[row.path] = [on(10, 22)];
      connectNextChatNeedingYou({ organizationId, workspaces: [row], open });
      expect(openNextChatNeedingYou()).toBe(false);
      expect(open).not.toHaveBeenCalled();
      harness.saved = [{ key: row.path, saved: [{ key: on(10, 22) }] }];
      expect(press(open, 2)).toEqual([on(10, 22), null]);
      harness.connected = true;
      expect(press(open, 1)).toEqual([on(10, 21)]);
    });

    it("uses this window's open chat list offline and ignores expired or disabled computers", () => {
      const row = there(10, 1), open = opens();
      harness.connected = false;
      harness.openThere = true;
      harness.workspace.chats = [chat(on(10, 22), row.path, 3)];
      harness.waitingElsewhere[row.path] = [on(10, 21), on(10, 22)];
      connectNextChatNeedingYou({ organizationId: null, workspaces: [row], open });
      harness.expired = true;
      expect(openNextChatNeedingYou()).toBe(false);
      harness.expired = false;
      harness.computers = false;
      expect(openNextChatNeedingYou()).toBe(false);
      harness.computers = true;
      expect(press(open, 1)).toEqual([on(10, 22)]);
    });

    it("finds its chats by themselves, never opened here, in one order with this Mac's", () => {
      const [one, two] = [there(10, 25), there(11, 5)];
      harness.workspace.chats = [chat("waits-here", here.path, 20), chat("unread-here", here.path, 1)];
      harness.sessions = { "waits-here": { awaiting: "approval" } };
      harness.unread = new Set(["unread-here"]);
      harness.waitingElsewhere = { [one.path]: [on(10, 21)] };
      // One that waits and is unread as well comes once.
      harness.unreadElsewhere = { [one.path]: [on(10, 21), on(10, 22)], [two.path]: [on(11, 23)] };
      const open = opens();
      connectNextChatNeedingYou({ organizationId: null, workspaces: [here, one, two], open });
      expect(press(open, 6)).toEqual(["waits-here", on(10, 21), "unread-here", on(11, 23), on(10, 22), "waits-here"]);
      expect(open.mock.calls[1]![0]).toBe(one);
    });

    it("takes a workspace there that is open here from its computer alone, and no chat of one that isn't listed", () => {
      const row = there(10, 1);
      // Its chats are among this window's while it is open; their sessions here say nothing about it.
      harness.workspace.chats = [chat(on(10, 21), row.path, 1)];
      harness.sessions = { [on(10, 21)]: { awaiting: "input" } };
      harness.waitingElsewhere = { [there(12, 1).path]: [on(12, 24)] };
      const open = opens();
      connectNextChatNeedingYou({ organizationId: null, workspaces: [row], open });
      expect(openNextChatNeedingYou()).toBe(false);
      harness.waitingElsewhere[row.path] = [on(10, 21)];
      expect(press(open, 2)).toEqual([on(10, 21), null]);
    });

    it("goes on past one that doesn't open, and asks for it again when it's the last", () => {
      const row = there(10, 1);
      harness.workspace.activeChatId = "open";
      harness.workspace.chats = [chat("open", here.path, 0), chat("waits-here", here.path, 9)];
      harness.sessions = { open: { awaiting: "approval" }, "waits-here": { awaiting: "approval" } };
      harness.waitingElsewhere = { [row.path]: [on(10, 21)] };
      const open = opens(false);
      connectNextChatNeedingYou({ organizationId: null, workspaces: [here, row], open });
      expect(press(open, 2)).toEqual([on(10, 21), "waits-here"]);
      harness.sessions = {};
      connectNextChatNeedingYou({ organizationId: null, workspaces: [row], open });
      expect(press(open, 2)).toEqual([on(10, 21), on(10, 21)]);
    });

    it("starts again from the first once the person has been there and gone back", () => {
      const [one, two] = [there(10, 1), there(11, 2)];
      harness.waitingElsewhere = { [one.path]: [on(10, 21)], [two.path]: [on(11, 22)] };
      const open = opens();
      connectNextChatNeedingYou({ organizationId: null, workspaces: [one, two], open });
      expect(openNextChatNeedingYou()).toBe(true);
      harness.workspace.activeChatId = null;
      harness.workspace.navigationVersion += 1;
      expect(press(open, 1)).toEqual([on(10, 21)]);
    });
  });

  it.each([null, ORG])("checks the workspace's own cloud access on each press for owner %s", organizationId => {
    const cloud = { path: `cloud://${ORG}/${CLOUD_WS}` } as Workspace;
    const open = vi.fn();
    harness.organizationId = organizationId;
    harness.workspace.chats = [chat("ask", cloud.path, 1)];
    harness.sessions = { ask: { awaiting: "input" } };
    connectNextChatNeedingYou({ organizationId, workspaces: [cloud], open });
    harness.cloudAccess.mockReturnValue(false);
    expect(openNextChatNeedingYou()).toBe(false);
    expect(harness.cloudAccess).toHaveBeenCalledWith(ORG);
    expect(open).not.toHaveBeenCalled();
    harness.cloudAccess.mockReturnValue(true);
    expect(openNextChatNeedingYou()).toBe(true);
    expect(open).toHaveBeenCalledWith(cloud, "ask");
  });

  it("keeps the current selection on a missed jump, moves past it once and tries it again next round", () => {
    const local = { path: "/here" } as Workspace, cloud = { path: `cloud://${ORG}/${CLOUD_WS}` } as Workspace;
    harness.workspace.activeChatId = "here";
    harness.workspace.chats = [chat("here", local.path, 1), chat("missed", cloud.path, 2), chat("next", local.path, 3)];
    harness.unread = new Set(["here", "missed", "next"]);
    const open = vi.fn((_workspace: Workspace, chatId: string) => {
      if (chatId !== "missed") {
        harness.workspace.activeChatId = chatId;
        harness.workspace.navigationVersion++;
      }
    });
    connectNextChatNeedingYou({ organizationId: null, workspaces: [local, cloud], open });
    expect(openNextChatNeedingYou()).toBe(true);
    expect(harness.workspace.activeChatId).toBe("here");
    for (let i = 0; i < 3; i++) openNextChatNeedingYou();
    expect(open.mock.calls.map(([, id]) => id)).toEqual(["missed", "next", "here", "missed"]);
  });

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
