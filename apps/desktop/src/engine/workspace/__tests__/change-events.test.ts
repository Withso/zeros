import { describe, expect, it } from "vitest";

import {
  dbChangedIncludesOriginator,
  dbChangedKinds,
  LONG_LIFECYCLE_OPS,
} from "../change-events";

describe("dbChangedKinds", () => {
  it("refreshes workspace consumers on the Mac that saved the title", () => {
    expect(dbChangedKinds("workspace.rename")).toEqual(["workspaces"]);
    expect(dbChangedIncludesOriginator("workspace.rename")).toBe(true);
  });

  it("publishes Local asset insertion notifications", () => {
    expect(dbChangedKinds("design.asset.insert")).toEqual(["workspaces"]);
    expect(dbChangedIncludesOriginator("design.asset.insert")).toBe(false);
  });
  it.each(["design.renameDirectory", "design.adoptDirectory", "design.removeDirectory"])("preserves Local broadcast behavior for %s", op => {
    expect(dbChangedKinds(op)).toEqual(["workspaces", "settings"]);
    expect(dbChangedIncludesOriginator(op)).toBe(false);
  });
  it("does not invalidate workspace views for a Design dry-run", () => {
    expect(dbChangedKinds("design.transaction.apply", { result: { dryRun: true } })).toBeNull();
  });
  it.each([
    "chats.upsert",
    "chats.createChild",
    "chats.delete",
    "chats.bulkUpsert",
    "chats.clearProviderIdentity",
  ])("classifies %s as chat server state", (op) => {
    expect(dbChangedKinds(op)).toEqual(["chats"]);
  });

  it.each([
    "project.remove",
    "project.rename",
  ])("classifies %s as project server state", (op) => {
    expect(dbChangedKinds(op)).toEqual(["projects"]);
  });

  it("tells every window, also the one that asked, which chats a removal took with it", () => {
    for (const op of ["workspace.delete", "workspace.deleteFromRepository", "workspace.deleteMissing"]) {
      expect(dbChangedKinds(op, { ok: true, chats: 2 })).toEqual(["workspaces", "chats"]);
      expect(dbChangedIncludesOriginator(op, { ok: true, chats: 2 })).toBe(true);
      expect(dbChangedKinds(op, { ok: true, chats: 0 })).toEqual(["workspaces"]);
      expect(dbChangedIncludesOriginator(op, { ok: true, chats: 0 })).toBe(false);
    }
    expect(dbChangedKinds("project.remove", { ok: true, chats: 2 })).toEqual(["projects", "chats"]);
    expect(dbChangedIncludesOriginator("project.remove", { ok: true, chats: 2 })).toBe(true);
    // A tab that turned out to be used is archived: the window that closed it shows it in History.
    expect(dbChangedIncludesOriginator("chats.delete", { ok: true, archived: true })).toBe(true);
    expect(dbChangedIncludesOriginator("chats.delete", { ok: true })).toBe(false);
  });

  it.each(["project.upsert", "project.bulkUpsert"])("refreshes reconciled workspace history for %s, including the caller", (op) => {
    expect(dbChangedKinds(op)).toEqual(["projects", "workspaces"]);
    expect(dbChangedIncludesOriginator(op)).toBe(true);
  });

  it("publishes a verified remote repair to all project and PR consumers, including a caller that timed out", () => {
    expect(dbChangedKinds("project.reconcileGithubRemote", { changed: true })).toEqual(["projects", "workspaces"]);
    expect(dbChangedIncludesOriginator("project.reconcileGithubRemote")).toBe(true);
    expect(dbChangedKinds("project.reconcileGithubRemote", { changed: false })).toBeNull();
  });

  it.each(["settings.write", "settings.writeRaw", "settings.migrateLegacy"])(
    "classifies %s as settings server state",
    (op) => {
      expect(dbChangedKinds(op)).toEqual(["settings"]);
    },
  );

  it.each([
    "workspace.setRemoteRestricted",
    "workspace.reassignLocalOrganization",
    "workspace.archive",
    "workspace.delete",
    "workspace.deleteMissing",
    "workspace.deleteFromRepository",
    "workspace.createFromBranch",
    "workspace.adoptExisting",
    "workspace.proposeBranchName",
    "design.frame.create",
    "design.page.create",
    "design.page.rename",
    "design.page.delete",
    "design.themes.update",
    "design.component.move",
    "design.transaction.apply",
    "design.history.undo",
    "design.history.redo",
    "design.frame.rename",
    "design.frame.duplicate",
    "design.frame.delete",
    "design.canvas.update",
    "design.node.styles",
    "design.node.text",
    "design.node.html",
    "design.asset.insert",
    "design.token.update",
    "design.stage",
    "design.unstage",
    "design.review.resolve",
    "design.review.capture",
    "design.save",
    "git.fetch",
    "git.reset",
    "git.merge",
    "git.stageHunk",
    "git.tagCreate",
    "git.initInPlace",
    "gh.publishRepo",
    "detach.start",
    "detach.stop",
  ])("classifies previously uncovered mutation %s as workspace state", (op) => {
    expect(dbChangedKinds(op)).toEqual(["workspaces"]);
  });

  it("only publishes a committed repository repair, including to a caller that timed out", () => {
    const op = "workspace.reconnectRepository";
    expect(dbChangedKinds(op, { status: "different" })).toBeNull();
    expect(dbChangedKinds(op, { status: "working" })).toBeNull();
    expect(dbChangedKinds(op, { status: "repaired" })).toEqual(["projects", "workspaces", "chats", "settings"]);
    expect(dbChangedIncludesOriginator(op)).toBe(true);
  });

  it("refreshes an open Setup tab when restore invalidates its previous result", () => {
    expect(dbChangedKinds("workspace.restore", { setupRestoreId: "new" })).toEqual(["workspaces", "chats", "setup"]);
  });

  it.each(["workspace.restore", "workspace.recover", "workspace.locate"])("publishes both workspace and chat state when %s can rebind folders", (op) => {
    expect(dbChangedKinds(op)).toEqual([
      "workspaces",
      "chats",
    ]);
  });

  it("publishes gh.prSync only when the detector persisted a PR", () => {
    expect(dbChangedKinds("gh.prSync", null)).toBeNull();
    expect(dbChangedKinds("gh.prSync", { number: 191 })).toEqual([
      "workspaces",
    ]);
  });

  it("notifies the discovery caller even when its request expired before the PR was persisted", () => {
    expect(dbChangedKinds("gh.prSync", { number: 191 })).toEqual(["workspaces"]);
    expect(dbChangedIncludesOriginator("gh.prSync")).toBe(true);
    expect(dbChangedKinds("gh.prSync", null)).toBeNull();
  });

  it("publishes ownership repair only when local rows moved, including to the originator", () => {
    expect(
      dbChangedKinds("workspace.reassignLocalOrganization", { changes: 0 }),
    ).toBeNull();
    expect(
      dbChangedKinds("workspace.reassignLocalOrganization", { changes: 2 }),
    ).toEqual(["workspaces"]);
    expect(
      dbChangedIncludesOriginator("workspace.reassignLocalOrganization"),
    ).toBe(true);
  });

  it("echoes Design staging to its originator so retained Code views refresh", () => {
    expect(dbChangedKinds("design.stage")).toEqual(["workspaces"]);
    expect(dbChangedIncludesOriginator("design.stage")).toBe(true);
    expect(LONG_LIFECYCLE_OPS.has("design.stage")).toBe(false);
  });

  it.each([
    "workspace.list",
    "file.read",
    "git.status",
    "git.diff",
    "gh.prGet",
    "turns.list",
    "settings.read",
  ])("does not broadcast for read %s", (op) => {
    expect(dbChangedKinds(op)).toBeNull();
  });

  it.each([
    "workspace.create",
    "workspace.createFromBranch",
    "workspace.restore",
    "workspace.archive",
    "workspace.continueOnNewBranch",
    "git.push",
    "git.pull",
    "git.fetch",
    "git.rebase",
    "gh.prCreate",
    "gh.prMarkReady",
    "gh.prMerge",
  ])(
    "long lifecycle op %s broadcasts DB_CHANGED to the originator too",
    (op) => {
      expect(LONG_LIFECYCLE_OPS.has(op)).toBe(true);
      expect(dbChangedKinds(op)).toContain("workspaces");
    },
  );

  it.each(["git.commit", "git.stage", "gh.prUpdate", "gh.prComment"])(
    "local / fast op %s keeps the originator-excluding broadcast",
    (op) => {
      expect(LONG_LIFECYCLE_OPS.has(op)).toBe(false);
    },
  );

  it("keeps LONG_LIFECYCLE_OPS a strict subset of workspace mutations", () => {
    for (const op of LONG_LIFECYCLE_OPS) {
      const result = op === "workspace.reconnectRepository" ? { status: "repaired" }
        : op === "gh.prSync" ? { number: 191 } : op === "project.reconcileGithubRemote" ? { changed: true } : undefined;
      expect(dbChangedKinds(op, result)).toContain("workspaces");
    }
  });
});

describe("dbChangedIncludesOriginator", () => {
  it("refreshes the Design initialization caller's Files and Changes", () => {
    expect(dbChangedKinds("design.initialize")).toEqual(["workspaces"]);
    expect(dbChangedIncludesOriginator("design.initialize")).toBe(true);
    expect(LONG_LIFECYCLE_OPS.has("design.initialize")).toBe(false);
  });

  it("announces a changed Design folder to every client, and a refused change to none", () => {
    expect(dbChangedKinds("design.directory.change", { directory: "Brand" })).toEqual(["workspaces", "settings"]);
    expect(dbChangedIncludesOriginator("design.directory.change")).toBe(true);
    expect(dbChangedKinds("design.directory.change", { refused: "taken" })).toBeNull();
  });

  it.each(["settings.write", "settings.writeRaw", "settings.migrateLegacy"])(
    "echoes %s back to the client that wrote it",
    (op) => {
      // The writer caches the changed layer, not the engine's resolved settings.
      expect(dbChangedIncludesOriginator(op)).toBe(true);
    },
  );

  it.each([...LONG_LIFECYCLE_OPS])(
    "echoes the long-lifecycle op %s back too",
    (op) => {
      expect(dbChangedIncludesOriginator(op)).toBe(true);
    },
  );

  it.each(["chats.upsert", "project.rename", "git.commit", "file.write"])(
    "does NOT echo %s — the originator already applied it",
    (op) => {
      expect(dbChangedIncludesOriginator(op)).toBe(false);
    },
  );

  it("never echoes an op that publishes nothing", () => {
    expect(dbChangedKinds("some.read")).toBeNull();
    expect(dbChangedIncludesOriginator("some.read")).toBe(false);
  });
});
