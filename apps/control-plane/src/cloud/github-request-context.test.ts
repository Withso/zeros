import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import type { CloudGithubCredentialSnapshot } from "./github-connections-store.js";
import { CloudGithubPrStore } from "./github-pr-store.js";
import type { CloudGithubPullRequest } from "./github-api.js";
import { cloudGithubRequestContext } from "./github-request-context.js";

vi.mock("../db.js", () => ({ withSystemTx: async (pool: unknown, run: (tx: unknown) => unknown) => run(pool) }));

const scope = { organizationId: "organization", userId: "creator" };
const snapshot: CloudGithubCredentialSnapshot = { generation: "generation", identity: { id: "12", login: "contributor" }, assertCurrent: async () => {},
  material: { method: "github-app", accessToken: "fixture-user", refreshToken: "fixture-refresh", expiresAt: Date.now() + 15 * 60_000,
    refreshExpiresAt: Date.now() + 86_400_000 } };
const held = 11 * 60_000;

function fixture(credentials: (CloudGithubCredentialSnapshot | null)[], pool?: pg.Pool) {
  const currentCredential = vi.fn(async () => credentials.shift() ?? null);
  const access = vi.fn(async () => snapshot);
  const context = vi.fn(async () => ({ organizationId: scope.organizationId, creatorUserId: scope.userId, repositoryId: "42", revision: "1" }));
  const deps = {
    pool: pool ?? {} as pg.Pool,
    connections: { store: { currentCredential, assertCurrent: vi.fn(async () => {}) }, access, config: null },
    metadata: pool ? new CloudGithubPrStore(pool) : { context },
    actions: { assertCurrent: vi.fn(async () => {}) },
    verifications: { workspaceAdmission: vi.fn(async () => ({ repositoryId: "42", until: Date.now() + 60_000, refreshAt: Date.now() + 30_000 })) },
    authorize: vi.fn(async () => {}),
    fetch: vi.fn(),
  };
  return { open: cloudGithubRequestContext(deps as unknown as Parameters<typeof cloudGithubRequestContext>[0]), currentCredential, access };
}

it("checks both branches across wake in the request and locked merge metadata writes", async () => {
  const head = "a".repeat(40);
  const row = { id: "workspace", org_id: scope.organizationId, creator_user_id: scope.userId,
    repository: "example/project", repository_id: "42", worker_boot_id: null as string | null,
    metadata: { checkout_boot_id: "previous", checkout_revision: "1", branch: "topic", base_branch: "main", head_sha: head } };
  const query = vi.fn(async (_sql: string) => ({ rows: [row], rowCount: 1 }));
  const pool = { query } as unknown as pg.Pool;
  const store = new CloudGithubPrStore(pool);
  const { open } = fixture([snapshot, snapshot], pool);
  const normal = await open(row.id, scope.userId);
  const { access, context } = await open(row.id, scope.userId, { checkout: true, forMerge: true });
  row.worker_boot_id = "next";
  row.metadata.head_sha = "b".repeat(40);
  await expect(normal.access.assertCurrent()).rejects.toMatchObject({ code: "github_authorization_changed" });
  await access.assertCurrent();
  expect(context.merge?.revisionChanged).toBe(true);
  const identity = { repository: row.repository, repositoryId: row.repository_id };
  await store.repository(context, identity);
  const merged = { state: "merged", number: 7, headRepository: row.repository, headSha: head, mergedAt: 1 } as CloudGithubPullRequest;
  await store.recordPr(context, merged, snapshot.generation);
  expect(query.mock.calls.some(([sql]) => sql.includes("INSERT INTO cloud_v2_merged_pulls"))).toBe(false);
  for (const field of ["branch", "base_branch"] as const) {
    const before = row.metadata[field];
    row.metadata[field] = "elsewhere";
    await expect(store.repository(context, identity)).rejects.toMatchObject({ code: "github_authorization_changed" });
    await expect(store.recordPr(context, merged, snapshot.generation)).rejects.toMatchObject({ code: "github_authorization_changed" });
    row.metadata[field] = before;
  }
});

describe("a held VM grant's early renewal on the request context", () => {
  it("open() declines a pair within the renewal floor, renews it through access(), then takes whatever that left", async () => {
    const f = fixture([null, snapshot]);
    const { access } = await f.open("workspace", "creator", { checkout: false }, undefined, held);
    expect(access.material.accessToken).toBe("fixture-user");
    expect(f.currentCredential.mock.calls[0]).toEqual([expect.anything(), scope, held]);
    expect(f.access).toHaveBeenCalledWith(scope, undefined, { renewBelowMs: held });
    // The read after access() asks for no floor of its own: a failed best-effort renewal still serves.
    expect(f.currentCredential.mock.calls[1]).toHaveLength(2);
  });

  it("open() without a hold reads and renews as before", async () => {
    const f = fixture([null, snapshot]);
    await f.open("workspace", "creator", { checkout: false });
    expect(f.currentCredential.mock.calls.map(call => call.length)).toEqual([2, 2]);
    expect(f.access).toHaveBeenCalledWith(scope);
  });

  it("current() passes the floor to its one-transaction read and grants nothing when that read declines", async () => {
    const fence = vi.fn(async () => ({ workspaceId: "workspace", userId: "creator" }));
    const declined = fixture([null]);
    expect(await declined.open.current(fence, { checkout: false }, held)).toBeNull();
    expect(declined.currentCredential.mock.calls[0]).toEqual([expect.anything(), scope, held]);
    expect(declined.access).not.toHaveBeenCalled();
    const served = fixture([snapshot]);
    expect((await served.open.current(fence, { checkout: false }, held))?.access.material.accessToken).toBe("fixture-user");
    const ordinary = fixture([snapshot]);
    await ordinary.open.current(fence, { checkout: false });
    expect(ordinary.currentCredential.mock.calls[0]).toHaveLength(2);
  });
});
