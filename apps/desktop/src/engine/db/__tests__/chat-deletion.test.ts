import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bulkUpsertChats, deleteChat, getChat, listChats, upsertChat, upsertChatIfOwnedOrAbsent, wasChatDeleted, type ChatRow,
} from "../chats";
import {
  deleteChatIfUnused, emptyWriteAheadLog, eraseLeftover, eraseNotedChat, finishChatErasure, hideChatsForErasure, pendingChatErasures,
} from "../chat-deletion";
import { openZerosDb, setZerosDbPathForTesting } from "../index";
import { getLocalLink, insertLocalLink, insertLocalNotification, recordHumanStop, recordLocalCardAnswer, upsertLocalFollow } from "../local-orchestration";
import {
  clearChatMessages, queueStreamingChatMessages, reinsertChatMessages, searchMessages, upsertChatMessage,
  upsertChatMessagesBulk, windowChatMessages,
} from "../messages";
import { formerRepoRoots, movedFolder, moveRepoRoot } from "../projects";
import { saveResetUndo } from "../reset-undo";
import { tombstonesSince } from "../sync";
import { finishTurn, getRawTurnsFrom, listTurnsForChat, reinsertTurns, startTurn } from "../turns";

const chat = (id: string, over: Partial<ChatRow> = {}): ChatRow => ({
  id, folder: "/repo/work", agentId: "claude", agentName: "Claude", model: null, effort: "", permissionMode: "default",
  lastModeId: null, prePlanModeId: null, fast: false, additionalDirectories: [], title: id, createdAt: 1, updatedAt: 1,
  sessionId: null, pinned: false, archived: false, sourceChatId: null, kind: "chat", ...over,
});
const message = (id: string, text: string) => ({
  msgId: id, kind: "text", createdAt: 1, payload: JSON.stringify({ id, kind: "text", role: "user", text, createdAt: 1 }),
});
const turn = (chatId: string, turnId: string) => startTurn({
  chatId, turnId, workspaceId: "ws", folder: "/repo/work", agentId: "claude", summary: "zebrafish turn", startedAt: 1, preSnapshot: "abc",
});

/** Every table that can hold something of a chat, counted by its id. */
function leftovers(id: string): Record<string, number> {
  const db = openZerosDb();
  const count = (sql: string, ...args: string[]) => (db.prepare(sql).get(...args) as { n: number }).n;
  const rows: Record<string, number> = {
    chats: count("SELECT count(*) n FROM chats WHERE id = ?", id),
    messages: count("SELECT count(*) n FROM chat_messages WHERE chat_id = ?", id),
    turns: count("SELECT count(*) n FROM turns WHERE chat_id = ?", id),
    undo: count("SELECT count(*) n FROM reset_undo WHERE chat_id = ?", id),
    records: count("SELECT count(*) n FROM session_records WHERE chat_id = ?", id),
    notices: count("SELECT count(*) n FROM mcp_chat_notices WHERE chat_id = ?", id),
    binding: count("SELECT count(*) n FROM settings WHERE key = ?", `local.chat-binding.v1.${id}`),
    links: count("SELECT count(*) n FROM local_orchestration_links WHERE chat_id = ?", id),
    follows: count("SELECT count(*) n FROM local_orchestration_follows WHERE follower_chat_id = ? OR target_chat_id = ?", id, id),
    notifications: count("SELECT count(*) n FROM local_orchestration_notifications WHERE follower_chat_id = ? OR source_chat_id = ?", id, id),
    answers: count("SELECT count(*) n FROM local_orchestration_card_answers WHERE chat_id = ?", id),
    requests: count("SELECT count(*) n FROM local_orchestration_requests WHERE requester_chat_id = ?", id),
    origins: count("SELECT count(*) n FROM local_orchestration_message_origins WHERE chat_id = ?", id),
    stops: count("SELECT count(*) n FROM local_orchestration_human_stops WHERE chat_id = ?", id),
    autoFix: count("SELECT count(*) n FROM pr_auto_fix WHERE chat_id = ?", id),
  };
  return Object.fromEntries(Object.entries(rows).filter(([, n]) => n > 0));
}

function fill(id: string, word: string) {
  const db = openZerosDb();
  upsertChat(chat(id, { title: `${word} title` }));
  upsertChatMessagesBulk(id, [message(`${id}-1`, `${word} first`), message(`${id}-2`, `${word} second`)]);
  turn(id, `${id}-1`);
  db.prepare("INSERT OR IGNORE INTO drives(id,name,finder_name,finder_key,created_at) VALUES ('d','d','d','d',1)").run();
  db.prepare("INSERT OR IGNORE INTO drive_files VALUES ('d','d','a','a','v',1,NULL)").run();
  db.prepare("INSERT INTO drive_turns VALUES (?, 't', 'd', 1, 1, 1)").run(id);
  saveResetUndo({ resetId: `${id}-undo`, chatId: id, folder: "/repo/work", snapshot: null, postSnapshot: null, resetPaths: [],
    cutOrd: null, messages: [{ ...message(`${id}-0`, `${word} undone`), ord: 0 }], turns: [], createdAt: 1 });
  db.prepare("INSERT INTO mcp_chat_notices (chat_id, server_key, reason) VALUES (?, 'k', 'failed')").run(id);
  db.prepare(`INSERT INTO session_records (chat_id, sequence, id, kind, request_id, actor_chat_id, request_hash, document, content, created_at)
    VALUES (?, 1, 'x', 'artifact.shared', 'r', ?, 'h', '{}', ?, 1)`).run(id, id, `${word} artifact`);
  db.prepare("INSERT INTO settings (key, value, scope) VALUES (?, 'x', 'local')").run(`local.chat-binding.v1.${id}`);
  insertLocalLink({ chatId: id, parentChatId: "root" });
  upsertLocalFollow({ followerChatId: id, targetChatId: "other", events: ["done"] });
  insertLocalNotification({ followerChatId: "watcher", sourceChatId: id, event: "done", eventKey: "1", text: `${word} done` });
  recordLocalCardAnswer({ cardId: `${id}-card`, chatId: id, kind: "question", answeredByChatId: "watcher", answer: `${word} answer` });
  db.prepare(`INSERT INTO local_orchestration_requests (requester_chat_id, request_id, command, payload_hash, state, result_json, created_at, updated_at)
    VALUES (?, 'r', 'send', 'h', 'done', ?, 1, 1)`).run(id, JSON.stringify({ text: word }));
  db.prepare(`INSERT INTO local_orchestration_message_origins (chat_id, message_id, origin_kind, sender_chat_id, created_at) VALUES (?, 'm', 'agent', 'other', 1)`).run(id);
  recordHumanStop(id);
  db.prepare("INSERT INTO pr_auto_fix (pull_request, workspace_id, chat_id, branch, tries, told_checks, switched_on_at) VALUES (?, 'ws', ?, 'b', 0, '[]', 1)").run(`o/r#${id}`, id);
  upsertLocalFollow({ followerChatId: "watcher", targetChatId: id, events: ["done"] });
  insertLocalNotification({ followerChatId: id, sourceChatId: "other", event: "done", eventKey: "1", text: `${word} heard` });
  for (const [holder, target] of [[id, "other"], ["watcher", id]])
    db.prepare("INSERT INTO local_orchestration_shares (holder_chat_id, kind, target_id, granted_by, created_at) VALUES (?, 'chat', ?, 'root', 1)").run(holder, target);
  db.prepare("INSERT INTO local_orchestration_elsewhere (chat_id, request_id, session_id, state, heard_at) VALUES (?, 'r', 's', 'open', 1)").run(id);
}

let file: string, directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-chat-deletion-"));
  file = path.join(directory, "zeros.db");
  setZerosDbPathForTesting(file);
});
afterEach(() => {
  setZerosDbPathForTesting(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

const erase = (chatId: string, roots: string[]) => {
  hideChatsForErasure([{ chatId, roots }]);
  eraseNotedChat(chatId);
};

describe("deleting a chat for good", () => {
  it("removes the chat and everything that belongs to it, and nothing of another chat", () => {
    fill("gone", "zebrafish");
    fill("kept", "zebrafish");
    const kept = leftovers("kept");
    erase("gone", ["/repo"]);
    expect(leftovers("gone")).toEqual({});
    expect(leftovers("kept")).toEqual(kept);
    expect(Object.keys(kept).length).toBeGreaterThan(11);
    expect(searchMessages("zebrafish").map(hit => hit.chatId)).toEqual(["kept", "kept"]);
    expect(wasChatDeleted("gone")).toBe(true);
    expect(tombstonesSince("chat", 0)).toEqual(["gone"]);
  });

  it("knows every table that names a chat, also one that is added later", () => {
    fill("gone", "zebrafish");
    // These name the chat in a row that belongs to another one, or to a project's file.
    const relations = new Set(["chats.source_chat_id", "local_orchestration_links.parent_chat_id", "local_orchestration_links.root_chat_id",
      "local_orchestration_family_workspaces.root_chat_id", "local_orchestration_family_workspaces.created_by_chat_id",
      "local_orchestration_requests.target_chat_id", "local_orchestration_message_origins.sender_chat_id",
      "local_orchestration_card_answers.answered_by_chat_id", "drive_versions.chat_id"]);
    const db = openZerosDb();
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(row => row.name);
    const columns = tables.flatMap(table => (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[])
      .filter(column => /chat_id$/.test(column.name)).map(column => `${table}.${column.name}`)).filter(name => !relations.has(name));
    const empty = () => columns.filter(name => {
      const [table, column] = name.split(".");
      return !db.prepare(`SELECT 1 FROM "${table}" WHERE "${column}" = 'gone'`).get();
    });
    expect(empty()).toEqual([]);
    erase("gone", []);
    expect(empty()).toEqual(columns);
    expect(db.prepare("SELECT count(*) n FROM local_orchestration_shares").get()).toEqual({ n: 0 });
  });

  it("keeps the relation of the chats that it started", () => {
    fill("parent", "zebrafish");
    upsertChat(chat("child"));
    insertLocalLink({ chatId: "child", parentChatId: "parent" });
    erase("parent", []);
    expect(getLocalLink("child")).toMatchObject({ parentChatId: "parent", rootChatId: "root" });
  });

  it("removes everything or nothing when a step fails, and can go on later", () => {
    fill("gone", "zebrafish");
    hideChatsForErasure([{ chatId: "gone", roots: ["/repo"] }]);
    const before = leftovers("gone");
    openZerosDb().exec("CREATE TEMP TRIGGER full BEFORE DELETE ON main.reset_undo BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => eraseNotedChat("gone")).toThrow("disk full");
    expect(leftovers("gone")).toEqual(before);
    expect(pendingChatErasures()).toEqual(["gone"]);
    openZerosDb().exec("DROP TRIGGER full");
    expect(eraseNotedChat("gone")).toEqual({ chatId: "gone", roots: ["/repo"] });
    expect(leftovers("gone")).toEqual({});
  });

  it("deletes an old leftover only while it is marked and in no list", () => {
    fill("back", "zebrafish");
    expect(eraseLeftover("back")).toBe("nothing");
    deleteChat("back");
    upsertChat(chat("back"));
    expect(eraseLeftover("back")).toBe("nothing");
    openZerosDb().exec("DELETE FROM chats WHERE id = 'back'");
    expect(eraseLeftover("back")).toBe("nothing");
    expect(leftovers("back").messages).toBe(2);
  });

  it("refuses everything that still arrives for the chat", () => {
    fill("gone", "zebrafish");
    const row = getChat("gone")!, turns = getRawTurnsFrom("gone", "gone-1");
    queueStreamingChatMessages("gone", [message("buffered", "zebrafish buffered")]);
    erase("gone", []);
    queueStreamingChatMessages("gone", [message("streamed", "zebrafish streamed")]);
    upsertChatMessage("gone", message("late", "zebrafish late"));
    upsertChatMessagesBulk("gone", [message("late-2", "zebrafish late")]);
    reinsertChatMessages("gone", [{ ...message("late-3", "zebrafish late"), ord: 9 }]);
    turn("gone", "late");
    finishTurn("gone", "gone-1", { endedAt: 2, stopReason: null, status: "completed", postSnapshot: null, files: [] });
    reinsertTurns(turns);
    saveResetUndo({ resetId: "late", chatId: "gone", folder: null, snapshot: null, postSnapshot: null, resetPaths: [], cutOrd: null,
      messages: [], turns: [], createdAt: 1 });
    expect(upsertChat(row)).toBeNull();
    bulkUpsertChats([row, chat("fresh")]);
    expect(upsertChatIfOwnedOrAbsent("gone", row.folder, () => row)).toEqual({ status: "tombstoned" });
    expect(windowChatMessages("gone", 50)).toEqual([]);
    expect(leftovers("gone")).toEqual({});
    expect(listChats().map(item => item.id)).toEqual(["fresh"]);
    expect(tombstonesSince("chat", 0)).toEqual(["gone"]);
  });

  it("still takes messages of a chat that is not saved yet, and of one that only left the list", () => {
    upsertChatMessage("early", message("m", "zebrafish early"));
    upsertChat(chat("dropped"));
    deleteChat("dropped");
    upsertChatMessage("dropped", message("m", "zebrafish dropped"));
    upsertChat(chat("dropped"));
    expect(searchMessages("zebrafish").map(hit => hit.chatId).sort()).toEqual(["dropped", "early"]);
    expect(listChats().map(item => item.id)).toEqual(["dropped"]);
  });

  it("overwrites the text in the file and empties the write-ahead log", () => {
    upsertChat(chat("kept"));
    fill("gone", "zebrafish");
    emptyWriteAheadLog();
    expect(fs.readFileSync(file).includes("zebrafish first")).toBe(true);
    const db = openZerosDb(), overwrite = db.pragma("secure_delete", { simple: true });
    erase("gone", []);
    expect(emptyWriteAheadLog()).toBe(true);
    expect(fs.readFileSync(file).includes("zebrafish first")).toBe(false);
    expect(fs.readFileSync(file).includes("zebrafish title")).toBe(false);
    expect(fs.statSync(`${file}-wal`).size).toBe(0);
    expect(db.pragma("secure_delete", { simple: true })).toBe(overwrite);
    expect(db.prepare("INSERT INTO chat_messages_fts(chat_messages_fts, rank) VALUES('integrity-check', 1)").run()).toBeTruthy();
  });
});

describe("deleting many chats", () => {
  it("takes them out of every list at once and leaves a note until each one is finished", () => {
    fill("a", "zebrafish");
    fill("b", "zebrafish");
    fill("kept", "zebrafish");
    hideChatsForErasure([{ chatId: "a", roots: ["/repo"] }, { chatId: "b", roots: ["/repo", "/repo/work"] }]);
    expect(listChats().map(item => item.id)).toEqual(["kept"]);
    upsertChatMessage("a", message("late", "zebrafish late"));
    // A quit here: the next start reads the same notes from the file.
    setZerosDbPathForTesting(file);
    expect(pendingChatErasures()).toEqual(["a", "b"]);
    for (const [index, chatId] of pendingChatErasures().entries()) expect(eraseNotedChat(chatId)).toEqual({ chatId, roots: index ? ["/repo", "/repo/work"] : ["/repo"] });
    expect(leftovers("a")).toEqual({});
    expect(leftovers("b")).toEqual({});
    expect(pendingChatErasures()).toHaveLength(2);
    finishChatErasure("a");
    finishChatErasure("b");
    expect(pendingChatErasures()).toEqual([]);
    expect(leftovers("kept").messages).toBe(2);
  });

  it("leaves a chat alone that an older version saved again", () => {
    fill("back", "zebrafish");
    hideChatsForErasure([{ chatId: "back", roots: [] }]);
    // What a version without this feature does for a chat its window still holds.
    openZerosDb().exec("INSERT INTO chats (id, folder, title) VALUES ('back', '/repo/work', 'Back')");
    openZerosDb().exec("DELETE FROM sync_tombstones WHERE kind = 'chat' AND id = 'back'");
    expect(eraseNotedChat("back")).toBeNull();
    expect(pendingChatErasures()).toEqual([]);
    upsertChatMessage("back", message("new", "zebrafish new"));
    expect(leftovers("back").messages).toBe(3);
    expect(eraseNotedChat("back")).toBeNull();
    expect(leftovers("back").messages).toBe(3);
  });
});

describe("following a repository that was moved", () => {
  const move = (from: string, to: string) => openZerosDb().transaction(() => moveRepoRoot(from, to, "repo"))();

  it("finds the present folder after several moves, and every folder from before", () => {
    move("/w/a", "/w/b");
    move("/w/b", "/v/c");
    expect(["/w/a", "/w/a/docs/x", "/w/b", "/w/ab", "/v/c/docs", "/"].map(movedFolder)).toEqual(["/v/c", "/v/c/docs/x", "/v/c", "/w/ab", "/v/c/docs", "/"]);
    expect(formerRepoRoots("/v/c").sort()).toEqual(["/w/a", "/w/b"]);
    move("/v/c", "/w/a");
    expect(["/w/a/docs", "/w/b/docs", "/v/c"].map(movedFolder)).toEqual(["/w/a/docs", "/w/a/docs", "/w/a"]);
    expect(formerRepoRoots("/w/a").sort()).toEqual(["/v/c", "/w/b"]);
  });

  it("does not run in a circle", () => {
    move("/w/a", "/w/b/x");
    move("/w/b", "/w/a/y");
    expect(movedFolder("/w/a/docs")).toBe("/w/a/y/x/docs");
  });
});

describe("deleting a chat that was never used", () => {
  it("deletes it only without a message, a turn and a saved draft", () => {
    for (const id of ["empty", "written", "worked", "draft", "streaming"]) upsertChat(chat(id));
    upsertChatMessage("written", message("m", "hello"));
    turn("worked", "t");
    queueStreamingChatMessages("streaming", [message("m", "hello")]);
    expect(deleteChatIfUnused("empty", false)).toBe(true);
    expect(deleteChatIfUnused("written", false)).toBe(false);
    expect(deleteChatIfUnused("worked", false)).toBe(false);
    expect(deleteChatIfUnused("draft", true)).toBe(false);
    expect(deleteChatIfUnused("streaming", false)).toBe(false);
    expect(getChat("empty")).toBeNull();
    for (const id of ["written", "worked", "draft", "streaming"]) expect(getChat(id)?.archived).toBe(true);
    expect(listTurnsForChat("worked")).toHaveLength(1);
    expect(windowChatMessages("written", 5)).toHaveLength(1);
  });

  it("keeps a chat that can be taken back by Undo", () => {
    upsertChat(chat("reset"));
    saveResetUndo({ resetId: "r", chatId: "reset", folder: null, snapshot: null, postSnapshot: null, resetPaths: [], cutOrd: null,
      messages: [{ ...message("m", "undone"), ord: 1 }], turns: [], createdAt: 1 });
    clearChatMessages("reset");
    expect(deleteChatIfUnused("reset", false)).toBe(false);
    expect(getChat("reset")?.archived).toBe(true);
  });

  it("marks a chat that was never saved, so a restart does not bring it back", () => {
    expect(deleteChatIfUnused("unsaved", false)).toBe(true);
    expect(wasChatDeleted("unsaved")).toBe(true);
  });
});
