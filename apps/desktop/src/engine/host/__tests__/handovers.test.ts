import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentHandover } from "@zeros/protocol/agent-handover";
import { HostHandovers, handoverLevel, handoverMode } from "../handovers";
import { openHostStateDb } from "../host-db";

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
    first.handovers.arrive(work(1), NOW); first.handovers.begin(work(1).handoverId, "chat", id(50));
    first.close();
    const { handovers, db } = open(first.dir);
    expect(handovers.find(work(1).handoverId)).toMatchObject({ chat_id: "chat", operation_id: id(50) });
    handovers.arrive(work(1, { text: "Other" }), NOW); handovers.begin(work(1).handoverId, "another", id(51));
    expect(handovers.find(work(1).handoverId)).toMatchObject({ chat_id: "chat", operation_id: id(50) });
    expect(() => db.prepare("UPDATE host_handovers SET chat_id = 'another'").run()).toThrow("begins once");
    expect(JSON.stringify(db.prepare("SELECT * FROM host_handovers").all())).not.toContain("Private words");
  });

  it("forgets a question that nobody answered in a day, and never what began", () => {
    const { handovers } = open();
    handovers.arrive(work(1), NOW); handovers.arrive(work(2), NOW); handovers.begin(work(2).handoverId, "chat", id(50));
    handovers.arrive(work(3), NOW + 24 * HOUR); expect(handovers.find(work(1).handoverId)).toBeDefined();
    handovers.arrive(work(4), NOW + 24 * HOUR + 1);
    expect([handovers.find(work(1).handoverId), handovers.find(work(2).handoverId)?.chat_id]).toEqual([undefined, "chat"]);
  });

  it("counts one person's last hour without the work in question, and the chats of one chain until a person writes there", () => {
    const { handovers } = open(), other = work(4, { startedBy: { accountId: id(9), name: null, chat: { ...lead, chatId: "other" } } });
    handovers.arrive(work(1), NOW - HOUR); handovers.arrive(work(2), NOW - HOUR + 1); handovers.arrive(work(3), NOW); handovers.arrive(other, NOW);
    expect([handovers.arrived(work(3), NOW), handovers.arrived(work(5), NOW), handovers.arrived(other, NOW)]).toEqual([1, 2, 0]);
    handovers.begin(work(2).handoverId, "a", id(50)); handovers.begin(work(3).handoverId, "b", id(51)); handovers.begin(other.handoverId, "c", id(52));
    expect(handovers.chats(work(5)).sort()).toEqual(["a", "b"]);
    handovers.person("a");
    expect(handovers.chats(work(5))).toEqual(["b"]);
  });

  it("gives a new chat no mode that is looser than asked", () => {
    expect([handoverMode("claude", "plan"), handoverMode("codex", "plan"), handoverMode("cursor", "plan")]).toEqual(["plan", undefined, "plan"]);
    for (const level of ["ask", "auto", "full"] as const) expect([handoverMode("claude", level), handoverMode("codex", level), handoverMode("opencode", level)]).toEqual(["default", "ask", null]);
    expect(["plan", "read-only", "ask", "default", null].map(handoverLevel)).toEqual(["plan", "plan", "ask", "ask", "ask"]);
  });
});
