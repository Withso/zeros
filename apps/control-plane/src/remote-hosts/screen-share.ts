import type pg from "pg";
import { withSystemTx } from "../db.js";
import { organizationUsage } from "../organization-usage.js";
import { organizationPlan } from "../organization-plan.js";
import { ORGANIZATION_PLANS } from "../plans.js";
import { attributedTo, usageMonth } from "./usage.js";

/** One place per computer, no matter how many people or chats it serves. */
export function screenShare(pool: pg.Pool, machine: string, visible: boolean, now: number) {
  return withSystemTx(pool, async tx => {
    const clear = async () => {
      await tx.query("DELETE FROM remote_usage_screens WHERE machine_id=$1", [machine]);
      return null;
    };
    if (!visible) return clear();
    const source = (await tx.query<{ org_id: string | null; owner_user_id: string | null; selected_org_id: string | null }>(
      `SELECT m.org_id,m.owner_user_id,r.selected_org_id FROM remote_machines m
        LEFT JOIN remote_usage_rooms r ON r.machine_id=m.id WHERE m.id=$1 AND m.released_at IS NULL`, [machine])).rows[0];
    if (!source) return clear();
    const org = source.org_id ?? await attributedTo(tx, source.owner_user_id!, source.selected_org_id);
    if (!org) return clear();
    const plan = await organizationPlan(tx, org);
    const limit = plan.basis === "given" ? ORGANIZATION_PLANS[plan.plan].connectionMessagesPerMonth : null;
    if (!limit) return clear();
    const { from, until } = usageMonth(now);
    const { connectionMessages } = await organizationUsage(tx, org, from, until);
    if (connectionMessages < BigInt(limit)) return clear();
    await tx.query(`INSERT INTO remote_usage_screens(machine_id, org_id, until_at) VALUES ($1,$2,$3)
      ON CONFLICT (machine_id) DO UPDATE SET org_id=excluded.org_id, until_at=excluded.until_at`,
    [machine, org, new Date(now + 30_000)]);
    return (await tx.query<{ count: number; position: number }>(
      `SELECT count(*)::int AS count, (count(*) FILTER (WHERE machine_id < $3))::int AS position
        FROM remote_usage_screens WHERE org_id=$1 AND until_at > $2`, [org, new Date(now), machine])).rows[0]!;
  });
}
