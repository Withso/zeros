import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { chatFiles } from "../chat-files";
import { deleteChat, upsertChat } from "../chats";
import { closeZerosDb, openZerosDb, setZerosDbPathForTesting } from "../index";

beforeEach(() => { setZerosDbPathForTesting(":memory:"); });
afterEach(() => { closeZerosDb(); setZerosDbPathForTesting(null); });

const chat = (id: string, archived = false) => upsertChat({
  id, folder: "/w", agentId: "opencode", model: null, agentName: "OpenCode", title: "A chat", effort: "medium", fast: false, permissionMode: "default",
  lastModeId: null, prePlanModeId: null, additionalDirectories: [], createdAt: 1, updatedAt: 1, sessionId: null, pinned: false, archived, sourceChatId: null, kind: null,
});

it("tells the files of a deleted chat, each once, and of no other one", () => {
  const files = chatFiles("account"), [one, two, three] = [randomUUID(), randomUUID(), randomUUID()];
  chat("gone"); chat("there"); chat("archived", true);
  files.note("gone", [one]);
  files.note("gone", [two]);
  files.note("gone", [two, one]);
  files.note("there", [three]);
  files.note("archived", [three]);
  expect(files.deleted()).toEqual([]);
  deleteChat("gone");
  expect(files.deleted()).toEqual([{ chatId: "gone", ids: [one, two] }]);
  files.forget("gone");
  expect(files.deleted()).toEqual([]);
});

it("knows a chat that is still there and was sent the file too", () => {
  const files = chatFiles("account"), id = randomUUID();
  chat("gone"); chat("there");
  files.note("gone", [id]);
  deleteChat("gone");
  expect(files.other(randomUUID(), id)).toBeNull();
  files.note("there", [id]);
  expect(files.other(randomUUID(), id)).toBe("there");
});

it("leaves another account's notes for that account, and copes with one it can't read", () => {
  const mine = chatFiles("account"), theirs = chatFiles("account2"), id = randomUUID();
  theirs.note("gone", [id]);
  expect([mine.deleted(), mine.other(randomUUID(), id)]).toEqual([[], null]);
  mine.forget("gone");
  expect(theirs.deleted()).toEqual([{ chatId: "gone", ids: [id] }]);
  openZerosDb().prepare("UPDATE janitor_state SET value = '{'").run();
  expect(theirs.deleted()).toEqual([{ chatId: "gone", ids: [] }]);
  theirs.note("gone", [id]);
  expect(theirs.deleted()).toEqual([{ chatId: "gone", ids: [id] }]);
});
