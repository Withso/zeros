// GET /v1/cloud-v2/github/connection is re-read by every idle Mac. Its database cost
// must not grow with the fences around its two GitHub calls.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { observeTransactionTiming } from "../request-timing.js";
import { CloudGithubConnectionStore } from "./github-connections-store.js";
import { CloudGithubConnections } from "./github-connections.js";

const database = process.env.TEST_DATABASE_URL ? it : it.skip;
let pool: pg.Pool, store: CloudGithubConnectionStore, scope: { userId: string; organizationId: string };
const keys = { currentKeyVersion: 1, keys: { 1: Buffer.alloc(32, 5).toString("base64url") } };
const identity = { id: "123", login: "contributor" };
beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
afterAll(async () => { await pool?.end(); });
beforeEach(async () => {
  if (!process.env.TEST_DATABASE_URL) return;
  await resetMigratedTestDatabase(pool);
  store = new CloudGithubConnectionStore(pool, keys);
  scope = { userId: randomUUID(), organizationId: randomUUID() };
  await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'User')", [scope.userId, `${scope.userId}@example.test`]);
  await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Org',$3,false,true)",
    [scope.organizationId, `org-${scope.organizationId}`, scope.userId]);
  await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [scope.organizationId, scope.userId]);
});

const material = {
  pat: { method: "pat" as const, accessToken: "synthetic-personal-credential", expiresAt: null },
  "github-app": { method: "github-app" as const, accessToken: "synthetic-user-app-credential", refreshToken: "synthetic-app-refresh-credential",
    expiresAt: Date.now() + 3_600_000, refreshExpiresAt: Date.now() + 86_400_000 },
};

database.each(["pat", "github-app"] as const)("a connection status with %s selected costs at most two transactions", async method => {
  await store.save(scope, await store.fingerprint(scope), identity, material[method]);
  const github = vi.fn(async (url: unknown) => new URL(String(url)).pathname === "/user/installations"
    ? Response.json({ total_count: 1 }) : Response.json({ id: Number(identity.id), login: identity.login }));
  const service = new CloudGithubConnections(store, null, github);
  let transactions = -1;
  const status = await observeTransactionTiming(() => service.status(scope), summary => { transactions = summary.transactions; });
  expect(status.selectedMethod).toBe(method);
  expect(status.methods[method]).toMatchObject({ health: "connected", githubUserId: "123", login: "contributor" });
  expect(transactions).toBeLessThanOrEqual(2);
});

database("a disconnect while GitHub answers still refuses the status it read before", async () => {
  await store.save(scope, await store.fingerprint(scope), identity, material.pat);
  const github = vi.fn(async () => {
    await store.disconnect(scope, await store.fingerprint(scope), "pat");
    return Response.json({ id: Number(identity.id), login: identity.login });
  });
  const service = new CloudGithubConnections(store, null, github);
  await expect(service.status(scope)).rejects.toMatchObject({ code: "github_authorization_changed" });
  expect(github).toHaveBeenCalledTimes(1);
});
