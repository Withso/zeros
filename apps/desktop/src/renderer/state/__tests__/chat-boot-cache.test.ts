import { beforeEach, describe, expect, it } from "vitest";

import { setSetting } from "../../platform/settings";
import { loadCachedChatsForBoot, sanitizeCachedChat } from "../chat-boot-cache";
import {
  CHATS_BACKUP_KEY,
  CHATS_STORAGE_KEY,
  CHATS_TOMBSTONE_KEY,
} from "../chats-local-cache";

beforeEach(() => {
  const values = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, String(value)),
    removeItem: (key: string) => void values.delete(key),
    clear: () => values.clear(),
  };
});

describe("synchronous chat boot cache", () => {
  it("keeps a side chat a side chat across a relaunch", () => {
    const chat = sanitizeCachedChat({ id: "side", folder: "/workspace", title: "Side chat", kind: "side", sourceChatId: "source" });
    expect(chat?.kind).toBe("side");
    expect(sanitizeCachedChat({ id: "t", folder: "/workspace", kind: "terminal" })?.kind).toBe("terminal");
    expect(sanitizeCachedChat({ id: "x", folder: "/workspace", kind: "unknown" })?.kind).toBe("chat");
  });
  it("does not restore cloud conversations before account authorization", () => {
    const cloud = { id: "cloud-chat", folder: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", title: "Private" };
    setSetting(CHATS_STORAGE_KEY, [cloud]); setSetting(CHATS_BACKUP_KEY, [cloud]);
    expect(loadCachedChatsForBoot()).toEqual([]);
  });
  it("preserves every current effort and permission value", () => {
    const chat = sanitizeCachedChat({
      id: "chat-1",
      folder: "/workspace",
      agentId: "codex",
      agentName: "Codex",
      model: "gpt-5",
      effort: "ultracode",
      permissionMode: "danger",
      fast: true,
      additionalDirectories: [" /one ", "/one", "", 42, "/two"],
      title: "Work",
      createdAt: 10,
      updatedAt: 20,
    });

    expect(chat).toMatchObject({
      effort: "ultracode",
      permissionMode: "danger",
      fast: true,
      additionalDirectories: ["/one", "/two"],
    });
  });

  it("migrates legacy fields without guessing an agent before registry load", () => {
    expect(
      sanitizeCachedChat({
        id: "legacy",
        effort: "max",
        permissionMode: "ask",
        resumeSessionId: "session-1",
      }),
    ).toMatchObject({
      agentId: null,
      effort: "max",
      permissionMode: "tool-approval",
      sessionId: "session-1",
    });
  });

  it("defaults a missing legacy effort to High with Fast off", () => {
    expect(sanitizeCachedChat({ id: "legacy-defaults" })).toMatchObject({
      agentId: null,
      effort: "high",
      fast: false,
    });
  });

  it("treats blank cached agent and model identities as unbound", () => {
    expect(
      sanitizeCachedChat({
        id: "blank-identities",
        agentId: "   ",
        model: "",
      }),
    ).toMatchObject({ agentId: null, model: null });
  });

  it("drops a provider binding that does not belong to the cached agent", () => {
    expect(
      sanitizeCachedChat({
        id: "cross-provider",
        agentId: "claude",
        providerBinding: {
          version: 1,
          providerId: "codex",
          kind: "native",
          resumeId: "thread-1",
        },
        providerMetadata: { version: 1 },
      }),
    ).toMatchObject({ agentId: "claude" });
    const chat = sanitizeCachedChat({
      id: "cross-provider",
      agentId: "claude",
      providerBinding: {
        version: 1,
        providerId: "codex",
        kind: "native",
        resumeId: "thread-1",
      },
      providerMetadata: { version: 1 },
    });
    expect(chat?.providerBinding).toBeUndefined();
    expect(chat?.providerMetadata).toBeUndefined();
  });

  it("restores a valid backup only when no intentional-empty tombstone exists", () => {
    const backup = [{ id: "backup", title: "Recovered" }];
    setSetting(CHATS_STORAGE_KEY, []);
    setSetting(CHATS_BACKUP_KEY, backup);
    expect(loadCachedChatsForBoot().map((chat) => chat.id)).toEqual(["backup"]);

    setSetting(CHATS_STORAGE_KEY, []);
    setSetting(CHATS_TOMBSTONE_KEY, true);
    expect(loadCachedChatsForBoot()).toEqual([]);
  });

  it("drops malformed and duplicate rows without failing the whole boot", () => {
    setSetting(CHATS_STORAGE_KEY, [
      null,
      { id: "good" },
      { id: "good", title: "duplicate" },
      { title: "missing id" },
    ]);
    expect(loadCachedChatsForBoot().map((chat) => chat.id)).toEqual(["good"]);
  });
  it("never restores a remote workspace conversation as Local", () => {
    const local = { id: "local", folder: "/repo", title: "Here" };
    const remote = { id: "remote:00000000-0000-4000-8000-000000000001:00000000-0000-4000-8000-000000000002:chat", folder: "remote://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002", title: "Elsewhere" };
    const malformed = { id: "x", folder: "REMOTE:broken", title: "Broken" };
    setSetting(CHATS_STORAGE_KEY, [remote, malformed]);
    setSetting(CHATS_BACKUP_KEY, [remote, local]);
    expect(loadCachedChatsForBoot().map((chat) => chat.id)).toEqual(["local"]);
    setSetting(CHATS_STORAGE_KEY, [remote, local]);
    expect(loadCachedChatsForBoot().map((chat) => chat.id)).toEqual(["local"]);
  });
});
