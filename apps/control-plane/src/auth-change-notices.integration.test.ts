import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ensureUser } from "./auth.js";
import { resetMigratedTestDatabase } from "./test-database.js";

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

// Migration 0279: the authenticated-user cache is emptied by these notices, so every change that decides whether a
// token is still accepted must raise one, and routine bookkeeping must not.
d("authentication change notices", () => {
  let pool: pg.Pool, listener: pg.Client;
  const notices: string[] = [];

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 3 });
    await resetMigratedTestDatabase(pool);
    listener = new pg.Client({ connectionString: url });
    await listener.connect();
    listener.on("notification", notice => notices.push(notice.channel));
    await listener.query("LISTEN zeros_authentication_change");
  });
  afterAll(async () => { await listener.end(); await pool.end(); });

  /** Whether `change` raised a notice, once the listener has had a moment to receive it. */
  const notifies = async (change: () => Promise<unknown>) => {
    await new Promise(resolve => setTimeout(resolve, 50));
    notices.length = 0;
    await change();
    await new Promise(resolve => setTimeout(resolve, 200));
    return notices.includes("zeros_authentication_change");
  };

  it("notifies on session, account and identity revocations and profile changes, not on routine session bookkeeping", async () => {
    const suffix = randomUUID(), now = Math.floor(Date.now() / 1000);
    const user = await ensureUser(pool, { provider: "workos", providerSubject: `user_cache_${suffix}`, email: `cache-${suffix}@example.test`,
      displayName: "Cache", session: { id: `session_${suffix}`, clientKind: "desktop", authTime: now, tokenExpiresAt: now + 300 } });
    await pool.query("INSERT INTO auth_sessions(provider_session_id,provider_sub,user_id,client_kind,last_token_expires_at) VALUES ($1,$2,$3,'desktop',now()+interval '5 minutes') ON CONFLICT DO NOTHING",
      [`session_${suffix}`, user.identity.subject, user.id]);
    const session = [`session_${suffix}`];
    expect(await notifies(() => pool.query("UPDATE auth_sessions SET last_seen_at=now(), last_token_expires_at=now()+interval '10 minutes' WHERE provider_session_id=$1", session))).toBe(false);
    expect(await notifies(() => pool.query("UPDATE users SET updated_at=now() WHERE id=$1", [user.id]).catch(() => undefined))).toBe(false);
    expect(await notifies(() => pool.query("UPDATE users SET staff_role='admin' WHERE id=$1", [user.id]))).toBe(true);
    expect(await notifies(() => pool.query("UPDATE users SET display_name='Renamed' WHERE id=$1", [user.id]))).toBe(true);
    expect(await notifies(() => pool.query("UPDATE user_identities SET status='superseded' WHERE user_id=$1", [user.id]))).toBe(true);
    expect(await notifies(() => pool.query("UPDATE auth_sessions SET status='revoked', revoked_at=now() WHERE provider_session_id=$1", session))).toBe(true);
    expect(await notifies(() => pool.query("UPDATE users SET auth_revision=auth_revision+1 WHERE id=$1", [user.id]))).toBe(true);
    expect(await notifies(() => pool.query("DELETE FROM auth_sessions WHERE provider_session_id=$1", session))).toBe(true);
  });
});
