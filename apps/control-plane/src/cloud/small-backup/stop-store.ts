import type pg from "pg";
import { withSystemTx, type Tx } from "../../db.js";
import { hashCloudV2Token } from "../tokens.js";
import { workspaceCheckouts } from "../workspace-repositories.js";
import { workspaceCheckoutPath, workspaceRootPath } from "../workspace-layout.js";
import type { Source } from "./format.js";
import { CLOUD_V2_LIVE_ACCESS } from "../workspace-access.js";
import { type Budget } from "./deadline.js";
import { check } from "./git.js";
import { objectFor, type Address } from "./object.js";
import { expiresAfterUse } from "./retention.js";
import { validate, type Pointer, type Snapshot } from "./storage.js";

type Stop = { id: string; boatSandboxId: string; stopGeneration: string };
export type Claim = { id: string; token: string };
export type Entry = { id: string; workspace_id: string; made_at: Date; state: "pending" | "latest" | "older";
  expires_at: Date; key_version: number; sealed_key: Buffer; nonce: Buffer; auth_tag: Buffer;
  ciphertext_bytes: number; ciphertext_sha256: Buffer; list_bytes: number };

// A save that still has to come back is the only copy of that work. No newer
// one replaces it before it's back or its fourteen days are over.
const waiting = `(w.small_restore_tries IS NOT NULL AND EXISTS (SELECT 1 FROM cloud_v2_small_backups s
  WHERE s.live_workspace_id=w.id AND s.state='latest' AND s.expires_at>clock_timestamp()))`;
const lastUseSql = "greatest(w.created_at,w.machine_person_activity_at)";
const eligible = `w.state='stopping' AND NOT w.restore_pending AND w.checkpoint_retry_fork IS NULL
  AND w.maintenance_attempt IS NULL AND w.recovery_attempt_id IS NULL AND w.execution_transition_id IS NULL
  AND NOT ${waiting}
  AND w.worker_token_hash IS NOT NULL AND w.worker_runtime_sha256 IS NOT NULL
  AND w.worker_boot_id=w.worker_small_backup_boot_id AND w.worker_runtime_boot_id=w.worker_boot_id
  AND w.restart_stop_generation IS DISTINCT FROM w.stop_generation
  AND ${lastUseSql} > clock_timestamp() - interval '14 days' AND ${CLOUD_V2_LIVE_ACCESS}
  AND NOT EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox p WHERE p.workspace_id=w.id AND p.wake_after_stop
    AND p.state IN ('queued','inboxed') AND p.access_epoch=w.access_epoch AND NOT p.cancel_requested)`;
const retire = `UPDATE cloud_v2_small_backups SET state='retired', retired_at=clock_timestamp(),
  boat_sandbox_id=NULL, stop_generation=NULL, access_epoch=NULL, attempt_id=NULL,
  made_at=NULL, confirmed_at=NULL, expires_at=NULL, key_version=NULL, sealed_key=NULL, nonce=NULL,
  auth_tag=NULL, ciphertext_sha256=NULL, ciphertext_bytes=NULL, list_bytes=NULL`;

// Permit a signed upload to land after a cancelled command, never to publish then.
// upload_until includes the lifetime of the last possible short-lived URL.
export const GRANT_SECONDS = 10;
const inTime = `upload_until > clock_timestamp() + interval '${GRANT_SECONDS} seconds'`;
function address(row: Entry): Address {
  return { workspace: row.workspace_id, object: objectFor(row.workspace_id, row.id), madeAt: row.made_at.getTime(), version: 2 };
}
export function pointer(row: Entry): Pointer {
  return { ...address(row), size: row.ciphertext_bytes, digest: row.ciphertext_sha256.toString("hex"), listBytes: row.list_bytes,
    envelope: { keyVersion: row.key_version, ciphertext: row.sealed_key, nonce: row.nonce, authTag: row.auth_tag } };
}

async function locked(tx: Tx, { id, token }: Claim) {
  await tx.query("SET LOCAL lock_timeout = '100ms'; SET LOCAL statement_timeout = '1s'");
  const current = (await tx.query<{ workspace: string; last_use: Date; remaining: number }>(`SELECT w.id AS workspace, ${lastUseSql} AS last_use,
      floor(extract(epoch FROM (b.upload_until-clock_timestamp()))*1000)::int - ${GRANT_SECONDS * 1000} AS remaining
    FROM cloud_v2_workspaces w JOIN cloud_v2_small_backups b ON b.live_workspace_id=w.id
    WHERE b.id=$1 AND b.state='pending' AND b.boat_sandbox_id=w.boat_sandbox_id AND b.stop_generation=w.stop_generation
      AND b.access_epoch=w.access_epoch AND b.attempt_id=w.worker_boot_id AND w.worker_token_hash=$2
      AND ${inTime} AND ${eligible} FOR NO KEY UPDATE OF w NOWAIT`, [id, hashCloudV2Token(token)])).rows[0];
  check(current);
  const lastUse = current.last_use.getTime();
  const { rows } = await tx.query<Entry>(`SELECT * FROM cloud_v2_small_backups WHERE live_workspace_id=$1
    AND (state<>'pending' OR (id=$2 AND ${inTime})) FOR UPDATE NOWAIT`, [current.workspace, id]);
  const pending = rows.find(row => row.state === "pending");
  check(pending && Date.now() < expiresAfterUse(lastUse));
  const slot = (state: string) => rows.find(row => row.state === state && row.expires_at.getTime() > lastUse);
  const latest = slot("latest"), older = latest && slot("older");
  const snapshot: Snapshot = { latest: latest && address(latest).object, older: older && address(older).object, lastUse };
  return { remainingMs: current.remaining, address: address(pending), snapshot, latest: latest && pointer(latest), older: older && pointer(older) };
}

// The same authorized layout as the checkpoint. The only bases a recovery may
// need from GitHub are those pinned at creation. A submodule has no branch.
export async function savedLayout(tx: Tx, id: string) {
  const layout = (await tx.query<{ repository: string; folder: string | null; checkout_path: string | null; branch: string;
    base_commit: string | null }>("SELECT repository,folder,checkout_path,branch,base_commit FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0]!;
  const first = { id, repository: layout.repository, ...(layout.folder && { folder: layout.folder }),
    ...(layout.checkout_path && { checkoutFolder: layout.checkout_path }) };
  const workspaceRoot = workspaceRootPath(first);
  const source = (id: string, root: string, base: string | null, branch: string): Source & { branch: string } =>
    ({ id, root, workspaceRoot, bases: base ? [base] : [], branch });
  const sources = [source("0", workspaceCheckoutPath(first), layout.base_commit, layout.branch)];
  const { repositories, submodules } = await workspaceCheckouts(tx, first);
  if (layout.folder) {
    const { rows } = await tx.query<{ position: number; folder: string; branch: string; base_commit: string | null }>(`SELECT position,folder,branch,base_commit
      FROM cloud_v2_workspace_repositories WHERE workspace_id=$1 AND position>0 ORDER BY position`, [id]);
    check(rows.length === repositories.length && rows.length > 0);
    rows.forEach((row, index) => {
      const root = "/home/user/" + repositories[index]!.checkoutFolder;
      check(root === workspaceRoot + "/" + row.folder);
      sources.push(source(String(row.position), root, row.base_commit, row.branch));
    });
  }
  for (const sub of submodules) sources.push(source(sub.position + "/" + sub.gitDir, "/home/user/" + sub.checkoutFolder, sub.baseCommit, ""));
  return { sources, projectRoot: layout.folder ? workspaceRoot : undefined };
}

export class SmallBackupStops {
  constructor(private readonly pool: pg.Pool) {}

  async reserve(stop: Stop, supports: (pin: string) => Promise<boolean>, budget: Budget) {
    const params = [stop.id, stop.boatSandboxId, stop.stopGeneration];
    const select = `SELECT w.worker_runtime_sha256 AS pin, w.worker_boot_id AS boot, w.access_epoch::text AS epoch,
        ${lastUseSql} AS last_use, statement_timestamp() AS observed FROM cloud_v2_workspaces w
      WHERE w.id=$1 AND w.boat_sandbox_id=$2 AND w.stop_generation=$3 AND ${eligible}`;
    type Candidate = { pin: string; boot: string; epoch: string; last_use: Date; observed: Date };
    const candidate = await withSystemTx(this.pool, async tx => (await tx.query<Candidate>(select, params)).rows[0]);
    budget.check();
    if (!candidate || !await supports(candidate.pin)) return null;
    budget.check();
    return withSystemTx(this.pool, async tx => {
      budget.check();
      await tx.query("SET LOCAL lock_timeout = '100ms'; SET LOCAL statement_timeout = '1s'");
      const live = (await tx.query<Candidate>(select + " FOR NO KEY UPDATE OF w NOWAIT", params)).rows[0];
      if (!live || candidate.boot !== live.boot || candidate.pin !== live.pin || candidate.epoch !== live.epoch) return null;
      // A later stop may displace an unfinished upload. Never retry this stop.
      await tx.query(`${retire} WHERE live_workspace_id=$1 AND state='pending' AND stop_generation<$2`, [stop.id, stop.stopGeneration]);
      // Carry the workspace's actual use forward even if this upload fails.
      // Never revive an expired slot or use the time of the stop as activity.
      const expiry = new Date(expiresAfterUse(live.last_use.getTime()));
      await tx.query(`UPDATE cloud_v2_small_backups SET expires_at=$3 WHERE live_workspace_id=$1
        AND state IN ('latest','older') AND expires_at>$2 AND expires_at<$3`, [stop.id, live.last_use, expiry]);
      budget.check();
      // Count from a database timestamp already observed, so a delayed
      // reservation cannot add a round trip to the publication deadline.
      const until = new Date(live.observed.getTime() + GRANT_SECONDS * 1000 + Math.floor(budget.end - performance.now()));
      const result = await tx.query<{ id: string }>(`INSERT INTO cloud_v2_small_backups
        (workspace_id, state, boat_sandbox_id, stop_generation, attempt_id, access_epoch, made_at, upload_until, expires_at)
        SELECT $1, 'pending', $2, $3, $4, $5, clock_timestamp(), $6, $7
        WHERE NOT EXISTS(SELECT 1 FROM cloud_v2_small_backups WHERE live_workspace_id=$1 AND stop_generation >= $3)
        ON CONFLICT DO NOTHING RETURNING id`,
        [...params, live.boot, live.epoch, until, expiry]);
      budget.check();
      return result.rows[0] ? { id: result.rows[0].id, pin: live.pin } : null;
    });
  }

  // Counts only. An expired save stays sealed until erasure is separately approved.
  // A retired object keeps no size, so only what's still readable has one.
  report() {
    return withSystemTx(this.pool, async tx => (await tx.query<{ live: number; megabytes: number; expired: number; pending: number; retired: number }>(`
      SELECT count(*) FILTER (WHERE state IN ('latest','older') AND expires_at>now())::int AS live,
        ceil(coalesce(sum(ciphertext_bytes),0)/1000000.0)::int AS megabytes,
        count(*) FILTER (WHERE state IN ('latest','older') AND expires_at<=now())::int AS expired,
        count(*) FILTER (WHERE state='pending' AND upload_until<=now())::int AS pending,
        count(*) FILTER (WHERE state='retired' AND upload_until<=now())::int AS retired
      FROM cloud_v2_small_backups`)).rows[0]!);
  }

  open(auth: Claim) {
    return withSystemTx(this.pool, async tx => {
      const ticket = await locked(tx, auth);
      const { sources, projectRoot } = await savedLayout(tx, ticket.address.workspace);
      return { ...ticket, plan: { sources: sources.map(({ branch: _branch, ...source }) => source), ...(projectRoot && { projectRoot }) } };
    });
  }

  ticket(auth: Claim) {
    return withSystemTx(this.pool, tx => locked(tx, auth));
  }

  finish(auth: Claim, snapshot: Snapshot, save?: Pointer, keep?: string) {
    return withSystemTx(this.pool, async tx => {
      const now = await locked(tx, auth);
      check(now.snapshot.lastUse === snapshot.lastUse && now.snapshot.latest === snapshot.latest && now.snapshot.older === snapshot.older);
      const workspace = now.address.workspace, expiry = new Date(expiresAfterUse(snapshot.lastUse));
      if (!save) {
        check(snapshot.latest && !keep);
        // The original date and envelope stay bound to the existing bytes.
        // Record which stop confirmed them so the same claim cannot repeat.
        check((await tx.query(`UPDATE cloud_v2_small_backups saved SET confirmed_at=clock_timestamp(),
            stop_generation=p.stop_generation, attempt_id=p.attempt_id, boat_sandbox_id=p.boat_sandbox_id, access_epoch=p.access_epoch
          FROM cloud_v2_small_backups p WHERE p.id=$1 AND p.state='pending' AND saved.state='latest'
            AND saved.live_workspace_id=p.live_workspace_id`, [auth.id])).rowCount);
        check((await tx.query(`${retire} WHERE id=$1 AND state='pending' AND ${inTime}`, [auth.id])).rowCount);
        return;
      }
      validate(save);
      check(save.object === now.address.object && save.madeAt === now.address.madeAt && save.workspace === workspace);
      check(!keep || keep === snapshot.latest || keep === snapshot.older);
      const kept = keep ? keep.split("/").at(-1)!.replace(/\.zsb$/, "") : null;
      await tx.query(`${retire} WHERE live_workspace_id=$1 AND state IN ('latest','older') AND id IS DISTINCT FROM $2`, [workspace, kept]);
      if (kept) await tx.query("UPDATE cloud_v2_small_backups SET state='older',expires_at=$2 WHERE id=$1", [kept, expiry]);
      const { keyVersion, ciphertext, nonce, authTag } = save.envelope;
      check((await tx.query(`UPDATE cloud_v2_small_backups SET state='latest', confirmed_at=clock_timestamp(),
          key_version=$2, sealed_key=$3, nonce=$4, auth_tag=$5, ciphertext_sha256=$6, ciphertext_bytes=$7, list_bytes=$8, expires_at=$9
        WHERE id=$1 AND state='pending' AND ${inTime}`,
        [auth.id, keyVersion, ciphertext, nonce, authTag, Buffer.from(save.digest, "hex"), save.size, save.listBytes, expiry])).rowCount);
    });
  }
}
