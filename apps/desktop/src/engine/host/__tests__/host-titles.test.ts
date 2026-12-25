import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { afterEach, describe, expect, vi } from "vitest";
import type { RemoteAccessFrame } from "@zeros/protocol/remote-authority";
import { openZerosDb } from "../../db";
import { worktreeSeedPath } from "../../db/paths";
import { peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

type Who = "arun" | "priya" | "sam";

/** Arun's workspace, which the others may use too, and what each one's app is told. */
async function world() {
  const host = await peopleOnOneHost(["arun", "priya", "sam"], clean => cleanups.push(clean));
  const shared = await host.workspace("arun"), own = await host.workspace("arun");
  await host.share("arun", shared, "shared", ["priya", "sam"]);
  const app = async (who: Who) => {
    const client = await host.connect(who);
    const title = async (id = shared) => (await host.must<{ workspaces: { workspaceId: string; title: string | null }[] }>(host.read(who, "workspace.list"))).workspaces.find(row => row.workspaceId === id)?.title;
    await client.call("read", { request: { principal: host.principals[who], operation: "workspace.list" } });
    const told = () => client.frames.filter(frame => frame.type === "access").flatMap(frame => (frame as unknown as RemoteAccessFrame).changed.map(row => row.workspaceId));
    return { title, told };
  };
  const name = (who: Who, workspaceId: string, title: string, chatId: string = randomUUID()) =>
    host.must(host.operate(who, "chats.upsert", workspaceId, { chat: { chatId, title } })).then(() => chatId);
  /** What a computer finds its workspaces by after it lost their list. */
  const seed = () => JSON.parse(readFileSync(worktreeSeedPath(host.checkout(shared)), "utf8")) as { title: string | null };
  return { ...host, shared, own, arun: await app("arun"), priya: await app("priya"), name, seed };
}

describe("a name given on a computer", () => {
  itDirectHost("reaches everybody who may see the workspace, and nobody else", async () => {
    const w = await world();
    expect(await w.priya.title()).toBeNull();
    await w.name("arun", w.own, "Secret plan");
    const chatId = await w.name("arun", w.shared, "Fix the login");
    await vi.waitFor(() => expect(w.priya.told()).toEqual([w.shared]), { timeout: 3_000 });
    expect(await w.priya.title()).toBe("Fix the login");
    expect(await w.priya.title(w.own)).toBeUndefined();
    // The chat's own name, once its workspace has one.
    await w.name("arun", w.shared, "Fix the sign-in", chatId);
    await vi.waitFor(() => expect(w.priya.told()).toEqual([w.shared, w.shared]), { timeout: 3_000 });
    expect(await w.priya.title()).toBe("Fix the login");
    // Another process on that computer writes there too.
    const other = new Database(openZerosDb().name);
    try { other.prepare("UPDATE workspaces SET title = 'Sign-in' WHERE id = ?").run(w.native(w.shared)); } finally { other.close(); }
    await vi.waitFor(() => expect(w.priya.told()).toHaveLength(3), { timeout: 3_000 });
    expect(await w.priya.title()).toBe("Sign-in");
  }, 60_000);

  itDirectHost("is there for an app that saw the workspace before it had one", async () => {
    const w = await world(), later = await w.workspace("arun");
    await w.share("arun", later, "shared", ["priya"]);
    const before = w.priya.told().length;
    // In the same second as the workspace itself, so no look has seen it without a name.
    await w.name("arun", later, "Fix the menu");
    await vi.waitFor(() => expect(w.priya.told().slice(before)).toContain(later), { timeout: 3_000 });
    expect(await w.priya.title(later)).toBe("Fix the menu");
  }, 60_000);
});

describe("a workspace renamed from an app", () => {
  itDirectHost("takes the name from everybody who may edit there, and every app hears it", async () => {
    const w = await world(), rename = (who: Who, title: string, id = w.shared) => w.operate(who, "workspace.rename", id, { title });
    expect(await rename("arun", "Login")).toEqual({ ok: true, result: { workspaceId: w.shared, title: "Login" } });
    for (const app of [w.arun, w.priya]) await vi.waitFor(() => expect(app.told()).toEqual([w.shared]), { timeout: 3_000 });
    expect((await rename("priya", "Sign-in")).ok).toBe(true);
    await vi.waitFor(() => expect(w.arun.told()).toEqual([w.shared, w.shared]), { timeout: 3_000 });
    expect([await w.arun.title(), w.seed().title]).toEqual(["Sign-in", "Sign-in"]);
    expect(w.services.port.renameWorkspace!(randomUUID(), "Nobody's")).toBe(false);
    // A chat that is named now no longer names the workspace.
    await w.name("arun", w.shared, "Something else");
    expect(await w.arun.title()).toBe("Sign-in");

    expect((await rename("priya", "Mine now", w.own)).ok).toBe(false);
    for (const title of ["", " Login", "Two\nlines", "x".repeat(201)]) expect(await rename("arun", title), title).toMatchObject({ ok: false, reason: "invalid-params" });
    // Who may no longer see it isn't told that it is there.
    for (const [revision, capabilities, reason] of [[2, ["read", "run-agent"], "capability-not-granted"], [3, ["edit"], "unknown-workspace"]] as const) {
      w.plane.publish({ members: [w.member("arun"), w.member("priya"), w.member("sam", { projects: [{ projectId: w.projectId, revision, capabilities: [...capabilities], otherWorkspaces: true, workspaceLimit: null }] })] });
      await w.heard();
      expect(await rename("sam", "Sam's")).toMatchObject({ ok: false, reason });
    }
    expect(await w.arun.title()).toBe("Sign-in");
    expect(await w.arun.title(w.own)).toBeNull();
  }, 60_000);
});

describe("the status of a workspace set from an app", () => {
  itDirectHost("is taken from everybody who may edit there, and every app hears it, whoever changes it", async () => {
    const w = await world(), set = (who: Who, status: string, id = w.shared) => w.operate(who, "workspace.setStatus", id, { status });
    const status = async (id = w.shared) => (await w.must<{ workspaces: { workspaceId: string; status: string }[] }>(w.read("arun", "workspace.list"))).workspaces.find(row => row.workspaceId === id)?.status;
    expect(await set("priya", "in-review")).toEqual({ ok: true, result: { workspaceId: w.shared, status: "in-review" } });
    for (const app of [w.arun, w.priya]) await vi.waitFor(() => expect(app.told()).toEqual([w.shared]), { timeout: 3_000 });
    expect(await status()).toBe("in-review");
    // In that computer's own window, too.
    openZerosDb().prepare("UPDATE workspaces SET status = 'done' WHERE id = ?").run(w.native(w.shared));
    await vi.waitFor(() => expect(w.priya.told()).toHaveLength(2), { timeout: 3_000 });
    expect(await status()).toBe("done");
    // The same again tells nobody.
    expect((await set("arun", "done")).ok).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 1_300));
    expect(w.priya.told()).toHaveLength(2);

    expect((await set("priya", "cancelled", w.own)).ok).toBe(false);
    for (const wrong of ["", "archived", "Done", "paused"]) expect(await set("arun", wrong), wrong).toMatchObject({ ok: false, reason: "invalid-params" });
    expect(w.services.port.setWorkspaceStatus!(randomUUID(), "done")).toBe(false);
    w.plane.publish({ members: [w.member("arun"), w.member("priya"), w.member("sam", { projects: [{ projectId: w.projectId, revision: 2, capabilities: ["read", "run-agent"], otherWorkspaces: true, workspaceLimit: null }] })] });
    await w.heard();
    expect(await set("sam", "backlog")).toMatchObject({ ok: false, reason: "capability-not-granted" });
    expect([await status(), await status(w.own)]).toEqual(["done", "in-progress"]);
  }, 60_000);
});

describe("a chat renamed from an app", () => {
  itDirectHost("keeps everything but its name, and never makes a chat", async () => {
    const w = await world(), chatId = await w.name("arun", w.shared, "First");
    const chats = async () => (await w.must<{ chats: { chatId: string; title: string | null; agentId: string }[] }>(w.read("priya", "chats.list", w.shared))).chats;
    const [before] = await chats(), rename = (who: Who, id: string, title: string, at = w.shared) => w.operate(who, "chats.rename", at, { chatId: id, title });
    expect(await rename("priya", chatId, "Second")).toEqual({ ok: true, result: { chatId, title: "Second" } });
    const [after] = await chats();
    expect(after).toEqual({ ...before, title: "Second", updatedAt: expect.any(Number) });
    // The same name again moves nothing.
    expect((await rename("priya", chatId, "Second")).ok).toBe(true);
    expect(await chats()).toEqual([after]);
    expect(await w.arun.title()).toBe("First");

    const unknown = randomUUID();
    expect(await rename("arun", unknown, "Nobody's")).toMatchObject({ ok: false, error: { code: "chat-not-in-workspace" } });
    expect(await rename("arun", chatId, "Moved", w.own)).toMatchObject({ ok: false, error: { code: "chat-not-in-workspace" } });
    for (const title of ["", " ", "Third ", "x".repeat(513)]) expect(await rename("arun", chatId, title), title).toMatchObject({ ok: false, reason: "invalid-params" });
    expect((await chats()).map(chat => chat.title)).toEqual(["Second"]);
    openZerosDb().prepare("UPDATE chats SET archived = 1 WHERE id = ?").run(chatId);
    expect(await rename("arun", chatId, "Closed")).toMatchObject({ ok: false, error: { code: "chat-not-in-workspace" } });
  }, 60_000);

  itDirectHost("names a workspace that has no name yet", async () => {
    const w = await world(), chatId = randomUUID();
    await w.must(w.operate("arun", "chats.upsert", w.shared, { chat: { chatId } }));
    expect(await w.arun.title()).toBeNull();
    expect((await w.operate("priya", "chats.rename", w.shared, { chatId, title: "Login" })).ok).toBe(true);
    expect([await w.arun.title(), w.seed().title]).toEqual(["Login", "Login"]);
  }, 60_000);
});
