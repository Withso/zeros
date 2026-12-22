import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const requests = vi.hoisted(() => ({
  calls: [] as { path: string; init?: { method?: string; body?: unknown } }[],
  icons: [] as { repository: string; icon: unknown }[],
  fail: false,
}));
vi.mock("../../platform/cloud-workspaces", () => ({
  cloudAccountRequest: async (path: string, schema: { parse(value: unknown): unknown }, init?: { method?: string; body?: unknown }) => {
    requests.calls.push({ path, init });
    if (requests.fail) throw new Error("Not found");
    return schema.parse(init?.method === "PUT" ? {} : { icons: requests.icons, canEdit: true });
  },
}));

import {
  AUTOMATIC_REPOSITORY_ICON_PATHS,
  detectAutomaticRepositoryIcon,
  getRepositoryIconChoice,
  chooseAutomaticRepositoryIcon,
  resolveRepositoryIcon,
  setRepositoryIconChoice,
} from "../../features/repositories/repository-icons";
import {
  cloudRepositoryOfSlug,
  loadSharedRepositoryIcons,
  resetSharedRepositoryIconsForTests,
  saveSharedRepositoryIcon,
} from "../../features/repositories/shared-repository-icons";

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

  describe("in a workspace on another computer", () => {
    const FOLDER = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const IMAGE = "data:image/png;base64,ok";
    const detect = (files: string[], reader: (path: string) => { kind?: string; dataUrl?: string } | null) => {
      const read = vi.fn(async (_root: string, path: string) => reader(path));
      return { read, icon: detectAutomaticRepositoryIcon(FOLDER, read, async () => null, async () => files) };
    };

    it("asks for no icon file its list doesn't have", async () => {
      const { read, icon } = detect(["README.md", "src/index.ts"], () => null);
      expect(await icon).toEqual({ imageUrl: null, source: null });
      expect(read).not.toHaveBeenCalled();
    });

    it("asks only for the first one its list has", async () => {
      const [, second, third] = AUTOMATIC_REPOSITORY_ICON_PATHS;
      const { read, icon } = detect([third!, second!], () => ({ kind: "image", dataUrl: IMAGE }));
      expect(await icon).toEqual({ imageUrl: IMAGE, source: { kind: "repository-file", path: second } });
      expect(read).toHaveBeenCalledTimes(1);
    });

    it("asks for the others together when that one can't be used", async () => {
      const [first, second, third, fourth] = AUTOMATIC_REPOSITORY_ICON_PATHS;
      let asked = 0, together = 0;
      const read = vi.fn(async (_root: string, path: string) => {
        together = Math.max(together, asked += 1);
        await new Promise(resolve => setImmediate(resolve));
        asked -= 1;
        return path === third || path === fourth ? { kind: "image", dataUrl: IMAGE } : null;
      });
      const icon = await detectAutomaticRepositoryIcon(FOLDER, read, async () => null, async () => [first!, second!, third!, fourth!]);
      expect(icon.source).toEqual({ kind: "repository-file", path: third });
      expect(together).toBe(3);
    });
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

  describe("borrowing a Local clone's icon", () => {
    const origin = "https://github.com/withso/zeros-dev-fixture.git";
    const cloud = {
      repoRoot: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
      repoSlug: "cloud-11111111-1111-4111-8111-111111111111:github.com:withso/zeros-dev-fixture",
      originUrl: origin,
    };
    const cloneA = { repoRoot: "/repos/fixture-a", repoSlug: "withso-zeros-dev-fixture", originUrl: "git@github.com:Withso/zeros-dev-fixture.git" };
    const cloneB = { repoRoot: "/repos/fixture-b", repoSlug: "withso-zeros-dev-fixture", originUrl: "https://github.com/withso/zeros-dev-fixture" };
    const other = { repoRoot: "/repos/other", repoSlug: "withso-other", originUrl: "git@github.com:withso/other.git" };
    type Owner = { repoRoot: string; repoSlug: string; originUrl: string | null };
    const choice = (project: Owner, projects: Owner[]) => resolveRepositoryIcon(project, projects);
    afterEach(() => vi.useRealTimers());

    it("gives a cloud header the icon chosen for a Local clone of the same repository", () => {
      setRepositoryIconChoice(other.repoRoot, { kind: "emoji", value: "🐢" });
      expect(choice(cloud, [cloneA, other, cloud])).toEqual({ choice: null, inherited: false });
      setRepositoryIconChoice(cloneA.repoRoot, { kind: "upload", dataUrl: "data:image/png;base64,AAAA" });
      expect(choice(cloud, [cloneA, other, cloud])).toEqual({ choice: { kind: "upload", dataUrl: "data:image/png;base64,AAAA" }, inherited: true });
      // An unregistered cloud create is cloud by its catalog slug.
      expect(choice({ ...cloud, repoRoot: "cloud-create:token" }, [cloneA]).inherited).toBe(true);
    });

    it("keeps two Local clones' icons apart, and never lends a cloud choice to a clone", () => {
      setRepositoryIconChoice(cloneA.repoRoot, { kind: "emoji", value: "🅰️" });
      setRepositoryIconChoice(cloud.repoRoot, { kind: "lucide", value: "cloud" });
      expect(choice(cloneB, [cloneA, cloneB, cloud])).toEqual({ choice: null, inherited: false });
      expect(choice(cloneA, [cloneA, cloneB, cloud])).toEqual({ choice: { kind: "emoji", value: "🅰️" }, inherited: false });
    });

    it("prefers the cloud repository's own choice, then the most recently set clone", () => {
      vi.useFakeTimers();
      vi.setSystemTime(2_000);
      setRepositoryIconChoice(cloneB.repoRoot, { kind: "emoji", value: "🅱️" });
      vi.setSystemTime(1_000);
      setRepositoryIconChoice(cloneA.repoRoot, { kind: "emoji", value: "🅰️" });
      expect(choice(cloud, [cloneA, cloneB]).choice).toEqual({ kind: "emoji", value: "🅱️" });
      vi.setSystemTime(3_000);
      setRepositoryIconChoice(cloneA.repoRoot, { kind: "lucide", value: "rocket" });
      expect(choice(cloud, [cloneA, cloneB]).choice).toEqual({ kind: "lucide", value: "rocket" });
      setRepositoryIconChoice(cloud.repoRoot, { kind: "lucide", value: "cloud" });
      expect(choice(cloud, [cloneA, cloneB])).toEqual({ choice: { kind: "lucide", value: "cloud" }, inherited: false });
      setRepositoryIconChoice(cloneA.repoRoot, null);
      setRepositoryIconChoice(cloud.repoRoot, null);
      expect(choice(cloud, [cloneA, cloneB]).choice).toEqual({ kind: "emoji", value: "🅱️" });
    });

    it("stops borrowing once the person chooses the automatic icon, until they choose another", () => {
      setRepositoryIconChoice(cloneA.repoRoot, { kind: "emoji", value: "🅰️" });
      chooseAutomaticRepositoryIcon(cloud);
      expect(choice(cloud, [cloneA])).toEqual({ choice: null, inherited: false });
      setRepositoryIconChoice(cloud.repoRoot, { kind: "lucide", value: "cloud" });
      setRepositoryIconChoice(cloud.repoRoot, null);
      expect(choice(cloud, [cloneA]).inherited).toBe(true);
    });

    it("follows the Local clone's icon changes and stops borrowing once that clone is removed", () => {
      setRepositoryIconChoice(cloneA.repoRoot, { kind: "emoji", value: "🅰️" });
      const registered = [cloneA, cloud];
      expect(choice(cloud, registered).choice).toEqual({ kind: "emoji", value: "🅰️" });
      setRepositoryIconChoice(cloneA.repoRoot, { kind: "lucide", value: "rocket" });
      expect(choice(cloud, registered).choice).toEqual({ kind: "lucide", value: "rocket" });
      // Removing the folder drops it from the registry; its stored choice stays behind.
      expect(choice(cloud, [cloud])).toEqual({ choice: null, inherited: false });
    });

    it("has no fallback without an origin, and matches other hosts case-sensitively", () => {
      setRepositoryIconChoice("/repos/plain", { kind: "emoji", value: "📁" });
      expect(choice({ ...cloud, originUrl: null }, [{ repoRoot: "/repos/plain", repoSlug: "plain", originUrl: null }]).choice).toBeNull();
      setRepositoryIconChoice("/repos/gitlab", { kind: "emoji", value: "🦊" });
      const gitlab = { repoRoot: "/repos/gitlab", repoSlug: "gitlab", originUrl: "git@GitLab.com:Group/App.git" };
      expect(choice({ ...cloud, originUrl: "https://gitlab.com/Group/App" }, [gitlab]).choice).toEqual({ kind: "emoji", value: "🦊" });
      expect(choice({ ...cloud, originUrl: "https://gitlab.com/group/app" }, [gitlab]).choice).toBeNull();
    });

    it("reads stored choices once per registry and choice change", () => {
      setRepositoryIconChoice(cloneA.repoRoot, { kind: "emoji", value: "🅰️" });
      const projects = [cloneA, cloud];
      choice(cloud, projects);
      const reads = vi.spyOn(globalThis.localStorage, "getItem");
      for (let i = 0; i < 20; i++) choice(i % 2 ? cloud : cloneA, projects);
      expect(reads).not.toHaveBeenCalled();
      setRepositoryIconChoice(cloneB.repoRoot, { kind: "emoji", value: "🅱️" });
      reads.mockClear();
      choice(cloud, projects);
      expect(reads).toHaveBeenCalled();
    });
  });
});

describe("an organization's shared repository icons", () => {
  const organizationId = "11111111-1111-4111-8111-111111111111";
  const cloud = {
    repoRoot: `cloud://${organizationId}/22222222-2222-4222-8222-222222222222`,
    repoSlug: `cloud-${organizationId}:github.com:withso/zeros-dev-fixture`,
    originUrl: "https://github.com/withso/zeros-dev-fixture.git",
  };
  const clone = { repoRoot: "/repos/fixture", repoSlug: "withso-zeros-dev-fixture", originUrl: "git@github.com:withso/zeros-dev-fixture.git" };
  beforeEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage = new MemStorage() as unknown as Storage;
    resetSharedRepositoryIconsForTests();
    requests.calls = [];
    requests.icons = [{ repository: "Withso/Zeros-Dev-Fixture", icon: { kind: "lucide", value: "rocket" } }];
    requests.fail = false;
  });
  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it("names a cloud repository group's organization and repository, never a project group's", () => {
    expect(cloudRepositoryOfSlug(cloud.repoSlug)).toEqual({ organizationId, repository: "withso/zeros-dev-fixture" });
    expect(cloudRepositoryOfSlug(`cloud-${organizationId}:project:web`)).toBeNull();
    expect(cloudRepositoryOfSlug("withso-zeros")).toBeNull();
  });

  it("shows the organization's icon unless the person chose their own, a clone's, or automatic", async () => {
    expect(resolveRepositoryIcon(cloud, [cloud])).toEqual({ choice: null, inherited: false });
    await loadSharedRepositoryIcons(organizationId);
    expect(resolveRepositoryIcon(cloud, [cloud])).toEqual({ choice: { kind: "lucide", value: "rocket" }, inherited: false, shared: true });
    // Local repositories never read it.
    expect(resolveRepositoryIcon(clone, [clone, cloud]).choice).toBeNull();
    setRepositoryIconChoice(clone.repoRoot, { kind: "emoji", value: "🐢" });
    expect(resolveRepositoryIcon(cloud, [clone, cloud])).toEqual({ choice: { kind: "emoji", value: "🐢" }, inherited: true });
    setRepositoryIconChoice(cloud.repoRoot, { kind: "lucide", value: "cloud" });
    expect(resolveRepositoryIcon(cloud, [clone, cloud])).toEqual({ choice: { kind: "lucide", value: "cloud" }, inherited: false });
    chooseAutomaticRepositoryIcon(cloud);
    expect(resolveRepositoryIcon(cloud, [cloud])).toEqual({ choice: null, inherited: false });
  });

  it("reads once per organization, and updates the list after saving", async () => {
    await Promise.all([loadSharedRepositoryIcons(organizationId), loadSharedRepositoryIcons(organizationId)]);
    await loadSharedRepositoryIcons(organizationId);
    expect(requests.calls).toHaveLength(1);
    await saveSharedRepositoryIcon(organizationId, "withso/zeros-dev-fixture", { kind: "emoji", value: "🚀" });
    expect(requests.calls[1]).toMatchObject({
      path: `/v1/cloud-v2/organizations/${organizationId}/repository-icons?repository=withso%2Fzeros-dev-fixture`,
      init: { method: "PUT", body: { icon: { kind: "emoji", value: "🚀" } } },
    });
    expect(resolveRepositoryIcon(cloud, [cloud]).choice).toEqual({ kind: "emoji", value: "🚀" });
    await saveSharedRepositoryIcon(organizationId, "withso/zeros-dev-fixture", null);
    expect(resolveRepositoryIcon(cloud, [cloud]).choice).toBeNull();
  });

  it("does not ask an older control plane again on every row", async () => {
    requests.fail = true;
    await loadSharedRepositoryIcons(organizationId);
    await loadSharedRepositoryIcons(organizationId);
    expect(requests.calls).toHaveLength(1);
    expect(resolveRepositoryIcon(cloud, [cloud]).choice).toBeNull();
  });
});
