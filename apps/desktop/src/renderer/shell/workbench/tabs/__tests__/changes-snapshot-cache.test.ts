import { beforeEach, describe, expect, it } from "vitest";

import type { ChangedFile } from "../changes-parse";
import {
  beginChangeLineObservation,
  confirmedChangeLinesForBase,
  rememberChangeLines,
} from "../../../workspace-change-line-cache";
import {
  beginChangesSectionsRequest,
  changesSnapshotCacheLimits,
  changesSnapshotKey,
  forgetChangesSnapshots,
  isCurrentChangesSectionsRequest,
  loadPersistedChangesSnapshots,
  persistChangesCount,
  persistChangesSections,
  readChangesSections,
  subscribeChangesSections,
  writeChangesSections,
  readChangesCount,
  writeChangesCount,
} from "../changes-snapshot-cache";

function installStorage(): void {
  const values = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, String(value)),
    removeItem: (key: string) => void values.delete(key),
    clear: () => values.clear(),
  };
}

function changedFile(path = "src/app.tsx"): ChangedFile {
  return {
    path,
    status: "modified",
    additions: 3,
    deletions: 1,
    patch: "diff --git a/src/app.tsx b/src/app.tsx\n+new line",
    binary: false,
    staged: false,
    committed: false,
  };
}

beforeEach(installStorage);

describe("Changes snapshot persistence", () => {
  it.each(["local-count-race", "cloud://org/count-race"])(
    "keeps the newest observation when %s count and full-comparison reads finish out of order",
    (target) => {
      const oldCountRead = beginChangeLineObservation();
      const fullRead = beginChangeLineObservation();
      const sections = [
        { kind: "changes" as const, title: null, files: [changedFile()] },
      ];
      writeChangesSections(target, { kind: "all" }, sections, "main", fullRead);
      rememberChangeLines(
        target,
        { additions: 40, deletions: 20 },
        "main",
        oldCountRead,
      );
      expect(confirmedChangeLinesForBase(target, "main")).toEqual({
        additions: 3,
        deletions: 1,
      });

      const newerCountRead = beginChangeLineObservation();
      rememberChangeLines(
        target,
        { additions: 5, deletions: 2 },
        "main",
        newerCountRead,
      );
      writeChangesSections(target, { kind: "all" }, [], "main", fullRead);
      expect(confirmedChangeLinesForBase(target, "main")).toEqual({
        additions: 5,
        deletions: 2,
      });

      // Stable section identity is still a newer confirmed observation. A
      // subsequent old count response must not replace these same totals.
      const delayedCountRead = beginChangeLineObservation();
      writeChangesSections(target, { kind: "all" }, sections, "main");
      writeChangesSections(target, { kind: "all" }, sections, "main");
      rememberChangeLines(
        target,
        { additions: 9, deletions: 9 },
        "main",
        delayedCountRead,
      );
      expect(confirmedChangeLinesForBase(target, "main")).toEqual({
        additions: 3,
        deletions: 1,
      });
    },
  );

  it.each(["local-home-counts", "cloud://org/home-counts"])(
    "publishes new All Changes totals for %s without substituting staged or other-base counts",
    (target) => {
      rememberChangeLines(target, { additions: 12, deletions: 3 }, "main");
      const sections = [
        { kind: "changes" as const, title: null, files: [changedFile()] },
      ];
      writeChangesSections(target, { kind: "all" }, sections, "main");
      expect(confirmedChangeLinesForBase(target, "main")).toEqual({
        additions: 3,
        deletions: 1,
      });
      expect(confirmedChangeLinesForBase(target, "release")).toBeUndefined();
      writeChangesSections(target, { kind: "staged" }, [], "main");
      expect(confirmedChangeLinesForBase(target, "main")).toEqual({
        additions: 3,
        deletions: 1,
      });
      writeChangesSections(target, { kind: "all" }, [], "main");
      expect(confirmedChangeLinesForBase(target, "main")).toEqual({
        additions: 0,
        deletions: 0,
      });
    },
  );

  it("keeps Branch and All Commits snapshots separate for each comparison base", () => {
    for (const scope of [
      { kind: "all" as const },
      { kind: "commits" as const },
    ]) {
      const sections = [
        { kind: "committed" as const, title: null, files: [changedFile()] },
      ];
      writeChangesSections("base-owner", scope, sections, "main");
      expect(
        readChangesSections(changesSnapshotKey("base-owner", scope, "release")),
      ).toBeUndefined();
      expect(
        readChangesSections(changesSnapshotKey("base-owner", scope, "main")),
      ).toBe(sections);
      const restored = loadPersistedChangesSnapshots().sections;
      expect(
        restored.get(changesSnapshotKey("base-owner", scope, "release")),
      ).toBeUndefined();
      expect(
        restored.has(changesSnapshotKey("base-owner", scope, "main")),
      ).toBe(true);
    }
  });
  it("lets either same-generation surface publish while rejecting an older refresh", () => {
    const key = changesSnapshotKey("shared-flight", { kind: "last-turn" });
    const firstSurface = beginChangesSectionsRequest(key, 1);
    const secondSurface = beginChangesSectionsRequest(key, 1);
    // If the second surface unmounts, it must not strand the first surface's
    // response from their shared in-flight request.
    expect(secondSurface).toBe(firstSurface);
    expect(isCurrentChangesSectionsRequest(key, firstSurface)).toBe(true);
    const refreshed = beginChangesSectionsRequest(key, 2);
    expect(isCurrentChangesSectionsRequest(key, firstSurface)).toBe(false);
    const obsoleteSurface = beginChangesSectionsRequest(key, 1);
    expect(isCurrentChangesSectionsRequest(key, obsoleteSurface)).toBe(false);
    expect(isCurrentChangesSectionsRequest(key, refreshed)).toBe(true);
  });
  it("restores history list metadata only for the same endpoints", () => {
    const scope = {
      kind: "commit-range" as const,
      from: "aaaaaaa",
      to: "bbbbbbb",
    };
    persistChangesSections("workspace", scope, [
      { kind: "committed", title: null, files: [changedFile()] },
    ]);
    const snapshots = loadPersistedChangesSnapshots();
    expect(
      snapshots.sections.get(changesSnapshotKey("workspace", scope))?.[0]
        .files[0].path,
    ).toBe("src/app.tsx");
    expect(
      snapshots.sections.has(
        changesSnapshotKey("workspace", { ...scope, to: "ccccccc" }),
      ),
    ).toBe(false);
    expect(snapshots.sections.has(changesSnapshotKey("other", scope))).toBe(
      false,
    );
  });
  it("round-trips list metadata under its exact workspace and scope key", () => {
    persistChangesSections("workspace-a", { kind: "all" }, [
      { kind: "committed", title: null, files: [changedFile()] },
    ]);
    persistChangesCount("workspace-a", 7);

    const restored = loadPersistedChangesSnapshots();
    const key = changesSnapshotKey("workspace-a", { kind: "all" });
    const sections = restored.sections.get(key);
    expect(sections?.[0].files[0]).toMatchObject({
      path: "src/app.tsx",
      additions: 3,
      deletions: 1,
      patch: "",
    });
    expect(
      restored.sections.get(
        changesSnapshotKey("workspace-a", { kind: "uncommitted" }),
      ),
    ).toBeUndefined();
    expect(restored.counts.get("workspace-a")).toBe(7);
  });

  it("rejects a legacy badge count computed from porcelain bucket unions", () => {
    localStorage.setItem(
      "zeros-changes-snapshots:v1",
      JSON.stringify({
        version: 1,
        sections: [],
        counts: [{ workspaceId: "workspace-old", savedAt: 1, count: 12 }],
      }),
    );

    expect(loadPersistedChangesSnapshots().counts.has("workspace-old")).toBe(
      false,
    );
  });

  it("removes a stale non-empty boot snapshot after a confirmed empty result", () => {
    const scope = { kind: "all" } as const;
    persistChangesSections("workspace-a", scope, [
      { kind: "committed", title: null, files: [changedFile()] },
    ]);
    persistChangesSections("workspace-a", scope, []);

    expect(
      loadPersistedChangesSnapshots().sections.has(
        changesSnapshotKey("workspace-a", scope),
      ),
    ).toBe(false);
  });

  it.each([
    {
      target: "workspace-local-files",
      otherTarget: "workspace-local-files-other",
      oversize: "files",
    },
    {
      target: "cloud://org/files",
      otherTarget: "cloud://org/files-other",
      oversize: "files",
    },
    {
      target: "workspace-local-bytes",
      otherTarget: "workspace-local-bytes-other",
      oversize: "bytes",
    },
    {
      target: "cloud://org/bytes",
      otherTarget: "cloud://org/bytes-other",
      oversize: "bytes",
    },
  ])(
    "invalidates only the stale persisted $target Uncommitted snapshot when fresh data exceeds the $oversize bound",
    ({ target, otherTarget, oversize }) => {
      const scope = { kind: "uncommitted" } as const;
      const otherScope = { kind: "all" } as const;
      const key = changesSnapshotKey(target, scope);
      const stale = [
        {
          kind: "changes" as const,
          title: null,
          files: Array.from({ length: 10 }, (_, index) =>
            changedFile(`stale-${index}.ts`),
          ),
        },
      ];
      const otherScopeSections = [
        {
          kind: "committed" as const,
          title: null,
          files: [changedFile("other-scope.ts")],
        },
      ];
      const otherTargetSections = [
        {
          kind: "changes" as const,
          title: null,
          files: [changedFile("other-target.ts")],
        },
      ];
      writeChangesSections(target, scope, stale);
      writeChangesSections(target, otherScope, otherScopeSections);
      writeChangesSections(otherTarget, scope, otherTargetSections);

      const freshFiles =
        oversize === "files"
          ? Array.from({ length: 2_513 }, (_, index) =>
              changedFile(`src/file-${index}.ts`),
            )
          : Array.from({ length: 400 }, (_, index) =>
              changedFile(`${index}-${"x".repeat(4_000)}`),
            );
      const fresh = [{ kind: "changes" as const, title: null, files: freshFiles }];
      writeChangesSections(target, scope, fresh);

      const persisted = loadPersistedChangesSnapshots().sections;
      const inMemoryFiles = readChangesSections(key)?.[0]?.files;
      expect(inMemoryFiles).toHaveLength(freshFiles.length);
      expect(inMemoryFiles?.[freshFiles.length - 1]?.path).toBe(
        freshFiles[freshFiles.length - 1]?.path,
      );
      expect(persisted.has(key)).toBe(false);
      expect(
        persisted
          .get(changesSnapshotKey(target, otherScope))?.[0]?.files.map((file) => file.path),
      ).toEqual(["other-scope.ts"]);
      expect(
        persisted
          .get(changesSnapshotKey(otherTarget, scope))?.[0]?.files.map((file) => file.path),
      ).toEqual(["other-target.ts"]);
      expect(persisted.size).toBe(2);
    },
  );

  it("bounds exact section owners and evicts the oldest snapshot", () => {
    for (
      let index = 0;
      index < changesSnapshotCacheLimits.sectionKeys + 2;
      index += 1
    ) {
      persistChangesSections(`workspace-${index}`, { kind: "all" }, [
        {
          kind: "committed",
          title: null,
          files: [changedFile(`file-${index}.ts`)],
        },
      ]);
    }

    const restored = loadPersistedChangesSnapshots().sections;
    expect(restored.size).toBe(changesSnapshotCacheLimits.sectionKeys);
    expect(
      restored.has(changesSnapshotKey("workspace-0", { kind: "all" })),
    ).toBe(false);
  });

  it("prunes every scope and count owned by a deleted workspace", () => {
    for (const scope of [
      { kind: "all" } as const,
      { kind: "uncommitted" } as const,
      { kind: "staged" } as const,
      { kind: "unstaged" } as const,
    ]) {
      persistChangesSections("workspace-a", scope, [
        { kind: "committed", title: null, files: [changedFile()] },
      ]);
    }
    persistChangesCount("workspace-a", 1);
    persistChangesCount("workspace-b", 2);

    forgetChangesSnapshots(["workspace-a"]);

    const restored = loadPersistedChangesSnapshots();
    expect(
      [...restored.sections.keys()].some((key) => key.includes("workspace-a")),
    ).toBe(false);
    expect(restored.counts.has("workspace-a")).toBe(false);
    expect(restored.counts.get("workspace-b")).toBe(2);
  });

  it("keeps each repository's snapshots of a workspace of several under its own key, and forgets them all with the workspace", () => {
    const workspace = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const [api, web] = [`${workspace}/api`, `${workspace}/web`];
    writeChangesSections(api, { kind: "all" }, [{ kind: "committed", title: null, files: [changedFile("api.ts")] }], "main");
    writeChangesSections(web, { kind: "all" }, [{ kind: "committed", title: null, files: [changedFile("web.ts")] }], "release");
    writeChangesCount(api, 1);
    writeChangesCount(web, 4);
    // Switching repository reads only that repository's snapshot; never another's under a shared base.
    expect(readChangesSections(changesSnapshotKey(web, { kind: "all" }, "release"))?.[0]?.files.map(file => file.path)).toEqual(["web.ts"]);
    expect(readChangesSections(changesSnapshotKey(web, { kind: "all" }, "main"))).toBeUndefined();
    expect(readChangesSections(changesSnapshotKey(workspace, { kind: "all" }, "main"))).toBeUndefined();
    expect([readChangesCount(api), readChangesCount(web), readChangesCount(workspace)]).toEqual([1, 4, undefined]);
    // Another workspace whose key starts the same is not a repository of it.
    writeChangesCount(`${workspace}0`, 7);
    forgetChangesSnapshots([workspace]);
    expect(readChangesSections(changesSnapshotKey(api, { kind: "all" }, "main"))).toBeUndefined();
    expect([readChangesCount(api), readChangesCount(web), readChangesCount(`${workspace}0`)]).toEqual([undefined, undefined, 7]);
    expect(loadPersistedChangesSnapshots().counts.has(web)).toBe(false);
  });

  it("publishes only to the exact scope and rejects an older request token", () => {
    const allKey = changesSnapshotKey("workspace-live", { kind: "all" });
    const uncommittedKey = changesSnapshotKey("workspace-live", {
      kind: "uncommitted",
    });
    let allNotifications = 0;
    let uncommittedNotifications = 0;
    const stopAll = subscribeChangesSections(allKey, () => {
      allNotifications += 1;
    });
    const stopUncommitted = subscribeChangesSections(uncommittedKey, () => {
      uncommittedNotifications += 1;
    });

    const older = beginChangesSectionsRequest(allKey);
    const newer = beginChangesSectionsRequest(allKey);
    expect(isCurrentChangesSectionsRequest(allKey, older)).toBe(false);
    expect(isCurrentChangesSectionsRequest(allKey, newer)).toBe(true);

    writeChangesSections("workspace-live", { kind: "all" }, [
      { kind: "committed", title: null, files: [changedFile("live.ts")] },
    ]);
    expect(readChangesSections(allKey)?.[0].files[0].path).toBe("live.ts");
    expect(allNotifications).toBe(1);
    expect(uncommittedNotifications).toBe(0);

    stopAll();
    stopUncommitted();
  });
});
