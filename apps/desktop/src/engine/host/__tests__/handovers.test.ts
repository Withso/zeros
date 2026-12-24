import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentHandover } from "@zeros/protocol/agent-handover";
import { HostHandovers, handoverLevel, handoverMode, sendingLevel } from "../handovers";
import { HOST_ASK_MODES, HOST_SESSION_PROVIDERS } from "../operation-params";
import { openSqlite } from "../../db/sqlite";
import { hostMigrations, openHostStateDb } from "../host-db";

const NOW = 1_800_000_000_000, HOUR = 60 * 60_000;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const lead = { at: "computer", computerId: id(1), workspaceId: "ws", chatId: "lead" } as const;
const work = (n: number, change: Partial<AgentHandover> = {}): AgentHandover => ({ version: 1, handoverId: id(100 + n), sentBy: "agent",
  startedBy: { accountId: id(2), name: null, chat: lead }, from: { chat: lead, title: null, depth: 0, mode: "ask" }, handOns: 1, personAt: NOW,
  to: { kind: "chat", chat: { at: "computer", computerId: id(3), workspaceId: "there", chatId: "chat" } }, text: "Private words of the task", ...change });
const dirs: string[] = [], handles: Database.Database[] = [];
afterEach(() => { for (const handle of handles.splice(0)) handle.close(); for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function open(dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-handovers-"))) {
  if (!dirs.includes(dir)) dirs.push(dir);
  const db = openHostStateDb(path.join(dir, "host.db"), { bootId: randomUUID(), now: () => NOW }); handles.push(db);
  return { dir, db, handovers: new HostHandovers(db), close: () => handles.splice(handles.indexOf(db), 1)[0]!.close() };
}

describe("a host's record of handed over work", () => {
  it("knows after a new start what began, and lets nothing begin it again", () => {
    const first = open();
    first.handovers.arrive(work(1), NOW); first.handovers.begin(work(1), "chat", id(50), false);
    first.close();
    const { handovers, db } = open(first.dir);
    expect(handovers.find(work(1).handoverId)).toMatchObject({ chat_id: "chat", operation_id: id(50) });
    handovers.arrive(work(1, { text: "Other" }), NOW); handovers.begin(work(1), "another", id(51), false);
    expect(handovers.find(work(1).handoverId)).toMatchObject({ chat_id: "chat", operation_id: id(50) });
    expect(() => db.prepare("UPDATE host_handovers SET chat_id = 'another'").run()).toThrow("begins once");
    expect(JSON.stringify(db.prepare("SELECT * FROM host_handovers").all())).not.toContain("Private words");
  });

  it("knows from its arrival on which computer sent it, and tells that computer's work from any other's", () => {
    const { handovers } = open(), cloud = { at: "cloud", workspaceId: id(8), chatId: "lead" } as const;
    handovers.arrive(work(1), NOW); handovers.arrive(work(2, { from: { ...work(2).from, chat: cloud } }), NOW);
    const of = (n: number, computer: string, person = id(2)) => handovers.sentBy(work(n).handoverId, computer, person);
    expect([of(1, id(1)), of(1, id(9)), of(1, id(1), id(9)), of(2, id(1)), of(3, id(1))]).toEqual([true, false, false, false, false]);
    handovers.begin(work(1), "chat", id(50), false);
    expect(of(1, id(1))).toBe(true);
  });

  it("forgets a question that nobody answered in a day, and never what began", () => {
    const { handovers } = open();
    handovers.arrive(work(1), NOW); handovers.arrive(work(2), NOW); handovers.begin(work(2), "chat", id(50), false);
    handovers.arrive(work(3), NOW + 24 * HOUR); expect(handovers.find(work(1).handoverId)).toBeDefined();
    handovers.arrive(work(4), NOW + 24 * HOUR + 1);
    expect([handovers.find(work(1).handoverId), handovers.find(work(2).handoverId)?.chat_id]).toEqual([undefined, "chat"]);
  });

  it("counts one person's last hour without the work in question, and the chats of one chain until a person writes there", () => {
    const { handovers } = open(), other = work(4, { startedBy: { accountId: id(9), name: null, chat: { ...lead, chatId: "other" } } });
    handovers.arrive(work(1), NOW - HOUR); handovers.arrive(work(2), NOW - HOUR + 1); handovers.arrive(work(3), NOW); handovers.arrive(other, NOW);
    expect([handovers.arrived(work(3), NOW), handovers.arrived(work(5), NOW), handovers.arrived(other, NOW)]).toEqual([1, 2, 0]);
    handovers.begin(work(2), "a", id(50), false); handovers.begin(work(3), "b", id(51), false); handovers.begin(other, "c", id(52), false);
    expect(handovers.chats(work(5)).sort()).toEqual(["a", "b"]);
    handovers.person("a", id(2), NOW);
    expect(handovers.chats(work(5))).toEqual(["b"]);
  });

  describe("what a turn's agent would hand on", () => {
    const MIN = 60_000, PERSON = id(2), newChat = { kind: "new-chat", at: { at: "computer", computerId: id(3) }, projectId: "web", workspace: { kind: "existing", workspaceId: "there" },
      provider: "claude", model: null, effort: null, name: null, mode: "ask" } as const;
    const here = open, began = { at: "computer", computerId: id(1), workspaceId: "ws", chatId: "lead" };
    let numbers = 300;
    const take = (handovers: HostHandovers, chatId: string, change: Partial<AgentHandover> = {}, joins = false) => {
      const next = work(numbers++, change), piece = change.to?.kind === "new-chat" ? { ...next, handoverId: chatId } : next, message = id(numbers++);
      handovers.arrive(piece, NOW); handovers.begin(piece, chatId, message, joins);
      return () => handovers.handOns(chatId, message, piece.startedBy.accountId, NOW + HOUR);
    };

    it("is one deeper in a chat that the work made, and as deep as before in one that is there", () => {
      const { handovers } = here(), from = { chat: lead, title: null, depth: 1, mode: "ask" as const };
      expect(take(handovers, id(200), { to: newChat, from, handOns: 7, personAt: NOW - MIN })()).toEqual({ depth: 2, handOns: 7, personAt: NOW - MIN, beganIn: began });
      expect(take(handovers, id(200), { from: { ...from, depth: 0 }, handOns: 9 })()).toMatchObject({ depth: 2, handOns: 9 });
      expect(take(handovers, "a person's", { from: { ...from, depth: 3 }, handOns: 9 })()).toMatchObject({ depth: 0, handOns: 9 });
    });

    it("starts anew where a person writes, also for work that already runs there", () => {
      const { handovers } = here(), running = take(handovers, id(200), { to: newChat, handOns: 7, personAt: NOW - HOUR });
      handovers.person(id(200), PERSON, NOW);
      expect([running(), handovers.handOns(id(200), id(999), PERSON, NOW)]).toEqual(Array(2).fill({ depth: 0, handOns: 0, personAt: NOW, beganIn: null }));
      // Somebody else's words don't lift the numbers of this person's round.
      const theirs = take(handovers, "shared", { handOns: 7, personAt: NOW - HOUR }); handovers.person("shared", id(9), NOW);
      expect(theirs()).toMatchObject({ handOns: 7, personAt: NOW - HOUR });
    });

    it("lets work from the round before undo nothing that the person wrote since, and counts it there", () => {
      const { handovers } = here(); handovers.person("chat", PERSON, NOW);
      const late = () => take(handovers, "chat", { handOns: 24, personAt: NOW - HOUR })();
      expect([late(), late()]).toEqual([1, 2].map(handOns => ({ depth: 0, handOns, personAt: NOW, beganIn: null })));
      expect(take(handovers, "chat", { handOns: 5, personAt: NOW + MIN })()).toMatchObject({ handOns: 5, personAt: NOW + MIN, beganIn: began });
    });

    it("keeps the higher number of one round when work joins other work, and never that of an older round", () => {
      const { handovers } = here(), first = { personAt: NOW - HOUR };
      take(handovers, "chat", { ...first, handOns: 12 });
      expect([take(handovers, "chat", { ...first, handOns: 4 }, true)().handOns, take(handovers, "chat", { ...first, handOns: 4 })().handOns, take(handovers, "chat", { handOns: 4 }, true)().handOns]).toEqual([12, 4, 4]);
    });

    it("may hand on nothing when a newer Zeros saved a place that this one can't read", () => {
      const { handovers, db } = here(), later = take(handovers, "chat", { handOns: 5 });
      db.prepare("UPDATE host_handovers SET began_in = ?").run(JSON.stringify({ at: "phone", chatId: "lead" }));
      expect(later()).toEqual({ depth: 0, handOns: null, personAt: NOW, beganIn: null });
    });

    it("may hand on nothing where nobody knows the numbers, until a person writes, and takes a person's own message for theirs", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-handovers-")), older = openSqlite(path.join(dir, "host.db")); dirs.push(dir);
      older.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
      // Everything before that version, and nothing after: a host never runs a version below its newest one.
      for (const migration of hostMigrations().slice(0, hostMigrations().findIndex(({ name }) => name === "how far agents have handed work on"))) {
        older.exec(migration.sql); older.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(migration.version, migration.name);
      }
      older.prepare("INSERT INTO host_ledger_identity (singleton, ledger_id, created_at) VALUES (1, ?, 1)").run(randomUUID());
      const row = older.prepare("INSERT INTO host_handovers (handover_id, digest, account_id, chain_id, arrived_at, chat_id, operation_id) VALUES (?, ?, ?, 'chain', 1, ?, ?)");
      row.run(id(200), "0".repeat(64), PERSON, id(200), id(50)); row.run(id(201), "0".repeat(64), PERSON, "a person's", id(51)); older.close();
      const { handovers } = open(dir), of = (chat: string, message: number) => handovers.handOns(chat, id(message), PERSON, NOW);
      expect([of(id(200), 50), of("a person's", 51)]).toMatchObject([{ depth: 3, handOns: null }, { depth: 0, handOns: null }]);
      // A person's message that waited beside that work.
      expect(of("a person's", 52)).toEqual({ depth: 0, handOns: 0, personAt: NOW, beganIn: null });
      expect(take(handovers, id(200), { handOns: 2 })()).toMatchObject({ depth: 3, handOns: 2 });
      handovers.person(id(200), PERSON, NOW + MIN);
      expect(of(id(200), 50)).toEqual({ depth: 0, handOns: 0, personAt: NOW + MIN, beganIn: null });
    });
  });

  it("gives a new chat no mode that is looser than asked", () => {
    expect([handoverMode("claude", "plan"), handoverMode("codex", "plan"), handoverMode("cursor", "plan")]).toEqual(["plan", undefined, "plan"]);
    for (const level of ["ask", "auto", "full"] as const) expect([handoverMode("claude", level), handoverMode("codex", level), handoverMode("opencode", level)]).toEqual(["default", "ask", null]);
  });

  it("starts work from elsewhere in the mode that asks, by its name, whatever the work wishes and whichever modes stand first", async () => {
    const asks = { claude: "default", codex: "ask", opencode: null, antigravity: "default", cursor: "ask" };
    expect(HOST_ASK_MODES).toEqual(asks);
    vi.resetModules();
    vi.doMock("../operation-params", async original => {
      const real = await original<typeof import("../operation-params")>(), loose = [{ id: "bypass", name: "Bypass" }, { id: "full-access", name: "Full access" }];
      return { ...real, HOST_SESSION_MODES: Object.fromEntries(HOST_SESSION_PROVIDERS.map(provider => [provider, [...loose, ...[...real.HOST_SESSION_MODES[provider]].reverse()]])) };
    });
    onTestFinished(() => { vi.doUnmock("../operation-params"); vi.resetModules(); });
    const { handoverMode: chosen } = await import("../handovers");
    for (const provider of HOST_SESSION_PROVIDERS) for (const level of ["ask", "auto", "full"] as const) expect([provider, level, chosen(provider, level)]).toEqual([provider, level, asks[provider]]);
    expect(chosen("claude", "plan")).toBe("plan");
  });

  it("sends in the mode the turn really runs in: one that isn't offered here runs asking", () => {
    const levels = (provider: string | null, ...modes: (string | null)[]) => modes.map(mode => sendingLevel(provider, mode));
    expect(levels("claude", null, "default", "plan", "bypass", "accept-edits", "yolo")).toEqual(["ask", "ask", "plan", "ask", "ask", "ask"]);
    expect(levels("codex", "ask", "read-only", "full-access")).toEqual(["ask", "ask", "ask"]);
    expect([...levels("opencode", null, "build", "plan"), ...levels(null, "auto", null)]).toEqual(["ask", "ask", "plan", "ask", "ask"]);
  });

  it("knows how much a chat's mode lets its agent do without asking, and takes one it doesn't know for full access", () => {
    const levels = (provider: string | null, ...modes: (string | null)[]) => modes.map(mode => handoverLevel(provider, mode));
    expect(levels("claude", null, "default", "plan", "accept-edits", "auto", "bypass")).toEqual(["ask", "ask", "plan", "auto", "auto", "full"]);
    expect(levels("codex", "ask", "read-only", "auto-edit", "full-access")).toEqual(["ask", "plan", "auto", "full"]);
    expect(levels("cursor", "ask", "plan", "auto", "agent")).toEqual(["ask", "plan", "auto", "full"]);
    expect(levels("opencode", null, "plan")).toEqual(["ask", "plan"]);
    expect(levels("antigravity", null, "default")).toEqual(["ask", "ask"]);
    // One that a newer version saved, one of another agent, and a chat whose agent isn't known.
    expect([handoverLevel("claude", "yolo"), handoverLevel("claude", "full-access"), handoverLevel(null, "auto"), handoverLevel(null, null)]).toEqual(["full", "full", "full", "ask"]);
  });
});
