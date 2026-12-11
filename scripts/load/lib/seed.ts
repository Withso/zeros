// Fixture rows for simulated users, written directly to the target database
// through the control plane's own stores. Baseline (Alpha, 2026-12-10, read
// by the orchestrator): each person has a one-member team organization, a
// user GitHub credential and legacy (not activated) execution.
import { randomInt, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type pg from "../../../apps/control-plane/node_modules/@types/pg/index.d.ts";
import { CloudV2Store } from "../../../apps/control-plane/src/cloud/store.ts";
import { createCloudGithubServices } from "../../../apps/control-plane/src/cloud/github-composition.ts";
import { DatabaseCloudAgentCredentialService } from "../../../apps/control-plane/src/agent-credentials/agent-credentials.ts";
import { cloudAgentModels } from "../../../apps/control-plane/src/agent-credentials/agent-models.ts";
import { grantTestPro } from "../../../apps/control-plane/src/test-pro.ts";
import { HARNESS_EMAIL_PATTERN } from "./options.ts";

const require = createRequire(new URL("../../../apps/control-plane/package.json", import.meta.url));
export const pgModule = require("pg") as typeof import("../../../apps/control-plane/node_modules/@types/pg/index.d.ts");

export type SeededUser = {
  index: number; userId: string; subject: string; email: string; sessionId: string;
  organizationId: string; workspaceId: string; sandboxId: string;
};
export type CredentialKeys = { currentKeyVersion: number; keys: Record<number, string> };

const SANDBOX_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
export function sandboxId(): string {
  return `bx_${Array.from({ length: 8 }, () => SANDBOX_ALPHABET[randomInt(SANDBOX_ALPHABET.length)]).join("")}`;
}

/** GitHub as the creator's user credential sees it: one private repository, id 42. Shared by the seed and the fake. */
export function githubReply(pathname: string): { status: number; body: unknown } {
  if (pathname === "/user") return { status: 200, body: { id: 12, login: "load-fixture" } };
  if (pathname.endsWith("/branches")) return { status: 200, body: [] };
  if (/^\/(repositories\/\d+|repos\/[^/]+\/[^/]+)$/.test(pathname))
    return { status: 200, body: { id: 42, name: "project", full_name: "example/project", owner: { login: "example" }, default_branch: "main",
      private: true, archived: false, permissions: { pull: true, push: true, admin: false } } };
  return { status: 404, body: { message: "Not Found" } };
}

/** Users the harness did not create. A database without the `users` table (before `--migrate`) holds none. */
export async function foreignUsers(pool: pg.Pool): Promise<number> {
  try {
    const result = await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM users WHERE email IS NULL OR email NOT LIKE $1", [HARNESS_EMAIL_PATTERN]);
    return Number(result.rows[0]!.n);
  } catch (error) {
    if ((error as { code?: string }).code === "42P01") return 0;
    throw error;
  }
}

export async function seedUsers(pool: pg.Pool, input: { users: number; runId: string; keys: CredentialKeys; agent: "cursor" | "claude" | "codex";
  githubFetch: typeof fetch; concurrency?: number }): Promise<SeededUser[]> {
  const store = new CloudV2Store(pool, input.keys);
  const github = createCloudGithubServices(pool, null, input.keys, store, input.githubFetch);
  const vault = new DatabaseCloudAgentCredentialService(pool, input.keys);
  const one = async (index: number): Promise<SeededUser> => {
    const userId = randomUUID(), subject = `user_load_${userId.replace(/-/g, "")}`, email = `load-${input.runId}-${index}@example.test`;
    const sessionId = `session_load_${randomUUID().replace(/-/g, "")}`, organizationId = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,$3)", [userId, email, `Load ${index}`]);
    await grantTestPro(pool, userId);
    await pool.query("INSERT INTO user_identities(user_id,provider,provider_sub,email_at_link,email_verified_at) VALUES($1,'workos',$2,$3,clock_timestamp())",
      [userId, subject, email]);
    await pool.query(`INSERT INTO auth_sessions(provider,provider_session_id,provider_sub,user_id,client_kind,status,provider_session_expires_at)
      VALUES('workos',$1,$2,$3,'desktop','active',now()+interval '2 days')`, [sessionId, subject, userId]);
    await pool.query(`INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,$3,$4,false,true)`,
      [organizationId, `load-${input.runId}-${index}`, `Load ${index}`, userId]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [organizationId, userId]);
    const scope = { organizationId, userId };
    await github.connections.store.save(scope, await github.connections.store.fingerprint(scope), { id: "12", login: "load-fixture" },
      { method: "pat", accessToken: `synthetic-load-${randomUUID()}`, expiresAt: null });
    const credentialId = randomUUID();
    await vault.put({ ownerUserId: userId, organizationId, credentialId, operationId: randomUUID(), expectedRevision: 0, displayName: "Load",
      material: { kind: `${input.agent}-api-key`, apiKey: `synthetic-${input.agent}-${userId}` } as never });
    await vault.setOrganizationConnection(userId, organizationId, input.agent, { expectedRevision: 0, credentialId, credentialRevision: 1,
      models: [cloudAgentModels(input.agent)[0]!], consent: "zeros-managed" } as never);
    const workspace = await store.createWorkspace({ id: randomUUID(), organizationId, creatorUserId: userId, name: `Load ${index}`,
      repository: "example/project", sourceRepositoryId: "42", branch: `load-${index}`, baseBranch: "main", computerBuildId: null });
    await store.transition(workspace.id, ["creating"], "stopped");
    const sandbox = sandboxId();
    await pool.query("UPDATE cloud_v2_workspaces SET boat_sandbox_id=$2 WHERE id=$1", [workspace.id, sandbox]);
    return { index, userId, subject, email, sessionId, organizationId, workspaceId: workspace.id, sandboxId: sandbox };
  };
  const seeded: SeededUser[] = new Array(input.users);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(input.concurrency ?? 4, input.users) }, async () => {
    while (next < input.users) { const index = next++; seeded[index] = await one(index); }
  }));
  return seeded;
}
