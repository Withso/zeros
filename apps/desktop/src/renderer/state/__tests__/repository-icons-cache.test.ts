import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readWorkspaceFile:
    vi.fn<
      (
        repoRoot: string,
        path: string,
      ) => Promise<{ kind?: string; dataUrl?: string } | null>
    >(),
  ghRepositoryOwnerAvatar: vi.fn<() => Promise<null>>(),
  listWorkspaceFileListing: vi.fn<(cwd: string) => Promise<{ files: string[]; truncated: boolean }>>(),
  bridge: { connected: true },
}));

vi.mock("../../platform/files", () => ({
  readWorkspaceFile: (repoRoot: string, path: string) =>
    mocks.readWorkspaceFile(repoRoot, path),
}));
vi.mock("../../platform/git", () => ({
  ghRepositoryOwnerAvatar: () => mocks.ghRepositoryOwnerAvatar(),
  listWorkspaceFileListing: (cwd: string) => mocks.listWorkspaceFileListing(cwd),
}));
vi.mock("../../platform/bridge/active-bridge", () => ({
  getActiveBridge: () =>
    mocks.bridge.connected ? { status: "connected" } : null,
  onActiveBridgeConnected: () => () => {},
}));

import { notifyRemoteRouter, setRemoteRouter } from "../../platform/bridge/remote-router";
import {
  automaticRepositoryIconStateCountForTests,
  automaticRepositoryIconStateLimit,
  ensureAutomaticRepositoryIcon,
  getAutomaticRepositoryIcon,
  refreshAutomaticRepositoryIcon,
  resetAutomaticRepositoryIconsForTest,
  subscribeAutomaticRepositoryIconForTests,
  warmAutomaticRepositoryIcons,
} from "../../features/repositories/repository-icons";

class MemStorage {
  private values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, String(value));
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
  clear(): void {
    this.values.clear();
  }
  key(index: number): string | null {
    return Array.from(this.values.keys())[index] ?? null;
  }
  get length(): number {
    return this.values.size;
  }
}

const FAVICON = { kind: "image", dataUrl: "data:image/png;base64,FAVICON" };
const MISS = { kind: "error" } as const;

function readerReturningImageAt(target: string) {
  return async (_root: string, path: string) =>
    path === target ? FAVICON : MISS;
}

async function settled(): Promise<void> {
  await vi.waitFor(() => {
    expect(getAutomaticRepositoryIcon("/repo", "origin")).not.toBeNull();
  });
  // Let the ensure pipeline's .finally retry check run too.
  await Promise.resolve();
  await Promise.resolve();
}

describe("automatic repository icon cache", () => {
  beforeEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage =
      new MemStorage() as unknown as Storage;
    resetAutomaticRepositoryIconsForTest();
    mocks.bridge.connected = true;
    mocks.readWorkspaceFile.mockReset();
    mocks.ghRepositoryOwnerAvatar.mockReset();
    mocks.ghRepositoryOwnerAvatar.mockResolvedValue(null);
  });

  it("detects once, then serves every later ensure from cache", async () => {
    mocks.readWorkspaceFile.mockImplementation(
      readerReturningImageAt("public/favicon.png"),
    );

    ensureAutomaticRepositoryIcon("/repo", "origin");
    await settled();
    const probesAfterFirst = mocks.readWorkspaceFile.mock.calls.length;
    expect(getAutomaticRepositoryIcon("/repo", "origin")).toEqual({
      imageUrl: FAVICON.dataUrl,
      source: { kind: "repository-file", path: "public/favicon.png" },
    });

    // Re-mounting surfaces (dropdown opens, sidebar rows, settings headers)
    // must not re-run detection.
    ensureAutomaticRepositoryIcon("/repo", "origin");
    ensureAutomaticRepositoryIcon("/repo", "origin");
    ensureAutomaticRepositoryIcon("/repo", "origin");
    await Promise.resolve();
    expect(mocks.readWorkspaceFile.mock.calls.length).toBe(probesAfterFirst);
  });

  it("serves a persisted icon synchronously across app sessions, then revalidates once", async () => {
    mocks.readWorkspaceFile.mockImplementation(
      readerReturningImageAt("public/favicon.png"),
    );
    ensureAutomaticRepositoryIcon("/repo", "origin");
    await settled();

    // Simulate an app restart: in-memory state gone, localStorage intact.
    resetAutomaticRepositoryIconsForTest();
    mocks.readWorkspaceFile.mockClear();

    expect(getAutomaticRepositoryIcon("/repo", "origin")).toEqual({
      imageUrl: FAVICON.dataUrl,
      source: { kind: "repository-file", path: "public/favicon.png" },
    });

    // First ensure of the session revalidates in the background…
    ensureAutomaticRepositoryIcon("/repo", "origin");
    await vi.waitFor(() => {
      expect(mocks.readWorkspaceFile.mock.calls.length).toBeGreaterThan(0);
    });
    await settled();
    const probes = mocks.readWorkspaceFile.mock.calls.length;

    // …and later ensures are free again.
    ensureAutomaticRepositoryIcon("/repo", "origin");
    await Promise.resolve();
    expect(mocks.readWorkspaceFile.mock.calls.length).toBe(probes);
  });

  it("treats a bridge-less result as provisional and reruns once the bridge connects", async () => {
    mocks.bridge.connected = false;
    mocks.readWorkspaceFile.mockResolvedValue(MISS);

    ensureAutomaticRepositoryIcon("/repo", "origin");
    await vi.waitFor(() => {
      expect(getAutomaticRepositoryIcon("/repo", "origin")).toEqual({
        imageUrl: null,
        source: null,
      });
    });

    mocks.bridge.connected = true;
    mocks.readWorkspaceFile.mockImplementation(
      readerReturningImageAt("public/favicon.png"),
    );
    ensureAutomaticRepositoryIcon("/repo", "origin");
    await vi.waitFor(() => {
      expect(getAutomaticRepositoryIcon("/repo", "origin")?.imageUrl).toBe(
        FAVICON.dataUrl,
      );
    });
  });

  it("never lets a bridge-less scan overwrite a previously bridged icon", async () => {
    mocks.readWorkspaceFile.mockImplementation(
      readerReturningImageAt("public/favicon.png"),
    );
    ensureAutomaticRepositoryIcon("/repo", "origin");
    await settled();

    mocks.bridge.connected = false;
    mocks.readWorkspaceFile.mockResolvedValue(MISS);
    refreshAutomaticRepositoryIcon("/repo", "origin");
    await vi.waitFor(() => {
      expect(mocks.readWorkspaceFile.mock.calls.length).toBeGreaterThan(0);
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(getAutomaticRepositoryIcon("/repo", "origin")?.imageUrl).toBe(
      FAVICON.dataUrl,
    );
  });

  it("forced refresh picks up a changed icon and persists it", async () => {
    mocks.readWorkspaceFile.mockImplementation(
      readerReturningImageAt("public/favicon.png"),
    );
    ensureAutomaticRepositoryIcon("/repo", "origin");
    await settled();

    const NEXT = { kind: "image", dataUrl: "data:image/png;base64,NEXT" };
    mocks.readWorkspaceFile.mockImplementation(async (_root, path) =>
      path === "public/apple-touch-icon.png" ? NEXT : MISS,
    );
    refreshAutomaticRepositoryIcon("/repo", "origin");
    await vi.waitFor(() => {
      expect(getAutomaticRepositoryIcon("/repo", "origin")?.imageUrl).toBe(
        NEXT.dataUrl,
      );
    });

    // The replacement survives a restart.
    resetAutomaticRepositoryIconsForTest();
    expect(getAutomaticRepositoryIcon("/repo", "origin")?.imageUrl).toBe(
      NEXT.dataUrl,
    );
  });

  it("asks another computer once it is connected, once, and saves nothing of its", async () => {
    const folder = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    let connected = false;
    setRemoteRouter({
      connected: () => connected,
      fileListKey: cwd => connected && cwd === folder ? folder : undefined,
      claims: () => true, request: vi.fn(), terminals: {} as never, opensPages: () => false, accessKey: () => folder,
    });
    mocks.listWorkspaceFileListing.mockRejectedValueOnce(new Error("dropped")).mockResolvedValue({ files: ["favicon.png"], truncated: false });
    mocks.readWorkspaceFile.mockResolvedValue(FAVICON);
    const stop = subscribeAutomaticRepositoryIconForTests(folder, "origin");
    ensureAutomaticRepositoryIcon(folder, "origin");
    expect(mocks.listWorkspaceFileListing).not.toHaveBeenCalled();

    connected = true;
    notifyRemoteRouter();
    await vi.waitFor(() => expect(mocks.listWorkspaceFileListing).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setImmediate(resolve));
    // A list that didn't arrive says nothing about its icon.
    notifyRemoteRouter();
    await vi.waitFor(() => expect(getAutomaticRepositoryIcon(folder, "origin")?.imageUrl).toBe(FAVICON.dataUrl));
    await new Promise(resolve => setImmediate(resolve));
    notifyRemoteRouter();
    expect(mocks.readWorkspaceFile).toHaveBeenCalledTimes(1);
    resetAutomaticRepositoryIconsForTest();
    expect(getAutomaticRepositoryIcon(folder, "origin")).toBeNull();
    stop();
    setRemoteRouter(null);
  });

  it("caches distinct origins separately for the same local path", async () => {
    mocks.readWorkspaceFile.mockResolvedValue(MISS);
    mocks.ghRepositoryOwnerAvatar.mockResolvedValue(null);
    ensureAutomaticRepositoryIcon("/repo", "origin-a");
    await vi.waitFor(() => {
      expect(getAutomaticRepositoryIcon("/repo", "origin-a")).toEqual({
        imageUrl: null,
        source: null,
      });
    });
    expect(getAutomaticRepositoryIcon("/repo", "origin-b")).toBeNull();
  });

  it("does not probe files or GitHub for a plain folder's default icon", async () => {
    await warmAutomaticRepositoryIcons([
      { repoRoot: "/projects/plain", originUrl: null, isGitRepository: false },
    ]);
    expect(mocks.readWorkspaceFile).not.toHaveBeenCalled();
    expect(mocks.ghRepositoryOwnerAvatar).not.toHaveBeenCalled();
  });

  it("warms every registered repository with bounded detection concurrency", async () => {
    let active = 0;
    let maxActive = 0;
    mocks.readWorkspaceFile.mockImplementation(async (repoRoot) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return {
        kind: "image",
        dataUrl: `data:image/png;base64,${repoRoot}`,
      };
    });
    const projects = Array.from({ length: 12 }, (_, index) => ({
      repoRoot: `/repo-${index}`,
      originUrl: `origin-${index}`,
    }));

    await warmAutomaticRepositoryIcons(projects);

    expect(maxActive).toBeLessThanOrEqual(3);
    for (const project of projects) {
      expect(
        getAutomaticRepositoryIcon(project.repoRoot, project.originUrl)
          ?.imageUrl,
      ).toBe(`data:image/png;base64,${project.repoRoot}`);
    }
  });

  it("waits for the bridged retry when warming joins a provisional read", async () => {
    let releaseProvisional!: () => void;
    const provisional = new Promise<void>((resolve) => {
      releaseProvisional = resolve;
    });
    let releaseBridged!: () => void;
    const bridged = new Promise<void>((resolve) => {
      releaseBridged = resolve;
    });
    let firstCandidateReads = 0;
    mocks.bridge.connected = false;
    mocks.readWorkspaceFile.mockImplementation(async (_repoRoot, path) => {
      if (path !== "public/apple-touch-icon.png") return MISS;
      firstCandidateReads += 1;
      if (firstCandidateReads === 1) {
        await provisional;
        return MISS;
      }
      await bridged;
      return FAVICON;
    });

    ensureAutomaticRepositoryIcon("/repo", "origin");
    await vi.waitFor(() => expect(firstCandidateReads).toBe(1));

    mocks.bridge.connected = true;
    let warmSettled = false;
    const warming = warmAutomaticRepositoryIcons([
      { repoRoot: "/repo", originUrl: "origin" },
    ]).then(() => {
      warmSettled = true;
    });
    releaseProvisional();

    await vi.waitFor(() => expect(firstCandidateReads).toBe(2));
    await Promise.resolve();
    expect(warmSettled).toBe(false);

    releaseBridged();
    await warming;
    expect(getAutomaticRepositoryIcon("/repo", "origin")?.imageUrl).toBe(
      FAVICON.dataUrl,
    );
  });

  it("ignores malformed persisted entries instead of exposing them to renderers", () => {
    localStorage.setItem(
      "zeros-repository-icons-auto-v1",
      JSON.stringify({
        ["/repo\0origin"]: {
          bridged: true,
          updatedAt: Date.now(),
          icon: {
            imageUrl: "javascript:alert(1)",
            source: { kind: "repository-file" },
          },
        },
      }),
    );
    resetAutomaticRepositoryIconsForTest();

    expect(getAutomaticRepositoryIcon("/repo", "origin")).toBeNull();
  });

  it("bounds inactive runtime snapshots", () => {
    for (
      let index = 0;
      index < automaticRepositoryIconStateLimit + 20;
      index += 1
    ) {
      getAutomaticRepositoryIcon(`/repo-${index}`, `origin-${index}`);
    }

    expect(automaticRepositoryIconStateCountForTests()).toBeLessThanOrEqual(
      automaticRepositoryIconStateLimit,
    );
  });
});
