import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { closeZerosDb, setZerosDbPathForTesting } from "../index";
import { queueStreamingChatMessages, searchChats, searchMessages, upsertChatMessagesBulk } from "../messages";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "zeros-chat-search-"));
  setZerosDbPathForTesting(join(root, "db.sqlite"));
});
afterEach(() => {
  closeZerosDb();
  setZerosDbPathForTesting(null);
  rmSync(root, { recursive: true, force: true });
});

const row = (msgId: string, text: string, createdAt = 1) => ({ msgId, kind: "text", payload: JSON.stringify({ text }), createdAt });
const say = (chat: string, ...texts: string[]) =>
  upsertChatMessagesBulk(chat, texts.map((text, index) => row(`${chat}-${index}`, text, index)));
const chats = (query: string, ids: string[], limit = 40) => searchChats(query, limit, ids).map((hit) => hit.chatId);

it("gives each chat one place, so a long chat hides no other", () => {
  say("long", ...Array.from({ length: 60 }, () => "cookie"));
  say("older", "The chosen filter is kept in a cookie, so it stays after a restart of the app");
  say("oldest", "Finished to-dos were kept in a cookie before, and I moved them to the database");
  expect(new Set(searchMessages("cookie", 40).map((hit) => hit.chatId))).toEqual(new Set(["long"]));
  expect(chats("cookie", ["long", "older", "oldest"]).sort()).toEqual(["long", "older", "oldest"]);
});

it("shows a chat's best message, not its newest", () => {
  say("chat", "a long line that mentions the cookie only once among very many other words", "cookie cookie", "one more long line where a cookie comes up beside other things");
  expect(searchChats("cookie", 40, ["chat"])).toEqual([
    { chatId: "chat", msgId: "chat-1", payload: JSON.stringify({ text: "cookie cookie" }), createdAt: 1 },
  ]);
  expect(searchMessages("cookie", 1)[0]!.msgId).toBe("chat-1");
});

it("ranks the chats by their best message and cuts there", () => {
  const ids = Array.from({ length: 45 }, (_, index) => `chat-${String(index).padStart(2, "0")}`);
  // Each chat's best message is a little longer than the one before, so a little less relevant.
  ids.forEach((id, index) => say(id, `cookie ${"word ".repeat(index + 1)}`, `cookie ${"word ".repeat(200)}`));
  expect(chats("cookie", [...ids].reverse())).toEqual(ids.slice(0, 40));
});

it("gives no place to a chat that isn't asked for, nor to messages whose chat is gone", () => {
  for (let index = 0; index < 50; index++) say(`gone-${index}`, "cookie");
  say("here", "one long line that mentions a cookie somewhere among many other words of the answer");
  expect(chats("cookie", ["here", "never-saved"])).toEqual(["here"]);
  expect(chats("cookie", [])).toEqual([]);
  expect(chats("  ", ["here"])).toEqual([]);
});

it("picks the same message every time when two are equally good", () => {
  say("chat", "cookie jar", "cookie jar", "cookie jar");
  const first = searchChats("cookie", 40, ["chat"]);
  expect(first).toHaveLength(1);
  for (let again = 0; again < 5; again++) expect(searchChats("cookie", 40, ["chat"])).toEqual(first);
});

it("takes a very long list of chats", () => {
  say("chat", "cookie");
  // More than the database takes as single parameters.
  const ids = Array.from({ length: 40_000 }, (_, index) => `other-${index}`);
  expect(chats("cookie", [...ids, "chat"])).toEqual(["chat"]);
});

it("finds what is still being written", () => {
  queueStreamingChatMessages("chat", [row("m", "cookie")]);
  expect(chats("cookie", ["chat"])).toEqual(["chat"]);
});
