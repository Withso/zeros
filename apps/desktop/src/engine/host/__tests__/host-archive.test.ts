import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteArchivedWorkspace, RemoteWorkspaceArchiveResult } from "@zeros/protocol/remote-archive";
import type { RemoteAccessFrame } from "@zeros/protocol/remote-authority";
import { HostExecutionBoundary } from "../../agents/containment/host-boundary";
import { sameArchiveCheckout } from "../../git/archive-loss";
import { openZerosDb } from "../../db";
import { getWorkspaceById, getWorkspaceLifecycle, getWorkspaceMeta, listWorkspaceLifecycles } from "../../git/state";
import { operation } from "../../transport/__tests__/remote-host-fixtures";
import { HostWorkspaceBindings } from "../bindings";
import { HostCredentialTripwire } from "../credential-sources";
import { HostWorkspaceAdmin } from "../workspace-removal";
import { git, peopleOnOneHost } from "./people-fixtures";
import { terminalProgram } from "./terminal-program";

if (process.platform === "win32") terminalProgram();
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

type Who = "arun" | "priya" | "sam";
type Listed = { workspaces: { workspaceId: string; mayArchive?: boolean }[]; archived?: RemoteArchivedWorkspace[] };
const wait = { timeout: 10_000, interval: 25 };
/** A path inside a script. A backslash means something else there. */
const inScript = (at: string) => at.replaceAll("\\", "/");

/** Arun's workspace, which Priya may use too. */
async function world() {
  const refresh = vi.spyOn(HostCredentialTripwire.prototype, "refresh").mockImplementation(() => {});
  cleanups.push(() => refresh.mockRestore());
  const host = await peopleOnOneHost(["arun", "priya", "sam"], clean => cleanups.push(clean));
  const id = await host.workspace("arun"), folder = host.checkout(id), native = host.native(id);
  await host.share("arun", id, "shared", ["priya"]);
  const archive = (who: Who, params: object = {}, at = id) => host.operate(who, "workspace.archive", at, params);
  const restore = (who: Who, at = id) => host.operate(who, "workspace.restore", at, {});
  const list = (who: Who, archived = true) => host.must<Listed>(host.read(who, "workspace.list", undefined, archived ? { archived: true } : {}));
  const publish = async (change: Partial<Record<Who, Parameters<typeof host.member>[1]>>) => {
    host.plane.publish({ members: (["arun", "priya", "sam"] as const).map(name => host.member(name, change[name])) });
    await host.heard();
  };
  const settings = (source: string) => writeFileSync(join(host.running.profile.layout.stateRoot, "settings.toml"), source);
  const permit = async () => {
    await publish({ arun: { fullTerminal: true }, priya: { fullTerminal: true } });
    for (const who of ["arun", "priya"] as const) host.db.prepare("INSERT INTO host_device_consents VALUES (?, 'full-terminal', 1, 0)").run(host.principals[who].controllerId);
  };
  /** A chat of theirs whose agent waits for an answer, so its turn goes on. */
  const works = async (who: Who) => {
    const chatId = randomUUID();
    await host.must(host.operate(who, "chats.upsert", id, { chat: { chatId, title: `${who}'s chat` } }));
    await host.must(host.operate(who, "AGENT_PROMPT", id, { chatId, prompt: "go" }));
    await vi.waitFor(() => expect(host.services.adapter.runsAgentIn(native)).toBe(true), wait);
    return chatId;
  };
  return { ...host, id, folder, own: native, archive, restore, list, publish, settings, permit, works };
}

const asked = (reply: Awaited<ReturnType<Awaited<ReturnType<typeof world>>["archive"]>>) => {
  if (!reply.ok) throw new Error(JSON.stringify(reply));
  const { ask } = reply.result as Extract<RemoteWorkspaceArchiveResult, { ask: unknown }>;
  return ask;
};

describe("a workspace archived from an app", () => {
  it("keeps the restored state without offering a script to somebody without permission", async () => {
    const w = await world();
    w.settings('[scripts]\nsetup="echo ready"\n');
    await w.must(w.archive("arun"));
    const back = await w.must(w.operate("arun", "workspace.restore", w.id, { includeSetup: true }));
    expect(back).not.toHaveProperty("setupRestoreId");
    expect(await w.must(w.read("priya", "workspace.setupInfo", w.id, { includeRestore: true })))
      .toMatchObject({ latest: null, setupRestoreId: expect.any(String) });
  });

  it("reports a failed setup to both people if the host cannot start the restored script", async () => {
    const w = await world();
    await w.permit();
    w.settings('[scripts]\nsetup="echo ready"\n');
    await w.must(w.archive("arun"));
    const back = await w.must<{ setupRestoreId: string }>(w.operate("arun", "workspace.restore", w.id, { includeSetup: true }));
    const prepare = vi.spyOn(HostExecutionBoundary.prototype, "prepare").mockRejectedValueOnce(new Error("unavailable"));
    try {
      expect(await w.operate("arun", "workspace.rerunSetup", w.id, { setupRestoreId: back.setupRestoreId }))
        .toMatchObject({ ok: false, error: { code: "script-dependency-missing" } });
    } finally {
      prepare.mockRestore();
    }
    for (const who of ["arun", "priya"] as const)
      expect(await w.must(w.read(who, "workspace.setupInfo", w.id, { includeRestore: true })))
        .toMatchObject({ latest: { state: "failed" } });
  });

  it("returns the saved setup offer when retrying a restore whose final note failed", async () => {
    const w = await world();
    await w.permit();
    w.settings('[scripts]\nsetup="echo ready"\n');
    await w.must(w.archive("arun"));
    const restore = () => w.operate("arun", "workspace.restore", w.id, { includeSetup: true });
    const db = openZerosDb();
    db.exec("CREATE TEMP TRIGGER refuse_finish BEFORE UPDATE ON workspace_meta WHEN NEW.key = 'host.archive.v1' AND NEW.value = '' BEGIN SELECT RAISE(ABORT, 'save failed'); END");
    try {
      expect(await restore()).toMatchObject({ ok: false, error: { code: "restore-failed" } });
    } finally {
      db.exec("DROP TRIGGER refuse_finish");
    }
    expect(getWorkspaceById(w.own)?.archivedAt).toBeNull();
    const setupRestoreId = getWorkspaceMeta(w.own, "setup.restore.v1");
    expect(setupRestoreId).toEqual(expect.any(String));
    expect(await restore()).toMatchObject({ ok: true, result: { setupRestoreId } });
  });

  it("shares the reset setup result and only accepts a restore offer once", async () => {
    const w = await world();
    await w.permit();
    w.settings('[scripts]\nsetup="echo ready"\n');
    const read = (who: Who) => w.must(w.read(who, "workspace.setupInfo", w.id, { includeRestore: true }));
    await w.must(w.operate("arun", "workspace.rerunSetup", w.id, {}));
    await vi.waitFor(async () => expect(await w.must(w.read("arun", "workspace.setupInfo", w.id, {})))
      .toMatchObject({ latest: { state: "passed" } }), wait);
    await w.must(w.archive("arun"));
    const back = await w.must<{ setupRestoreId: string }>(w.operate("arun", "workspace.restore", w.id, { includeSetup: true }));
    expect(back.setupRestoreId).toEqual(expect.any(String));
    const retry = () => w.must(w.operate("arun", "workspace.restore", w.id, { includeSetup: true }));
    expect(await retry()).toMatchObject({ setupRestoreId: back.setupRestoreId });
    for (const who of ["arun", "priya"] as const)
      expect(await read(who)).toEqual({ hasCommand: true, latest: null, setupRestoreId: back.setupRestoreId });
    expect(await w.must(w.read("arun", "workspace.setupInfo", w.id, {}))).toEqual({ hasCommand: true, latest: null });
    const run = () => w.must(w.operate("priya", "workspace.rerunSetup", w.id, { setupRestoreId: back.setupRestoreId }));
    expect(await run()).toMatchObject({ alreadyRunning: false });
    await vi.waitFor(async () => expect(await read("arun")).toMatchObject({ latest: { state: "passed" } }), wait);
    expect(await run()).toEqual({ alreadyRunning: true });
    expect(await retry()).not.toHaveProperty("setupRestoreId");
  });
  it("keeps the notes that Git ignores, and brings them back", async () => {
    const w = await world(), at = (name: string) => join(w.folder, ".context", name), plan = at("plan.md"), kept = join(w.running.profile.layout.root, "archived-contexts");
    const copies = () => readdirSync(kept, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith("plan.md")).map(name => readFileSync(join(kept, name), "utf8"));
    writeFileSync(join(w.folder, ".gitignore"), ".context/\n");
    git(w.folder, "add", ".gitignore"); git(w.folder, "commit", "-q", "-m", "ignore");
    mkdirSync(join(w.folder, ".context", "attachments"), { recursive: true });
    writeFileSync(at("attachments/picture.png"), "picture");
    writeFileSync(plan, "what the agent and I agreed on\n");
    // The saved work leaves these two out: as an account with umask 077 writes them, and a hidden one.
    writeFileSync(at("own.md"), "mine\n", { mode: 0o600 });
    writeFileSync(at(".draft.md"), "hidden\n");
    expect(await w.archive("arun")).toMatchObject({ ok: true });
    expect(copies()).toEqual(["what the agent and I agreed on\n"]);
    expect(await w.restore("arun")).toMatchObject({ ok: true });
    expect(["plan.md", "attachments/picture.png", "own.md", ".draft.md"].map(name => readFileSync(at(name), "utf8"))).toEqual(["what the agent and I agreed on\n", "picture", "mine\n", "hidden\n"]);
    // Notes that somebody deleted since stay deleted.
    rmSync(join(w.folder, ".context"), { recursive: true });
    expect(await w.archive("arun")).toMatchObject({ ok: true });
    expect(await w.restore("arun")).toMatchObject({ ok: true });
    expect([existsSync(plan), copies()]).toEqual([false, []]);
  }, 60_000);

  it("goes for everybody and comes back with its chats and what nobody committed", async () => {
    const w = await world(), apps = { arun: await w.connect("arun"), priya: await w.connect("priya") };
    const told = (who: "arun" | "priya") => apps[who].frames.filter(frame => frame.type === "access")
      .map(frame => { const { changed, removed } = frame as unknown as RemoteAccessFrame; return { changed: changed.map(row => row.workspaceId), removed }; });
    for (const who of ["arun", "priya"] as const) await apps[who].call("read", { request: { principal: w.principals[who], operation: "workspace.list" } });
    const chatId = randomUUID();
    await w.must(w.operate("arun", "chats.upsert", w.id, { chat: { chatId, title: "Fix the login" } }));
    writeFileSync(join(w.folder, "done.txt"), "committed\n");
    git(w.folder, "add", "."); git(w.folder, "commit", "-q", "-m", "work");
    writeFileSync(join(w.folder, "README.md"), "changed\n");
    writeFileSync(join(w.folder, "new.txt"), "never added\n");
    const { branch } = getWorkspaceById(w.own)!, commit = git(w.folder, "rev-parse", "HEAD");

    expect(await w.archive("arun")).toEqual({ ok: true, result: { workspaceId: w.id, archivedAt: expect.any(Number) } });
    expect(existsSync(w.folder)).toBe(false);
    expect(listWorkspaceLifecycles()).toEqual([]);
    for (const who of ["arun", "priya"] as const) await vi.waitFor(() => expect(told(who).at(-1)).toEqual({ changed: [], removed: [w.id] }), wait);
    // An app that never heard of archiving: the workspace is gone, and so is everything in it.
    expect(await w.list("arun", false)).toEqual({ workspaces: [] });
    for (const reply of [await w.read("arun", "chats.list", w.id), await w.operate("arun", "workspace.rename", w.id, { title: "Still here" }), await w.operate("priya", "AGENT_PROMPT", w.id, { chatId, prompt: "go" })])
      expect(reply).toMatchObject({ ok: false, reason: "unknown-workspace" });
    const row = { workspaceId: w.id, branch, title: "Fix the login", repository: { repositoryId: "web", name: expect.any(String) }, archivedAt: expect.any(Number), access: expect.objectContaining({ visibility: "shared" }) };
    expect(await w.list("arun")).toEqual({ workspaces: [], archived: [{ ...row, mayRestore: true }] });
    expect(await w.list("priya")).toEqual({ workspaces: [], archived: [{ ...row, mayRestore: false }] });
    expect(await w.list("sam")).toEqual({ workspaces: [], archived: [] });
    // Twice is once.
    expect(await w.archive("arun")).toMatchObject({ ok: true, result: { workspaceId: w.id } });

    expect(await w.restore("arun")).toEqual({ ok: true, result: { workspaceId: w.id, branch, conflicts: 0 } });
    for (const who of ["arun", "priya"] as const) await vi.waitFor(() => expect(told(who).at(-1)).toEqual({ changed: [w.id], removed: [] }), wait);
    expect([readFileSync(join(w.folder, "README.md"), "utf8"), readFileSync(join(w.folder, "new.txt"), "utf8"), git(w.folder, "rev-parse", "HEAD")]).toEqual(["changed\n", "never added\n", commit]);
    expect(await w.list("arun")).toMatchObject({ workspaces: [{ workspaceId: w.id, mayArchive: true }], archived: [] });
    expect(await w.list("priya")).toMatchObject({ workspaces: [{ workspaceId: w.id, mayArchive: false }] });
    expect(await w.read("priya", "chats.list", w.id)).toMatchObject({ ok: true, result: { chats: [{ chatId, title: "Fix the login" }] } });
    expect(await w.read("priya", "git.status", w.id)).toMatchObject({ ok: true });
    expect(await w.restore("arun")).toEqual({ ok: true, result: { workspaceId: w.id, branch, conflicts: 0 } });
  }, 60_000);

  it("is its owner's to archive and restore, and an administrator's", async () => {
    const w = await world(), own = await w.workspace("priya");
    expect(await w.archive("priya")).toMatchObject({ ok: false, error: { code: "archive-not-yours" } });
    expect(await w.archive("sam")).toMatchObject({ ok: false, reason: "unknown-workspace" });
    // An administrator, too, only sees what is shared with them.
    await w.publish({ priya: { role: "admin" }, sam: { role: "admin" } });
    expect(await w.archive("sam")).toMatchObject({ ok: false, reason: "unknown-workspace" });
    expect(await w.archive("priya")).toMatchObject({ ok: true });
    await w.publish({ arun: { projects: [{ projectId: w.projectId, revision: 2, capabilities: ["read"], otherWorkspaces: true, workspaceLimit: null }] } });
    expect(await w.restore("priya")).toMatchObject({ ok: false, error: { code: "archive-not-yours" } });
    expect(await w.restore("arun")).toMatchObject({ ok: false, reason: "capability-not-granted" });
    await w.publish({});
    expect(await w.restore("arun")).toMatchObject({ ok: true });
    expect(await w.archive("arun", {}, own)).toMatchObject({ ok: false, reason: "unknown-workspace" });
  }, 60_000);

  it("asks once, by name, while somebody else's agent works there, and never about one's own", async () => {
    const w = await world();
    await w.works("arun");
    const chatId = await w.works("priya");
    await w.must(w.operate("priya", "AGENT_PROMPT", w.id, { chatId, prompt: "and then this" }));
    const ask = asked(await w.archive("arun"));
    expect(ask).toEqual({ kind: "people", people: [{ person: { accountId: w.people.priya.accountId, name: "priya" }, agent: true }], confirm: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect([existsSync(w.folder), w.services.adapter.runsAgentIn(w.own)]).toEqual([true, true]);
    expect(asked(await w.archive("arun", { confirmed: ["0".repeat(64)] }))).toEqual(ask);
    expect(await w.archive("arun", { confirmed: [ask.confirm] })).toMatchObject({ ok: true, result: { archivedAt: expect.any(Number) } });
    expect([existsSync(w.folder), w.services.adapter.runsAgentIn(w.own)]).toEqual([false, false]);
    // What waited there is gone with it, and "Restore" starts nothing.
    await w.must(w.restore("arun"));
    expect(await w.read("priya", "chats.queue", w.id, { chatId })).toMatchObject({ ok: true, result: { waiting: [] } });
    // Her chat says that the turn ended, and doesn't look at work for ever.
    expect(w.db.prepare("SELECT kind FROM host_transcript WHERE chat_id = ? ORDER BY seq DESC LIMIT 1").pluck().get(chatId)).toBe("done");
    expect(w.services.adapter.runsAgentIn(w.own)).toBe(false);
  }, 60_000);

  it("asks while somebody else's script runs there, and says that it is no agent", async () => {
    const w = await world(), started = join(w.parent, "started"), ended = join(w.parent, "ended");
    w.settings(`[scripts]\nsetup="trap 'echo > ${inScript(ended)}; exit' TERM; echo > ${inScript(started)}; sleep 60 & wait"\n`);
    await w.permit();
    await w.must(w.operate("priya", "workspace.rerunSetup", w.id, {}));
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), wait);
    const ask = asked(await w.archive("arun"));
    expect(ask).toMatchObject({ kind: "people", people: [{ person: { name: "priya" }, agent: false }] });
    expect([existsSync(w.folder), existsSync(ended)]).toEqual([true, false]);
    expect(await w.archive("arun", { confirmed: [ask.confirm] })).toMatchObject({ ok: true, result: { archivedAt: expect.any(Number) } });
    // Windows ends a program without asking it first.
    expect([existsSync(w.folder), existsSync(ended)]).toEqual([false, process.platform !== "win32"]);
  }, 60_000);

  it("asks before work goes that only a submodule has", async () => {
    const w = await world(), library = join(w.parent, "library");
    mkdirSync(library);
    git(library, "init", "-q"); writeFileSync(join(library, "index.txt"), "one\n");
    git(library, "add", "."); git(library, "-c", "user.name=A", "-c", "user.email=a@example.invalid", "commit", "-q", "-m", "one");
    git(w.folder, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "library");
    git(w.folder, "commit", "-q", "-m", "library");
    writeFileSync(join(w.folder, "library", "index.txt"), "two\n");
    const ask = asked(await w.archive("arun"));
    expect(ask).toEqual({ kind: "submodules", names: ["library"], more: 0, confirm: expect.any(String) });
    expect(readFileSync(join(w.folder, "library", "index.txt"), "utf8")).toBe("two\n");
    expect(await w.archive("arun", { confirmed: [ask.confirm] })).toMatchObject({ ok: true, result: { archivedAt: expect.any(Number) } });
    expect(await w.restore("arun")).toMatchObject({ ok: true });
  }, 60_000);

  it("counts for no limit, and \"Restore\" says when there is no room", async () => {
    const w = await world(), limit = (workspaceLimit: number) => ({ arun: { projects: [{ projectId: w.projectId, revision: 2, capabilities: ["read", "edit", "create-workspace"] as const, otherWorkspaces: true, workspaceLimit }] } });
    await w.publish(limit(1) as never);
    expect(await w.operate("arun", "workspace.create", null, {})).toMatchObject({ ok: false, error: { code: "workspace-limit" } });
    await w.must(w.archive("arun"));
    const next = await w.workspace("arun");
    expect(await w.restore("arun")).toMatchObject({ ok: false, error: { code: "workspace-limit" } });
    expect(await w.list("arun")).toMatchObject({ workspaces: [{ workspaceId: next }], archived: [{ workspaceId: w.id }] });
    await w.must(w.archive("arun", {}, next));
    expect(await w.restore("arun")).toMatchObject({ ok: true });
  }, 60_000);

  it("asks before commits go that were never pushed, where the repository deletes its branch", async () => {
    const w = await world();
    w.settings("[git]\ndelete_branch_on_archive = true\n");
    writeFileSync(join(w.folder, "done.txt"), "committed\n");
    git(w.folder, "add", "."); git(w.folder, "commit", "-q", "-m", "work");
    const { branch } = getWorkspaceById(w.own)!, commit = git(w.folder, "rev-parse", "HEAD"), ask = asked(await w.archive("arun"));
    expect(ask).toEqual({ kind: "unpushed", confirm: expect.any(String) });
    expect(existsSync(w.folder)).toBe(true);
    // A commit after the question is a new question.
    git(w.folder, "commit", "-q", "--allow-empty", "-m", "more");
    const again = asked(await w.archive("arun", { confirmed: [ask.confirm] }));
    expect(again).toMatchObject({ kind: "unpushed" });
    git(w.folder, "reset", "-q", "--soft", commit);
    expect(await w.archive("arun", { confirmed: [ask.confirm] })).toMatchObject({ ok: true, result: { archivedAt: expect.any(Number) } });
    expect(git(w.repo, "branch", "--list", branch)).toBe("");
    expect(await w.restore("arun")).toEqual({ ok: true, result: { workspaceId: w.id, branch, conflicts: 0, branchWas: "missing" } });
    expect(git(w.folder, "rev-parse", "HEAD")).toBe(commit);
  }, 60_000);

  it("never comes back on a branch that a colleague made under its name", async () => {
    const w = await world(), other = await w.workspace("priya");
    w.settings("[git]\ndelete_branch_on_archive = true\n");
    const { branch } = getWorkspaceById(w.own)!;
    await w.must(w.archive("arun"));
    writeFileSync(join(w.checkout(other), "secret.txt"), "Priya's\n");
    const there = w.checkout(other), own = getWorkspaceById(w.native(other))!.branch;
    git(there, "add", "."); git(there, "commit", "-q", "-m", "hers");
    expect(await w.operate("priya", "git.createBranch", other, { name: branch, expectedHead: git(there, "rev-parse", "HEAD") })).toMatchObject({ ok: true });
    git(there, "checkout", "-q", own);
    expect(await w.restore("arun")).toMatchObject({ ok: false, error: { code: "restore-branch-taken" } });
    git(w.repo, "branch", "-q", "-D", branch);
    expect(await w.restore("arun")).toMatchObject({ ok: true });
    expect(existsSync(join(w.folder, "secret.txt"))).toBe(false);
  }, 60_000);

  it("stays as it is while somebody else's lock keeps Git from letting it go", async () => {
    const w = await world(), locked = join(git(w.folder, "rev-parse", "--absolute-git-dir"), "locked");
    writeFileSync(join(w.folder, "new.txt"), "never added\n");
    expect(readFileSync(locked, "utf8")).toBe("Zeros workspace\n");
    writeFileSync(locked, "on a USB disk\n");
    expect(await w.archive("arun")).toMatchObject({ ok: false, error: { code: "archive-locked" } });
    expect([readFileSync(join(w.folder, "new.txt"), "utf8"), readFileSync(locked, "utf8"), listWorkspaceLifecycles()]).toEqual(["never added\n", "on a USB disk\n", []]);
    expect(await w.list("arun")).toMatchObject({ workspaces: [{ workspaceId: w.id }], archived: [] });
    git(w.repo, "worktree", "unlock", w.folder);
    expect([await w.archive("arun"), await w.restore("arun")]).toMatchObject([{ ok: true }, { ok: true }]);
    expect(readFileSync(locked, "utf8")).toBe("Zeros workspace\n");
  }, 60_000);

  it("takes an \"Undo\" while it still runs, and one that comes twice", async () => {
    const w = await world(), [first, second, undo] = await Promise.all([w.archive("arun"), w.archive("arun"), w.restore("arun")]);
    expect([first.ok, second.ok, undo.ok]).toEqual([true, true, true]);
    expect([existsSync(w.folder), getWorkspaceById(w.own)!.archivedAt]).toEqual([true, null]);
    expect(await w.list("arun")).toMatchObject({ workspaces: [{ workspaceId: w.id }], archived: [] });
  }, 60_000);
});

describe("the repository's archive script on a computer", () => {
  it("runs for whoever may run its setup, and is left out for others", async () => {
    const w = await world(), log = join(w.parent, "archived");
    w.settings(`[scripts]\narchive="node -p 'process.cwd()' >> ${inScript(log)}"\n`);
    expect(await w.archive("arun")).toEqual({ ok: true, result: { workspaceId: w.id, archivedAt: expect.any(Number), script: "not-allowed" } });
    expect(existsSync(log)).toBe(false);
    await w.must(w.restore("arun"));
    await w.permit();
    expect(await w.archive("arun")).toEqual({ ok: true, result: { workspaceId: w.id, archivedAt: expect.any(Number) } });
    expect(readFileSync(log, "utf8")).toBe(`${w.folder}\n`);
    await w.must(w.restore("arun"));
    w.settings(`[scripts]\narchive="echo no >> ${inScript(log)}; exit 3"\n`);
    expect(await w.archive("arun")).toMatchObject({ ok: true, result: { script: "failed" } });
    expect(readFileSync(log, "utf8")).toBe(`${w.folder}\nno\n`);
  }, 90_000);

  it("stops the archive where the repository needs it", async () => {
    const w = await world();
    w.settings('[scripts]\narchive="exit 3"\narchive_required=true\n');
    expect(await w.archive("arun")).toMatchObject({ ok: false, error: { code: "archive-script-required" } });
    await w.permit();
    writeFileSync(join(w.folder, "new.txt"), "still here\n");
    expect(await w.archive("arun")).toMatchObject({ ok: false, error: { code: "archive-script-failed" } });
    // It goes on as before, for everybody.
    expect(readFileSync(join(w.folder, "new.txt"), "utf8")).toBe("still here\n");
    expect(await w.list("priya")).toMatchObject({ workspaces: [{ workspaceId: w.id }], archived: [] });
    expect([listWorkspaceLifecycles(), getWorkspaceMeta(w.own, "host.archive.v1")]).toEqual([[], ""]);
    w.settings('[scripts]\narchive="true"\narchive_required=true\n');
    expect(await w.archive("arun")).toEqual({ ok: true, result: { workspaceId: w.id, archivedAt: expect.any(Number) } });
  }, 90_000);

  it("leaves the workspace as it was when the computer went down while it ran and the repository needs it", async () => {
    const w = await world(), started = join(w.parent, "started");
    w.settings(`[scripts]\narchive="echo >> ${inScript(started)}; sleep 60"\narchive_required=true\narchive_timeout_seconds=120\n`);
    await w.permit();
    writeFileSync(join(w.folder, "new.txt"), "still here\n");
    const archived = w.archive("arun");
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), wait);
    expect([getWorkspaceLifecycle(w.own)?.operation, JSON.parse(getWorkspaceMeta(w.own, "host.archive.v1")!)]).toEqual(["archive", { step: "archive", at: expect.any(Number) }]);
    // What a computer that loses its power now would find.
    const file = join(w.running.profile.layout.dataDir, "zeros.db"), kept = join(w.parent, "kept.db");
    openZerosDb().prepare("VACUUM INTO ?").run(kept);
    await w.running.stop();
    await archived.catch(() => undefined);
    for (const beside of ["-wal", "-shm"]) rmSync(file + beside, { force: true });
    copyFileSync(kept, file);
    const next = await w.boot();
    cleanups.push(() => next.stop());
    expect([listWorkspaceLifecycles(), getWorkspaceMeta(w.own, "host.archive.v1")]).toEqual([[], ""]);
    expect([readFileSync(join(w.folder, "new.txt"), "utf8"), readFileSync(started, "utf8")]).toEqual(["still here\n", "\n"]);
    expect(await next.services.adapter.read(w.principals.arun, { principal: w.principals.arun, operation: "workspace.list", params: { archived: true } })).toMatchObject({ ok: true, result: { workspaces: [{ workspaceId: w.id }], archived: [] } });
  }, 60_000);

  it("ends with the computer, which then waits for nothing", async () => {
    const w = await world(), started = join(w.parent, "started");
    w.settings(`[scripts]\narchive="echo > ${inScript(started)}; sleep 60"\narchive_timeout_seconds=120\n`);
    await w.permit();
    const sent = operation(w.principals.arun, "workspace.archive", { kind: "workspace", hostId: w.hostId, workspaceId: w.id }, {});
    const client = await w.connect("arun");
    client.send({ type: "operate", id: "archive", ...sent });
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), wait);
    expect(w.services.adapter.idleForUpdate()).toBe(false);
    const from = Date.now();
    await w.running.stop();
    expect(Date.now() - from).toBeLessThan(20_000);
    expect(existsSync(w.folder)).toBe(false);
    const next = await w.boot();
    cleanups.push(() => next.stop());
    expect(await next.services.adapter.status(w.principals.arun, sent.request, sent.params)).toMatchObject({ ok: true, result: { state: "succeeded", result: { workspaceId: w.id, script: "failed" } } });
  }, 60_000);
});

describe("the owner's commands for an archived workspace", () => {
  it("keep what was never committed unless told otherwise", async () => {
    const w = await world();
    writeFileSync(join(w.folder, "new.txt"), "never added\n");
    await w.must(w.archive("arun"));
    const generation = 1, options = { deleteBranch: false, discardChanges: false };
    const admin = new HostWorkspaceAdmin({ bindings: new HostWorkspaceBindings(w.db), identity: w.running.profile.identity, port: w.services.port as never });
    expect(admin.retire(w.id, generation)).toBe(true);
    expect(await admin.remove(w.id, generation, options)).toEqual({ state: "dirty" });
    expect(await admin.remove(w.id, generation, { ...options, discardChanges: true })).toMatchObject({ state: "removed" });
    expect(getWorkspaceById(w.own)).toBeNull();
  }, 60_000);
});

it("accepts Git's Windows separators only for the exact checkout on Windows", () => {
  const cwd = "C:\\work\\backend";
  expect(sameArchiveCheckout("C:/work/backend", cwd, "win32")).toBe(true);
  expect(sameArchiveCheckout(cwd, cwd, "win32")).toBe(true);
  for (const other of ["C:/work/other", "D:/work/backend", "C:/Work/backend", "C:/work/./backend"]) {
    expect(sameArchiveCheckout(other, cwd, "win32")).toBe(false);
  }
  for (const platform of ["darwin", "linux"] as const) {
    expect(sameArchiveCheckout("/work/a/b", "/work/a\\b", platform)).toBe(false);
    expect(sameArchiveCheckout("/work/a\\b", "/work/a\\b", platform)).toBe(true);
  }
});

it.each(["inside (native path)", "inside (Git path)", "inside (file URL)", "outside", "none"])(
  "checks whether a clean nested commit survives archive, remote: %s", async remote => {
    const w = await world(), name = remote === "inside (Git path)" ? "packages/backend" : "backend";
    const checkout = join(w.folder, name);
    git(w.folder, "init", "-q", "-b", "main", name);
    writeFileSync(join(checkout, "own"), "mine");
    git(checkout, "add", "own");
    git(checkout, "commit", "-qm", "first");
    const head = git(checkout, "rev-parse", "HEAD");
    // Keep the internal copy in Git metadata so a second repository can't itself trigger the question.
    const copy = join(remote === "outside" ? w.parent : join(checkout, ".git"), "copy.git");
    if (remote !== "none") {
      git(checkout, "init", "-q", "--bare", copy);
      const url = remote === "inside (file URL)" ? pathToFileURL(copy).href : remote === "inside (Git path)" ? inScript(copy) : copy;
      git(checkout, "remote", "add", "origin", url);
      git(checkout, "push", "-qu", "origin", "main");
      expect(git(checkout, "remote", "get-url", "--all", "origin")).toBe(url);
      expect(git(checkout, "rev-parse", "refs/remotes/origin/main")).toBe(head);
    }
    expect(git(checkout, "status", "--porcelain")).toBe("");
    const reply = await w.archive("arun", { details: true });
    if (remote === "outside") {
      expect(reply).toMatchObject({ ok: true, result: { archivedAt: expect.any(Number) } });
      expect(existsSync(w.folder)).toBe(false);
      expect(git(copy, "rev-parse", "refs/heads/main")).toBe(head);
    } else {
      expect(asked(reply)).toMatchObject({ kind: "submodules", names: [name], loss: { files: 0, commits: 1, unchecked: 0 } });
      expect(git(checkout, "rev-parse", "HEAD")).toBe(head);
    }
  }, 60_000,
);

it("asks old and new clients about an ignored checkout before anything stops", async () => {
  const w = await world();
  git(w.folder, "init", "-q", "backend");
  writeFileSync(join(w.folder, "backend/own"), "mine");
  writeFileSync(join(w.folder, ".gitignore"), "backend/\n");
  const old = asked(await w.archive("arun"));
  expect(old).toMatchObject({ kind: "submodules", names: ["backend"] });
  expect(old).not.toHaveProperty("loss");
  const detailed = asked(await w.archive("arun", { details: true }));
  expect(detailed).toMatchObject({ kind: "submodules", names: ["backend"], loss: { files: 1, commits: 0 } });
  expect(readFileSync(join(w.folder, "backend/own"), "utf8")).toBe("mine");
  expect(await w.archive("arun", { details: true, confirmed: [detailed.confirm] })).toMatchObject({ ok: true, result: { archivedAt: expect.any(Number) } });
});

it("runs the archive script only once when it creates work requiring an answer", async () => {
  const w = await world(), log = join(w.parent, "count");
  await w.permit();
  w.settings(`[scripts]\narchive="echo run >> ${inScript(log)}; git init -q backend; echo work > backend/new"\n`);
  const first = asked(await w.archive("arun", { details: true }));
  expect(first).toMatchObject({ kind: "submodules", names: ["backend"], loss: { files: 1, unchecked: 0 } });
  expect(readFileSync(join(w.folder, "backend/new"), "utf8").trim()).toBe("work");
  await w.must(w.archive("arun", { details: true, confirmed: [first.confirm] }));
  expect(readFileSync(log, "utf8")).toBe("run\n");
}, 60_000);

it.each(["restart", "dismissal", "more work"])("handles the archive script after %s on the host", async change => {
  const w = await world(), log = join(w.parent, "count");
  await w.permit();
  w.settings(`[scripts]\narchive="echo run >> ${inScript(log)}; git init -q backend; echo work > backend/new"\n`);
  const first = asked(await w.archive("arun", { details: true }));
  expect(first).toMatchObject({ kind: "submodules", loss: { files: 1 } });
  let host = w.running;
  if (change === "restart") {
    await host.stop();
    vi.resetModules();
    await import("../../transport/__tests__/pipe-on-windows");
    host = await w.boot(await import("../serve"));
    cleanups.push(() => host.stop());
  }
  const archive = (confirmed: string[], checkOnly = false) => {
    const principal = w.principals.arun;
    const sent = operation(principal, "workspace.archive", { kind: "workspace", hostId: w.hostId, workspaceId: w.id },
      { details: true, ...(confirmed.length && { confirmed }), ...(checkOnly && { checkOnly }) });
    return host.services.adapter.operate(principal, sent.request, sent.params);
  };
  let confirm = first.confirm;
  if (change === "dismissal") expect(asked(await archive([], true))).toMatchObject({ confirm });
  if (change === "more work") {
    writeFileSync(join(w.folder, "backend", "more"), "also mine");
    const second = asked(await archive([confirm], true));
    expect(second).toMatchObject({ kind: "submodules", loss: { files: 2 } });
    expect(second.confirm).not.toBe(confirm);
    confirm = second.confirm;
  }
  expect(await archive([confirm], true)).toMatchObject({ ok: true, result: { checked: true } });
  expect(await archive([confirm])).toMatchObject({ ok: true, result: { archivedAt: expect.any(Number) } });
  expect(readFileSync(log, "utf8")).toBe(change === "dismissal" ? "run\nrun\n" : "run\n");
}, 60_000);

it("checks a remote workspace while it stays open", async () => {
  const w = await world();
  expect(await w.archive("arun", { details: true, checkOnly: true })).toMatchObject({ ok: true, result: { checked: true } });
  expect(existsSync(w.folder)).toBe(true);
  expect(getWorkspaceLifecycle(w.own)).toBeNull();
});
