import type pg from "pg";
import { withSystemTx } from "../db.js";

/** What delete_unlinked_agent_credential (0366) would delete. A day's grace, so that one being connected right now isn't hit. */
const UNLINKED = `SELECT c.id FROM cloud_agent_credentials c WHERE c.id>$1 AND c.updated_at<clock_timestamp()-interval '1 day'
  AND NOT EXISTS (SELECT 1 FROM cloud_agent_credential_organizations o WHERE o.credential_id=c.id)
  AND NOT EXISTS (SELECT 1 FROM cloud_agent_organization_connections chosen WHERE chosen.credential_id=c.id)
  AND NOT EXISTS (SELECT 1 FROM cloud_agent_credential_versions v WHERE v.credential_id=c.id AND v.material_mode='dev-reference')
  AND (c.revoked_at IS NULL OR EXISTS (SELECT 1 FROM cloud_agent_credential_versions v WHERE v.credential_id=c.id)
    OR EXISTS (SELECT 1 FROM cloud_codex_auth_caches k WHERE k.credential_id=c.id))
  ORDER BY c.id LIMIT $2`;
const FIRST = "00000000-0000-0000-0000-000000000000";

/** The database deletes an agent login as its last organization lets it go. This finds the ones it missed, one at a time: one
 * that fails holds up no other. */
export async function deleteUnlinkedCredentials(pool: pg.Pool, atOnce = 100): Promise<{ deleted: number; failed: number }> {
  const count = { deleted: 0, failed: 0 };
  for (let after = FIRST; ;) {
    const ids = await withSystemTx(pool, async tx => (await tx.query<{ id: string }>(UNLINKED, [after, atOnce])).rows.map(row => row.id));
    for (const id of ids) {
      try { count.deleted += Number(await withSystemTx(pool, async tx => (await tx.query<{ done: boolean }>("SELECT delete_unlinked_agent_credential($1) AS done", [id])).rows[0]!.done)); }
      catch { count.failed += 1; }
    }
    if (ids.length < atOnce) return count;
    after = ids.at(-1)!;
  }
}

/** Says how many, and nothing else about them. */
export function startUnlinkedCredentialCleanup(pool: pg.Pool, everyMs = 60 * 60_000): () => Promise<void> {
  let running: Promise<void> | undefined;
  const run = () => {
    running ??= deleteUnlinkedCredentials(pool).then(({ deleted, failed }) => {
      if (deleted) console.log(`[agent-credentials] unlinked_deleted ${deleted}`);
      if (failed) console.error(`[agent-credentials] unlinked_not_deleted ${failed}`);
    }, () => console.error("[agent-credentials] unlinked_cleanup_unavailable")).finally(() => { running = undefined; });
  };
  run();
  const timer = setInterval(run, everyMs);
  timer.unref();
  return async () => { clearInterval(timer); await running; };
}
