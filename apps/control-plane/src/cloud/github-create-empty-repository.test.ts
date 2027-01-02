import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../authz.js";
import { createCloudGithubServices } from "./github-composition.js";
import { CloudGithubConnections } from "./github-connections.js";
import { CloudGithubHttp } from "./github-http.js";
import { CloudV2SourceAuthority } from "./source-authority.js";
import { EMPTY_REPOSITORY_HEAD } from "./pending-create.js";

afterEach(() => vi.restoreAllMocks());

describe("Cloud Create GitHub branch resolution", () => {
  const entry = { repository: "example/empty-repo", repositoryId: "42", baseBranch: "main" };

  function fixture(branches: unknown[], sha?: string, renamed?: string) {
    const assertCurrent = vi.fn(async () => {});
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (renamed && path === `/repositories/42/branches/${renamed}`) {
        if (init?.redirect !== "manual") throw new TypeError("fetch failed");
        return Response.json({ message: "Moved Permanently" }, { status: 301,
          headers: { location: "https://api.example.test/repositories/42/branches/trunk" } });
      }
      if (path === "/repositories/42/branches") return Response.json(branches);
      if (path === "/repositories/42/branches/main" && sha) return Response.json({ commit: { sha } });
      return Response.json({}, { status: 404 });
    });
    const http = new CloudGithubHttp({ apiBaseUrl: "https://api.example.test", token: "synthetic-github-session", assertCurrent, fetch });
    const repository = vi.fn(async () => ({ ...entry, defaultBranch: "main" }));
    vi.spyOn(CloudGithubConnections.prototype, "access").mockResolvedValue({
      assertCurrent, api: { http, repository },
    } as Awaited<ReturnType<CloudGithubConnections["access"]>>);
    vi.spyOn(CloudV2SourceAuthority.prototype, "targets").mockResolvedValue([] as never);
    const services = createCloudGithubServices({} as pg.Pool, null, { currentKeyVersion: 1, keys: {} },
      { get: vi.fn(), transition: vi.fn() });
    return { services, repository };
  }

  it("accepts a confirmed empty repository on the project and legacy paths", async () => {
    const { services } = fixture([]);
    await expect(services.projectAccess("org", "user", [entry])).resolves.toEqual([{ ...entry, baseCommit: null }]);
    await expect(services.remoteHead("org", "user", entry.repository, entry.baseBranch, entry.repositoryId, true)).resolves.toBe(EMPTY_REPOSITORY_HEAD);
    await expect(services.remoteHead("org", "user", entry.repository, "other", entry.repositoryId, true)).resolves.toBeNull();
  });

  it("keeps the missing-branch failure when the repository has another branch", async () => {
    const { services } = fixture([{ name: "trunk" }]);
    await expect(services.projectAccess("org", "user", [entry])).rejects.toMatchObject({
      status: 404, code: "repository_branch_not_found", details: undefined });
    await expect(services.projectAccess("org", "user", [entry], true)).rejects.toMatchObject({
      status: 404, code: "repository_branch_not_found", details: { repository: entry.repository, branch: entry.baseBranch },
    } satisfies Pick<HttpError, "status" | "code" | "details">);
    await expect(services.remoteHead("org", "user", entry.repository, entry.baseBranch, entry.repositoryId, true)).resolves.toBeNull();
  });

  it("names a renamed branch as missing instead of GitHub as unavailable", async () => {
    const { services } = fixture([{ name: "trunk" }], undefined, "main");
    await expect(services.projectAccess("org", "user", [entry], true)).rejects.toMatchObject({
      status: 404, code: "repository_branch_not_found", details: { repository: entry.repository, branch: entry.baseBranch },
    } satisfies Pick<HttpError, "status" | "code" | "details">);
    await expect(services.remoteHead("org", "user", entry.repository, entry.baseBranch, entry.repositoryId)).resolves.toBeNull();
  });

  it("uses only the branch read for a verified project repository with an existing explicit base", async () => {
    const sha = "a".repeat(40);
    const { services, repository } = fixture([{ name: "main" }], sha);
    await expect(services.projectAccess("org", "user", [entry])).resolves.toEqual([{ ...entry, baseCommit: sha }]);
    expect(repository).not.toHaveBeenCalled();
  });
});
