import { describe, expect, it } from "vitest";
import type { Branch, RepoBranchCatalog } from "../../../platform/git";
import {
  branchBase,
  defaultDispatcherBase,
  linkedBranchBase,
  localSourceForCloud,
  sourceForProject,
} from "../dispatcher-source";
import { cloudSourceBaseBranch } from "../cloud-create";

const catalog: RepoBranchCatalog = {
  remotes: [
    {
      name: "upstream",
      url: "https://github.com/example/project.git",
      isGitHub: true,
    },
  ],
  effectiveRemote: "upstream",
  remoteExists: true,
  baseExplicit: false,
  effectiveBase: "trunk",
  detectedDefault: "trunk",
  listedRemote: "upstream",
  branchSource: "remote",
  branches: [{ name: "trunk", lastCommitDate: 1 }],
};
const local: Branch[] = [
  {
    name: "topic/local",
    worktreePath: "/repo",
    isCheckedOut: true,
    tipSha: "abc",
    lastCommitDate: 1,
    origin: "unknown",
    prUrl: null,
  },
];

describe("Create source identity", () => {
  it("uses the actual remote default and preserves full refs for disambiguation", () => {
    expect(defaultDispatcherBase(catalog, local, "/repo")).toMatchObject({
      branch: "refs/remotes/upstream/trunk",
      label: "trunk",
      source: "github",
    });
    expect(branchBase("trunk")).toMatchObject({
      branch: "refs/heads/trunk",
      source: "local",
    });
    expect(branchBase("feature/a", catalog.remotes[0])).toMatchObject({
      branch: "refs/remotes/upstream/feature/a",
      label: "feature/a",
      source: "github",
    });
  });

  it("honors configured bases and distinguishes non-GitHub remotes", () => {
    const other = { ...catalog.remotes[0], isGitHub: false };
    expect(branchBase("trunk", other).source).toBe("remote");
    expect(
      defaultDispatcherBase(
        {
          ...catalog,
          effectiveBase: "release",
          baseExplicit: true,
          branches: [{ name: "release", lastCommitDate: 1 }],
        },
        local,
        "/repo",
      )?.label,
    ).toBe("release");
  });

  it("falls back to the matching local default, then the root checkout's HEAD", () => {
    const noRemote = {
      ...catalog,
      remoteExists: false,
      listedRemote: null,
      branchSource: "local" as const,
      branches: local,
    };
    expect(defaultDispatcherBase(noRemote, local, "/repo")).toMatchObject({
      label: "topic/local",
      source: "local",
    });
    expect(
      defaultDispatcherBase(
        catalog,
        [{ ...local[0], name: "release" }],
        "/repo",
      ),
    ).toMatchObject({ label: "trunk", source: "github" });
    expect(
      defaultDispatcherBase(
        { ...noRemote, effectiveBase: "topic/local" },
        local,
        "/other",
      )?.label,
    ).toBe("topic/local");
    expect(defaultDispatcherBase(undefined, [], "/repo")).toBeNull();
  });

  it("never applies a selection to a different checkout or changed remote", () => {
    const project = {
      id: "a",
      repoRoot: "/repo",
      repoSlug: "shared",
      originUrl: "https://github.com/example/project.git",
    };
    const selected = { owner: project, base: branchBase("topic/local") };
    expect(sourceForProject(selected, project)).toBe(selected.base);
    expect(
      sourceForProject(selected, { ...project, repoRoot: "/clone" }),
    ).toBeNull();
    expect(
      sourceForProject(selected, { ...project, originUrl: null }),
    ).toBeNull();
    expect(sourceForProject(selected, null)).toBeNull();
  });
});

describe("a Local pick when the draft switches to Cloud", () => {
  it("keeps a local-only branch once, so Cloud explains it, and leaves other picks alone", () => {
    const local = branchBase("feature/local-only");
    const carried = localSourceForCloud(local, null);
    expect(carried).toMatchObject({ base: local });
    // Carried once: a later Cloud choice is never replaced by it again.
    expect(localSourceForCloud(local, carried!.key)).toBeNull();
    expect(localSourceForCloud(branchBase("main", { name: "origin", url: "", isGitHub: true } as never), null)).toBeNull();
    expect(localSourceForCloud(null, null)).toBeNull();
    // Cloud then refuses it with a reason rather than using the default.
    expect(cloudSourceBaseBranch(carried!.base).reason).toBe(
      "Choose a branch from Remote to create it in Cloud. Push local-only work to GitHub first.",
    );
  });
});

describe("a branch a Create link names", () => {
  const listed = { ...catalog, branches: [...catalog.branches, { name: "feature/x", lastCommitDate: 2 }] };
  const sources = { catalogs: [catalog, undefined], fetched: false, localBranches: local, localKnown: true };

  it("takes a listed remote branch at once, as the Remote tab picks it", () => {
    expect(linkedBranchBase("feature/x", { ...sources, catalogs: [listed, undefined] })).toMatchObject({
      branch: "refs/remotes/upstream/feature/x",
      source: "github",
    });
    expect(linkedBranchBase("feature/x", { ...sources, catalogs: [catalog, listed], fetched: true })).toMatchObject({
      branch: "refs/remotes/upstream/feature/x",
    });
  });

  it("waits for the fetched remote list before a local branch or a miss", () => {
    expect(linkedBranchBase("topic/local", sources)).toBe("wait");
    expect(linkedBranchBase("topic/local", { ...sources, fetched: true, localKnown: false, localBranches: undefined })).toBe("wait");
    expect(linkedBranchBase("topic/local", { ...sources, fetched: true })).toMatchObject({
      branch: "refs/heads/topic/local",
      source: "local",
    });
    expect(linkedBranchBase("missing", { ...sources, fetched: true })).toBeNull();
  });

  it("never treats a local catalog's branches as remote", () => {
    const localCatalog: RepoBranchCatalog = { ...listed, listedRemote: null, branchSource: "local" };
    expect(linkedBranchBase("feature/x", { ...sources, catalogs: [localCatalog, localCatalog], fetched: true })).toBeNull();
  });
});
