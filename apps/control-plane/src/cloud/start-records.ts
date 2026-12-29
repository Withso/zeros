import type pg from "pg";
import { z } from "zod";
import { withSystemTx } from "../db.js";
import { CLOUD_V2_CHECKPOINT_ERRORS } from "./checkpoint.js";
import { CLOUD_V2_RECOVERABLE_FAILURES } from "./failure-retry.js";
import { CLOUD_V2_WAKE_ON_USE_MS, type CloudV2LifecycleWorkspace } from "./store.js";
import { commandPressure, type WorkerLoaded } from "./command-time.js";
import { workerRefusalCodes } from "./worker-refusal.js";

export const START_CHANNEL = "zeros_cloud_v2_start";
export const startSteps = ["source_resolve", "source_authorize", "boat_create", "boat_resume", "runtime_install", "protected_route",
  "image_prepare", "repository_prepare", "checkpoint_restore", "token_delivery", "worker_hello", "relay_ready"] as const;
type Step = typeof startSteps[number];
const reasons = new Set([...CLOUD_V2_RECOVERABLE_FAILURES, ...CLOUD_V2_CHECKPOINT_ERRORS, ...workerRefusalCodes,
  "cloud_computer_build_required", "cloud_computer_preparation_failed", "cloud_create_archived", "cloud_create_refused",
  "cloud_creator_access_lost", "cloud_source_checkout_failed", "cloud_source_pending_unsupported", "cloud_source_prune_failed",
  "github_access_required", "provider_budget_exhausted", "provider_credential_rejected", "provider_not_found",
  "provider_response_too_large", "provider_stop_incomplete", "sandbox_missing", "sandbox_starting", "worker_token_delivery_failed",
  "bot_binding_changed", "activation_boot_failed", "cloud_create_stopped", "maintenance_failed", "relay_unavailable"]);
const safe = (code: string) => reasons.has(code) ? code : "start_failed";
const Room = z.object({ id: z.string().uuid(), opened: z.number().int(), at: z.number().int(), attempts: z.number().int().nonnegative(),
  outcome: z.enum(["waiting", "ready", "failed", "left"]) });
const Notice = z.object({ id: z.string().uuid(), asked: z.number().int().nullable(), at: z.number().int(), stopped: z.number().int().nullable(),
  refusal: z.string().nullish(), event: z.enum(["new", "wake", "restart", "ready", "failed", "given_up", "deleted", "refusal"]) });
type Kind = "new" | "ready_copy" | "wake" | "warm_wake" | "restore" | "maintenance" | "restart";
type Result = "ready" | "failed" | "given_up" | "replaced";
export type WorkerRestart = { restartAttempts?: number; restartFirstExit?: number; restart?: "worked" | "failed" | "unknown"; restartFailure?: `systemctl_exit_${number}` };
export type WakeFallback = "install" | "late" | "restart_failed" | "exit" | "timeout" | "unknown";
type WakeCommand = Pick<WorkerRestart, "restartFailure" | "restartAttempts" | "restartFirstExit"> & { reason: WakeFallback; firstWaited: number | null; secondWaited?: number | null };
type Details = { runtimeChanged?: boolean; runtimeKept?: boolean };
type Steps = Partial<Record<Step, WorkerRestart & { attempts: number; ms: number; waited?: number; failure?: string }>>;
type Start = Details & { id: string; asked: number; kind: Kind; steps: Steps; unknown: boolean; runtime?: string;
  pressure?: ReturnType<typeof commandPressure>;
  failed?: Step; tokenAt?: number; delivering?: boolean; deferred?: { result: Result; at: number }; current?: Step; maintenance?: string;
  wakeCommand?: WakeCommand };
type Workspace = Pick<CloudV2LifecycleWorkspace, "id" | "state" | "startRequestedAt" | "priorStopAt">;
const key = (id: string, at: number, maintenance?: string) => `${id}/${at}/${maintenance ?? ""}`;
const wake = (asked: number, stop: number | null): Kind =>
  stop !== null && asked >= stop && asked - stop < CLOUD_V2_WAKE_ON_USE_MS ? "warm_wake" : "wake";

/** `waited` is the part of `ms` a first command spent waiting for the machine. The step that prepares the runtime is one on
 * every try, so its waiting counts only when every try told it; the sign-in is one on a start's first try at most. */
function add(start: Start, step: Step, ms: number, failure?: string, waited?: number) {
  const value = start.steps[step] ??= { attempts: 0, ms: 0 };
  if (step === "runtime_install" && (waited === undefined || value.attempts > 0 && value.waited === undefined)) delete value.waited;
  else if (waited !== undefined) value.waited = (value.waited ?? 0) + Math.max(0, Math.round(waited));
  value.attempts++;
  value.ms += Math.max(0, Math.round(ms));
  if (failure) { value.failure = safe(failure); start.failed = step; }
  else if (start.failed === step) delete start.failed;
}

/** One buffer per start, never a workspace document. Database work runs outside the caller's
 * transaction and only drains of the same request serialize with each other. */
export class CloudStartRecords {
  private readonly starts = new Map<string, Start>();
  private readonly writes = new Map<string, Promise<void>>();
  constructor(private readonly pool: pg.Pool, private readonly warn: (message: string) => void = console.warn) {}

  private queue(id: string, run: () => Promise<unknown>) {
    const task: Promise<void> = (this.writes.get(id) ?? Promise.resolve()).then(run).then(() => {}, () => {
      this.warn("[cloud-v2] could not write start record");
    }).finally(() => { if (this.writes.get(id) === task) this.writes.delete(id); });
    this.writes.set(id, task);
  }
  async drain() { await Promise.all(this.writes.values()); }

  private get(id: string, asked: number, kind: Kind, unknown: boolean, maintenance?: string) {
    const k = key(id, asked, maintenance);
    let start = this.starts.get(k);
    if (!start) {
      start = { id, asked, kind, steps: {}, unknown, ...(maintenance && { maintenance }) };
      if (this.starts.size >= 2048) this.starts.delete(this.starts.keys().next().value!);
      this.starts.set(k, start);
    }
    return start;
  }
  private find(w: Workspace) {
    return w.startRequestedAt ? this.starts.get(key(w.id, w.startRequestedAt)) : undefined;
  }
  begin(w: Workspace) {
    if (!w.startRequestedAt || this.find(w)) return;
    const s = this.get(w.id, w.startRequestedAt, w.state === "creating" ? "new" : wake(w.startRequestedAt, w.priorStopAt ?? null), true);
    this.save(s);
  }
  kind(w: Workspace, kind: "ready_copy" | "restore") {
    const s = this.find(w);
    if (s) s.kind = kind;
  }
  commandPressure(w: Workspace, stdout: string) {
    const s = this.find(w);
    if (s?.delivering) s.pressure = commandPressure(stdout);
  }
  /** The boot can report before the command returns, or after a different server closed the record. */
  workerLoaded(id: string, boot: string, sample: z.infer<typeof WorkerLoaded>, at = Date.now()) {
    this.queue(id, () => withSystemTx(this.pool, tx => tx.query(
      `UPDATE cloud_v2_start_records r SET steps=jsonb_set(r.steps,'{worker_hello}',
         coalesce(r.steps->'worker_hello','{}') || jsonb_build_object('loaded',$3::jsonb))
       FROM cloud_v2_workspaces w WHERE w.id=$1 AND w.worker_boot_id=$2 AND w.state='running'
         AND w.id=r.workspace_id AND w.start_requested_at=r.asked_at AND r.kind IN ('wake','warm_wake')
         AND $4::timestamptz BETWEEN r.asked_at AND r.asked_at + interval '5 minutes'
         AND r.maintenance_attempt IS NULL AND r.steps#>'{worker_hello,loaded}' IS NULL`,
      [id, boot, JSON.stringify(sample), new Date(at)])));
  }
  runtime(w: Workspace, sha: string | undefined) {
    const s = this.find(w);
    if (s && sha && /^[0-9a-f]{64}$/.test(sha)) s.runtime = sha;
  }
  phase(w: Workspace, phase: string) {
    const s = this.find(w);
    if (!s || !startSteps.includes(phase as Step)) return;
    s.current = phase as Step;
    if (phase === "token_delivery") {
      s.delivering = true;
      s.tokenAt = Date.now();
    }
  }
  step(w: Workspace, phase: string, ms: number, failure?: string, detail?: Details & WorkerRestart & { wakeFallback?: WakeFallback }, waited?: number) {
    const s = this.find(w);
    if (!s || !startSteps.includes(phase as Step)) return;
    add(s, phase as Step, ms, failure, waited);
    // Both calls can count toward runtime_install. Keep their split across a failed restart's early save.
    if (detail?.wakeFallback) {
      s.wakeCommand = { reason: detail.wakeFallback, firstWaited: waited ?? null };
      if (detail.wakeFallback === "restart_failed") {
        if (detail.restartFailure) s.wakeCommand.restartFailure = detail.restartFailure;
        if (detail.restartAttempts) s.wakeCommand.restartAttempts = detail.restartAttempts;
        if (detail.restartFirstExit) s.wakeCommand.restartFirstExit = detail.restartFirstExit;
      }
    } else if (phase === "runtime_install" && s.wakeCommand && s.wakeCommand.secondWaited === undefined) {
      s.wakeCommand.secondWaited = waited ?? null;
    }
    // A wake's one command that did not start the worker began as a sign-in and was only a look for the runtime.
    const looked = phase === "runtime_install" && s.delivering === true;
    if (s.pressure && (looked || phase === "token_delivery")) {
      Object.assign(s.steps[phase as Step]!, s.pressure);
      delete s.pressure;
    }
    if (looked) { s.current = "runtime_install"; delete s.tokenAt; }
    if (detail?.restart) {
      const step = s.steps[phase as Step]!;
      step.restart = detail.restart;
      if (detail.restartAttempts) step.restartAttempts = (step.restartAttempts ?? 0) + detail.restartAttempts;
      if (detail.restartFirstExit) step.restartFirstExit ??= detail.restartFirstExit;
      // Keep evidence of an earlier failure even if the next delivery worked.
      if (detail.restartFailure) step.restartFailure = detail.restartFailure;
    }
    if (detail && (phase === "runtime_install" || phase === "token_delivery" && detail.runtimeKept !== undefined)) {
      s.runtimeChanged = !!detail.runtimeChanged;
      s.runtimeKept = !!detail.runtimeKept;
    }
    if (phase === "token_delivery" || looked) {
      s.delivering = false;
      if (!looked && !failure) { s.tokenAt = Date.now(); s.current = "worker_hello"; }
      if (s.deferred) return this.save(s, s.deferred.result, s.deferred.at);
    }
    if (failure || detail?.restart === "failed") this.save(s);
  }
  maintenance(id: string, asked: number, attempt: string, outcome?: "stopped" | "adopted" | "gone" | "failed", ms = 0, elapsed = ms) {
    const s = this.get(id, asked, "maintenance", false, attempt);
    if (!outcome) return this.save(s);
    const result = outcome === "adopted" ? "replaced" : outcome === "stopped" ? "ready" : "failed";
    add(s, "boat_resume", ms, result === "failed" ? (outcome === "gone" ? "provider_not_found" : "maintenance_failed") : undefined);
    this.save(s, result, asked + (result === "ready" ? ms : elapsed));
  }
  firstFile(id: string, boot: string, at: number) {
    this.observed(id, boot, at, "first_file", null);
  }
  firstWords(id: string, boot: string, delivery: string, at: number) {
    this.observed(id, boot, at, "first_words", delivery);
  }

  // The relay and worker API may be on different replicas. Compare arrival times,
  // never transaction order. A finished start can gain a time but cannot change outcome.
  private observed(id: string, boot: string, at: number, step: "first_file" | "first_words", delivery: string | null) {
    this.queue(id, () => withSystemTx(this.pool, tx => tx.query(`
      UPDATE cloud_v2_start_records r SET steps=r.steps || jsonb_build_object($4::text,
        jsonb_build_object('ms',$3::bigint-(extract(epoch FROM r.asked_at)*1000)::bigint))
      FROM cloud_v2_workspaces w WHERE w.id=$1 AND w.worker_boot_id=$2 AND w.state='running' AND w.archived_at IS NULL
        AND r.workspace_id=w.id AND r.asked_at=w.start_requested_at AND r.maintenance_attempt IS NULL
        AND $3::bigint >= extract(epoch FROM r.asked_at)*1000
        AND ($4 <> 'first_file' OR $3::bigint <= extract(epoch FROM r.asked_at + interval '5 minutes')*1000)
        AND (NOT r.steps ? $4 OR (r.steps->$4->>'ms')::bigint > $3::bigint-(extract(epoch FROM r.asked_at)*1000)::bigint)
        AND ($5::uuid IS NULL OR EXISTS (
          SELECT 1 FROM cloud_v2_prompt_outbox p WHERE p.workspace_id=w.id AND p.worker_boot_id=w.worker_boot_id
            AND p.delivery_id=$5 AND p.dispatch_id IS NOT NULL AND p.access_epoch=w.access_epoch
            AND p.created_at <= r.asked_at + interval '1 minute'))`, [id, boot, at, step, delivery])));
  }

  /** The relay can be on another replica. Only an open already waiting for this start
   * can move its ready time. The ordinary worker acknowledgement is the fallback. */
  waiting(id: string, opened: number) {
    const publish = (outcome: "waiting" | "ready" | "left" | "failed", at: number, attempts: number) => {
      const payload = JSON.stringify({ id, opened, outcome, at, attempts });
      this.queue(id, () => withSystemTx(this.pool, tx => tx.query("SELECT pg_notify($1,$2)", [START_CHANNEL, payload])));
    };
    publish("waiting", opened, 0);
    return (outcome: "ready" | "left" | "failed", at: number, attempts: number) => publish(outcome, at, attempts);
  }

  private readonly rooms = new Map<string, { opened: number; timer: NodeJS.Timeout; accepted?: { start: Start; at: number } }>();
  private room({ id, opened, outcome, at, attempts }: z.infer<typeof Room>) {
    const current = this.rooms.get(id);
    if (outcome === "waiting") {
      if (current || this.rooms.size >= 2048) return;
      const timer = setTimeout(() => this.room({ id, opened, outcome: "left", at: Date.now(), attempts: 0 }), 120_000);
      timer.unref();
      this.rooms.set(id, { opened, timer });
      return;
    }
    if (!current || current.opened !== opened) return;
    clearTimeout(current.timer);
    this.rooms.delete(id);
    if (!current.accepted) return;
    const { start, at: accepted } = current.accepted;
    if (outcome === "left") return this.save(start, "ready", accepted);
    add(start, "relay_ready", at - opened, outcome === "failed" ? "relay_unavailable" : undefined);
    start.steps.relay_ready!.attempts = Math.max(1, attempts);
    this.save(start, outcome, Math.max(accepted, at));
  }

  /** Replay only unfinished records on listener reconnect. Never guess which steps ran in
   * a former process or let a later start's final state complete an earlier attempt. */
  async reconnect() {
    try {
      const rows = await withSystemTx(this.pool, async tx => {
        // A deletion notice can be lost even after a start finished.
        await tx.query(`DELETE FROM cloud_v2_start_records r USING cloud_v2_workspaces w
          WHERE r.workspace_id=w.id AND w.state='deleted'`);
        return (await tx.query<{
        id: string; asked_at: Date; kind: Kind; state: string; start_requested_at: Date | null; ended: Date;
        maintenance_attempt: string | null; active: boolean; outcome: string | null;
      }>(`SELECT r.workspace_id AS id,r.asked_at,r.kind,w.state,w.start_requested_at,r.maintenance_attempt,
            w.maintenance_attempt=r.maintenance_attempt AS active,m.outcome,
            coalesce(m.finished_at,CASE WHEN w.state='running' THEN w.running_at END,w.updated_at) AS ended
          FROM cloud_v2_start_records r JOIN cloud_v2_workspaces w ON w.id=r.workspace_id
          LEFT JOIN cloud_v2_maintenance_wakes m ON m.attempt=r.maintenance_attempt
          WHERE r.result IS NULL`)).rows;
      });
      for (const row of rows) {
        const asked = row.asked_at.getTime();
        if (this.rooms.get(row.id)?.accepted?.start.asked === asked) continue;
        if (row.maintenance_attempt) {
          if (!row.active) {
            const s = this.get(row.id, asked, row.kind, true, row.maintenance_attempt);
            const result = row.outcome === "stopped" ? "ready" : !row.outcome || row.outcome === "adopted" ? "replaced" : "failed";
            this.save(s, result, Math.max(asked, row.ended.getTime()));
          }
          continue;
        }
        const s = this.get(row.id, asked, row.kind, true);
        if (row.start_requested_at?.getTime() !== asked) this.save(s, "replaced", row.ended.getTime());
        else if (row.state === "running") this.save(s, "ready", row.ended.getTime());
        else if (row.state === "failed") this.save(s, "failed", row.ended.getTime());
        else if (row.state !== "starting" && row.state !== "creating") this.save(s, "given_up", row.ended.getTime());
      }
    } catch { this.warn("[cloud-v2] could not resume start records"); }
  }

  notice(payload?: string) {
    if (!payload) return;
    let input: unknown;
    try { input = JSON.parse(payload); } catch { return; }
    const parsed = Notice.safeParse(input);
    if (!parsed.success) {
      const room = Room.safeParse(input);
      if (room.success) this.room(room.data);
      return;
    }
    const { id, asked, at, stopped, event } = parsed.data;
    if (event === "deleted") {
      this.queue(id, () => withSystemTx(this.pool, tx => tx.query(`DELETE FROM cloud_v2_start_records r USING cloud_v2_workspaces w
        WHERE r.workspace_id=$1 AND r.workspace_id=w.id AND w.state='deleted'`, [id])));
      return;
    }
    if (!asked) return;
    if (event === "new" || event === "wake" || event === "restart") {
      const existing = this.starts.get(key(id, asked));
      const s = existing ?? this.get(id, asked, event === "wake" ? wake(asked, stopped) : event, false);
      s.unknown = false;
      if (event === "restart") { s.kind = "restart"; s.tokenAt = asked; }
      if (existing) return;
      return this.save(s);
    }
    const s = this.get(id, asked, wake(asked, stopped), true);
    // Only the replica that delivered the worker token flushes retry deltas. Observers
    // that saw the same notice may finish a missing record, but never count that reply again.
    if (parsed.data.refusal && s.tokenAt !== undefined) {
      add(s, "worker_hello", at - s.tokenAt, parsed.data.refusal);
      s.tokenAt = at;
      if (event === "refusal") this.save(s);
    }
    if (event === "refusal") return;
    if (event === "ready") {
      if (s.tokenAt !== undefined) add(s, "worker_hello", at - s.tokenAt);
      const room = this.rooms.get(id);
      if (room && room.opened <= at) { room.accepted = { start: s, at }; return; }
    }
    this.save(s, event, at);
  }

  private save(s: Start, result?: Result, at?: number) {
    // The worker can acknowledge before Boat returns the token delivery command.
    // Keep the original ready time, then include the command timing when it arrives.
    if (result && s.delivering && at !== undefined) { s.deferred = { result, at }; return; }
    const { id, asked, kind, failed, current, runtime, runtimeChanged, runtimeKept, steps } = s;
    const step = failed ?? current ?? null;
    const unknown = s.unknown || (!!result && !s.tokenAt && !s.current && !s.failed && kind !== "maintenance");
    const failure = failed && steps[failed]?.failure;
    const delta = JSON.stringify({ ...steps, wake_command: s.wakeCommand });
    s.steps = {};
    if (result) this.starts.delete(key(id, asked, s.maintenance));
    this.queue(id, () => withSystemTx(this.pool, async tx => {
      await tx.query(`INSERT INTO cloud_v2_start_records AS r
        (workspace_id,org_id,asked_at,kind,result,ready_at,ended_at,stuck_in,reason,steps,unknown_steps,runtime_sha256,runtime_changed,runtime_kept,maintenance_attempt)
        SELECT w.id,w.org_id,$2,$3,$4,CASE WHEN $4='ready' THEN $5::timestamptz END,$5,
          CASE WHEN $4 IN ('failed','given_up','replaced') OR $4 IS NULL AND $7::text IS NOT NULL THEN $6::text END,
          CASE WHEN $4='failed' THEN CASE WHEN w.start_requested_at=$2 AND w.error_code=ANY($8::text[]) THEN w.error_code
            ELSE coalesce($7,'start_failed') END WHEN $4 IS NULL THEN $7 END,$9,$10,$11,$12,$13,$14
        FROM cloud_v2_workspaces w WHERE w.id=$1 AND w.state<>'deleted'
        ON CONFLICT (workspace_id,asked_at,maintenance_attempt) DO UPDATE SET
          kind=CASE WHEN r.kind IN ('restore','ready_copy','restart') THEN r.kind ELSE excluded.kind END,
          result=excluded.result, ready_at=excluded.ready_at, ended_at=excluded.ended_at,
          stuck_in=excluded.stuck_in, reason=excluded.reason, unknown_steps=excluded.unknown_steps,
          runtime_sha256=coalesce(excluded.runtime_sha256,r.runtime_sha256),
          runtime_changed=coalesce(excluded.runtime_changed,r.runtime_changed), runtime_kept=coalesce(excluded.runtime_kept,r.runtime_kept),
          steps=CASE WHEN r.result IS NOT NULL AND excluded.steps ? 'worker_hello' AND r.steps#>'{worker_hello,loaded}' IS NOT NULL
            THEN jsonb_set(r.steps || excluded.steps,'{worker_hello,loaded}',r.steps#>'{worker_hello,loaded}')
            WHEN r.result IS NOT NULL THEN r.steps || excluded.steps ELSE r.steps || coalesce((SELECT jsonb_object_agg(k,
            CASE WHEN k='wake_command' THEN v ELSE
            (coalesce(r.steps->k,'{}'::jsonb) || v || jsonb_build_object(
              'attempts',coalesce((r.steps->k->>'attempts')::int,0)+(v->>'attempts')::int,
              'ms',coalesce((r.steps->k->>'ms')::bigint,0)+(v->>'ms')::bigint)) - 'waited' ||
            CASE WHEN v ? 'restartAttempts' THEN jsonb_build_object('restartAttempts',
              coalesce((r.steps->k->>'restartAttempts')::int,0)+(v->>'restartAttempts')::int) ELSE '{}' END ||
            CASE WHEN r.steps->k ? 'restartFirstExit' THEN jsonb_build_object('restartFirstExit',r.steps->k->'restartFirstExit') ELSE '{}' END ||
            CASE WHEN k='runtime_install' AND NOT (v ? 'waited' AND (r.steps->k IS NULL OR r.steps->k ? 'waited')) THEN '{}'
              WHEN v ? 'waited' OR r.steps->k ? 'waited' THEN jsonb_build_object('waited',
                coalesce((r.steps->k->>'waited')::bigint,0)+coalesce((v->>'waited')::bigint,0)) ELSE '{}' END END)
            FROM jsonb_each(excluded.steps) AS d(k,v)), '{}'::jsonb) END
        WHERE r.result IS NULL AND (excluded.result IS NOT NULL OR excluded.steps<>'{}')
          OR r.unknown_steps AND r.result=excluded.result AND
            (NOT excluded.unknown_steps OR excluded.steps - ARRAY(SELECT jsonb_object_keys(r.steps)) <> '{}')`,
      [id, new Date(asked), kind, result ?? null, at == null ? null : new Date(at), step, failure ?? null, [...reasons],
        delta, unknown, runtime ?? null, runtimeChanged ?? null, runtimeKept ?? null, s.maintenance ?? null]);
    }));
  }
}
