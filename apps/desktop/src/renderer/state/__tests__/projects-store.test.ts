// Regression test for "removing the only repo doesn't delete it".
//
// Root cause: removeProject of the LAST project wrote an empty primary list
// but left the `projects-v1-backup` snapshot intact, so loadProjects() restored
// the just-removed repo from the backup on the next read. The fix clears the
// backup when an explicit removal empties the list. These tests pin both the
// multi-repo path (already worked) and the last-repo path (the bug).
//
// The node test env has no DOM, so we install a tiny in-memory localStorage
// before importing the store (getSetting/setSetting are localStorage-backed).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadProjects, rememberPublishOffer, removeProject, takePublishOffer, upsertProject } from "../projects-store";
import { createComposerDraftKey, createComposerDrafts } from "../create-composer-drafts";

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string): string | null {
    return this.m.has(k) ? (this.m.get(k) as string) : null;
  }
  setItem(k: string, v: string): void {
    this.m.set(k, String(v));
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
  clear(): void {
    this.m.clear();
  }
  key(i: number): string | null {
    return Array.from(this.m.keys())[i] ?? null;
  }
  get length(): number {
    return this.m.size;
  }
}

beforeEach(() => {
  (globalThis as { localStorage?: Storage }).localStorage =
    new MemStorage() as unknown as Storage;
});
afterEach(() => {
  createComposerDrafts.prune(() => true);
  createComposerDrafts.dispose();
  vi.restoreAllMocks();
  delete (globalThis as { localStorage?: Storage }).localStorage;
});

// projects-store only touches localStorage at call time (inside the tests,
// after beforeEach installs the polyfill) — the top-level import is safe.
const BACKUP_KEY = "zeros-projects-v1-backup"; // PREFIX + BACKUP_KEY

it("retains inspected folder identity across reloads and unrelated project updates", () => {
  const folder = upsertProject({
    repoRoot: "/projects/To-do app",
    isGitRepository: false,
  });
  expect(loadProjects()[0].isGitRepository).toBe(false);
  expect(upsertProject({ repoRoot: folder.repoRoot }).isGitRepository).toBe(
    false,
  );
  const initialized = upsertProject({
    repoRoot: folder.repoRoot,
    isGitRepository: true,
  });
  expect(initialized.id).toBe(folder.id);
  expect(loadProjects()[0].isGitRepository).toBe(true);
});

it("keeps pending publish offers separate across retries and consumes each only once", () => {
  const first = upsertProject({ repoRoot: "/first" });
  const second = upsertProject({ repoRoot: "/second" });
  rememberPublishOffer(first);
  expect(takePublishOffer(second)).toBe(false);
  rememberPublishOffer(second);
  const retry = upsertProject({ repoRoot: first.repoRoot, isGitRepository: true, hasCommits: true });
  expect(takePublishOffer(retry)).toBe(true);
  expect(takePublishOffer(first)).toBe(false);
  expect(takePublishOffer(second)).toBe(true);
});

it("retires a pending publish offer when the folder gains an origin or is replaced", () => {
  const repoRoot = "/recipes";
  const project = upsertProject({ repoRoot });
  rememberPublishOffer(project);
  upsertProject({ repoRoot, originUrl: "https://github.com/example/recipes" });
  expect(takePublishOffer(project)).toBe(false);
  removeProject(project.id, true);
  const replacement = upsertProject({ repoRoot });
  rememberPublishOffer(replacement);
  expect(takePublishOffer(project)).toBe(false);
  expect(takePublishOffer(replacement)).toBe(true);
});

it("drops stale commit state after another surface initializes Git", () => {
  const repoRoot = "/projects/new";
  upsertProject({ repoRoot, isGitRepository: false, hasCommits: false });
  upsertProject({ repoRoot, isGitRepository: true });
  expect(loadProjects()[0].hasCommits).not.toBe(false);
});

it("uses a fresh empty folder inspection even if the previous checkout had a remote", () => {
  const repoRoot = "/projects/replaced";
  upsertProject({ repoRoot, isGitRepository: true, originUrl: "https://github.com/example/old" });
  upsertProject({ repoRoot, isGitRepository: true, hasCommits: false, originUrl: null });
  expect(loadProjects()[0]).toMatchObject({ hasCommits: false, originUrl: null });
});

it("keeps project identities distinct when the clock and weak random source repeat", () => {
  vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const first = upsertProject({ repoRoot: "/repo/first" });
  const second = upsertProject({ repoRoot: "/repo/second" });
  expect(first.id).not.toBe(second.id);
  expect(upsertProject({ repoRoot: first.repoRoot }).id).toBe(first.id);
  removeProject(first.id);
  expect(loadProjects().map((project) => project.id)).toEqual([second.id]);
});

it("preserves saved project identities when loading and upserting", () => {
  const saved = {
    id: "proj_legacy-ab12",
    name: "Saved",
    repoRoot: "/repo/saved",
    repoSlug: "saved",
    originUrl: null,
    addedAt: 1,
  };
  localStorage.setItem("zeros-projects-v1", JSON.stringify([saved]));
  expect(loadProjects()).toEqual([saved]);
  expect(upsertProject({ repoRoot: saved.repoRoot }).id).toBe(saved.id);
});

describe("removeProject — backup recovery", () => {
  it("prunes normalized Create draft descendants without crossing nested projects or cloud placements", () => {
    const parent = upsertProject({ repoRoot: "/tmp/project" });
    upsertProject({ repoRoot: "/tmp/project/nested" });
    const owned = createComposerDraftKey({ owner: "local", placement: "local", project: "/private/tmp/project/subdir" });
    const nested = createComposerDraftKey({ owner: "local", placement: "local", project: "/tmp/project/nested/subdir" });
    const cloud = createComposerDraftKey({ owner: "org", placement: "cloud", project: "example/project" });
    for (const key of [owned, nested, cloud]) createComposerDrafts.set(key, { text: "unsent", attachments: [], json: null });
    removeProject(parent.id);
    expect(createComposerDrafts.get(owned)).toBeUndefined();
    const pending = createComposerDraftKey({ owner: "local", placement: "local", project: null });
    expect(createComposerDrafts.get(pending)?.draft.text).toBe("unsent");
    expect(createComposerDrafts.get(nested)?.draft.text).toBe("unsent");
    expect(createComposerDrafts.get(cloud)?.draft.text).toBe("unsent");
  });

  it("removing one of several repos leaves the rest (no resurrection)", () => {
    const a = upsertProject({ repoRoot: "/repo/a" });
    upsertProject({ repoRoot: "/repo/b" });

    removeProject(a.id);

    expect(loadProjects().map((p) => p.repoRoot)).toEqual(["/repo/b"]);
    // A second read (simulating a reload) must stay stable.
    expect(loadProjects().map((p) => p.repoRoot)).toEqual(["/repo/b"]);
  });

  it("removing the LAST repo keeps it removed across reloads", () => {
    const a = upsertProject({ repoRoot: "/repo/only" });

    removeProject(a.id);

    // First read after removal.
    expect(loadProjects()).toEqual([]);
    // The backup must also be cleared — otherwise the NEXT loadProjects()
    // (a reload) would restore the removed repo from it. This is the bug.
    expect(localStorage.getItem(BACKUP_KEY)).toBe(JSON.stringify([]));
    // Simulated reload: must NOT resurrect the repo.
    expect(loadProjects()).toEqual([]);
  });

  it("re-adding after removing the last repo works (fresh, not a ghost)", () => {
    const a = upsertProject({ repoRoot: "/repo/only" });
    removeProject(a.id);
    expect(loadProjects()).toEqual([]);

    const b = upsertProject({ repoRoot: "/repo/fresh" });
    expect(loadProjects().map((p) => p.repoRoot)).toEqual(["/repo/fresh"]);
    expect(b.repoRoot).toBe("/repo/fresh");
  });
});

it.each(["zeros-projects-v1", BACKUP_KEY])("keeps a failed removal retryable when %s cannot be saved", key => {
  const target = upsertProject({ repoRoot: "/work/api" });
  const other = upsertProject({ repoRoot: "/private/api" });
  const write = localStorage.setItem.bind(localStorage);
  const fail = vi.spyOn(localStorage, "setItem").mockImplementation((name, value) => {
    if (name === key) throw new Error("full");
    write(name, value);
  });
  expect(() => removeProject(target.id)).toThrow();
  expect(JSON.parse(localStorage.getItem(BACKUP_KEY)!)).toEqual([other, target]);
  expect(loadProjects()).toEqual([other, target]);
  fail.mockRestore();
  removeProject(target.id);
  expect(loadProjects()).toEqual([other]);
});
