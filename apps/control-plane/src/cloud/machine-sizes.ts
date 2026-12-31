import type pg from "pg";
import { withSystemTx } from "../db.js";
import type { PlanId } from "../plan-ids.js";
import type { CloudV2Compute } from "./boat.js";

// Until people can choose a size, use the same default for new machines and wakes.
const largeMachinePlans = new Set<PlanId>(["max", "ultra", "internal"]);
const requestsLargeMachine = (plan: PlanId | null | undefined) => !!plan && largeMachinePlans.has(plan);

// Only a confirmed size on this disk can require a downgrade. An intervening
// period without evidence (e.g. a quick restart) doesn't supersede it.
const previouslyLarge = `(SELECT cpus FROM cloud_awake_periods previous
  WHERE previous.workspace_id=w.id AND previous.sandbox_id=w.boat_sandbox_id
    AND previous.ended_at IS NOT NULL AND previous.cpus_confirmed
  ORDER BY previous.ended_at DESC LIMIT 1) = 8`;

/** Decide inside a fresh system transaction for each allocation or wake.
 * No entitlement is cached and no transaction spans a call to Boat. */
export function machineSizeByPlan(pool: pg.Pool, warn: (message: string) => void = console.warn) {
  return {
    async has(organizationId: string): Promise<boolean> {
      try {
        return await withSystemTx(pool, async tx => {
          const { rows } = await tx.query<{ plan: PlanId | null }>(
            "SELECT organization_plan_at($1, now()) AS plan", [organizationId]);
          return requestsLargeMachine(rows[0]?.plan);
        });
      } catch {
        warn("[cloud-v2] plan unavailable, using the standard machine size");
        return false;
      }
    },
  };
}

export class CloudMachineSizes {
  constructor(private readonly pool: pg.Pool, private readonly compute: Pick<CloudV2Compute, "inspect">,
    private readonly organizations: "plan" | ReadonlySet<string>, private readonly warn: (message: string) => void = console.warn) {}

  async resumeType(id: string, organizationId: string, machine: string): Promise<"large" | "default" | undefined> {
    const byPlan = this.organizations === "plan";
    if (!byPlan && this.organizations.has(organizationId.toLowerCase())) return "large";
    try {
      const result = await withSystemTx(this.pool, tx => tx.query<{ plan: PlanId | null; shrink: boolean }>(
        `SELECT ${byPlan ? "organization_plan_at(w.org_id, now())" : "NULL"} AS plan,
            ${previouslyLarge} AS shrink
          FROM cloud_v2_workspaces w WHERE w.id=$1 AND w.boat_sandbox_id=$2 AND w.org_id=$3`, [id, machine, organizationId]));
      if (requestsLargeMachine(result.rows[0]?.plan)) return "large";
      if (result.rows[0]?.shrink) return "default";
    } catch { this.warn("[cloud-v2] could not decide the machine size, keeping the disk unchanged"); }
    return undefined;
  }

  // The ready notice follows commit. The minute scan also covers missed notices,
  // a change of creator or boot without a new hello, and transient read errors.
  async confirm(workspaceId?: string): Promise<void> {
    try {
      // The plan may already have changed again. Confirm the actual size of
      // every new period, including a disk that Boat could not shrink.
      const { rows } = await withSystemTx(this.pool, tx => tx.query<{ id: string; sandbox_id: string }>(
        `SELECT p.id,p.sandbox_id FROM cloud_awake_periods p JOIN cloud_v2_workspaces w
           ON w.id=p.workspace_id AND w.boat_sandbox_id=p.sandbox_id AND w.worker_boot_id=p.worker_boot_id
         WHERE p.ended_at IS NULL AND NOT p.cpus_confirmed AND w.state='running' AND w.archived_at IS NULL
           AND ($1::uuid IS NULL OR w.id=$1) AND ($2::uuid[] IS NULL OR w.org_id=ANY($2::uuid[]) OR ${previouslyLarge})
         ORDER BY random() LIMIT 20`, [workspaceId ?? null, this.organizations === "plan" ? null : [...this.organizations]]));
      // No transaction spans a provider read. The function rechecks the period
      // after the read so a slow answer cannot price a subsequent wake.
      for (const row of rows) {
        try {
          const { state, cpus } = await this.compute.inspect(row.sandbox_id);
          if ((state !== "running" && state !== "idle") || cpus === undefined) continue;
          const confirmed = await withSystemTx(this.pool, tx => tx.query("SELECT cloud_awake_cpus($1,$2,$3) AS ok", [row.id, row.sandbox_id, cpus]));
          if (confirmed.rows[0]?.ok) {
            // A timing failure must never roll back the accounting observation.
            await withSystemTx(this.pool, tx => tx.query(`UPDATE cloud_v2_start_records r SET machine_size=p.cpus::text
              FROM cloud_awake_periods p JOIN cloud_v2_workspaces w ON w.id=p.workspace_id
                AND w.boat_sandbox_id=p.sandbox_id AND w.worker_boot_id=p.worker_boot_id
              WHERE p.id=$1 AND p.cpus_confirmed AND p.ended_at IS NULL AND w.state='running'
                AND r.workspace_id=w.id AND r.asked_at=w.start_requested_at AND r.maintenance_attempt IS NULL`, [row.id]))
              .catch(() => this.warn("[cloud-v2] could not write confirmed start size"));
          }
        } catch { this.warn("[cloud-v2] could not confirm the running machine size"); }
      }
    } catch { this.warn("[cloud-v2] could not read open periods for machine sizes"); }
  }
}
