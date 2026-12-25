import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, vi } from "vitest";
import { remoteHostOperationPermission } from "@zeros/protocol/remote-host";
import { HOST_OPERATION_PARAMS, HOST_READ_PARAMS } from "../operation-params";
import { requests } from "./host-requests";
import { git, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const work = vi.hoisted(() => ({ on: false, seen: [] as string[] }));
vi.mock("node:child_process", async original => {
  const real = await original<typeof import("node:child_process")>();
  const counted = <T extends (...args: never[]) => unknown>(run: T): T => {
    const same = (...args: never[]) => {
      if (work.on) work.seen.push(`run ${String(args[0])}`);
      return run(...args);
    };
    const promised = (run as { [promisify.custom]?: T })[promisify.custom];
    return Object.assign(same, promised && { [promisify.custom]: counted(promised) }) as unknown as T;
  };
  const { spawn, spawnSync, exec, execSync, execFile, execFileSync } = real;
  const wrapped = { spawn: counted(spawn), spawnSync: counted(spawnSync), exec: counted(exec), execSync: counted(execSync), execFile: counted(execFile), execFileSync: counted(execFileSync) };
  return { ...real, ...wrapped, default: { ...real, ...wrapped } };
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => { work.on = false; for (const clean of cleanups.splice(0).reverse()) await clean(); });

/** Counts every query on this database from here on, by its text. */
function countQueries(db: Database.Database) {
  const statement = Object.getPrototypeOf(db.prepare("SELECT 1")) as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ["get", "all", "run", "iterate"]) {
    const real = statement[name]!;
    statement[name] = function (this: Database.Statement, ...args: unknown[]) {
      if (work.on) work.seen.push(`query ${this.source}`);
      return real.apply(this, args);
    };
    cleanups.push(() => { statement[name] = real; });
  }
}
/** What the host's own look for a newer directory costs, which goes on beside every request. */
const LOOK = /host_directory\b|host_running/;
/** Finding that a workspace is someone else's looks up whose it is, by its id. Nothing in it is read. */
const DECIDING = new Set([
  "query SELECT * FROM host_controllers WHERE controller_id = ?", "query SELECT project_id FROM host_repository_projects WHERE repository_id = ?",
  "query SELECT * FROM remote_workspace_access WHERE workspace_id = ?", "query SELECT * FROM active_remote_workspace_bindings WHERE workspace_id = ?",
]);
async function costOf<T>(run: () => Promise<T>) {
  work.seen = [];
  work.on = true;
  const answer = await run();
  work.on = false;
  return { answer, cost: work.seen.filter(entry => !LOOK.test(entry)) };
}

async function world() {
  const host = await peopleOnOneHost(["arun", "priya", "sam"], clean => cleanups.push(clean));
  const his = await host.workspace("arun"), hers = await host.workspace("priya"), checkout = host.checkout(his), chatId = randomUUID();
  await host.must(host.operate("arun", "chats.upsert", his, { chat: { chatId, title: "secret plan" } }));
  fs.writeFileSync(path.join(checkout, "secret.md"), "secret plan\n");
  git(checkout, "add", "secret.md");
  git(checkout, "commit", "-q", "-m", "secret plan");
  countQueries(host.db);
  const head = git(checkout, "rev-parse", "HEAD");
  return { ...host, his, hers, chatId, head, ask: requests({ head, chatId, terminalId: randomUUID() }) };
}

describe("a workspace someone can't see", () => {
  itDirectHost("answers every read and operation as one that never existed, and does no work in it", async () => {
    const w = await world();
    expect(Object.keys(w.ask.reads).sort()).toEqual(Object.keys(HOST_READ_PARAMS).filter(name => name !== "workspace.list" && name !== "agents.list" && !remoteHostOperationPermission(name)).sort());
    expect(Object.keys(w.ask.operations).sort()).toEqual(Object.keys(HOST_OPERATION_PARAMS).filter(name => !["workspace.create", "workspace.createFromBranch", "agent.handoverApart"].includes(name) && !remoteHostOperationPermission(name)).sort());
    const all = [
      ...Object.entries(w.ask.reads).map(([name, params]) => ({ name, send: (id: string) => w.read("priya", name, id, params) })),
      ...Object.entries(w.ask.operations).map(([name, params]) => ({ name, send: (id: string) => w.operate("priya", name, id, params) })),
    ];
    const skipped: string[] = [];
    for (const { name, send } of all) {
      const never = await costOf(() => send(randomUUID())), hidden = await costOf(() => send(w.his));
      expect({ name, answer: hidden.answer }).toEqual({ name, answer: never.answer });
      expect(hidden.answer, name).toMatchObject({ ok: false });
      const more = [...hidden.cost];
      for (const entry of never.cost) { const at = more.indexOf(entry); expect(at, `${name}: ${entry}`).not.toBe(-1); more.splice(at, 1); }
      expect(more.filter(entry => !DECIDING.has(entry)), name).toEqual([]);
      if ("reason" in hidden.answer && hidden.answer.reason === "not-available") skipped.push(name);
      else if ("reason" in hidden.answer) expect(hidden.answer.reason, name).toBe("unknown-workspace");
    }
    // This host runs no agent.
    expect(skipped).toEqual(["AGENT_COMPACT", "AGENT_STOP_BACKGROUND_TASK", "AGENT_SET_MODE", "AGENT_SET_MODEL"]);
    expect(w.db.prepare("SELECT count(*) FROM remote_receipts WHERE controller_id = ?").pluck().get(w.principals.priya.controllerId)).toBe(1);
  }, 120_000);

  itDirectHost("is no part of what the rest of the host says", async () => {
    const w = await world();
    const mine = await w.must<{ workspaces: Array<{ workspaceId: string }> }>(w.read("priya", "workspace.list"));
    expect(mine.workspaces.map(row => row.workspaceId)).toEqual([w.hers]);
    const none = await w.must<{ workspaces: unknown[] }>(w.read("sam", "workspace.list"));
    expect(none).toEqual({ workspaces: [] });
  }, 60_000);

  itDirectHost("gives nothing to its ids asked for in someone's own", async () => {
    const w = await world(), mine = requests({ head: w.head, chatId: w.chatId, terminalId: randomUUID() });
    const none = requests({ head: "0123456789".repeat(4), chatId: randomUUID(), terminalId: randomUUID() });
    for (const name of ["chats.agent", "chats.queue", "chats.titleSeeds", "messages.window", "git.show", "git.blame"] as const) {
      const guessed = await w.read("priya", name, w.hers, mine.reads[name]);
      expect({ name, guessed }).toEqual({ name, guessed: await w.read("priya", name, w.hers, none.reads[name]) });
      expect(guessed, name).toMatchObject({ ok: false });
    }
    for (const name of ["AGENT_PROMPT", "AGENT_CANCEL", "AGENT_SET_MODE", "AGENT_RESUME_QUEUE", "AGENT_UNQUEUE", "git.merge"] as const) {
      const guessed = await w.operate("priya", name, w.hers, mine.operations[name]);
      expect({ name, guessed }).toEqual({ name, guessed: await w.operate("priya", name, w.hers, none.operations[name]) });
      expect(guessed, name).toMatchObject({ ok: false });
    }
  }, 60_000);
});

describe("a workspace someone can see", () => {
  itDirectHost("answers its owner and a teammate alike, and nobody once they are off the list", async () => {
    const w = await world();
    await w.share("arun", w.his, "shared", ["priya"]);
    const asked = Object.entries(w.ask.reads).filter(([name]) => name !== "PTY_LIST" && name !== "agents.signIn");
    for (const [name, params] of asked) {
      const his = await w.read("arun", name, w.his, params), hers = await w.read("priya", name, w.his, params);
      expect(his, name).toMatchObject(name === "workspace.runLog" ? { ok: false, reason: "full-terminal-required" }
        : ["AGENT_BACKGROUND_TASK_OUTPUT", "chats.agent", "chats.history", "chats.historyChanges"].includes(name) ? { ok: false, reason: "not-available" }
        : name === "chats.attachment" ? { ok: false, error: { code: "attachment-missing" } } : { ok: true });
      if (name === "workspace.access") expect(hers).toMatchObject({ ok: true, result: { may: { share: false } } });
      else if (!["git.branches", "git.listAllBranches"].includes(name)) expect({ name, answer: hers }).toEqual({ name, answer: his });
      expect(await w.read("sam", name, w.his, params), name).toEqual({ ok: false, reason: "unknown-workspace" });
    }
    w.plane.publish({ members: [w.member("arun"), w.member("sam")] });
    await w.heard();
    for (const [name, params] of asked) expect(await w.read("priya", name, w.his, params), name).toEqual({ ok: false, reason: "not-a-member" });
    for (const [name, params] of Object.entries(w.ask.operations)) expect(await w.operate("priya", name, w.his, params), name).toMatchObject({ ok: false, reason: "not-a-member" });
  }, 120_000);
});
