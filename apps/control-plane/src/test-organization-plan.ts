import type pg from "pg";
import { setTimeout as delay } from "node:timers/promises";

export async function withPlanOperator<T>(pool: pg.Pool, actor: string, write: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.user_id',$1,true),set_config('app.organization_plan_reason','plan test',true)", [actor]);
    const result = await write(client);
    await client.query("COMMIT");
    return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

/** The two clock edges need no second write or notification. */
export function schedulePlan(pool: pg.Pool, f: { organizationId: string; creator: { id: string } }) {
  return withPlanOperator(pool, f.creator.id, async client => {
    const { rows: [plan] } = await client.query<{ valid_from: Date; valid_until: Date }>(
      `INSERT INTO organization_plans(org_id,plan,valid_from,valid_until)
       VALUES($1,'pro',now()+interval '4 seconds',now()+interval '8 seconds')
       RETURNING valid_from,valid_until`, [f.organizationId]);
    return [plan!.valid_from, plan!.valid_until];
  });
}

export async function crossBoundary(at: Date) {
  const remaining = at.getTime() - Date.now();
  if (remaining <= 0) throw new Error("plan boundary already passed before the cached read");
  await delay(remaining + 20);
}
