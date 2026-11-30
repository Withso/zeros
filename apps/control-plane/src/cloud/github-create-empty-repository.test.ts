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

  function fixture(branches: unknown[]) {
    const assertCurrent = vi.fn(async () => {});
    const fetch = vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path === "/repositories/42/branches") return Response.json(branches);
      return Response.json({}, { status: 404 });
    });
    const http = new CloudGithubHttp({ apiBaseUrl: "https://api.example.test", token: "synthetic-github-session", assertCurrent, fetch });
    vi.spyOn(CloudGithubConnections.prototype, "access").mockResolvedValue({
      assertCurrent, api: { http, repository: async () => ({ ...entry, defaultBranch: "main" }) },
    } as Awaited<ReturnType<CloudGithubConnections["access"]>>);
    vi.spyOn(CloudV2SourceAuthority.prototype, "targets").mockResolvedValue([] as never);
    return createCloudGithubServices({} as pg.Pool, null, { currentKeyVersion: 1, keys: {} },
      { get: vi.fn(), transition: vi.fn() });
  }

  it("accepts a confirmed empty repository on the project and legacy paths", async () => {
    const services = fixture([]);
    await expect(services.projectAccess("org", "user", [entry])).resolves.toEqual([{ ...entry, baseCommit: null }]);
    await expect(services.remoteHead("org", "user", entry.repository, entry.baseBranch, entry.repositoryId, true)).resolves.toBe(EMPTY_REPOSITORY_HEAD);
    await expect(services.remoteHead("org", "user", entry.repository, "other", entry.repositoryId, true)).resolves.toBeNull();
  });

  it("keeps the missing-branch failure when the repository has another branch", async () => {
    const services = fixture([{ name: "trunk" }]);
    await expect(services.projectAccess("org", "user", [entry])).rejects.toMatchObject({
      code: "repository_branch_not_found",
    } satisfies Pick<HttpError, "code">);
    await expect(services.remoteHead("org", "user", entry.repository, entry.baseBranch, entry.repositoryId, true)).resolves.toBeNull();
  });
});
