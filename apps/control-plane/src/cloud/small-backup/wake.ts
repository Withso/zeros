import type pg from "pg";
import { withSystemTx } from "../../db.js";
import type { CloudAgentCredentialKeys } from "../../agent-credentials/agent-credential-envelope.js";
import type { CloudV2Compute } from "../boat.js";
import { SMALL_RESTORE_TRIES } from "../store.js";
import { CLOUD_V2_LIVE_ACCESS } from "../workspace-access.js";
import { check } from "./git.js";
import type { RestoreInput } from "./machine.js";
import { wholeGrant, type signedObjects } from "./requests.js";
import { helperCommand } from "./stop.js";
import { pointer, savedLayout, type Entry } from "./stop-store.js";
import type { Pointer } from "./storage.js";

type Wake = { id: string; stopGeneration: string };
type Claim = { latest: Pointer; older: Pointer | undefined; savedAt: Date; plan: RestoreInput["plan"] };
const LIMIT_MS = 90_000;

export class SmallBackupWakes {
  constructor(private readonly pool: pg.Pool) {}

  /** small_restore_tries is set together with a new machine (store.ts). It is
   * null when nothing has to come back, so an ordinary wake never asks. */
  claim({ id, stopGeneration }: Wake, sandboxId: string): Promise<Claim | null> {
    return withSystemTx(this.pool, async tx => {
      await tx.query("SET LOCAL lock_timeout = '2s'");
      const due = (await tx.query(`SELECT 1 FROM cloud_v2_workspaces w WHERE w.id=$1 AND w.boat_sandbox_id=$2 AND w.stop_generation=$3
        AND w.state='starting' AND NOT w.restore_pending AND w.small_restore_tries<$4 AND ${CLOUD_V2_LIVE_ACCESS} FOR NO KEY UPDATE OF w`,
        [id, sandboxId, stopGeneration, SMALL_RESTORE_TRIES])).rowCount;
      if (!due) return null;
      const { rows } = await tx.query<Entry & { stop_generation: string; confirmed_at: Date }>(`SELECT * FROM cloud_v2_small_backups
        WHERE live_workspace_id=$1 AND state IN ('latest','older') AND expires_at>clock_timestamp()`, [id]);
      const latest = rows.find(row => row.state === "latest"), older = rows.find(row => row.state === "older");
      await tx.query("UPDATE cloud_v2_workspaces SET small_restore_tries=CASE WHEN $2 THEN small_restore_tries+1 END WHERE id=$1", [id, !!latest]);
      if (!latest) return null;
      const { sources, projectRoot } = await savedLayout(tx, id);
      return { latest: pointer(latest), older: older && pointer(older), savedAt: latest.confirmed_at, plan: {
        sources: sources.map(({ id, root, branch }) => ({ id, root, branch })), ...(projectRoot && { projectRoot }),
        // The machine ran again after an older save. What it holds may have been undone since.
        inPlace: latest.stop_generation === stopGeneration,
      } };
    });
  }

  /** The person is told with the text of an earlier backup, dated by this save. A part that failed is tried again at the next wake. */
  finish({ id, stopGeneration }: Wake, sandboxId: string, savedAt: Date, { found, failed }: { found: boolean; failed: boolean }): Promise<void> {
    return withSystemTx(this.pool, async tx => {
      await tx.query(`UPDATE cloud_v2_workspaces SET small_restore_tries=CASE WHEN $4 THEN small_restore_tries END,
          lost_work_restored=CASE WHEN $5 THEN 'earlier' ELSE lost_work_restored END,
          lost_work_since=CASE WHEN $5 THEN $6 ELSE lost_work_since END
        WHERE id=$1 AND boat_sandbox_id=$2 AND stop_generation=$3 AND state='starting' AND small_restore_tries IS NOT NULL`,
        [id, sandboxId, stopGeneration, failed, found, savedAt]);
    });
  }
}

/** Runs after the old recovery and before the worker has a sign-in. It is an
 * extra: whatever happens here, the wake goes on with what that one brought. */
export class WakeRestores {
  constructor(private readonly store: Pick<SmallBackupWakes, "claim" | "finish">, private readonly objects: Pick<ReturnType<typeof signedObjects>, "whole">,
    private readonly keys: CloudAgentCredentialKeys, private readonly exec: CloudV2Compute["execLong"],
    private readonly supports: (pin: string) => Promise<boolean>, private readonly log: (line: string) => void) {}

  async run(workspace: Wake, sandboxId: string, pin: string): Promise<void> {
    const started = performance.now();
    let result = "failed", parts = "";
    try {
      if (!await this.supports(pin)) return void (result = "unsupported");
      const claim = await this.store.claim(workspace, sandboxId);
      if (!claim) return void (result = "");
      const grant = (saved: Pointer) => wholeGrant(saved, this.objects, this.keys);
      const latest = await grant(claim.latest);
      // An older save that can't be opened never costs the newest one. It counts as a part that failed.
      const older = claim.older && await grant(claim.older).catch(() => undefined);
      const input: RestoreInput = { latest, ...(older && { older }), plan: claim.plan };
      // Addresses and keys go through a private file on the machine, never through the command.
      const output = await this.exec(sandboxId, helperCommand(pin, LIMIT_MS, `restore ${LIMIT_MS}`, "[a-z-]+"), LIMIT_MS / 1000 + 5, JSON.stringify(input));
      const match = /^small-backup restored (\d{1,6}) (\d{1,6}) (\d{1,6})\n?$/.exec(output.stdout);
      check(output.exitCode === 0 && !output.timedOut && match);
      const [placed, beside, lost] = match.slice(1).map(Number) as [number, number, number];
      const failed = lost + (claim.older && !older ? 1 : 0);
      await this.store.finish(workspace, sandboxId, claim.savedAt, { found: placed + beside > 0, failed: failed > 0 });
      parts = ` inPlace=${claim.plan.inPlace} placed=${placed} beside=${beside} failed=${failed}`;
      result = failed ? "partial" : "restored";
    } catch { /* Counted as a try. The save stays and the next wake asks again. */
    } finally {
      if (result) this.log(`[cloud-v2] small restore workspace=${workspace.id.slice(0, 8)} result=${result}${parts} ms=${Math.round(performance.now() - started)}`);
    }
  }
}
