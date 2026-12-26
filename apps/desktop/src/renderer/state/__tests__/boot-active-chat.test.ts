// Boot active-chat restore policy — regression guard for the "app restarts
// into a dead, no-chat-selected Conversation pane" bug (2026-07-06). The old policy
// honored a persisted `"null"` active-chat-id as "user explicitly cleared →
// land on the EmptyComposer"; that surface was deleted 2026-06-18, so any
// restart that had persisted a null (mid workspace-swap, after a tab close,
// after an archive) booted into a black pane. Boot now ALWAYS restores a chat
// when one exists, preferring the chat the user was last VIEWING in the
// workspace they left.
import { describe, it, expect } from "vitest";

import { resolveBootActiveChatId } from "../boot-active-chat";
import type { ChatThread } from "../store";
import { cloudScopedId, cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";

function chat(
  id: string,
  folder: string,
  updatedAt: number,
  archived = false,
): ChatThread {
  return { id, folder, updatedAt, archived } as ChatThread;
}

const A = "/repo/wt-a";
const B = "/repo/wt-b";

const chats = [
  chat("a-old", A, 100),
  chat("a-new", A, 300),
  chat("b1", B, 200),
  chat("a-archived", A, 900, true),
];

describe("resolveBootActiveChatId", () => {
  it("restores the persisted id when that chat is still live", () => {
    expect(
      resolveBootActiveChatId(chats, "a-old", {
        lastWorkspaceFolder: B,
        activeChatByFolder: {},
      }),
    ).toBe("a-old");
  });

  it("never restores an archived chat, even when persisted", () => {
    expect(
      resolveBootActiveChatId(chats, "a-archived", {
        lastWorkspaceFolder: A,
        activeChatByFolder: {},
      }),
    ).toBe("a-new");
  });

  it("a legacy persisted null restores the last-VIEWED chat — the screenshot bug", () => {
    // The user was viewing a-old in workspace A when the app persisted a
    // null active id (e.g. mid workspace-swap) and then restarted. The old
    // policy honored the null → dead pane. Now: land back on a-old.
    expect(
      resolveBootActiveChatId(chats, null, {
        lastWorkspaceFolder: A,
        activeChatByFolder: { [A]: "a-old" },
      }),
    ).toBe("a-old");
  });

  it("falls back to the most-recent live chat in the last workspace", () => {
    expect(
      resolveBootActiveChatId(chats, null, {
        lastWorkspaceFolder: A,
        activeChatByFolder: {},
      }),
    ).toBe("a-new");
  });

  it("ignores a remembered chat that moved out of the folder", () => {
    expect(
      resolveBootActiveChatId(chats, null, {
        lastWorkspaceFolder: A,
        activeChatByFolder: { [A]: "b1" },
      }),
    ).toBe("a-new");
  });

  it("ignores a remembered chat that was archived", () => {
    expect(
      resolveBootActiveChatId(chats, null, {
        lastWorkspaceFolder: A,
        activeChatByFolder: { [A]: "a-archived" },
      }),
    ).toBe("a-new");
  });

  it("keeps a remembered Local workspace while its chat list is cold", () => {
    expect(
      resolveBootActiveChatId([chat("b1", B, 200)], null, {
        lastWorkspaceFolder: A,
        activeChatByFolder: {},
      }),
    ).toBeNull();
  });

  it("falls back globally when no workspace was remembered", () => {
    expect(
      resolveBootActiveChatId(chats, null, {
        lastWorkspaceFolder: null,
        activeChatByFolder: {},
      }),
    ).toBe("a-new");
  });

  it("returns null only when there are no live chats at all", () => {
    expect(
      resolveBootActiveChatId([chat("x", A, 1, true)], null, {
        lastWorkspaceFolder: A,
        activeChatByFolder: {},
      }),
    ).toBeNull();
    expect(
      resolveBootActiveChatId([], "gone", {
        lastWorkspaceFolder: null,
        activeChatByFolder: {},
      }),
    ).toBeNull();
  });
});

describe("cloud reload ownership", () => {
  const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
  const folder = cloudWorkspaceKey(target);
  const id = cloudScopedId(target, "remembered");

  it("retains the exact cloud chat identity before its authorized snapshot arrives", () => {
    expect(resolveBootActiveChatId(chats, id, { lastWorkspaceFolder: folder, activeChatByFolder: {} })).toBe(id);
  });

  it("restores a cloud identity from workspace memory without using a Local fallback", () => {
    expect(resolveBootActiveChatId(chats, null, { lastWorkspaceFolder: folder, activeChatByFolder: { [folder]: id } })).toBe(id);
    expect(resolveBootActiveChatId(chats, null, { lastWorkspaceFolder: folder, activeChatByFolder: {} })).toBeNull();
  });

  it("does not let a partial cloud list select a different chat before validation", () => {
    expect(resolveBootActiveChatId([...chats, chat(cloudScopedId(target, "other"), folder, 500)], id, {
      lastWorkspaceFolder: folder, activeChatByFolder: {},
    })).toBe(id);
  });

  it("falls back only within the same cloud workspace after authoritative deletion", () => {
    const other = cloudScopedId(target, "other");
    expect(resolveBootActiveChatId([...chats, chat(other, folder, 500)], id, {
      lastWorkspaceFolder: folder, activeChatByFolder: {}, confirmedCloudWorkspaces: [folder],
    })).toBe(other);
    expect(resolveBootActiveChatId(chats, id, {
      lastWorkspaceFolder: folder, activeChatByFolder: {}, confirmedCloudWorkspaces: [folder],
    })).toBeNull();
  });
});

describe("remote workspace selections", () => {
  const remoteFolder = "remote://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002";
  const remoteChat = chat("remote:00000000-0000-4000-8000-000000000001:00000000-0000-4000-8000-000000000002:chat", remoteFolder, 900);
  it("come back in their own workspace, on the chat that was shown there, or without one until its computer answers", () => {
    const older = chat(`${remoteChat.id}-2`, remoteFolder, 100), ctx = { lastWorkspaceFolder: remoteFolder, activeChatByFolder: { [remoteFolder]: older.id }, confirmedLocalChats: false };
    expect(resolveBootActiveChatId([...chats, remoteChat, older], remoteChat.id, ctx)).toBe(remoteChat.id);
    expect(resolveBootActiveChatId([...chats, remoteChat, older], "gone", ctx)).toBe(older.id);
    expect(resolveBootActiveChatId([...chats, remoteChat], null, { ...ctx, activeChatByFolder: {} })).toBe(remoteChat.id);
    expect(resolveBootActiveChatId(chats, "a-new", ctx)).toBeNull();
  });
  it("are never reopened as Local, even while Local history is cold", () => {
    expect(resolveBootActiveChatId(chats, remoteChat.id, { lastWorkspaceFolder: A, activeChatByFolder: {}, confirmedLocalChats: false })).toBe("a-new");
    expect(resolveBootActiveChatId(chats, null, { lastWorkspaceFolder: A, activeChatByFolder: { [A]: remoteChat.id }, confirmedLocalChats: false })).toBe("a-new");
    expect(resolveBootActiveChatId([remoteChat], null, { lastWorkspaceFolder: null, activeChatByFolder: {} })).toBeNull();
  });
});
