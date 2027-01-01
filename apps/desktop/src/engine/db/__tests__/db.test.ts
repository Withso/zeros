import { describe, it, expect, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  openZerosDb,
  closeZerosDb,
  setZerosDbPathForTesting,
  latestSchemaVersion,
} from "../index";
import {
  listProjects,
  listKnownRepoRoots,
  upsertRepoByRoot,
  removeRepoByRoot,
  renameRepoByRoot,
  pruneWorktreeRepos,
} from "../projects";
import {
  CHAT_SUMMARIES_SQL,
  listChats,
  listChatsSince,
  summariesForFolder,
  upsertChat,
  deleteChat,
  bulkUpsertChats,
  coerceChatRow,
  setChatWorkspaceResolver,
  backfillChatWorkspaceIds,
  attachChatProviderIdentityIfUnbound,
  clearChatProviderIdentity,
  updateChatProviderIdentity,
  type ChatRow,
} from "../chats";
import { headRev, tombstonesSince } from "../sync";
import {
  WINDOW_MAX_ROWS,
  TURN_START_ORD_SQL,
  TURN_START_ORD_ANY_USER_SQL,
  TURN_OPENING_ORD_SQL,
  TURN_OPENING_ANY_USER_ORD_SQL,
  upsertChatMessage,
  upsertChatMessagesBulk,
  windowChatMessages,
  windowChatMessagesPage,
  windowOlderChatMessages,
  listChatPromptIndex,
  isFirstChatPrompt,
  PROMPT_INDEX_TEXT_CHARS,
  queueStreamingChatMessages,
  flushStreamingChatMessages,
  searchMessages,
  listChatMessagesSince,
  listChatMessagesAfterOrd,
  backfillChatMessageRevs,
  clearChatMessages,
  truncateChatMessagesFrom,
} from "../messages";
import { finishTurn, startTurn } from "../turns";
import { applyUpdate, type AgentMessage } from "@zeros/protocol/agent-messages";
import { CodexAppServerTranslator } from "../../agents/adapters/codex/app-server-translator";
import type { SessionNotification } from "../../agents/types";

function makeChat(id: string, over: Partial<ChatRow> = {}): ChatRow {
  return {
    id,
    folder: "/p",
    agentId: "claude",
    agentName: "Claude",
    model: null,
    effort: "",
    permissionMode: "default",
    lastModeId: null,
    prePlanModeId: null,
    fast: false,
    additionalDirectories: [],
    title: id,
    createdAt: 1,
    updatedAt: 1,
    sessionId: null,
    pinned: false,
    archived: false,
    sourceChatId: null,
    kind: "chat",
    ...over,
  };
}

const TABLES = [
  "repos",
  "workspaces",
  "workspace_meta",
  "workspace_lifecycle_journal",
  "detach_state",
  "settings",
  "attachments",
  "diff_comments",
  "terminal_sessions",
  "port_forwards",
  "sync_state",
  "sync_meta",
  "sync_tombstones",
  "chats",
  "chat_messages",
  "chat_messages_fts",
  "remote_restricted_workspaces",
  "turns",
  "schema_migrations",
  "cloud_device_registrations",
  "cloud_replica_local_state",
  "cloud_replica_entries",
  "cloud_replica_apply_journal",
  "cloud_replica_divergences",
  "cloud_record_sync_state",
  "cloud_workspace_fork_jobs",
  "cloud_workspace_fork_job_entries",
  "cloud_workspace_fork_job_records",
];

// Dropped by migration 7 (idealized Phase-0 guesses, superseded): the engine
// uses chats/chat_messages, localStorage policies, and the real workspaces schema.
const DROPPED_TABLES = ["sessions", "messages", "messages_fts", "policies"];

function tmpDbFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-db-"));
  return path.join(dir, "zeros.db");
}

describe("Zeros DB (unified engine store)", () => {
  afterEach(() => {
    closeZerosDb();
    setZerosDbPathForTesting(null);
    setChatWorkspaceResolver(null); // reset v11 resolver between tests
  });

  it("creates the full v1 schema and records the migration", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const db = openZerosDb();

    const names = new Set(
      (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type IN ('table','view')",
          )
          .all() as {
          name: string;
        }[]
      ).map((r) => r.name),
    );
    for (const t of TABLES)
      expect(names.has(t), `missing table: ${t}`).toBe(true);
    for (const t of DROPPED_TABLES)
      expect(names.has(t), `should be dropped: ${t}`).toBe(false);

    const applied = db
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all() as { version: number }[];
    const latest = latestSchemaVersion();
    expect(applied.map((r) => r.version)).toEqual(
      Array.from({ length: latest }, (_, index) => index + 1),
    );
  });

  it("stamps + backfills chats.workspace_id from folder via the resolver (v11)", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const db = openZerosDb();

    // Stub standing in for WorkspaceService.workspaceIdForCwd: a managed folder
    // resolves to its id; anything else → null (a plain/empty folder = no owning
    // workspace). Mutable so we can simulate a folder GAINING a workspace.
    let mapping: Record<string, string> = { "/proj": "ws_proj" };
    setChatWorkspaceResolver((folder) => mapping[folder] ?? null);

    const wsId = (id: string): string | null =>
      (
        db.prepare("SELECT workspace_id FROM chats WHERE id = ?").get(id) as
          | { workspace_id: string | null }
          | undefined
      )?.workspace_id ?? null;

    // Upsert caches the resolved id from `folder`...
    upsertChat(makeChat("c1", { folder: "/proj" }));
    expect(wsId("c1")).toBe("ws_proj");
    // ...and a folder with no owning workspace stays NULL.
    upsertChat(makeChat("c2", { folder: "/scratch" }));
    expect(wsId("c2")).toBeNull();

    // Backfill fills rows that were NULL once their folder gains a workspace,
    // and ONLY those (c1 already set) — and reports the count.
    mapping = { "/proj": "ws_proj", "/scratch": "ws_scratch" };
    expect(backfillChatWorkspaceIds()).toBe(1);
    expect(wsId("c2")).toBe("ws_scratch");
    expect(wsId("c1")).toBe("ws_proj");

    // Engine-authoritative: re-upsert recomputes from `folder` (never a client
    // value), so a remapped folder moves the cached id.
    mapping = { "/proj": "ws_proj_v2", "/scratch": "ws_scratch" };
    upsertChat(makeChat("c1", { folder: "/proj" }));
    expect(wsId("c1")).toBe("ws_proj_v2");
  });

  it("is idempotent across re-opens (migrations run at most once)", () => {
    const file = tmpDbFile();
    setZerosDbPathForTesting(file);
    openZerosDb();
    closeZerosDb();
    // Re-open the SAME file: must not re-run migration 1 or throw.
    setZerosDbPathForTesting(file);
    const db = openZerosDb();
    const count = db
      .prepare("SELECT COUNT(*) AS n FROM schema_migrations")
      .get() as { n: number };
    expect(count.n).toBe(latestSchemaVersion());
  });

  it("preserves created_at on upsert (immutable after first insert)", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const db = openZerosDb();
    upsertChat(makeChat("c1", { createdAt: 1000, updatedAt: 1000 }));
    // A coerced/streaming update with createdAt=0 (coerceChatRow's default for a
    // missing value) or a stale client replay must NOT reset the creation time.
    upsertChat(
      makeChat("c1", { createdAt: 0, updatedAt: 2000, title: "renamed" }),
    );
    const row = db
      .prepare("SELECT created_at, updated_at, title FROM chats WHERE id = ?")
      .get("c1") as { created_at: number; updated_at: number; title: string };
    expect(row.created_at).toBe(1000); // preserved
    expect(row.updated_at).toBe(2000); // updated
    expect(row.title).toBe("renamed");
  });

  it("round-trips a repo row", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const db = openZerosDb();
    db.prepare("INSERT INTO repos (id, name, remote_url) VALUES (?, ?, ?)").run(
      "r1",
      "Zeros",
      "git@github.com:acme/example.git",
    );
    const row = db
      .prepare("SELECT id, name, hidden, rev FROM repos WHERE id = ?")
      .get("r1") as {
      id: string;
      name: string;
      hidden: number;
      rev: number;
    };
    expect(row).toMatchObject({ id: "r1", name: "Zeros", hidden: 0, rev: 0 });
  });

  // The idealized `messages`/`messages_fts` test was removed because migration
  // 7 drops those unused tables. Real transcript FTS over chat_messages_fts is
  // covered by the "FTS: cross-chat search" test below.

  it("listProjects seeds repos from workspaces, dedupes by root, maps Project shape", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const ws = [
      { repoSlug: "acme-example", repoRoot: "/Users/x/example" },
      { repoSlug: "acme-example", repoRoot: "/Users/x/example" }, // dup root → one project
      { repoSlug: "acme-widgets", repoRoot: "/Users/x/widgets" },
    ];
    const projects = listProjects(ws);
    expect(projects.map((p) => p.repoRoot).sort()).toEqual([
      "/Users/x/example",
      "/Users/x/widgets",
    ]);

    const z = projects.find((p) => p.repoRoot === "/Users/x/example")!;
    expect(z).toMatchObject({
      repoSlug: "acme-example",
      name: "example",
      originUrl: null,
    });
    expect(z.id).toMatch(/^proj_[0-9a-f]{12}$/);
    expect(typeof z.addedAt).toBe("number");

    // Idempotent: re-seeding with the same roots + one new repo doesn't duplicate.
    const again = listProjects([
      ...ws,
      { repoSlug: "n", repoRoot: "/Users/x/new" },
    ]);
    expect(again.length).toBe(3);
    expect(again.filter((p) => p.repoRoot === "/Users/x/example").length).toBe(
      1,
    );
  });

  it("write-through: upsert a worktree-less project, rename it, then remove it", () => {
    setZerosDbPathForTesting(tmpDbFile());
    upsertRepoByRoot({
      repoRoot: "/Users/x/curated",
      repoSlug: "curated",
      name: "Curated",
      originUrl: "git@github.com:x/curated.git",
    });
    const c = listProjects([]).find((p) => p.repoRoot === "/Users/x/curated")!;
    expect(c).toMatchObject({
      name: "Curated",
      repoSlug: "curated",
      originUrl: "git@github.com:x/curated.git",
    });

    renameRepoByRoot("/Users/x/curated", "Renamed");
    expect(
      listProjects([]).find((p) => p.repoRoot === "/Users/x/curated")!.name,
    ).toBe("Renamed");

    removeRepoByRoot("/Users/x/curated");
    expect(
      listProjects([]).some((p) => p.repoRoot === "/Users/x/curated"),
    ).toBe(false);
  });

  it("a removed repo stays removed even with a worktree (hidden, not re-seeded)", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const ws = [{ repoSlug: "z", repoRoot: "/Users/x/zeros" }];
    listProjects(ws); // seeds it
    removeRepoByRoot("/Users/x/zeros");
    // Hiding (not deleting) survives the worktree re-seed, so the removal
    // STICKS — the "a project I removed keeps coming back" bug is fixed.
    expect(listProjects(ws).some((p) => p.repoRoot === "/Users/x/zeros")).toBe(
      false,
    );
    // Explicitly re-adding the same folder un-hides it.
    upsertRepoByRoot({ repoSlug: "z", repoRoot: "/Users/x/zeros" });
    expect(listProjects(ws).some((p) => p.repoRoot === "/Users/x/zeros")).toBe(
      true,
    );
  });

  it("project identity canonicalizes symlinked repo roots", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-project-root-"));
    const real = path.join(dir, "repo");
    const link = path.join(dir, "repo-link");
    fs.mkdirSync(real);
    try {
      fs.symlinkSync(real, link, "dir");
    } catch {
      return;
    }

    upsertRepoByRoot({ repoRoot: link, repoSlug: "repo", name: "Via link" });
    upsertRepoByRoot({
      repoRoot: real,
      repoSlug: "repo",
      name: "Via realpath",
    });

    const projects = listProjects([]);
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({
      repoRoot: fs.realpathSync.native(real),
      name: "Via realpath",
    });
  });

  it("listKnownRepoRoots: returns open roots read-only (no seeding), excludes hidden", () => {
    setZerosDbPathForTesting(tmpDbFile());
    // A worktree-less project registered via the bridge (project.upsert) — the
    // no-respawn "Open project" path. The PTY cwd allowlist consults this so a
    // terminal opened in the just-added repo's root is trusted immediately,
    // before any worktree exists, instead of falling back to the engine root.
    upsertRepoByRoot({ repoRoot: "/Users/x/added", repoSlug: "added" });
    upsertRepoByRoot({ repoRoot: "/Users/x/other", repoSlug: "other" });
    expect(listKnownRepoRoots().sort()).toEqual([
      "/Users/x/added",
      "/Users/x/other",
    ]);

    // Read-only: unlike listProjects it never seeds repos from workspaces — it's
    // a hot-path helper, so it must not mutate the table as a side effect.
    expect(listKnownRepoRoots().length).toBe(2);

    // A removed (hidden) repo drops out of the trusted set.
    removeRepoByRoot("/Users/x/other");
    expect(listKnownRepoRoots()).toEqual(["/Users/x/added"]);
  });

  it("pruneWorktreeRepos: removes phantom worktree repos, keeps real ones, idempotent", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const prevWsDir = process.env.ZEROS_WORKSPACES_DIR;
    // Pin the visible worktrees root so the phantom path is deterministic.
    process.env.ZEROS_WORKSPACES_DIR = "/tmp/zeros-wsroot";
    try {
      upsertRepoByRoot({
        repoRoot: "/Users/x/Documents/widgets",
        repoSlug: "widgets",
      }); // real repo
      upsertRepoByRoot({
        repoRoot: "/tmp/zeros-wsroot/widgets/ws_e14d72-phalaenopsis", // phantom worktree
        repoSlug: "widgets",
      });
      expect(listProjects([]).length).toBe(2);

      expect(pruneWorktreeRepos()).toBe(1);
      const roots = listProjects([]).map((p) => p.repoRoot);
      expect(roots).toContain("/Users/x/Documents/widgets");
      expect(roots).not.toContain(
        "/tmp/zeros-wsroot/widgets/ws_e14d72-phalaenopsis",
      );

      expect(pruneWorktreeRepos()).toBe(0); // idempotent — nothing left to prune
    } finally {
      if (prevWsDir === undefined) delete process.env.ZEROS_WORKSPACES_DIR;
      else process.env.ZEROS_WORKSPACES_DIR = prevWsDir;
    }
  });

  it("round-trips Ultrafast and still decodes existing boolean speed rows", () => {
    setZerosDbPathForTesting(tmpDbFile());
    upsertChat(makeChat("ultra", { agentId: "codex", fast: true, speed: "ultrafast" }));
    upsertChat(makeChat("legacy", { fast: true }));
    expect(openZerosDb().prepare("SELECT fast FROM chats WHERE id = 'ultra'").pluck().get()).toBe(1);
    expect(listChats().find(chat => chat.id === "ultra")).toMatchObject({ fast: true, speed: "ultrafast" });
    expect(listChats().find(chat => chat.id === "legacy")?.fast).toBe(true);
    // Older builds only update the boolean. Toggling Fast off and back on
    // in such a build must not revive an old Ultrafast selection.
    const legacyToggle = openZerosDb().prepare("UPDATE chats SET fast = ? WHERE id = 'ultra'");
    legacyToggle.run(0);
    legacyToggle.run(1);
    expect(listChats().find(chat => chat.id === "ultra")?.speed).toBeUndefined();
    upsertChat(makeChat("ultra", { fast: false }));
    expect(listChats().find(chat => chat.id === "ultra")?.speed).toBeUndefined();
  });

  it("chats: upsert + list (newest-first), bulkUpsert merges, delete", () => {
    setZerosDbPathForTesting(tmpDbFile());
    upsertChat(
      makeChat("c1", { title: "First", updatedAt: 100, pinned: true }),
    );
    upsertChat(makeChat("c2", { title: "Second", updatedAt: 200 }));
    let list = listChats();
    expect(list.map((c) => c.id)).toEqual(["c2", "c1"]); // ORDER BY updated_at DESC
    expect(list.find((c) => c.id === "c1")).toMatchObject({
      title: "First",
      pinned: true,
      archived: false,
    });

    // bulkUpsert MERGES (updates c1, adds c3) — never deletes the unseen c2.
    bulkUpsertChats([
      makeChat("c1", { title: "First!", updatedAt: 300 }),
      makeChat("c3", { updatedAt: 50 }),
    ]);
    list = listChats();
    expect(list.map((c) => c.id).sort()).toEqual(["c1", "c2", "c3"]);
    expect(list.find((c) => c.id === "c1")!.title).toBe("First!");

    deleteChat("c2");
    expect(listChats().some((c) => c.id === "c2")).toBe(false);
  });

  it("chats: persists provider identity without persisting a live execution", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const db = openZerosDb();
    upsertChat(
      makeChat("identity", {
        agentId: "codex",
        sessionId: "must-not-win",
        providerBinding: {
          version: 1,
          providerId: "codex",
          kind: "native",
          resumeId: "thread-1",
          scopeId: "root-thread-1",
          legacySessionId: "old-locator",
        },
        providerMetadata: {
          version: 1,
          git: { sha: "abc", branch: "main", originUrl: null },
        },
      }),
    );

    expect(listChats().find((chat) => chat.id === "identity")).toMatchObject({
      sessionId: "old-locator",
      providerBinding: {
        providerId: "codex",
        resumeId: "thread-1",
        scopeId: "root-thread-1",
      },
      providerMetadata: {
        git: { sha: "abc", branch: "main", originUrl: null },
      },
    });
    const raw = db
      .prepare("SELECT session_id FROM chats WHERE id = 'identity'")
      .get() as { session_id: string };
    expect(raw.session_id).toBe("old-locator");
    expect(raw.session_id).not.toBe("must-not-win");
  });

  it("chats: atomically records a provider binding learned mid-stream", () => {
    setZerosDbPathForTesting(tmpDbFile());
    upsertChat(
      makeChat("late-binding", {
        agentId: "claude",
        providerBinding: {
          version: 1,
          providerId: "claude",
          kind: "legacy",
          resumeId: "legacy-session",
        },
        providerMetadata: {
          version: 1,
          git: { sha: "abc", branch: "main", originUrl: null },
        },
      }),
    );
    const beforeBindingRev = headRev();

    expect(
      updateChatProviderIdentity("late-binding", "claude", {
        version: 1,
        providerId: "claude",
        kind: "native",
        resumeId: "claude-native-session",
      }),
    ).toBe(true);
    expect(
      listChats().find((chat) => chat.id === "late-binding"),
    ).toMatchObject({
      sessionId: "claude-native-session",
      providerBinding: {
        providerId: "claude",
        kind: "native",
        resumeId: "claude-native-session",
      },
      // A binding-only refinement must not erase descriptive metadata.
      providerMetadata: {
        git: { sha: "abc", branch: "main", originUrl: null },
      },
    });
    expect(listChatsSince(beforeBindingRev)).toEqual([
      expect.objectContaining({
        id: "late-binding",
        providerBinding: expect.objectContaining({
          resumeId: "claude-native-session",
        }),
      }),
    ]);

    expect(
      updateChatProviderIdentity("late-binding", "codex", {
        version: 1,
        providerId: "codex",
        kind: "native",
        resumeId: "wrong-provider-thread",
      }),
    ).toBe(false);
    expect(
      listChats().find((chat) => chat.id === "late-binding")?.providerBinding
        ?.resumeId,
    ).toBe("claude-native-session");
  });

  it("chats: attaches a fork binding only to its unbound Zeros destination", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const sourceBinding = {
      version: 1 as const,
      providerId: "codex",
      kind: "native" as const,
      resumeId: "thread-source",
      scopeId: "session-tree",
    };
    upsertChat(
      makeChat("source", {
        agentId: "codex",
        providerBinding: sourceBinding,
        sessionId: sourceBinding.resumeId,
      }),
    );
    upsertChat(
      makeChat("destination", {
        agentId: "codex",
        title: "Zeros fork title",
        pinned: true,
        archived: true,
        sourceChatId: "source",
      }),
    );
    const forkBinding = {
      ...sourceBinding,
      resumeId: "thread-fork",
    };

    expect(
      attachChatProviderIdentityIfUnbound(
        "destination",
        "codex",
        "source",
        "/p",
        "/p",
        sourceBinding,
        sourceBinding,
      ),
    ).toBe(false);
    expect(
      attachChatProviderIdentityIfUnbound(
        "destination",
        "codex",
        "source",
        "/p",
        "/p",
        sourceBinding,
        forkBinding,
      ),
    ).toBe(true);
    expect(listChats().find((chat) => chat.id === "destination")).toMatchObject(
      {
        title: "Zeros fork title",
        pinned: true,
        archived: true,
        sourceChatId: "source",
        sessionId: "thread-fork",
        providerBinding: forkBinding,
        providerMetadata: null,
      },
    );

    expect(
      attachChatProviderIdentityIfUnbound(
        "destination",
        "codex",
        "source",
        "/p",
        "/p",
        sourceBinding,
        { ...forkBinding, resumeId: "must-not-replace" },
      ),
    ).toBe(false);
    expect(
      attachChatProviderIdentityIfUnbound(
        "source",
        "codex",
        "wrong-parent",
        "/p",
        "/p",
        sourceBinding,
        { ...forkBinding, resumeId: "must-not-attach" },
      ),
    ).toBe(false);
    expect(
      listChats().find((chat) => chat.id === "destination")?.providerBinding
        ?.resumeId,
    ).toBe("thread-fork");

    upsertChat(
      makeChat("stale-destination", {
        agentId: "codex",
        sourceChatId: "source",
      }),
    );
    expect(
      updateChatProviderIdentity(
        "source",
        "codex",
        { ...sourceBinding, resumeId: "thread-source-replacement" },
        null,
      ),
    ).toBe(true);
    expect(
      attachChatProviderIdentityIfUnbound(
        "stale-destination",
        "codex",
        "source",
        "/p",
        "/p",
        sourceBinding,
        { ...forkBinding, resumeId: "must-not-attach-from-stale-source" },
      ),
    ).toBe(false);
  });

  it("chats: detaches a native provider reference by exact binding", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const binding = {
      version: 1 as const,
      providerId: "codex",
      kind: "native" as const,
      resumeId: "thread-shared-id",
      scopeId: "current-provider-scope",
    };
    upsertChat(
      makeChat("exact-detach", {
        agentId: "codex",
        providerBinding: binding,
        sessionId: binding.resumeId,
      }),
    );

    expect(
      clearChatProviderIdentity("exact-detach", "codex", {
        ...binding,
        scopeId: "stale-provider-scope",
      }),
    ).toBe(false);
    expect(
      listChats().find((chat) => chat.id === "exact-detach")?.providerBinding,
    ).toEqual(binding);

    expect(clearChatProviderIdentity("exact-detach", "codex", binding)).toBe(
      true,
    );
    expect(
      listChats().find((chat) => chat.id === "exact-detach")?.providerBinding,
    ).toBeNull();
  });

  it("summariesForFolder: first user message per chat; includes archived; excludes self / no-user / other folders", () => {
    setZerosDbPathForTesting(tmpDbFile());
    upsertChat(
      makeChat("a", {
        folder: "/proj",
        title: "A",
        createdAt: 10,
        updatedAt: 10,
      }),
    );
    upsertChat(
      makeChat("b", {
        folder: "/proj",
        title: "B",
        createdAt: 20,
        updatedAt: 20,
      }),
    );
    upsertChat(
      makeChat("c", {
        folder: "/proj",
        title: "C",
        createdAt: 30,
        updatedAt: 30,
        archived: true,
      }),
    );
    upsertChat(
      makeChat("d", {
        folder: "/proj",
        title: "D",
        createdAt: 40,
        updatedAt: 40,
      }),
    ); // agent-only
    upsertChat(makeChat("z", { folder: "/elsewhere", updatedAt: 50 }));
    const um = (id: string, text: string, createdAt = 1) => ({
      msgId: id,
      kind: "text",
      payload: JSON.stringify({ id, kind: "text", role: "user", text }),
      createdAt,
    });
    const am = (id: string, text: string, createdAt = 2) => ({
      msgId: id,
      kind: "text",
      payload: JSON.stringify({ id, kind: "text", role: "agent", text }),
      createdAt,
    });
    upsertChatMessagesBulk("a", [
      um("a1", "first A question"),
      am("a2", "answer"),
      um("a3", "second A", 77),
    ]);
    upsertChatMessagesBulk("b", [um("b1", "first B question")]);
    upsertChatMessagesBulk("c", [um("c1", "first C question")]);
    upsertChatMessagesBulk("d", [am("d1", "agent only — no user turn")]);

    const rows = summariesForFolder("/proj");
    // agent-only d excluded; ARCHIVED c included and unmarked (2026-07-30 —
    // you close a tab when the work finishes, which is when its transcript is
    // most worth handing forward). Newest CREATION first: c=30, b=20, a=10.
    expect(rows.map((r) => r.chatId)).toEqual(["c", "b", "a"]);
    expect(rows.find((r) => r.chatId === "a")!.summary).toBe(
      "first A question",
    ); // FIRST user msg
    expect(rows.find((r) => r.chatId === "b")!.summary).toBe(
      "first B question",
    );
    // Volume + recency aggregates ride along on the same round trip.
    // 2026-07-30: volume counts USER prompts, not persisted rows. Chat "a"
    // holds three rows — two user, one agent — and reports 2. The old COUNT(*)
    // is what put "55 messages" on a two-question chat.
    expect(rows.find((r) => r.chatId === "a")!.userMessageCount).toBe(2);
    expect(rows.find((r) => r.chatId === "a")!.lastMessageAt).toBe(77);
    expect(rows.find((r) => r.chatId === "b")!.userMessageCount).toBe(1);
    // excludeChatId drops self; cross-folder z never appears.
    expect(summariesForFolder("/proj", "b").map((r) => r.chatId)).toEqual([
      "c",
      "a",
    ]);
    expect(summariesForFolder("/nope")).toEqual([]);
  });

  // The user-prompt COUNT(*) is the one term in this query that cannot
  // short-circuit — the summary subquery is ORDER BY ord LIMIT 1 and the
  // EXISTS gate stops at the first row — so without idx_chat_messages_user_text
  // it scans every message of every chat in the folder, running json_extract
  // on each. That is invisible to a behavioural test (same rows, ~200× the
  // time) and the row count only ever grows, so pin the PLAN instead.
  //
  // SQLite decides partial-index eligibility syntactically, which is why this
  // can regress from an edit that looks like a pure reformat: reordering the
  // two predicate terms or respelling the json_extract is enough to drop back
  // to the scan, silently and with no error.
  it("summariesForFolder: the user-prompt count uses the partial index, not a scan", () => {
    setZerosDbPathForTesting(tmpDbFile());
    upsertChat(makeChat("a", { folder: "/proj" }));
    upsertChatMessagesBulk("a", [
      {
        msgId: "a1",
        kind: "text",
        payload: JSON.stringify({
          id: "a1",
          kind: "text",
          role: "user",
          text: "q",
        }),
        createdAt: 1,
      },
    ]);

    const plan = openZerosDb()
      .prepare(`EXPLAIN QUERY PLAN ${CHAT_SUMMARIES_SQL}`)
      .all("/proj", "") as { detail: string }[];
    const details = plan.map((r) => r.detail);

    // The count's own subquery must ride the partial index.
    expect(details.some((d) => d.includes("idx_chat_messages_user_text"))).toBe(
      true,
    );
    // And nothing in this query may fall back to a bare table scan of
    // chat_messages — that is the exact shape the index exists to remove.
    expect(details.some((d) => /SCAN chat_messages\b(?! USING)/.test(d))).toBe(
      false,
    );
  });

  it("reloads quiet notices from SQLite without advancing Last active", () => {
    setZerosDbPathForTesting(tmpDbFile());
    upsertChat(makeChat("quiet-chat", { folder: "/proj" }));
    const rows = [
      { msgId: "prompt", kind: "text", createdAt: 10,
        payload: JSON.stringify({ id: "prompt", kind: "text", role: "user", text: "Question" }) },
      { msgId: "notice-quiet", kind: "error_notice", createdAt: 20,
        payload: JSON.stringify({ id: "notice-quiet", kind: "error_notice", display: "quiet",
          severity: "warning", recoverable: true, message: "Routine provider diagnostic." }) },
    ];
    upsertChatMessagesBulk("quiet-chat", rows);
    closeZerosDb();
    expect(windowChatMessages("quiet-chat", 10).map(row => row.msgId)).toContain("notice-quiet");
    expect(summariesForFolder("/proj")).toMatchObject([{ chatId: "quiet-chat", lastMessageAt: 10 }]);
  });

  it("summariesForFolder: creation order wins over updated_at, and ties fall back to insertion order", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const um = (id: string) => ({
      msgId: id,
      kind: "text",
      payload: JSON.stringify({ id, kind: "text", role: "user", text: "q" }),
      createdAt: 1,
    });

    // `updated_at` order deliberately CONTRADICTS creation order. It used to be
    // the sort key and it is not activity: it moves when an AI title lands or
    // a setting is written, and never when a message is persisted.
    upsertChat(
      makeChat("old", { folder: "/p2", createdAt: 100, updatedAt: 999 }),
    );
    upsertChat(
      makeChat("new", { folder: "/p2", createdAt: 200, updatedAt: 1 }),
    );
    upsertChatMessagesBulk("old", [um("o1")]);
    upsertChatMessagesBulk("new", [um("n1")]);
    expect(summariesForFolder("/p2").map((r) => r.chatId)).toEqual([
      "new",
      "old",
    ]);

    // Legacy / coerced rows collapse to createdAt 0 (coerceChatRow defaults a
    // missing createdAt to 0, and the column has no NOT NULL). Without the
    // rowid tiebreak these would order arbitrarily and could differ per call.
    setZerosDbPathForTesting(tmpDbFile());
    upsertChat(makeChat("t1", { folder: "/p3", createdAt: 0 }));
    upsertChat(makeChat("t2", { folder: "/p3", createdAt: 0 }));
    upsertChat(makeChat("t3", { folder: "/p3", createdAt: 0 }));
    upsertChatMessagesBulk("t1", [um("x1")]);
    upsertChatMessagesBulk("t2", [um("x2")]);
    upsertChatMessagesBulk("t3", [um("x3")]);
    const first = summariesForFolder("/p3").map((r) => r.chatId);
    // Insertion order, newest first — and stable across repeat calls.
    expect(first).toEqual(["t3", "t2", "t1"]);
    expect(summariesForFolder("/p3").map((r) => r.chatId)).toEqual(first);
  });

  it("delta sync: global rev is monotonic; pull returns only changes + deletions since a cursor", () => {
    setZerosDbPathForTesting(tmpDbFile());
    expect(headRev()).toBe(0);

    upsertChat(makeChat("c1", { updatedAt: 1 }));
    const afterC1 = headRev();
    expect(afterC1).toBeGreaterThan(0);
    upsertChat(makeChat("c2", { updatedAt: 2 }));
    const afterC2 = headRev();
    expect(afterC2).toBeGreaterThan(afterC1); // monotonic across writes

    // A client at cursor=afterC1 has already seen c1 — pull returns only c2.
    expect(listChatsSince(afterC1).map((c) => c.id)).toEqual(["c2"]);
    // Full pull (since 0) returns both, in rev order.
    expect(listChatsSince(0).map((c) => c.id)).toEqual(["c1", "c2"]);
    // No tombstones yet.
    expect(tombstonesSince("chat", 0)).toEqual([]);

    // Delete c1 → it leaves the live set and appears as a tombstone with a NEW rev.
    const beforeDelete = headRev();
    deleteChat("c1");
    expect(listChats().some((c) => c.id === "c1")).toBe(false);
    expect(tombstonesSince("chat", beforeDelete)).toEqual(["c1"]);
    // listChatsSince never resurrects a deleted row.
    expect(listChatsSince(0).map((c) => c.id)).toEqual(["c2"]);

    // Re-create c1 → tombstone is cleared (no stale delete), row is back with a new rev.
    const beforeRecreate = headRev();
    upsertChat(makeChat("c1", { updatedAt: 9 }));
    expect(tombstonesSince("chat", 0)).toEqual([]); // cleared
    expect(listChatsSince(beforeRecreate).map((c) => c.id)).toEqual(["c1"]);
  });

  it("chats: coerceChatRow rejects junk and sanitizes types at the trust boundary", () => {
    expect(coerceChatRow(null)).toBeNull();
    expect(coerceChatRow({ noId: true })).toBeNull();
    // Wrong-typed fields are coerced to safe defaults; only a string id is required.
    expect(
      coerceChatRow({ id: "x", title: 5, pinned: "yes", createdAt: "nope" }),
    ).toMatchObject({
      id: "x",
      title: "",
      pinned: false,
      createdAt: 0,
      additionalDirectories: [], // missing → []
    });
    // additionalDirectories: keep only string entries, drop junk; non-array → [].
    expect(
      coerceChatRow({ id: "y", additionalDirectories: ["/a", 5, null, "/b"] })!
        .additionalDirectories,
    ).toEqual(["/a", "/b"]);
    expect(
      coerceChatRow({ id: "z", additionalDirectories: "nope" })!
        .additionalDirectories,
    ).toEqual([]);
    expect(
      coerceChatRow({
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
    ).toMatchObject({ providerBinding: null, providerMetadata: null });
    expect(
      coerceChatRow({
        id: "unbound-provider",
        agentId: null,
        providerBinding: {
          version: 1,
          providerId: "codex",
          kind: "native",
          resumeId: "thread-1",
        },
      }),
    ).toMatchObject({ providerBinding: null, providerMetadata: null });
  });

  it("chats: additionalDirectories round-trips through the JSON-array column", () => {
    setZerosDbPathForTesting(tmpDbFile());
    upsertChat(
      makeChat("d1", { additionalDirectories: ["/work/api", "/work/web"] }),
    );
    // Default stays [] when unset.
    upsertChat(makeChat("d2"));
    const list = listChats();
    expect(list.find((c) => c.id === "d1")!.additionalDirectories).toEqual([
      "/work/api",
      "/work/web",
    ]);
    expect(list.find((c) => c.id === "d2")!.additionalDirectories).toEqual([]);

    // An update replaces the array wholesale (the renderer always sends the
    // full list), and removal persists.
    upsertChat(makeChat("d1", { additionalDirectories: ["/work/api"] }));
    expect(
      listChats().find((c) => c.id === "d1")!.additionalDirectories,
    ).toEqual(["/work/api"]);
  });

  it("chat_messages: upsert appends, same msg_id updates in place, windows are chronological", () => {
    setZerosDbPathForTesting(tmpDbFile());
    upsertChatMessagesBulk("c1", [
      { msgId: "m1", kind: "text", payload: '{"id":"m1"}', createdAt: 1 },
      { msgId: "m2", kind: "text", payload: '{"id":"m2"}', createdAt: 2 },
      { msgId: "m3", kind: "text", payload: '{"id":"m3"}', createdAt: 3 },
    ]);
    // A streaming chunk reuses the msg_id → rewrites the SAME row (ord preserved).
    upsertChatMessage("c1", {
      msgId: "m2",
      kind: "text",
      payload: '{"id":"m2","t":"grown"}',
      createdAt: 2,
    });

    const all = windowChatMessages("c1", 10);
    expect(all.map((m) => m.msgId)).toEqual(["m1", "m2", "m3"]); // chronological
    expect(all.find((m) => m.msgId === "m2")!.payload).toContain("grown");

    // newest 2, still chronological within the window
    expect(windowChatMessages("c1", 2).map((m) => m.msgId)).toEqual([
      "m2",
      "m3",
    ]);
    // older page before m3
    expect(windowOlderChatMessages("c1", 10, "m3").map((m) => m.msgId)).toEqual(
      ["m1", "m2"],
    );
    // unknown chat / unknown cursor → []
    expect(windowChatMessages("nope", 10)).toEqual([]);
    expect(windowOlderChatMessages("c1", 10, "missing")).toEqual([]);
  });

  it("chat_messages: the prompt index lists every rail prompt, oldest first, without paging", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const row = (id: string, payload: Record<string, unknown>, kind = "text") => ({
      msgId: id, kind, payload: JSON.stringify({ id, kind, ...payload }), createdAt: Number(id.slice(1)),
    });
    upsertChatMessagesBulk("c1", [
      row("m1", { role: "user", text: "first prompt" }),
      ...Array.from({ length: 300 }, (_, i) => row(`m${i + 2}`, { role: "agent", text: "work" })),
      row("m302", { role: "user", text: "steer", steeredTurnId: "m1" }),
      row("m303", { role: "user", text: "note", localNote: { kind: "x" } }),
      row("m304", { role: "user", text: "", resumeBoundary: true }),
      row("m305", { role: "user", text: "x".repeat(PROMPT_INDEX_TEXT_CHARS + 50) }),
      row("m306", { role: "user", text: "tool-shaped" }, "tool"),
      row("m308", { role: "user", text: "", attachments: [{ name: "a.png" }] }),
    ]);
    upsertChatMessagesBulk("c2", [row("m9", { role: "user", text: "other chat" })]);
    expect(isFirstChatPrompt("c1", "m1")).toBe(true);
    expect(isFirstChatPrompt("c1", "m305")).toBe(false);
    expect(isFirstChatPrompt("c2", "m9")).toBe(true);
    expect(isFirstChatPrompt("missing", "m1")).toBe(false);
    expect(listChatPromptIndex("c1")).toEqual([
      { msgId: "m1", text: "first prompt", createdAt: 1 },
      { msgId: "m302", text: "steer", createdAt: 302 },
      { msgId: "m305", text: "x".repeat(PROMPT_INDEX_TEXT_CHARS), createdAt: 305 },
      { msgId: "m308", text: "", createdAt: 308 },
    ]);
    expect(listChatPromptIndex("missing")).toEqual([]);
  });

  // A turn is one user row followed by however many tool/reasoning/text rows the
  // agent produced — hundreds, for a tool-heavy run. `LIMIT n` newest-first cuts
  // at an arbitrary row, so without snapping, a tail window can open in the
  // middle of a turn and the renderer (which derives turns by splitting on user
  // rows) shows that turn with no prompt bubble, no footer and no checkpoint.
  // Streaming rows are rewritten per provider chunk; a Local engine buffers
  // them. The buffer must be invisible: every read sees the newest version,
  // order follows first insert, and deletes can never be undone by it.
  describe("chat_messages: coalesced streaming writes", () => {
    const text = (id: string, body: string, role = "agent") => ({
      msgId: id,
      kind: "text",
      payload: JSON.stringify({ id, kind: "text", role, text: body }),
      createdAt: 1,
    });
    const rawRows = (chatId: string) =>
      openZerosDb()
        .prepare("SELECT msg_id, ord, payload FROM chat_messages WHERE chat_id = ? ORDER BY ord")
        .all(chatId) as { msg_id: string; ord: number; payload: string }[];

    it("retains buffered rows when a shutdown flush fails so it can be retried", () => {
      setZerosDbPathForTesting(tmpDbFile());
      const db = openZerosDb();
      db.exec("CREATE TRIGGER full_disk BEFORE INSERT ON chat_messages BEGIN SELECT RAISE(ABORT, 'write refused'); END");
      queueStreamingChatMessages("final", [text("a1", "keep me")]);
      try { expect(() => flushStreamingChatMessages()).toThrow("write refused"); }
      finally { db.exec("DROP TRIGGER full_disk"); }
      flushStreamingChatMessages();
      expect(rawRows("final").map(row => row.msg_id)).toEqual(["a1"]);
    });

    it("writes one row version per flush however many chunks streamed, and reads see the newest", () => {
      setZerosDbPathForTesting(tmpDbFile());
      upsertChatMessagesBulk("c1", [text("u1", "go", "user")]);
      const revBefore = headRev();
      let body = "";
      for (let i = 0; i < 300; i++) {
        body += "chunk ";
        queueStreamingChatMessages("c1", [text("a1", body)]);
      }
      // Buffered: SQLite has not been touched yet.
      expect(rawRows("c1").map((r) => r.msg_id)).toEqual(["u1"]);
      expect(headRev()).toBe(revBefore);
      // Any read drains first and sees the newest version.
      const window = windowChatMessages("c1", 10);
      expect(window.map((m) => m.msgId)).toEqual(["u1", "a1"]);
      expect(JSON.parse(window[1].payload).text).toBe(body);
      expect(headRev()).toBe(revBefore + 1);
    });

    it("skips identical Local row flushes without advancing revisions or rebuilding search", () => {
      setZerosDbPathForTesting(tmpDbFile());
      const row = text("a1", "unchanged");
      upsertChatMessagesBulk("c1", [row]);
      const revBefore = headRev();
      for (let index = 0; index < 100; index += 1) {
        queueStreamingChatMessages("c1", [{ ...row }]);
        flushStreamingChatMessages("c1");
      }
      expect(headRev() - revBefore).toBe(0);
      expect(rawRows("c1")).toHaveLength(1);
      expect(searchMessages("unchanged")).toHaveLength(1);
      queueStreamingChatMessages("c1", [text("a1", "changed")]);
      flushStreamingChatMessages("c1");
      expect(headRev() - revBefore).toBe(1);
      expect(searchMessages("unchanged")).toHaveLength(0);
      expect(searchMessages("changed")).toHaveLength(1);
    });

    it("preserves write-through revisions used by cloud transcripts", () => {
      setZerosDbPathForTesting(tmpDbFile());
      const row = text("a1", "unchanged");
      upsertChatMessagesBulk("c1", [row]);
      const revBefore = headRev();
      for (let index = 0; index < 100; index += 1) upsertChatMessagesBulk("c1", [{ ...row }]);
      expect(headRev() - revBefore).toBe(100);
    });

    it("paged CLI reads see the latest buffered rows without flushing another chat", () => {
      setZerosDbPathForTesting(tmpDbFile());
      try {
        upsertChatMessagesBulk("c1", [text("u1", "go", "user")]);
        const cursor = rawRows("c1")[0].ord;
        queueStreamingChatMessages("c1", [text("a1", "partial")]);
        queueStreamingChatMessages("c1", [text("a1", "latest")]);
        queueStreamingChatMessages("c2", [text("b1", "another chat")]);

        const page = listChatMessagesAfterOrd("c1", cursor, 1);
        expect(page.map((row) => row.msgId)).toEqual(["a1"]);
        expect(JSON.parse(page[0].payload).text).toBe("latest");
        expect(rawRows("c2")).toEqual([]);

        queueStreamingChatMessages("c1", [text("a1", "updated")]);
        const updated = listChatMessagesAfterOrd("c1", cursor, 1);
        expect(updated[0].ord).toBe(page[0].ord);
        expect(JSON.parse(updated[0].payload).text).toBe("updated");
      } finally {
        flushStreamingChatMessages();
      }
    });

    it.each(["hide", "block"])("replaces a streamed Codex answer that completion says to %s, in rows and search", (mode) => {
      setZerosDbPathForTesting(tmpDbFile());
      const translator = new CodexAppServerTranslator({ sessionId: "s", emit: (event: SessionNotification) => {
        // Mirrors ZerosEngine.persistSessionUpdate: fold, then queue changed rows.
        const next = applyUpdate(messages, event);
        const previous = new Set(messages);
        messages = next;
        queueStreamingChatMessages("c1", next.filter((m) => !previous.has(m)).map((m) => ({
          msgId: m.id, kind: m.kind, payload: JSON.stringify(m), createdAt: m.createdAt,
        })));
        flushStreamingChatMessages("c1");
      } });
      let messages: AgentMessage[] = [];
      translator.startTurn();
      const item = { type: "agentMessage", id: "a", text: "", phase: "final_answer", moderation: null };
      translator.handle("item/started", { item });
      translator.handle("item/agentMessage/delta", { itemId: "a", delta: "PRIVATE streamed answer" });
      expect(searchMessages("PRIVATE")).toHaveLength(1);
      translator.handle("item/completed", { item: { ...item, text: "PRIVATE streamed answer",
        moderation: { moderated: true, display: { version: 1, mode, reason: { kind: "cyber", trustedAccess: false } } } } });
      expect(rawRows("c1")).toHaveLength(1);
      expect(rawRows("c1")[0]!.payload).not.toContain("PRIVATE");
      expect(searchMessages("PRIVATE")).toHaveLength(0);
    });

    it("keeps first-insert order when an immediate write follows buffered rows", () => {
      setZerosDbPathForTesting(tmpDbFile());
      queueStreamingChatMessages("c1", [text("a1", "answer")]);
      queueStreamingChatMessages("c1", [text("t1", "tool")]);
      upsertChatMessagesBulk("c1", [text("u2", "next prompt", "user")]);
      expect(rawRows("c1").map((r) => r.msg_id)).toEqual(["a1", "t1", "u2"]);
    });

    it("drains before a clear or truncate, so nothing reappears afterwards", () => {
      vi.useFakeTimers();
      try {
        setZerosDbPathForTesting(tmpDbFile());
        upsertChatMessagesBulk("c1", [text("u1", "go", "user")]);
        queueStreamingChatMessages("c1", [text("a1", "partial")]);
        expect(truncateChatMessagesFrom("c1", "u1")).toBe(2);
        vi.advanceTimersByTime(1_000);
        expect(rawRows("c1")).toEqual([]);

        queueStreamingChatMessages("c2", [text("a2", "partial")]);
        expect(clearChatMessages("c2")).toBe(1);
        vi.advanceTimersByTime(1_000);
        expect(rawRows("c2")).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("flushes on its own timer and on demand, per chat or for all", () => {
      vi.useFakeTimers();
      try {
        setZerosDbPathForTesting(tmpDbFile());
        queueStreamingChatMessages("c1", [text("a1", "one")]);
        queueStreamingChatMessages("c2", [text("b1", "two")]);
        flushStreamingChatMessages("c1");
        expect(rawRows("c1")).toHaveLength(1);
        expect(rawRows("c2")).toHaveLength(0);
        vi.advanceTimersByTime(200);
        expect(rawRows("c2")).toHaveLength(1);
        // Search and delta pulls drain every chat first.
        queueStreamingChatMessages("c3", [text("c1", "needle")]);
        expect(searchMessages("needle").map((hit) => hit.msgId)).toEqual(["c1"]);
        queueStreamingChatMessages("c3", [text("c2", "later")]);
        expect(listChatMessagesSince(0).some((row) => row.msgId === "c2")).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("chat_messages: a tail window never begins mid-turn", () => {
    const user = (id: string) => ({
      msgId: id,
      kind: "text",
      payload: JSON.stringify({ id, kind: "text", role: "user", text: "ask" }),
      createdAt: 1,
    });
    const tool = (id: string) => ({
      msgId: id,
      kind: "tool",
      payload: JSON.stringify({ id, kind: "tool" }),
      createdAt: 1,
    });
    const agent = (id: string) => ({
      msgId: id,
      kind: "text",
      payload: JSON.stringify({ id, kind: "text", role: "agent", text: "ans" }),
      createdAt: 1,
    });
    /** A mid-turn steer: a user row that did NOT open a turn. */
    const steer = (id: string, owner: string) => ({
      msgId: id,
      kind: "text",
      payload: JSON.stringify({
        id,
        kind: "text",
        role: "user",
        text: "actually",
        steeredTurnId: owner,
      }),
      createdAt: 1,
    });

    it("extends back to the prompt that opened the turn it landed in", () => {
      setZerosDbPathForTesting(tmpDbFile());
      upsertChatMessagesBulk("c1", [
        user("u1"),
        tool("t1"),
        tool("t2"),
        tool("t3"),
        tool("t4"),
        tool("t5"),
        agent("a1"),
      ]);

      // Newest 3 alone would be t4/t5/a1 — a headless turn.
      expect(windowChatMessages("c1", 3).map((m) => m.msgId)).toEqual([
        "u1",
        "t1",
        "t2",
        "t3",
        "t4",
        "t5",
        "a1",
      ]);
    });

    it("reaches past a mid-turn steer to the prompt that opened the turn", () => {
      setZerosDbPathForTesting(tmpDbFile());
      upsertChatMessagesBulk("c1", [
        user("u1"),
        tool("t1"),
        steer("s1", "u1"),
        tool("t2"),
        agent("a1"),
      ]);

      // Newest 2 would cut at t2. A steer is a user row, so the snap used to
      // stop there and present the interjection as the turn's opening prompt,
      // with the real prompt (and everything before the steer) off-window.
      expect(windowChatMessages("c1", 2).map((m) => m.msgId)).toEqual([
        "u1",
        "t1",
        "s1",
        "t2",
        "a1",
      ]);
    });

    it("falls back to a steer when the real opening is past the budget", () => {
      setZerosDbPathForTesting(tmpDbFile());
      upsertChatMessagesBulk("c1", [
        user("u1"),
        ...Array.from({ length: WINDOW_MAX_ROWS + 100 }, (_, i) =>
          tool(`t${i}`),
        ),
        steer("s1", "u1"),
        agent("a1"),
      ]);

      // Unreachable opening + reachable steer: a boundary the renderer splits
      // on still beats a headless turn, so skipping steers must not cost the
      // snap entirely.
      const window = windowChatMessages("c1", 2);
      expect(window[0]?.msgId).toBe("s1");
      expect(window.map((m) => m.msgId)).toEqual(["s1", "a1"]);
    });

    it("leaves a window that already starts on a prompt alone", () => {
      setZerosDbPathForTesting(tmpDbFile());
      upsertChatMessagesBulk("c1", [
        user("u1"),
        agent("a1"),
        user("u2"),
        agent("a2"),
      ]);

      expect(windowChatMessages("c1", 2).map((m) => m.msgId)).toEqual([
        "u2",
        "a2",
      ]);
    });

    it("does not snap an older page — it is anchored to rows the caller holds", () => {
      setZerosDbPathForTesting(tmpDbFile());
      upsertChatMessagesBulk("c1", [
        user("u1"),
        tool("t1"),
        tool("t2"),
        agent("a1"),
      ]);

      expect(
        windowOlderChatMessages("c1", 2, "a1").map((m) => m.msgId),
      ).toEqual(["t1", "t2"]);
    });

    it("leaves the window untouched when the prompt is past the row budget", () => {
      setZerosDbPathForTesting(tmpDbFile());
      upsertChatMessagesBulk("c1", [
        user("u1"),
        ...Array.from({ length: WINDOW_MAX_ROWS + 100 }, (_, i) =>
          tool(`t${i}`),
        ),
      ]);

      // A turn longer than WINDOW_MAX_ROWS can't be snapped without blowing the
      // ceiling, so this degrades to the pre-snap window — all of it, and
      // nothing extra. Growing partway would cost 800 rows of transcript and
      // still render a headless turn, so it buys the reader nothing.
      expect(windowChatMessages("c1", 200)).toHaveLength(200);
    });

    it("a caller asking for the ceiling gets no extension", () => {
      setZerosDbPathForTesting(tmpDbFile());
      upsertChatMessagesBulk("c1", [
        user("u1"),
        ...Array.from({ length: WINDOW_MAX_ROWS + 100 }, (_, i) =>
          tool(`t${i}`),
        ),
      ]);

      // loadFullTranscript pages at exactly this limit; the clamp's "cannot
      // materialize a whole transcript" guarantee has to stay exact.
      expect(windowChatMessages("c1", WINDOW_MAX_ROWS)).toHaveLength(
        WINDOW_MAX_ROWS,
      );
    });

    // A long autonomous run (hours of tool calls, background tasks) easily
    // exceeds the contiguous row budget. The window stays contiguous for the
    // older-page cursor, so the prompt that opened that turn travels beside it
    // instead of being dropped — otherwise the reader sees a turn with no
    // prompt and concludes their message was lost.
    it("reports the opening prompt of a turn longer than the row budget beside the window", () => {
      setZerosDbPathForTesting(tmpDbFile());
      const tools = Array.from({ length: WINDOW_MAX_ROWS + 100 }, (_, i) =>
        tool(`t${i}`),
      );
      upsertChatMessagesBulk("c1", [
        user("u0"),
        agent("a0"),
        user("u1"),
        ...tools,
        agent("a1"),
      ]);

      const page = windowChatMessagesPage("c1", 200);
      expect(page.messages).toHaveLength(200);
      expect(page.messages[0].msgId).toBe(tools[tools.length - 199].msgId);
      expect(page.messages.at(-1)?.msgId).toBe("a1");
      expect(page.turnOpening?.msgId).toBe("u1");
      expect(JSON.parse(page.turnOpening!.payload).role).toBe("user");
      // The contiguous rows are exactly the plain tail window.
      expect(page.messages).toEqual(windowChatMessages("c1", 200));
    });

    it("reports the real opening, not a mid-turn steer, for an over-budget turn", () => {
      setZerosDbPathForTesting(tmpDbFile());
      upsertChatMessagesBulk("c1", [
        user("u1"),
        steer("s1", "u1"),
        ...Array.from({ length: WINDOW_MAX_ROWS + 100 }, (_, i) =>
          tool(`t${i}`),
        ),
      ]);

      const page = windowChatMessagesPage("c1", 200);
      expect(page.messages[0].msgId).not.toBe("s1");
      expect(page.turnOpening?.msgId).toBe("u1");
    });

    it("reports no opening when the window already starts on a prompt or is a page", () => {
      setZerosDbPathForTesting(tmpDbFile());
      upsertChatMessagesBulk("c1", [
        user("u1"),
        tool("t1"),
        agent("a1"),
        user("u2"),
        agent("a2"),
      ]);

      // Snapped (or naturally aligned) windows carry their prompt in-line.
      expect(windowChatMessagesPage("c1", 2)).toEqual({
        messages: windowChatMessages("c1", 2),
      });
      expect(windowChatMessagesPage("c1", 1).messages[0].msgId).toBe("u2");
      expect(windowChatMessagesPage("c1", 1).turnOpening).toBeUndefined();
      // An older page is anchored to rows the caller already holds.
      expect(windowChatMessagesPage("c1", 1, 4).turnOpening).toBeUndefined();
      expect(windowChatMessagesPage("nope", 10)).toEqual({ messages: [] });
    });

    // The opening lookup exists for turns thousands of rows long. Walking
    // idx_chat_messages_chat_ord backwards would parse every row's JSON in that
    // turn; the partial user-prompt index visits prompts only.
    it("the over-budget opening lookup reads only the user-prompt index", () => {
      setZerosDbPathForTesting(tmpDbFile());
      upsertChatMessagesBulk("c1", [user("u1"), tool("t1")]);
      for (const sql of [TURN_OPENING_ORD_SQL, TURN_OPENING_ANY_USER_ORD_SQL]) {
        const details = (
          openZerosDb()
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all("c1", 2) as { detail: string }[]
        ).map((r) => r.detail);
        expect(details.some((d) => d.includes("USING INDEX idx_chat_messages_user_text"))).toBe(true);
        expect(details.some((d) => d.includes("idx_chat_messages_chat_ord"))).toBe(false);
        expect(details.some((d) => /SCAN chat_messages\b(?! USING)/.test(d))).toBe(false);
      }
    });

    // This lookup runs on every chat open, and the difference between a bounded
    // index search and a scan of the chat is invisible in the rows returned — so
    // pin the PLAN, the same way CHAT_SUMMARIES_SQL does.
    it("the turn-start lookup is an index search bounded at both ends", () => {
      setZerosDbPathForTesting(tmpDbFile());
      upsertChatMessagesBulk("c1", [user("u1"), tool("t1")]);

      // Both queries: the steer-skipping primary (whose extra json_extract term
      // must not cost the index) and the any-user fallback it degrades to.
      for (const sql of [TURN_START_ORD_SQL, TURN_START_ORD_ANY_USER_SQL]) {
        const details = (
          openZerosDb()
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all("c1", 0, 2) as { detail: string }[]
        ).map((r) => r.detail);

        // Both ord bounds have to reach the index: the lower one is what caps
        // the reverse walk at the rows the window could actually absorb. Losing
        // it still returns the right row, just after walking the chat to its
        // start.
        expect(
          details.some(
            (d) =>
              d.includes("SEARCH chat_messages") &&
              d.includes("idx_chat_messages_chat_ord") &&
              d.includes("ord>?") &&
              d.includes("ord<?"),
          ),
        ).toBe(true);
        expect(
          details.some((d) => /SCAN chat_messages\b(?! USING)/.test(d)),
        ).toBe(false);
      }
    });
  });

  it("FTS: cross-chat search over transcript content, hyphen-safe, follows updates", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const text = (id: string, t: string) => ({
      msgId: id,
      kind: "text",
      payload: JSON.stringify({ id, kind: "text", text: t }),
      createdAt: 1,
    });
    upsertChatMessagesBulk("c1", [
      text("m1", "the relay-core reducer forwards opaque ciphertext"),
      text("m2", "unrelated chatter about lunch"),
    ]);
    upsertChatMessage("c2", {
      msgId: "n1",
      kind: "tool",
      payload: JSON.stringify({
        id: "n1",
        kind: "tool",
        title: "Read relay/server.ts",
      }),
      createdAt: 3,
    });

    expect(searchMessages("ciphertext").map((h) => h.msgId)).toEqual(["m1"]);
    // cross-chat: "relay" hits c1's text AND c2's tool title
    expect(
      searchMessages("relay")
        .map((h) => h.msgId)
        .sort(),
    ).toEqual(["m1", "n1"]);
    // hyphenated term is literal, not the FTS NOT operator
    expect(searchMessages("relay-core").map((h) => h.msgId)).toEqual(["m1"]);
    // a streaming update changes content → the index follows
    upsertChatMessage("c1", text("m2", "now mentions ciphertext too"));
    expect(
      searchMessages("ciphertext")
        .map((h) => h.msgId)
        .sort(),
    ).toEqual(["m1", "m2"]);
    // a deleted message leaves the index
    db_deleteRow("c1", "m1");
    expect(searchMessages("relay-core")).toEqual([]);
    expect(searchMessages("   ")).toEqual([]);
  });

  it("delta sync: messages stamp a GLOBAL rev, list since a cursor, reset tombstones", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const text = (id: string, t: string) => ({
      msgId: id,
      kind: "text",
      payload: JSON.stringify({ id, role: "user", text: t }),
      createdAt: 1,
    });
    const base = headRev();
    upsertChatMessage("c1", text("m1", "hi"));
    // Insert stamps a fresh GLOBAL rev (not the old per-row rev=rev+1 counter).
    expect(headRev()).toBeGreaterThan(base);
    const d1 = listChatMessagesSince(base);
    expect(d1.map((m) => `${m.chatId}/${m.msgId}`)).toEqual(["c1/m1"]);
    expect(typeof d1[0]?.ord).toBe("number");

    // A streaming UPDATE bumps the global rev and reappears in a delta since the
    // pre-update head — the gap the old per-row counter left unsyncable.
    const beforeUpd = headRev();
    upsertChatMessage("c1", text("m1", "hi there"));
    expect(headRev()).toBeGreaterThan(beforeUpd);
    expect(listChatMessagesSince(beforeUpd).some((m) => m.msgId === "m1")).toBe(
      true,
    );
    // Nothing changed past the current head.
    expect(listChatMessagesSince(headRev())).toEqual([]);

    // Bulk insert into a second chat is routed by chatId, oldest-change first.
    upsertChatMessagesBulk("c2", [text("a", "a"), text("b", "b")]);
    expect(
      listChatMessagesSince(base)
        .filter((m) => m.chatId === "c2")
        .map((m) => m.msgId),
    ).toEqual(["a", "b"]);

    // truncate + clear record a msgreset tombstone so a delta puller re-windows.
    const beforeTrunc = headRev();
    truncateChatMessagesFrom("c2", "b");
    expect(tombstonesSince("msgreset", beforeTrunc)).toContain("c2");
    const beforeClear = headRev();
    clearChatMessages("c1");
    expect(tombstonesSince("msgreset", beforeClear)).toContain("c1");
  });

  it("annotates legacy mid-turn steer rows with their recorded turn owner", () => {
    setZerosDbPathForTesting(tmpDbFile());
    openZerosDb();
    const user = (id: string, createdAt: number) => ({
      msgId: id,
      kind: "text",
      payload: JSON.stringify({
        id,
        kind: "text",
        role: "user",
        text: id,
        createdAt,
      }),
      createdAt,
    });

    upsertChatMessagesBulk("steer-chat", [
      user("opening", 900),
      user("legacy-steer", 1_500),
      user("next-turn", 4_000),
    ]);
    startTurn({
      chatId: "steer-chat",
      turnId: "opening",
      workspaceId: "w1",
      folder: "/repo",
      agentId: "codex",
      summary: null,
      startedAt: 1_000,
      preSnapshot: null,
    });
    finishTurn("steer-chat", "opening", {
      endedAt: 3_000,
      stopReason: "end_turn",
      status: "completed",
      postSnapshot: null,
      files: [],
    });
    startTurn({
      chatId: "steer-chat",
      turnId: "next-turn",
      workspaceId: "w1",
      folder: "/repo",
      agentId: "codex",
      summary: null,
      startedAt: 4_100,
      preSnapshot: null,
    });

    const payloads = Object.fromEntries(
      windowChatMessages("steer-chat", 10).map((row) => [
        row.msgId,
        JSON.parse(row.payload) as { steeredTurnId?: string },
      ]),
    );
    expect(payloads["legacy-steer"]?.steeredTurnId).toBe("opening");
    expect(payloads.opening?.steeredTurnId).toBeUndefined();
    expect(payloads["next-turn"]?.steeredTurnId).toBeUndefined();
  });

  it("backfillChatMessageRevs stamps legacy rev=0 rows and is idempotent", () => {
    setZerosDbPathForTesting(tmpDbFile());
    const db = openZerosDb();
    db.prepare(
      "INSERT INTO chat_messages (chat_id, msg_id, ord, kind, payload, created_at, content, rev) VALUES (?,?,?,?,?,?,?,0)",
    ).run("c3", "z", 1, "text", "{}", 1, "");
    expect(backfillChatMessageRevs()).toBe(1);
    const row = db
      .prepare(
        "SELECT rev FROM chat_messages WHERE chat_id = 'c3' AND msg_id = 'z'",
      )
      .get() as { rev: number };
    expect(row.rev).toBeGreaterThan(0);
    expect(backfillChatMessageRevs()).toBe(0); // idempotent — no rev=0 rows left
  });
});

function db_deleteRow(chatId: string, msgId: string): void {
  // Direct delete to exercise the FTS delete trigger (no public delete-one yet).
  const db = openZerosDb();
  db.prepare("DELETE FROM chat_messages WHERE chat_id = ? AND msg_id = ?").run(
    chatId,
    msgId,
  );
}
