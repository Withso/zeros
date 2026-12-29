import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename, realpath, symlink, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  advanceLifecycle,
  closeState,
  seedFromDisk,
  getWorkspaceByBranch,
  getDetachState,
  getWorkspaceById,
  getWorkspaceMeta,
  insertWorkspace,
  listWorkspaces,
  reassignLocalWorkspaceOrganization,
  setDetachState,
  setStateRootForTesting,
  setWorkspaceMeta,
  updateWorkspace,
  deleteWorkspaceRow,
  clearDetachState,
  writeWorktreeSeed,
} from "../state";
import { removeRepoByRoot, listProjects, upsertRepoByRoot, projectForRoot, workspaceRepoSlug } from "../../db/projects";
import { openSqlite } from "../../db/sqlite";
import { openZerosDb } from "../../db/database";
import { worktreeSeedPath } from "../../db/paths";
import type { Workspace } from "../types";

function sampleWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  const now = Date.now();
  const id = overrides.id ?? "ws_aaa111-foo";
  return {
    id,
    canonicalId: overrides.canonicalId ?? randomUUID(),
    repoSlug: "test-repo",
    repoRoot: "/tmp/test-repo",
    // Derived from the id, not a constant: (repo_slug, lower(branch)) is
    // UNIQUE since migration 24, so fixtures in one repo that differ only by
    // id must still differ by branch.
    branch: `zeros/${id}`,
    baseBranch: "main",
    path: `/tmp/worktrees/test-repo/${id}`,
    kind: "code",
    organizationId: null,
    placement: "local",
    viewMode: "code",
    status: "in-progress",
    createdAt: now,
    archivedAt: null,
    stashRef: null,
    archivedHead: null,
    archiveSnapshot: null,
    prNumber: null,
    prState: null,
    prUrl: null,
    agentId: null,
    lastActiveAt: now,
    setupState: null,
    ...overrides,
  };
}

describe("state", () => {
  let stateRoot: string;

  beforeEach(async () => {
    stateRoot = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-state-test-")));
    setStateRootForTesting(stateRoot);
  });

  afterEach(async () => {
    closeState();
    setStateRootForTesting(null);
    try {
      await rm(stateRoot, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it("keeps the earlier project on a tie and never splits the same folder through a link", async () => {
    const a = path.join(stateRoot, "one"), b = path.join(stateRoot, "two");
    await mkdir(a); await mkdir(b);
    await symlink(a, path.join(stateRoot, "alias"));
    for (const repoRoot of [a, b, path.join(stateRoot, "alias")]) upsertRepoByRoot({ repoRoot, repoSlug: "api" });
    expect(listProjects([])).toHaveLength(2);
    openZerosDb().exec("UPDATE repos SET added_at = 1, repo_slug = 'api'");
    closeState();
    const rows = listProjects([]).sort((x,y) => x.id.localeCompare(y.id));
    expect(rows.map(p => p.repoSlug)).toEqual(["api", "api-2"]);
    closeState();
    expect(listProjects([]).sort((x,y) => x.id.localeCompare(y.id))).toEqual(rows);
  });

  it("reuses a linked folder's slug before registration and after an offline alias comes back", async () => {
    const a = path.join(stateRoot, "a"), b = path.join(stateRoot, "b"), link = path.join(stateRoot, "link");
    await mkdir(a); await mkdir(b); await symlink(b, link);
    insertWorkspace(sampleWorkspace({ repoRoot: link, repoSlug: "api-2" }));
    expect.soft(workspaceRepoSlug(b, "api")).toBe("api-2");
    await rm(link);
    for (const [i, repoRoot] of [a, b, link].entries()) {
      upsertRepoByRoot({ repoRoot, repoSlug: "placeholder-" + i });
      openZerosDb().prepare("UPDATE repos SET added_at = ? WHERE repo_slug = ?").run(i, "placeholder-" + i);
    }
    openZerosDb().exec("UPDATE repos SET repo_slug = 'api'; UPDATE workspaces SET repo_slug = 'api'");
    await symlink(b, link);
    closeState();
    expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", "api-2", "api-2"]);
  });

  it("keeps a hidden registration reserved without any workspaces", async () => {
    const first = { repoRoot: path.join(stateRoot, "one"), repoSlug: "api" };
    const second = { repoRoot: path.join(stateRoot, "two"), repoSlug: "api" };
    upsertRepoByRoot(first);
    removeRepoByRoot(first.repoRoot);
    openZerosDb().exec("UPDATE repos SET added_at = 1");
    await mkdir(second.repoRoot);
    upsertRepoByRoot(second);
    expect(projectForRoot(second.repoRoot)?.repoSlug).toBe("api-2");
    upsertRepoByRoot(first);
    expect(projectForRoot(first.repoRoot)?.repoSlug).toBe("api");
  });

  it("rejoins an offline folder that comes back as a link", async () => {
    const a = path.join(stateRoot, "one"), b = path.join(stateRoot, "two");
    await mkdir(a);
    upsertRepoByRoot({ repoRoot: a, repoSlug: "api" });
    openZerosDb().exec("UPDATE repos SET added_at = 1");
    upsertRepoByRoot({ repoRoot: b, repoSlug: "api" });
    expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", "api"]);
    await symlink(a, b);
    expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", "api"]);
  });

  it("keeps a linked checkout's slug while its disk is away at startup", async () => {
    const disk = path.join(stateRoot, "disk"), away = disk + "-away", link = path.join(stateRoot, "link");
    await mkdir(disk);
    await symlink(disk, link);
    upsertRepoByRoot({ repoRoot: link, repoSlug: "api" });
    openZerosDb().exec("UPDATE repos SET added_at = 1");
    const ws = sampleWorkspace({ repoRoot: link, repoSlug: "api" });
    insertWorkspace(ws);
    await rename(disk, away);
    closeState();
    listProjects([ws]);
    expect(getWorkspaceById(ws.id)?.repoSlug).toBe("api");
    await rename(away, disk);
    expect(listProjects([ws]).every(p => p.repoSlug === "api")).toBe(true);
  });

  it("waits until the later folder returns before separating its slug", async () => {
    const a = path.join(stateRoot, "a"), b = path.join(stateRoot, "b");
    upsertRepoByRoot({ repoRoot: a, repoSlug: "api" });
    openZerosDb().exec("UPDATE repos SET added_at = 1");
    upsertRepoByRoot({ repoRoot: b, repoSlug: "api" });
    expect(projectForRoot(b)?.repoSlug).toBe("api");
    await mkdir(b);
    expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", "api-2"]);
  });

  function checkout(repoRoot: string, branch: string) {
    const folder = repoRoot + "-checkout";
    const git = (...args: string[]) => execFileSync("git", ["-C", repoRoot, ...args]);
    git("init", "-q", "-b", "main");
    git("-c", "user.name=test", "-c", "user.email=test", "commit", "-q", "--allow-empty", "-m", "initial");
    git("worktree", "add", "-q", "-b", branch, folder);
    return folder;
  }

  it("does not move a workspace when its saved link points to another project", async () => {
    const a = path.join(stateRoot, "a"), b = path.join(stateRoot, "b"), link = path.join(stateRoot, "link");
    await mkdir(a); await mkdir(b);
    await symlink(a, link);
    upsertRepoByRoot({ repoRoot: a, repoSlug: "api" });
    upsertRepoByRoot({ repoRoot: b, repoSlug: "api-2" });
    const ws = sampleWorkspace({ repoRoot: link, repoSlug: "api", path: checkout(a, "topic"), branch: "topic" });
    insertWorkspace(ws);
    await rm(link);
    await symlink(b, link);
    closeState();
    listProjects(listWorkspaces());
    expect(getWorkspaceById(ws.id)).toMatchObject({ repoSlug: "api", repoRoot: link, path: ws.path });
  });

  it("moves Other back to A when B releases it later in the same pass", async () => {
    const disk = path.join(stateRoot, "disk"), link = path.join(disk, "link");
    const a = path.join(stateRoot, "a"), b = path.join(disk, "b"), c = path.join(stateRoot, "c");
    await mkdir(disk);
    for (const root of [a, b, c]) await mkdir(root);
    await symlink(a, link);
    const otherB = checkout(b, "Other");
    const topicA = checkout(a, "topic");
    await rename(disk, disk + "-away");
    await rename(c, c + "-away");
    const db = openZerosDb();
    for (const [i, repoRoot] of [link, a, b, c].entries()) {
      upsertRepoByRoot({ repoRoot, repoSlug: "saved-" + i });
      db.prepare("UPDATE repos SET added_at = ? WHERE root_path = ?").run(i, repoRoot);
    }
    db.exec("UPDATE repos SET repo_slug = 'api'");
    insertWorkspace(sampleWorkspace({ id: "ws_b", repoRoot: b, repoSlug: "api", branch: "Other", path: otherB }));
    insertWorkspace(sampleWorkspace({ id: "ws_a", repoRoot: a, repoSlug: "api", branch: "topic", path: topicA }));
    closeState();
    const names = () => listProjects(listWorkspaces()).map(p => p.repoSlug);
    expect(names()).toEqual(["api", "api-2", "api", "api"]);
    const otherA = path.join(stateRoot, "other");
    execFileSync("git", ["-C", a, "worktree", "add", "-q", "-b", "Other", otherA]);
    insertWorkspace(sampleWorkspace({ id: "ws_other", repoRoot: a, repoSlug: "api-2", branch: "Other", path: otherA }));
    await rename(disk + "-away", disk);
    expect(names()).toEqual(["api", "api", "api-3", "api"]);
    expect(listWorkspaces({ repoSlug: "api" }).map(w => w.id).sort()).toEqual(["ws_a", "ws_other"]);
    expect(getWorkspaceById("ws_b")).toMatchObject({ repoSlug: "api-3", path: otherB });
  });

  it("returns topic to A after B waits for C and A waits for B", async () => {
    const disk = path.join(stateRoot, "disk");
    const a = path.join(stateRoot, "a"), b = path.join(disk, "b"), c = path.join(disk, "c");
    const linkA = path.join(disk, "link-a"), linkB = path.join(disk, "link-b");
    await mkdir(disk);
    for (const root of [a, b, c]) await mkdir(root);
    await symlink(a, linkA);
    await symlink(b, linkB);
    const paths = [a, b, c].map(root => checkout(root, "topic"));
    await rename(disk, disk + "-away");
    const db = openZerosDb();
    for (const [i, repoRoot] of [linkA, a, linkB, b, c].entries()) {
      upsertRepoByRoot({ repoRoot, repoSlug: "saved-" + i });
      db.prepare("UPDATE repos SET added_at = ? WHERE root_path = ?").run(i, repoRoot);
    }
    db.exec("UPDATE repos SET repo_slug = CASE WHEN added_at IN (2, 4) THEN 'api-3' ELSE 'api' END");
    closeState();
    const names = () => listProjects(listWorkspaces()).map(p => p.repoSlug);
    expect(names()).toEqual(["api", "api-2", "api-3", "api", "api-3"]);
    for (const [i, repoRoot] of [a, b, c].entries()) {
      insertWorkspace(sampleWorkspace({ id: "ws_" + i, repoRoot, repoSlug: ["api-2", "api", "api-3"][i],
        branch: "topic", path: paths[i] }));
    }
    await rename(disk + "-away", disk);
    expect(names()).toEqual(["api", "api", "api-3", "api-3", "api-3-2"]);
    for (const [i, repoSlug] of ["api", "api-3", "api-3-2"].entries()) {
      expect(listWorkspaces({ repoSlug }).map(w => w.id)).toEqual(["ws_" + i]);
    }
  });

  it.each(["012", "021", "102", "120", "201", "210"].flatMap(order =>
    [true, false].map(restart => ({ order, restart }))))(
    "keeps assignments across unplug cycles (order $order, restart $restart)", async ({ order, restart }) => {
      const roots = ["a", "b", "c"].map(name => path.join(stateRoot, name));
      const db = openZerosDb();
      for (const [i, repoRoot] of roots.entries()) {
        await mkdir(repoRoot);
        upsertRepoByRoot({ repoRoot, repoSlug: "api" });
        db.prepare("UPDATE repos SET added_at = ? WHERE root_path = ?").run(i, repoRoot);
        const branch = "topic-" + i;
        insertWorkspace(sampleWorkspace({ id: "ws_" + i, repoRoot, repoSlug: "api", branch,
          path: checkout(repoRoot, branch), organizationId: i ? "org" : null }));
      }
      db.exec("UPDATE repos SET repo_slug = 'api'");
      const sequence = [...order].map(i => roots[Number(i)]);
      const names = () => listProjects(listWorkspaces()).map(p => p.repoSlug);
      const check = () => {
        const slugs = names();
        expect(new Set(slugs).size).toBe(3);
        expect(getWorkspaceById("ws_1")).toMatchObject({ repoSlug: slugs[1], organizationId: "org" });
        return slugs;
      };
      for (const root of sequence) await rename(root, root + "-away");
      closeState();
      expect(names()).toEqual(["api", "api", "api"]);
      for (const root of sequence) {
        await rename(root + "-away", root);
        if (restart) closeState();
        const slugs = names();
        if (root === roots[0]) expect(new Set(slugs).size).toBe(3);
      }
      const assigned = check();
      for (const root of sequence) {
        await rename(root, root + "-away");
        closeState();
        expect(check()).toEqual(assigned);
        await rename(root + "-away", root);
        expect(check()).toEqual(assigned);
      }
    },
  );

  it.each(["Topic", "topic"])("reuses a prior name after an older writer resets the registrations (%s)", async branch => {
    const a = path.join(stateRoot, "a"), b = path.join(stateRoot, "b");
    await mkdir(a); await mkdir(b);
    upsertRepoByRoot({ repoRoot: a, repoSlug: "api" });
    openZerosDb().exec("UPDATE repos SET added_at = 1");
    upsertRepoByRoot({ repoRoot: b, repoSlug: "api" });
    insertWorkspace(sampleWorkspace({ repoRoot: a, repoSlug: "api", branch: "topic", path: checkout(a, "topic") }));
    insertWorkspace(sampleWorkspace({ id: "ws_b", repoRoot: b, repoSlug: "api-2", branch, path: checkout(b, branch) }));
    openZerosDb().exec("UPDATE repos SET repo_slug = 'api'");
    await rename(b, b + "-away");
    closeState();
    expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", "api-2"]);
    await rename(b + "-away", b);
    expect(getWorkspaceByBranch(b, "topic")).toMatchObject({ id: "ws_b", branch, repoSlug: "api-2" });
    expect(listWorkspaces()).toHaveLength(2);
  });

  it("holds the writer slot before reading the startup registrations", () => {
    openZerosDb();
    const second = openSqlite(path.join(stateRoot, "zeros.db"));
    second.pragma("busy_timeout = 0");
    try {
      listProjects([{ repoSlug: "api", repoRoot: stateRoot, get placement() {
        expect(() => second.exec("BEGIN IMMEDIATE; ROLLBACK")).toThrow(/locked/);
        return "cloud";
      } }]);
    } finally { second.close(); }
  });

  it("keeps every row when an existing local project shares a slug with cloud and a connected computer", async () => {
    const local = { repoRoot: stateRoot, repoSlug: "api" };
    upsertRepoByRoot(local);
    insertWorkspace(sampleWorkspace(local));
    for (const [i, repoRoot] of [stateRoot, path.join(stateRoot, "other"), ""].entries()) {
      insertWorkspace(sampleWorkspace({ id: "ws_cloud_" + i, repoRoot, repoSlug: "api", placement: "cloud", organizationId: "org" }));
    }
    openZerosDb().prepare("INSERT INTO repos (id, canonical_id, root_path, repo_slug) VALUES ('remote', ?, 'remote://computer/repo', 'api')").run(randomUUID());
    const snapshot = () => ({
      projects: openZerosDb().prepare("SELECT * FROM repos ORDER BY id").all(),
      workspaces: openZerosDb().prepare("SELECT * FROM workspaces ORDER BY id").all(),
    });
    const before = snapshot();
    closeState();
    listProjects(listWorkspaces());
    expect(snapshot()).toEqual(before);
    const second = path.join(stateRoot, "second");
    await mkdir(second);
    upsertRepoByRoot({ repoRoot: second, repoSlug: "api" });
    expect(projectForRoot(stateRoot)?.repoSlug).toBe("api");
    expect(projectForRoot(second)?.repoSlug).toBe("api-2");
  });

  it("reserves the slugs of a non-local project and a cloud workspace", () => {
    const db = openZerosDb();
    db.prepare("INSERT INTO repos (id, canonical_id, root_path, repo_slug, hidden) VALUES ('remote', ?, 'remote://computer/repo', 'api', 1)").run(randomUUID());
    insertWorkspace(sampleWorkspace({ placement: "cloud", repoSlug: "api-2", organizationId: "org" }));
    upsertRepoByRoot({ repoRoot: stateRoot, repoSlug: "api" });
    expect(projectForRoot(stateRoot)?.repoSlug).toBe("api-3");
    expect(db.prepare("SELECT repo_slug FROM repos WHERE id = 'remote'").pluck().get()).toBe("api");
  });

  it("never seeds a local registration from a cloud or connected computer", async () => {
    const root = path.join(stateRoot, "api");
    await mkdir(root);
    upsertRepoByRoot({ repoRoot: root, repoSlug: "api" });
    const cloud = sampleWorkspace({ repoRoot: stateRoot, placement: "cloud", repoSlug: "api" });
    const remote = sampleWorkspace({ repoRoot: "remote://computer/repo", repoSlug: "api" });
    expect(listProjects([cloud, remote])).toMatchObject([{ repoSlug: "api" }]);
  });

  it("keeps a historical duplicate from blocking repairs in other projects", async () => {
    const db = openZerosDb();
    const dirs = ["a", "b", "c", "d"].map(name => path.join(stateRoot, name));
    for (const [i, repoRoot] of dirs.entries()) {
      await mkdir(repoRoot);
      upsertRepoByRoot({ repoRoot, repoSlug: "placeholder-" + i });
      db.prepare("UPDATE repos SET added_at = ? WHERE repo_slug = ?").run(i, "placeholder-" + i);
    }
    db.exec("UPDATE repos SET repo_slug = CASE WHEN added_at < 2 THEN 'api' ELSE 'web' END");
    insertWorkspace(sampleWorkspace({ id: "ws_old", repoRoot: dirs[1], repoSlug: "archive", archivedAt: 1, branch: "topic" }));
    insertWorkspace(sampleWorkspace({ id: "ws_live", repoRoot: dirs[1], repoSlug: "api", branch: "topic" }));
    closeState();
    const projects = listProjects([]);
    expect(projects[3].repoSlug).toBe("web-2");
    expect(projects[1].repoSlug).not.toBe("api");
    expect(getWorkspaceByBranch(dirs[1], "topic")?.id).toBe("ws_live");
    expect(getWorkspaceById("ws_live")?.repoSlug).toBe(projects[1].repoSlug);
    expect(getWorkspaceById("ws_old")?.archivedAt).toBe(1);
  });

  it("splits existing slug collisions once in registration order and recovers stale seeds", async () => {
    const a = path.join(stateRoot, "a"), b = path.join(stateRoot, "b");
    await mkdir(a); await mkdir(b);
    const db = openZerosDb();
    upsertRepoByRoot({ repoRoot: a, repoSlug: "api" });
    upsertRepoByRoot({ repoRoot: b, repoSlug: "before" });
    db.exec("UPDATE repos SET added_at = CASE WHEN repo_slug = 'api' THEN 1 ELSE 2 END, repo_slug = 'api'");
    const second = sampleWorkspace({ id: "ws_b", repoRoot: b, repoSlug: "api", path: b });
    insertWorkspace(second);
    insertWorkspace(sampleWorkspace({ id: "ws_a", repoRoot: a, repoSlug: "api" }));
    insertWorkspace(sampleWorkspace({ id: "ws_cloud", repoRoot: b, repoSlug: "api-2", placement: "cloud", organizationId: "org" }));
    writeWorktreeSeed(second);
    const file = worktreeSeedPath(b), before = await readFile(file, "utf8");
    closeState();
    expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", "api-3"]);
    expect(getWorkspaceById(second.id)?.repoSlug).toBe("api-3");
    expect(getWorkspaceById("ws_cloud")?.repoSlug).toBe("api-2");
    expect(await readFile(file, "utf8")).toBe(before);
    openZerosDb().exec("UPDATE repos SET repo_slug = 'api'; UPDATE workspaces SET repo_slug = 'free-again' WHERE id = 'ws_b'");
    closeState();
    listProjects([]);
    upsertRepoByRoot({ repoRoot: b, repoSlug: "api" });
    expect(projectForRoot(b)?.repoSlug).toBe("free-again");
    deleteWorkspaceRow(second.id);
    seedFromDisk();
    expect(getWorkspaceById(second.id)?.repoSlug).toBe("free-again");
  });

  it.each([true, false])("rolls back both slugs on failure and retries on restart (online %s)", async online => {
    const a = path.join(stateRoot, "a"), b = path.join(stateRoot, "b");
    await mkdir(a); await mkdir(b);
    checkout(a, "main-topic");
    upsertRepoByRoot({ repoRoot: a, repoSlug: "api" });
    upsertRepoByRoot({ repoRoot: b, repoSlug: "api" });
    openZerosDb().exec("UPDATE repos SET repo_slug = 'api'");
    closeState();
    const db = openZerosDb();
    db.prepare("UPDATE repos SET added_at = 1 WHERE root_path = ?").run(projectForRoot(a)!.repoRoot);
    insertWorkspace(sampleWorkspace({ repoRoot: b, repoSlug: "api", path: checkout(b, "topic") }));
    if (!online) await rename(b, b + "-away");
    db.exec("CREATE TEMP TRIGGER fail BEFORE UPDATE OF repo_slug ON workspaces BEGIN SELECT RAISE(ABORT, 'stop'); END");
    expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", "api"]);
    closeState();
    expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", "api-2"]);
  });

  it("retries an offline split if the outer transaction could not commit", async () => {
    const a = path.join(stateRoot, "a"), b = path.join(stateRoot, "b");
    await mkdir(a); await mkdir(b);
    checkout(a, "main-topic");
    upsertRepoByRoot({ repoRoot: a, repoSlug: "api" });
    openZerosDb().exec("UPDATE repos SET added_at = 1");
    upsertRepoByRoot({ repoRoot: b, repoSlug: "api" });
    insertWorkspace(sampleWorkspace({ repoRoot: b, repoSlug: "api", path: checkout(b, "topic") }));
    openZerosDb().exec("UPDATE repos SET repo_slug = 'api'; UPDATE workspaces SET repo_slug = 'api'");
    await rename(b, b + "-away");
    closeState();
    const db = openZerosDb();
    db.exec(`CREATE TEMP TABLE parent (id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE child (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TEMP TRIGGER fail AFTER UPDATE OF repo_slug ON workspaces BEGIN INSERT INTO child VALUES (1); END`);
    expect(() => listProjects([])).toThrow(/FOREIGN KEY/);
    expect(getWorkspaceById("ws_aaa111-foo")?.repoSlug).toBe("api");
    db.exec("DROP TRIGGER fail");
    expect(listProjects([]).map(p => p.repoSlug)).toEqual(["api", "api-2"]);
  });

  it("prefers the live owner to an archive under another slug", () => {
    const old = sampleWorkspace({ archivedAt: 1, branch: "topic" });
    insertWorkspace(old);
    insertWorkspace(sampleWorkspace({ id: "ws_live", repoSlug: "api-2", branch: "topic" }));
    expect(getWorkspaceByBranch(old.repoRoot, "topic")?.id).toBe("ws_live");
  });

  it("insert + get round-trips a workspace", () => {
    const ws = sampleWorkspace({ number: 7, title: "Fix login" });
    insertWorkspace(ws);
    const got = getWorkspaceById(ws.id);
    expect(got).toEqual(ws);
  });

  it("numbers a workspace inserted without a number, and it starts Untitled", () => {
    const ws = sampleWorkspace();
    insertWorkspace(ws);
    expect(getWorkspaceById(ws.id)).toEqual({ ...ws, number: 1, title: null });
  });

  it("round-trips organization ownership and cloud placement metadata", () => {
    const ws = sampleWorkspace({
      organizationId: "org_123",
      placement: "cloud",
    });
    insertWorkspace(ws);
    expect(getWorkspaceById(ws.id)).toMatchObject({
      organizationId: "org_123",
      placement: "cloud",
    });
  });

  it("reassigns orphaned local rows to Personal without adopting cloud rows", () => {
    insertWorkspace(
      sampleWorkspace({ id: "ws_local", organizationId: "org_old" }),
    );
    insertWorkspace(
      sampleWorkspace({
        id: "ws_cloud",
        organizationId: "org_old",
        placement: "cloud",
      }),
    );
    insertWorkspace(
      sampleWorkspace({ id: "ws_other", organizationId: "org_other" }),
    );

    expect(reassignLocalWorkspaceOrganization("org_old", "personal_1")).toEqual(
      { changes: 1, repoSlugs: ["test-repo"] },
    );
    expect(getWorkspaceById("ws_local")?.organizationId).toBe("personal_1");
    expect(getWorkspaceById("ws_cloud")?.organizationId).toBe("org_old");
    expect(getWorkspaceById("ws_other")?.organizationId).toBe("org_other");
  });

  it("updates crash-recovery ownership when a local row moves to Personal", async () => {
    const workspacePath = path.join(
      stateRoot,
      "worktrees",
      "test-repo",
      "ws_local",
    );
    await mkdir(workspacePath, { recursive: true });
    const workspace = sampleWorkspace({
      id: "ws_local",
      path: workspacePath,
      organizationId: "org_old",
    });
    insertWorkspace(workspace);
    writeWorktreeSeed(workspace);

    reassignLocalWorkspaceOrganization("org_old", "personal_1");

    const recovered = JSON.parse(
      await readFile(worktreeSeedPath(workspacePath), "utf8"),
    ) as Workspace;
    expect(recovered.organizationId).toBe("personal_1");
  });

  it("detaches account-owned Personal metadata without changing files or cloud ownership", async () => {
    const workspacePath = path.join(
      stateRoot,
      "worktrees",
      "test-repo",
      "personal",
    );
    await mkdir(workspacePath, { recursive: true });
    const local = sampleWorkspace({
      id: "ws_personal",
      path: workspacePath,
      organizationId: "personal_deleted_account",
    });
    const cloud = sampleWorkspace({
      id: "ws_cloud",
      organizationId: "personal_deleted_account",
      placement: "cloud",
    });
    const organizationLocal = sampleWorkspace({
      id: "ws_org",
      organizationId: "org_business",
    });
    insertWorkspace(local);
    insertWorkspace(cloud);
    insertWorkspace(organizationLocal);
    writeWorktreeSeed(local);

    expect(
      reassignLocalWorkspaceOrganization("personal_deleted_account", null),
    ).toEqual({
      changes: 1,
      repoSlugs: ["test-repo"],
    });
    // The moved workspace takes the next number in Local's own sequence.
    expect(getWorkspaceById(local.id)).toEqual({
      ...local,
      organizationId: null,
      number: 1,
      title: null,
    });
    // Cloud rows are numbered by the control plane, never by this database.
    expect(getWorkspaceById(cloud.id)).toEqual({ ...cloud, number: null, title: null });
    expect(getWorkspaceById(organizationLocal.id)).toEqual({ ...organizationLocal, number: 1, title: null });
    const seed = JSON.parse(
      await readFile(worktreeSeedPath(workspacePath), "utf8"),
    );
    expect(seed.organizationId).toBeNull();
    expect(
      reassignLocalWorkspaceOrganization("personal_deleted_account", null),
    ).toEqual({
      changes: 0,
      repoSlugs: [],
    });
  });

  // Workspace names are allocated colours with no random tail (2026-07-29),
  // so the DB — not the improbability of a hex collision — is what keeps them
  // unique. See migration 24.
  describe("workspace name uniqueness", () => {
    it("rejects a duplicate branch within one repo", () => {
      insertWorkspace(
        sampleWorkspace({
          id: "ws_1",
          repoSlug: "alpha",
          branch: "zeros/Cream",
        }),
      );
      expect(() =>
        insertWorkspace(
          sampleWorkspace({
            id: "ws_2",
            repoSlug: "alpha",
            branch: "zeros/Cream",
          }),
        ),
      ).toThrow(expect.objectContaining({ code: "WORKSPACE_ALREADY_EXISTS" }));
    });

    it("allows the SAME name in a different repo", () => {
      // The whole point of scoping to repo_slug: "Cream" in two projects is
      // two unrelated workspaces, with separate refs and separate folders.
      insertWorkspace(
        sampleWorkspace({
          id: "ws_1",
          repoSlug: "alpha",
          branch: "zeros/Cream",
        }),
      );
      insertWorkspace(
        sampleWorkspace({
          id: "ws_2",
          repoSlug: "beta",
          branch: "zeros/Cream",
        }),
      );
      expect(
        listWorkspaces({ repoSlug: "alpha" }).map((w) => w.branch),
      ).toEqual(["zeros/Cream"]);
      expect(listWorkspaces({ repoSlug: "beta" }).map((w) => w.branch)).toEqual(
        ["zeros/Cream"],
      );
    });

    it("treats names differing only by case as the same name", () => {
      // macOS folds case and git loose refs are files, so zeros/Cream and
      // zeros/cream are ONE ref on the machines this ships to.
      insertWorkspace(
        sampleWorkspace({
          id: "ws_1",
          repoSlug: "alpha",
          branch: "zeros/Cream",
        }),
      );
      expect(() =>
        insertWorkspace(
          sampleWorkspace({
            id: "ws_2",
            repoSlug: "alpha",
            branch: "zeros/cream",
          }),
        ),
      ).toThrow(expect.objectContaining({ code: "WORKSPACE_ALREADY_EXISTS" }));
    });

    it("frees the name once the row is deleted", () => {
      insertWorkspace(
        sampleWorkspace({
          id: "ws_1",
          repoSlug: "alpha",
          branch: "zeros/Cream",
        }),
      );
      deleteWorkspaceRow("ws_1");
      expect(() =>
        insertWorkspace(
          sampleWorkspace({
            id: "ws_2",
            repoSlug: "alpha",
            branch: "zeros/Cream",
          }),
        ),
      ).not.toThrow();
    });

    it("keeps the name reserved while the workspace is merely ARCHIVED", () => {
      // An archived workspace still owns its name: its branch and folder
      // usually still exist, and restoring it must not find a squatter.
      insertWorkspace(
        sampleWorkspace({
          id: "ws_1",
          repoSlug: "alpha",
          branch: "zeros/Cream",
          archivedAt: Date.now(),
        }),
      );
      expect(() =>
        insertWorkspace(
          sampleWorkspace({
            id: "ws_2",
            repoSlug: "alpha",
            branch: "zeros/Cream",
          }),
        ),
      ).toThrow(expect.objectContaining({ code: "WORKSPACE_ALREADY_EXISTS" }));
    });
  });

  it("listWorkspaces filters by repoSlug", () => {
    insertWorkspace(sampleWorkspace({ id: "ws_1", repoSlug: "alpha" }));
    insertWorkspace(sampleWorkspace({ id: "ws_2", repoSlug: "beta" }));
    insertWorkspace(sampleWorkspace({ id: "ws_3", repoSlug: "alpha" }));
    const got = listWorkspaces({ repoSlug: "alpha" });
    expect(got.map((w) => w.id).sort()).toEqual(["ws_1", "ws_3"]);
  });

  it("listWorkspaces filters by status", () => {
    insertWorkspace(sampleWorkspace({ id: "ws_1", status: "in-progress" }));
    insertWorkspace(sampleWorkspace({ id: "ws_2", status: "in-review" }));
    insertWorkspace(sampleWorkspace({ id: "ws_3", status: "done" }));
    const got = listWorkspaces({ status: "in-review" });
    expect(got.map((w) => w.id)).toEqual(["ws_2"]);
  });

  it("listWorkspaces filters by archived flag (orthogonal to status)", () => {
    insertWorkspace(
      sampleWorkspace({ id: "ws_1", status: "in-progress", archivedAt: null }),
    );
    insertWorkspace(
      sampleWorkspace({ id: "ws_2", status: "done", archivedAt: Date.now() }),
    );
    expect(listWorkspaces({ archived: true }).map((w) => w.id)).toEqual([
      "ws_2",
    ]);
    expect(listWorkspaces({ archived: false }).map((w) => w.id)).toEqual([
      "ws_1",
    ]);
  });

  it("updateWorkspace patches fields", () => {
    const ws = sampleWorkspace();
    insertWorkspace(ws);
    updateWorkspace(ws.id, {
      status: "in-review",
      prNumber: 42,
      prState: "draft",
    });
    const got = getWorkspaceById(ws.id);
    expect(got?.status).toBe("in-review");
    expect(got?.prNumber).toBe(42);
    expect(got?.prState).toBe("draft");
    expect(got?.branch).toBe(ws.branch); // unchanged
  });

  it("keeps viewMode canonical while mirroring the legacy kind field", () => {
    const ws = sampleWorkspace();
    insertWorkspace(ws);

    updateWorkspace(ws.id, { viewMode: "design" });
    expect(getWorkspaceById(ws.id)).toMatchObject({
      viewMode: "design",
      kind: "design",
    });

    // A rolling-upgrade caller may still use the old spelling. The state
    // boundary normalizes it into the same atomic pair instead of letting the
    // two persisted fields diverge.
    updateWorkspace(ws.id, { kind: "code" });
    expect(getWorkspaceById(ws.id)).toMatchObject({
      viewMode: "code",
      kind: "code",
    });
  });

  it("advanceLifecycle advances, but respects the cancelled + archived guards", () => {
    // Normal auto-advance: in-progress → in-review.
    insertWorkspace(sampleWorkspace({ id: "adv_1", status: "in-progress" }));
    advanceLifecycle("adv_1", "in-review");
    expect(getWorkspaceById("adv_1")?.status).toBe("in-review");

    // Cancelled is sticky — an auto-transition never revives it.
    insertWorkspace(sampleWorkspace({ id: "adv_2", status: "cancelled" }));
    advanceLifecycle("adv_2", "done");
    expect(getWorkspaceById("adv_2")?.status).toBe("cancelled");

    // Archived rows are frozen — status is preserved through auto-transitions.
    insertWorkspace(
      sampleWorkspace({
        id: "adv_3",
        status: "in-review",
        archivedAt: Date.now(),
      }),
    );
    advanceLifecycle("adv_3", "done");
    expect(getWorkspaceById("adv_3")?.status).toBe("in-review");
  });

  it("deleteWorkspaceRow cascades to workspace_meta", () => {
    const ws = sampleWorkspace();
    insertWorkspace(ws);
    setWorkspaceMeta(ws.id, "foo", "bar");
    expect(getWorkspaceMeta(ws.id, "foo")).toBe("bar");
    deleteWorkspaceRow(ws.id);
    expect(getWorkspaceMeta(ws.id, "foo")).toBeNull();
  });

  it("workspace_meta upserts on conflict", () => {
    const ws = sampleWorkspace();
    insertWorkspace(ws);
    setWorkspaceMeta(ws.id, "k", "v1");
    setWorkspaceMeta(ws.id, "k", "v2");
    expect(getWorkspaceMeta(ws.id, "k")).toBe("v2");
  });

  it("detach_state set / get / clear", () => {
    expect(getDetachState()).toBeNull();
    setDetachState({
      workspaceId: "ws_1",
      preRootHead: "deadbeef",
      checkpointSha: null,
      startedAt: 1000,
      lockfilePid: 9999,
    });
    const got = getDetachState();
    expect(got?.workspaceId).toBe("ws_1");
    expect(got?.preRootHead).toBe("deadbeef");
    clearDetachState();
    expect(getDetachState()).toBeNull();
  });

  it("detach_state enforces singleton via id=1 conflict", () => {
    setDetachState({
      workspaceId: "ws_a",
      preRootHead: "aaa",
      checkpointSha: null,
      startedAt: 1,
      lockfilePid: 100,
    });
    setDetachState({
      workspaceId: "ws_b",
      preRootHead: "bbb",
      checkpointSha: "ccc",
      startedAt: 2,
      lockfilePid: 200,
    });
    const got = getDetachState();
    expect(got?.workspaceId).toBe("ws_b");
    expect(got?.checkpointSha).toBe("ccc");
  });
});
