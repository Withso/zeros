import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { openZerosDb, setZerosDbPathForTesting } from "../index";
import {
  ackMcpChatNotices,
  addMcpAccount,
  clearMcpAccountForRepo,
  getMcpServer,
  insertMcpServer,
  listMcpAccountRepos,
  listMcpAccounts,
  listMcpServers,
  listPendingMcpChatNotices,
  mcpAccountForRepo,
  McpStoreError,
  mcpServerIdsExcludedInRepo,
  listMcpServerExclusions,
  moveMcpRepository,
  recordMcpChatNotice,
  removeMcpAccount,
  restoreMcpServer,
  setDefaultMcpAccount,
  setMcpAccountForRepo,
  setMcpAccountRepos,
  setMcpServerUsedInRepo,
  setMcpServerNewReposUsed,
  mcpServerIdsWithNewReposOff,
  mcpServerIdsOffInRepo,
  softDeleteMcpServer,
  updateMcpServer,
  type McpServerInput,
} from "../mcp-servers";

const SENTINEL = "${zeros.secret}";
const dirs: string[] = [];

function freshDb(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-mcp-db-"));
  dirs.push(dir);
  setZerosDbPathForTesting(path.join(dir, "zeros.db"));
}

afterEach(() => {
  setZerosDbPathForTesting(null);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function http(name: string, extra: Partial<McpServerInput> = {}): McpServerInput {
  return { name, transport: "http", url: "https://mcp.example.test/mcp", source: "added", ...extra };
}

function errorCode(work: () => unknown): string | undefined {
  try {
    work();
  } catch (error) {
    return error instanceof McpStoreError ? error.code : `unexpected:${String(error)}`;
  }
  return undefined;
}

describe("This computer MCP servers", () => {
  it("round-trips a server and lists only live rows", () => {
    freshDb();
    const stdio = insertMcpServer({
      name: "Files",
      transport: "stdio",
      command: "files-mcp",
      args: ["--root", "."],
      env: { LOG_LEVEL: "debug", API_TOKEN: SENTINEL },
      toolPermissions: { tools: { delete_file: "off" } },
      source: "imported:user",
    });
    expect(stdio).toMatchObject({
      name: "Files",
      transport: "stdio",
      command: "files-mcp",
      args: ["--root", "."],
      env: { LOG_LEVEL: "debug", API_TOKEN: SENTINEL },
      auth: "none",
      enabled: true,
      repoId: null,
      toolPermissions: { tools: { delete_file: "off" } },
      version: 1,
      deletedAt: null,
    });
    expect(stdio.id).toMatch(/^[0-9a-f-]{36}$/);
    const remote = insertMcpServer(http("Linear", { auth: "oauth", oauthScopes: ["read"] }));
    expect(getMcpServer(remote.id)).toEqual(remote);
    expect(listMcpServers().map((s) => s.name)).toEqual(["Files", "Linear"]);
    softDeleteMcpServer(remote.id);
    expect(listMcpServers().map((s) => s.name)).toEqual(["Files"]);
    expect(getMcpServer(remote.id)).toBeNull();
    expect(getMcpServer(remote.id, { includeDeleted: true })?.deletedAt).toEqual(expect.any(String));
  });

  it("keeps names unique among live rows per repository, and a removed server frees its name", () => {
    freshDb();
    const first = insertMcpServer(http("Linear"));
    expect(errorCode(() => insertMcpServer(http("linear")))).toBe("NAME_TAKEN");
    // A repository-only row may share a This computer name; two in one repository may not.
    const repoRow = insertMcpServer(http("Linear", { repoId: "proj_aaaaaaaaaaaa" }));
    expect(errorCode(() => insertMcpServer(http("LINEAR", { repoId: "proj_aaaaaaaaaaaa" })))).toBe("NAME_TAKEN");
    insertMcpServer(http("Linear", { repoId: "proj_bbbbbbbbbbbb" }));
    expect(listMcpServers({ repoId: "proj_aaaaaaaaaaaa" }).map((s) => s.id)).toEqual([first.id, repoRow.id]);
    expect(listMcpServers({ repoId: null }).map((s) => s.id)).toEqual([first.id]);

    // Renaming onto a taken name is refused too.
    const other = insertMcpServer(http("GitHub"));
    expect(errorCode(() => updateMcpServer(other.id, other.version, { name: "linear" }))).toBe("NAME_TAKEN");

    softDeleteMcpServer(first.id);
    const replacement = insertMcpServer(http("Linear"));
    // Undo cannot take the name back while a live row holds it; it can under a new one.
    expect(errorCode(() => restoreMcpServer(first.id))).toBe("NAME_TAKEN");
    const restored = restoreMcpServer(first.id, { name: "Linear (old)" });
    expect(restored).toMatchObject({ name: "Linear (old)", deletedAt: null });
    expect(listMcpServers({ repoId: null }).map((s) => s.id).sort()).toEqual([first.id, other.id, replacement.id].sort());
  });

  it("updates with an optimistic version and rejects a stale one", () => {
    freshDb();
    const server = insertMcpServer(http("Linear"));
    const next = updateMcpServer(server.id, 1, { enabled: false, toolPermissions: { defaults: { write: "ask" } } });
    expect(next).toMatchObject({ version: 2, enabled: false, toolPermissions: { defaults: { write: "ask" } } });
    expect(errorCode(() => updateMcpServer(server.id, 1, { enabled: true }))).toBe("STALE_VERSION");
    expect(errorCode(() => softDeleteMcpServer(server.id, 1))).toBe("STALE_VERSION");
    expect(errorCode(() => updateMcpServer("00000000-0000-4000-8000-000000000000", 1, {}))).toBe("NOT_FOUND");
    const removed = softDeleteMcpServer(server.id, 2);
    expect(removed.version).toBe(3);
    expect(errorCode(() => updateMcpServer(server.id, 3, { enabled: true }))).toBe("NOT_FOUND");
    expect(restoreMcpServer(server.id).version).toBe(4);
  });

  it("refuses invalid shapes and tool permissions", () => {
    freshDb();
    expect(errorCode(() => insertMcpServer({ name: "x", transport: "stdio", source: "added" }))).toBe("INVALID");
    expect(errorCode(() => insertMcpServer(http("  ")))).toBe("INVALID");
    expect(errorCode(() => insertMcpServer(http("x", { id: "not-a-uuid" })))).toBe("INVALID");
    expect(
      errorCode(() => insertMcpServer(http("x", { toolPermissions: { tools: { a: "sometimes" as "ask" } } }))),
    ).toBe("INVALID");
  });
});

describe("MCP secret guard", () => {
  it("accepts values that only refer to variables, except under a brokered header name", () => {
    freshDb();
    insertMcpServer(http("refs", { headers: { Authorization: "Bearer ${GITHUB_TOKEN}" }, env: { TOKEN: "${TOKEN}" } }));
    expect(errorCode(() => insertMcpServer(http("mixed", { env: { TOKEN: "x${TOKEN}" } })))).toBe("SECRET_VALUE");
    expect(
      errorCode(() => insertMcpServer(http("brokered", { headerNames: ["Authorization"], headers: { Authorization: "Bearer ${TOKEN}" } }))),
    ).toBe("SECRET_VALUE");
  });

  it("rejects literal values for secret-looking env and header names", () => {
    freshDb();
    expect(errorCode(() => insertMcpServer(http("a", { headers: { Authorization: "Bearer abc" } })))).toBe("SECRET_VALUE");
    expect(errorCode(() => insertMcpServer(http("b", { env: { GITHUB_TOKEN: "ghp_x" } })))).toBe("SECRET_VALUE");
    expect(
      errorCode(() =>
        insertMcpServer(
          http("c", { auth: "header", headerName: "X-Org", headers: { "X-Org": "literal" } }),
        ),
      ),
    ).toBe("SECRET_VALUE");
    expect(
      errorCode(() => insertMcpServer(http("d", { headerNames: ["X-Tenant"], headers: { "X-Tenant": "acme" } }))),
    ).toBe("SECRET_VALUE");
    const ok = insertMcpServer(
      http("e", { headers: { Authorization: SENTINEL, Accept: "application/json" }, env: { REGION: "eu" } }),
    );
    expect(errorCode(() => updateMcpServer(ok.id, ok.version, { env: { API_KEY: "plain" } }))).toBe("SECRET_VALUE");
    // The message names the key, never the value.
    try {
      insertMcpServer(http("f", { env: { DB_PASSWORD: "hunter2-value" } }));
    } catch (error) {
      expect(String(error)).toContain("DB_PASSWORD");
      expect(String(error)).not.toContain("hunter2-value");
    }
    const raw = openZerosDb().prepare("SELECT env_json, headers_json FROM mcp_servers").all();
    expect(JSON.stringify(raw)).not.toMatch(/Bearer abc|ghp_x|plain|hunter2/);
  });
});

describe("MCP accounts", () => {
  it("keeps exactly one default account per server", () => {
    freshDb();
    const server = insertMcpServer(http("Linear", { auth: "oauth" }));
    const work = addMcpAccount(server.id, { label: "Work" });
    expect(work.isDefault).toBe(true);
    const home = addMcpAccount(server.id, { label: "Home" });
    expect(home.isDefault).toBe(false);
    setDefaultMcpAccount(home.id);
    expect(listMcpAccounts(server.id).map((a) => [a.label, a.isDefault])).toEqual([
      ["Work", false],
      ["Home", true],
    ]);
    const third = addMcpAccount(server.id, { label: "Side", makeDefault: true });
    expect(listMcpAccounts(server.id).filter((a) => a.isDefault).map((a) => a.id)).toEqual([third.id]);
    // Removing the default promotes the oldest remaining account.
    removeMcpAccount(third.id);
    expect(listMcpAccounts(server.id).filter((a) => a.isDefault).map((a) => a.label)).toEqual(["Work"]);
    // The database refuses a second default even if code forgets.
    expect(() =>
      openZerosDb().prepare("UPDATE mcp_accounts SET is_default = 1 WHERE server_id = ?").run(server.id),
    ).toThrow(/UNIQUE/);
  });

  it("maps one account per server per repository", () => {
    freshDb();
    const linear = insertMcpServer(http("Linear", { auth: "oauth" }));
    const github = insertMcpServer(http("GitHub", { auth: "oauth" }));
    const work = addMcpAccount(linear.id, { label: "Work" });
    const home = addMcpAccount(linear.id, { label: "Home" });
    const gh = addMcpAccount(github.id, { label: "gh" });
    const repo = "proj_aaaaaaaaaaaa";

    expect(mcpAccountForRepo(linear.id, repo)?.id).toBe(work.id); // default
    setMcpAccountForRepo(home.id, repo);
    setMcpAccountForRepo(gh.id, repo); // another server's account doesn't displace Linear's
    expect(mcpAccountForRepo(linear.id, repo)?.id).toBe(home.id);
    setMcpAccountForRepo(work.id, repo); // takes over from Home
    expect(listMcpAccountRepos(linear.id)).toEqual([{ serverId: linear.id, repoId: repo, accountId: work.id }]);
    expect(listMcpAccountRepos(github.id)).toEqual([{ serverId: github.id, repoId: repo, accountId: gh.id }]);

    // The checklist sets exactly these repositories for Home.
    setMcpAccountRepos(home.id, [repo, "proj_bbbbbbbbbbbb"]);
    expect(listMcpAccountRepos(linear.id).map((r) => [r.repoId, r.accountId])).toEqual([
      [repo, home.id],
      ["proj_bbbbbbbbbbbb", home.id],
    ]);
    setMcpAccountRepos(home.id, ["proj_bbbbbbbbbbbb"]);
    expect(mcpAccountForRepo(linear.id, repo)?.id).toBe(work.id);

    clearMcpAccountForRepo(linear.id, "proj_bbbbbbbbbbbb");
    expect(listMcpAccountRepos(linear.id)).toEqual([]);

    // The schema itself refuses a second account for the same server and repository.
    setMcpAccountForRepo(home.id, repo);
    expect(() =>
      openZerosDb()
        .prepare("INSERT INTO mcp_account_repos (server_id, repo_id, account_id) VALUES (?, ?, ?)")
        .run(linear.id, repo, work.id),
    ).toThrow(/UNIQUE|PRIMARY KEY/);
    // …and an account mapped under a server it doesn't belong to.
    expect(() =>
      openZerosDb()
        .prepare("INSERT INTO mcp_account_repos (server_id, repo_id, account_id) VALUES (?, ?, ?)")
        .run(github.id, "proj_cccccccccccc", work.id),
    ).toThrow(/FOREIGN KEY/);

    // Removing an account drops its repository choices; the repository falls back to the default.
    removeMcpAccount(home.id);
    expect(listMcpAccountRepos(linear.id)).toEqual([]);
    expect(mcpAccountForRepo(linear.id, repo)?.id).toBe(work.id);
    expect(errorCode(() => setMcpAccountForRepo(home.id, repo))).toBe("NOT_FOUND");
  });

  it("keeps accounts and choices across a soft delete so Undo brings them back", () => {
    freshDb();
    const server = insertMcpServer(http("Linear", { auth: "oauth" }));
    const account = addMcpAccount(server.id, { label: "Work" });
    setMcpAccountForRepo(account.id, "proj_aaaaaaaaaaaa");
    setMcpServerUsedInRepo(server.id, "proj_bbbbbbbbbbbb", false);
    softDeleteMcpServer(server.id);
    restoreMcpServer(server.id);
    expect(listMcpAccounts(server.id).map((a) => a.id)).toEqual([account.id]);
    expect(listMcpAccountRepos(server.id)).toHaveLength(1);
    expect(listMcpServerExclusions(server.id)).toEqual(["proj_bbbbbbbbbbbb"]);
  });
});

describe("MCP Used in exclusions", () => {
  it("turns a server off for one repository only", () => {
    freshDb();
    const linear = insertMcpServer(http("Linear"));
    const github = insertMcpServer(http("GitHub"));
    setMcpServerUsedInRepo(linear.id, "proj_aaaaaaaaaaaa", false);
    setMcpServerUsedInRepo(linear.id, "proj_aaaaaaaaaaaa", false); // idempotent
    setMcpServerUsedInRepo(github.id, "proj_bbbbbbbbbbbb", false);
    expect(mcpServerIdsExcludedInRepo("proj_aaaaaaaaaaaa")).toEqual([linear.id]);
    expect(listMcpServerExclusions(linear.id)).toEqual(["proj_aaaaaaaaaaaa"]);
    setMcpServerUsedInRepo(linear.id, "proj_aaaaaaaaaaaa", true);
    expect(mcpServerIdsExcludedInRepo("proj_aaaaaaaaaaaa")).toEqual([]);
    expect(errorCode(() => setMcpServerUsedInRepo("00000000-0000-4000-8000-000000000000", "proj_a", false))).toBe(
      "NOT_FOUND",
    );
  });
});

describe("MCP Used in: new repositories", () => {
  it("keeps a server in the repositories named when new repositories go off, and out of ones added later", () => {
    freshDb();
    const linear = insertMcpServer(http("Linear"));
    setMcpServerUsedInRepo(linear.id, "proj_bbbbbbbbbbbb", false);
    setMcpServerNewReposUsed(linear.id, false, ["proj_aaaaaaaaaaaa", "proj_bbbbbbbbbbbb"]);
    expect(mcpServerIdsWithNewReposOff()).toEqual([linear.id]);
    expect(mcpServerIdsOffInRepo("proj_aaaaaaaaaaaa")).toEqual([]);
    // An excluded repository stays out; one added later starts without it.
    expect(mcpServerIdsOffInRepo("proj_bbbbbbbbbbbb")).toEqual([linear.id]);
    expect(mcpServerIdsOffInRepo("proj_cccccccccccc")).toEqual([linear.id]);
    // A repeated choice keeps the first names.
    setMcpServerNewReposUsed(linear.id, false, ["proj_dddddddddddd"]);
    expect(mcpServerIdsOffInRepo("proj_dddddddddddd")).toEqual([linear.id]);
    // Turning a repository on names it; off again leaves it out after new repositories go on.
    setMcpServerUsedInRepo(linear.id, "proj_cccccccccccc", true);
    expect(mcpServerIdsOffInRepo("proj_cccccccccccc")).toEqual([]);
    setMcpServerUsedInRepo(linear.id, "proj_aaaaaaaaaaaa", false);
    setMcpServerNewReposUsed(linear.id, true);
    expect(mcpServerIdsWithNewReposOff()).toEqual([]);
    expect(mcpServerIdsOffInRepo("proj_aaaaaaaaaaaa")).toEqual([linear.id]);
    expect(mcpServerIdsOffInRepo("proj_eeeeeeeeeeee")).toEqual([]);
    expect(errorCode(() => setMcpServerNewReposUsed("00000000-0000-4000-8000-000000000000", false))).toBe("NOT_FOUND");
  });

  it("survives a soft delete, so Undo brings it back", () => {
    freshDb();
    const server = insertMcpServer(http("Linear"));
    setMcpServerNewReposUsed(server.id, false, ["proj_aaaaaaaaaaaa"]);
    softDeleteMcpServer(server.id);
    restoreMcpServer(server.id);
    expect(mcpServerIdsWithNewReposOff()).toEqual([server.id]);
    expect(mcpServerIdsOffInRepo("proj_aaaaaaaaaaaa")).toEqual([]);
  });
});

describe("MCP rows of a moved repository", () => {
  it("move to the new repository id, keeping what the new id already has", () => {
    freshDb();
    const docs = insertMcpServer(http("docs", { repoId: "proj_old" }));
    const clash = insertMcpServer(http("search", { repoId: "proj_old" }));
    const kept = insertMcpServer(http("search", { repoId: "proj_new" }));
    const shared = insertMcpServer(http("tracker"));
    const account = addMcpAccount(shared.id, {});
    setMcpAccountForRepo(account.id, "proj_old");
    setMcpServerUsedInRepo(shared.id, "proj_old", false);

    expect(moveMcpRepository("proj_old", "proj_new")).toEqual({ removed: [{ id: clash.id, name: "search" }] });
    expect(getMcpServer(docs.id)?.repoId).toBe("proj_new");
    expect(getMcpServer(kept.id)?.repoId).toBe("proj_new");
    expect(listMcpAccountRepos(shared.id).map((row) => row.repoId)).toEqual(["proj_new"]);
    expect(listMcpServerExclusions(shared.id)).toEqual(["proj_new"]);
    // The clashing server is not left on the old id, which nothing lists: it is removed under the new id, as a
    // remove is, so a restore brings it back there under another name.
    expect(getMcpServer(clash.id)).toBeNull();
    const removed = getMcpServer(clash.id, { includeDeleted: true });
    // Removed, then moved: each is a change of its own.
    expect(removed).toMatchObject({ repoId: "proj_new", version: clash.version + 2 });
    expect(removed?.deletedAt).not.toBeNull();
    expect(listMcpServers({ repoId: "proj_old", includeDeleted: true }).filter((row) => row.repoId === "proj_old")).toEqual([]);
    expect(errorCode(() => restoreMcpServer(clash.id))).toBe("NAME_TAKEN");
    expect(restoreMcpServer(clash.id, { name: "search (moved)" })).toMatchObject({ repoId: "proj_new", deletedAt: null });
  });

  it("drops the old id's choices the new id already has, so a checkout later at the old path starts clean", () => {
    freshDb();
    const shared = insertMcpServer(http("tracker"));
    const work = addMcpAccount(shared.id, {});
    const personal = addMcpAccount(shared.id, {});
    setMcpAccountForRepo(work.id, "proj_old");
    setMcpAccountForRepo(personal.id, "proj_new");
    setMcpServerUsedInRepo(shared.id, "proj_old", false);
    setMcpServerUsedInRepo(shared.id, "proj_new", false);

    moveMcpRepository("proj_old", "proj_new");
    expect(listMcpAccountRepos(shared.id)).toEqual([{ serverId: shared.id, repoId: "proj_new", accountId: personal.id }]);
    expect(listMcpServerExclusions(shared.id)).toEqual(["proj_new"]);
    // A new checkout at the vacated path is given proj_old again: it inherits neither choice.
    expect(mcpAccountForRepo(shared.id, "proj_old")?.id).toBe(mcpAccountForRepo(shared.id, "proj_other")?.id);
    expect(mcpServerIdsExcludedInRepo("proj_old")).toEqual([]);
  });

  it("gives a moved server a new version, so a save read before the move is refused", () => {
    freshDb();
    const docs = insertMcpServer(http("docs", { repoId: "proj_old" }));
    moveMcpRepository("proj_old", "proj_new");
    expect(getMcpServer(docs.id)).toMatchObject({ repoId: "proj_new", version: docs.version + 1 });
    expect(errorCode(() => updateMcpServer(docs.id, docs.version, { repoId: "proj_old" }))).toBe("STALE_VERSION");
    expect(getMcpServer(docs.id)?.repoId).toBe("proj_new");
  });

  it("moves an already removed server without touching the new id's live one", () => {
    freshDb();
    const gone = insertMcpServer(http("search", { repoId: "proj_old" }));
    softDeleteMcpServer(gone.id);
    const kept = insertMcpServer(http("search", { repoId: "proj_new" }));
    expect(moveMcpRepository("proj_old", "proj_new")).toEqual({ removed: [] });
    expect(getMcpServer(gone.id, { includeDeleted: true })?.repoId).toBe("proj_new");
    expect(getMcpServer(kept.id)).toMatchObject({ repoId: "proj_new", deletedAt: null });
  });
});

describe("MCP chat notices", () => {
  it("records one notice per server per chat and keeps it after it is shown", () => {
    freshDb();
    const notice = { chatId: "chat-1", serverKey: "srv-1", reason: "sign-in-needed" as const };
    expect(recordMcpChatNotice({ ...notice, payload: { serverName: "Linear" } })).toBe(true);
    expect(recordMcpChatNotice(notice)).toBe(false);
    // At most once per server per chat, whatever the reason.
    expect(recordMcpChatNotice({ ...notice, reason: "failed" })).toBe(false);
    expect(recordMcpChatNotice({ ...notice, serverKey: "srv-2", reason: "failed" })).toBe(true);
    expect(recordMcpChatNotice({ ...notice, chatId: "chat-2" })).toBe(true);
    // The two notices may straddle a second boundary, so compare without order.
    const pending = [...listPendingMcpChatNotices("chat-1")].sort((a, b) => a.serverKey.localeCompare(b.serverKey));
    expect(pending).toEqual([
      {
        chatId: "chat-1",
        serverKey: "srv-1",
        reason: "sign-in-needed",
        payload: { serverName: "Linear" },
        createdAt: expect.any(String),
      },
      { chatId: "chat-1", serverKey: "srv-2", reason: "failed", payload: null, createdAt: expect.any(String) },
    ]);
    expect(ackMcpChatNotices("chat-1", [{ serverKey: "srv-2", reason: "failed" }])).toBe(1);
    expect(listPendingMcpChatNotices("chat-1").map((n) => n.serverKey)).toEqual(["srv-1"]);
    expect(ackMcpChatNotices("chat-1")).toBe(1);
    expect(listPendingMcpChatNotices("chat-1")).toEqual([]);
    // Shown stays shown: the same failure later in the chat makes no second toast.
    expect(recordMcpChatNotice({ ...notice, serverKey: "srv-2", reason: "failed" })).toBe(false);
    expect(listPendingMcpChatNotices("chat-2")).toHaveLength(1);
  });

  it("clears a chat's notices when the chat is deleted", () => {
    freshDb();
    const db = openZerosDb();
    db.prepare("INSERT INTO chats (id) VALUES ('chat-1')").run();
    recordMcpChatNotice({ chatId: "chat-1", serverKey: "srv-1", reason: "removed" });
    recordMcpChatNotice({ chatId: "chat-2", serverKey: "srv-1", reason: "removed" });
    db.prepare("DELETE FROM chats WHERE id = 'chat-1'").run();
    expect(listPendingMcpChatNotices("chat-1")).toEqual([]);
    expect(listPendingMcpChatNotices("chat-2")).toHaveLength(1);
  });
});

describe("MCP tables stay local", () => {
  it("does not advance sync revisions or write tombstones or replica rows", () => {
    freshDb();
    const db = openZerosDb();
    const snapshot = () => ({
      rev: (db.prepare("SELECT next_rev FROM sync_meta WHERE id = 0").get() as { next_rev: number }).next_rev,
      tombstones: db.prepare("SELECT COUNT(*) AS c FROM sync_tombstones").get(),
      replicas: db.prepare("SELECT COUNT(*) AS c FROM cloud_replica_entries").get(),
    });
    const before = snapshot();
    const server = insertMcpServer(http("Linear", { auth: "oauth" }));
    const account = addMcpAccount(server.id, {});
    setMcpAccountForRepo(account.id, "proj_aaaaaaaaaaaa");
    setMcpServerUsedInRepo(server.id, "proj_bbbbbbbbbbbb", false);
    recordMcpChatNotice({ chatId: "c", serverKey: server.id, reason: "failed" });
    updateMcpServer(server.id, server.version, { enabled: false });
    softDeleteMcpServer(server.id);
    expect(snapshot()).toEqual(before);
    for (const table of ["mcp_servers", "mcp_accounts", "mcp_account_repos", "mcp_server_repo_exclusions", "mcp_chat_notices"]) {
      expect(db.prepare("PRAGMA table_info(" + table + ")").all().map((c) => (c as { name: string }).name)).not.toContain(
        "rev",
      );
    }
  });

  it("is read only by the repository module: sync, relay and replica code never names the tables", () => {
    const repoRoot = path.resolve(__dirname, "../../../../../..");
    const roots = [
      "apps/desktop/src",
      "apps/desktop/electron",
      "apps/cloud-worker/src",
      "apps/control-plane/src",
      "packages/protocol/src",
    ].map((dir) => path.join(repoRoot, dir));
    const allowed = new Set(
      ["apps/desktop/src/engine/db/migrations.ts", "apps/desktop/src/engine/db/mcp-servers.ts"].map((f) =>
        path.join(repoRoot, f),
      ),
    );
    // `mcp_servers` alone is also a provider config key; look for it as a table in SQL.
    const pattern =
      /\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+mcp_(?:servers|accounts|account_repos|server_repo_exclusions|chat_notices)\b|\bmcp_(?:account_repos|server_repo_exclusions|chat_notices)\b/i;
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "__tests__" || entry.name === "dist") continue;
          walk(full);
        } else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name) && !allowed.has(full)) {
          if (pattern.test(fs.readFileSync(full, "utf8"))) offenders.push(path.relative(repoRoot, full));
        }
      }
    };
    roots.forEach(walk);
    expect(offenders).toEqual([]);
    // The module itself never touches sync bookkeeping.
    const source = fs.readFileSync(path.join(repoRoot, "apps/desktop/src/engine/db/mcp-servers.ts"), "utf8");
    expect(source).not.toMatch(/from "\.\/sync"|nextRev|recordTombstone|cloud_replica/);
  });
});
