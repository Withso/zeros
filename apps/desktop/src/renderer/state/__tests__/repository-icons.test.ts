import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AUTOMATIC_REPOSITORY_ICON_PATHS,
  detectAutomaticRepositoryIcon,
  getRepositoryIconChoice,
  normalizeRepositoryOrigin,
  resolveRepositoryIconChoice,
  setRepositoryIconChoice,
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

describe("repository icons", () => {
  beforeEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage =
      new MemStorage() as unknown as Storage;
  });
  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it("keeps the documented repository-file priority", () => {
    expect(AUTOMATIC_REPOSITORY_ICON_PATHS).toEqual([
      "public/apple-touch-icon.png",
      "apple-touch-icon.png",
      "public/favicon.svg",
      "favicon.svg",
      "public/favicon.png",
      "public/icon.svg",
      "public/icon.png",
      "public/logo.svg",
      "public/logo.png",
      "favicon.png",
      "icon.svg",
      "icon.png",
      "app/icon.svg",
      "app/icon.png",
      "src/app/icon.svg",
      "src/app/icon.png",
      "public/favicon.ico",
      "favicon.ico",
      "app/favicon.ico",
      "static/favicon.ico",
      "static/icon.png",
      "src-tauri/icons/icon.png",
      "build/icon.png",
      "build/icons/icon.png",
      "resources/icon.png",
      "assets/icon.png",
      "src/assets/icon.png",
    ]);
  });

  it("discovers the conventional Electron packaging icon used by Zeros", async () => {
    const reader = vi.fn(async (_root: string, path: string) =>
      path === "build/icons/icon.png"
        ? { kind: "image", dataUrl: "data:image/png;base64,ELECTRON" }
        : { kind: "error" },
    );

    await expect(
      detectAutomaticRepositoryIcon("/repo", reader),
    ).resolves.toEqual({
      imageUrl: "data:image/png;base64,ELECTRON",
      source: { kind: "repository-file", path: "build/icons/icon.png" },
    });
  });

  it("uses the documented automatic lookup order and stops at the first image", async () => {
    const target = "public/favicon.png";
    const reader = vi.fn(async (_root: string, path: string) =>
      path === target
        ? { kind: "image", dataUrl: "data:image/png;base64,ICON" }
        : { kind: "error" },
    );

    await expect(
      detectAutomaticRepositoryIcon("/repo", reader),
    ).resolves.toEqual({
      imageUrl: "data:image/png;base64,ICON",
      source: { kind: "repository-file", path: target },
    });
    expect(reader.mock.calls.map((call) => call[1])).toEqual(
      AUTOMATIC_REPOSITORY_ICON_PATHS.slice(
        0,
        AUTOMATIC_REPOSITORY_ICON_PATHS.indexOf(target) + 1,
      ),
    );
  });

  it("falls back cleanly when no candidate is a readable image", async () => {
    const reader = vi.fn(async () => ({ kind: "text" }));
    const avatarReader = vi.fn(async () => null);
    await expect(
      detectAutomaticRepositoryIcon("/repo", reader, avatarReader),
    ).resolves.toEqual({ imageUrl: null, source: null });
    expect(reader).toHaveBeenCalledTimes(
      AUTOMATIC_REPOSITORY_ICON_PATHS.length,
    );
    expect(avatarReader).toHaveBeenCalledOnce();
    expect(avatarReader).toHaveBeenCalledWith("/repo");
  });

  it("continues past thrown, non-image, and empty-image candidates", async () => {
    const target = "public/favicon.svg";
    const reader = vi.fn(async (_root: string, path: string) => {
      if (path === "public/apple-touch-icon.png") {
        throw new Error("unreadable");
      }
      if (path === "apple-touch-icon.png") return { kind: "text" };
      if (path === target) {
        return { kind: "image", dataUrl: "data:image/svg+xml;base64,ICON" };
      }
      return { kind: "image" };
    });

    await expect(
      detectAutomaticRepositoryIcon("/repo", reader),
    ).resolves.toEqual({
      imageUrl: "data:image/svg+xml;base64,ICON",
      source: { kind: "repository-file", path: target },
    });
    expect(reader.mock.calls.map((call) => call[1])).toEqual([
      "public/apple-touch-icon.png",
      "apple-touch-icon.png",
      target,
    ]);
  });

  it("uses the GitHub repository owner avatar only after every file misses", async () => {
    const reader = vi.fn(async () => ({ kind: "error" }));
    const avatarReader = vi.fn(async () => ({
      login: "acme",
      type: "org" as const,
      avatarUrl: "https://avatars.githubusercontent.com/u/123?v=4",
    }));

    await expect(
      detectAutomaticRepositoryIcon("/repo", reader, avatarReader),
    ).resolves.toEqual({
      imageUrl: "https://avatars.githubusercontent.com/u/123?v=4",
      source: {
        kind: "github-avatar",
        login: "acme",
        ownerType: "org",
      },
    });
    expect(reader).toHaveBeenCalledTimes(
      AUTOMATIC_REPOSITORY_ICON_PATHS.length,
    );
    expect(avatarReader).toHaveBeenCalledOnce();
  });

  it("does not query GitHub when a repository file wins", async () => {
    const reader = vi.fn(async () => ({
      kind: "image",
      dataUrl: "data:image/png;base64,LOCAL",
    }));
    const avatarReader = vi.fn(async () => ({
      login: "unused",
      type: "user" as const,
      avatarUrl: "https://avatars.githubusercontent.com/u/1",
    }));

    await detectAutomaticRepositoryIcon("/repo", reader, avatarReader);
    expect(reader).toHaveBeenCalledOnce();
    expect(avatarReader).not.toHaveBeenCalled();
  });

  it("degrades to the initial when the GitHub fallback throws", async () => {
    const reader = vi.fn(async () => null);
    const avatarReader = vi.fn(async () => {
      throw new Error("offline");
    });

    await expect(
      detectAutomaticRepositoryIcon("/repo", reader, avatarReader),
    ).resolves.toEqual({ imageUrl: null, source: null });
  });

  it("rejects an unsafe GitHub avatar URL", async () => {
    const reader = vi.fn(async () => ({ kind: "error" }));
    const avatarReader = vi.fn(async () => ({
      login: "acme",
      type: "org" as const,
      avatarUrl: "javascript:alert(1)",
    }));

    await expect(
      detectAutomaticRepositoryIcon("/repo", reader, avatarReader),
    ).resolves.toEqual({ imageUrl: null, source: null });
  });

  it("persists and clears a repository-local override", () => {
    setRepositoryIconChoice("/repo/", { kind: "emoji", value: "🚀" });
    expect(getRepositoryIconChoice("/repo")).toEqual({
      kind: "emoji",
      value: "🚀",
    });

    setRepositoryIconChoice("/repo", null);
    expect(getRepositoryIconChoice("/repo")).toBeNull();
  });

  it.each([
    "git@github.com:Withso/zeros-dev-fixture.git",
    "https://GitHub.com/withso/zeros-dev-fixture",
    "https://github.com/WITHSO/zeros-dev-fixture.git/",
    "ssh://git@github.com:22/withso/zeros-dev-fixture.git",
    "https://token@github.com/withso/zeros-dev-fixture.git",
    "  git@github.com:withso/zeros-dev-fixture  ",
  ])("normalizes the origin %s", (origin) => {
    expect(normalizeRepositoryOrigin(origin)).toBe("github.com/withso/zeros-dev-fixture");
  });

  it.each([null, undefined, "", "/Users/me/fixture", "file:///Users/me/fixture.git", "https://github.com/withso"])(
    "has no origin for %s",
    (origin) => {
      expect(normalizeRepositoryOrigin(origin)).toBeNull();
    },
  );

  it("keeps hosts and nested paths apart", () => {
    expect(normalizeRepositoryOrigin("git@gitlab.com:group/sub/app.git")).toBe("gitlab.com/group/sub/app");
    expect(normalizeRepositoryOrigin("https://gitlab.com/withso/zeros-dev-fixture.git"))
      .not.toBe(normalizeRepositoryOrigin("https://github.com/withso/zeros-dev-fixture.git"));
  });

  describe("a repository without its own icon", () => {
    const origin = "https://github.com/withso/zeros-dev-fixture.git";
    const cloud = { repoRoot: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", originUrl: origin };
    const cloneA = { repoRoot: "/repos/fixture-a", originUrl: "git@github.com:Withso/zeros-dev-fixture.git" };
    const cloneB = { repoRoot: "/repos/fixture-b", originUrl: "https://github.com/withso/zeros-dev-fixture" };
    const other = { repoRoot: "/repos/other", originUrl: "git@github.com:withso/other.git" };
    afterEach(() => vi.useRealTimers());

    it("uses the icon chosen for a clone of the same repository", () => {
      setRepositoryIconChoice(other.repoRoot, { kind: "emoji", value: "🐢" });
      expect(resolveRepositoryIconChoice(cloud, [cloneA, other])).toBeNull();
      setRepositoryIconChoice(cloneA.repoRoot, { kind: "upload", dataUrl: "data:image/png;base64,AAAA" });
      expect(resolveRepositoryIconChoice(cloud, [cloneA, other])).toEqual({ kind: "upload", dataUrl: "data:image/png;base64,AAAA" });
      // The reverse: a cloud header's choice reaches a clone without its own.
      expect(resolveRepositoryIconChoice(cloneB, [cloneA, cloud])).toEqual({ kind: "upload", dataUrl: "data:image/png;base64,AAAA" });
    });

    it("prefers its own choice, then the most recently set clone", () => {
      vi.useFakeTimers();
      vi.setSystemTime(2_000);
      setRepositoryIconChoice(cloneB.repoRoot, { kind: "emoji", value: "🅱️" });
      vi.setSystemTime(1_000);
      setRepositoryIconChoice(cloneA.repoRoot, { kind: "emoji", value: "🅰️" });
      expect(resolveRepositoryIconChoice(cloud, [cloneA, cloneB])).toEqual({ kind: "emoji", value: "🅱️" });
      vi.setSystemTime(3_000);
      setRepositoryIconChoice(cloneA.repoRoot, { kind: "lucide", value: "rocket" });
      expect(resolveRepositoryIconChoice(cloud, [cloneA, cloneB])).toEqual({ kind: "lucide", value: "rocket" });
      setRepositoryIconChoice(cloud.repoRoot, { kind: "lucide", value: "cloud" });
      expect(resolveRepositoryIconChoice(cloud, [cloneA, cloneB])).toEqual({ kind: "lucide", value: "cloud" });
      setRepositoryIconChoice(cloneA.repoRoot, null);
      setRepositoryIconChoice(cloud.repoRoot, null);
      expect(resolveRepositoryIconChoice(cloud, [cloneA, cloneB])).toEqual({ kind: "emoji", value: "🅱️" });
    });

    it("has no fallback without an origin", () => {
      setRepositoryIconChoice(cloneA.repoRoot, { kind: "emoji", value: "🅰️" });
      setRepositoryIconChoice("/repos/plain", { kind: "emoji", value: "📁" });
      const plain = { repoRoot: "/repos/plain-2", originUrl: null };
      expect(resolveRepositoryIconChoice(plain, [cloneA, { repoRoot: "/repos/plain", originUrl: null }])).toBeNull();
    });
  });
});
