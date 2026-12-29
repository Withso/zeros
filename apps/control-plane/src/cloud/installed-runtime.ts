import type pg from "pg";
import { withSystemStatement } from "../db.js";
import { sql, SqlFragment } from "../sql-fragment.js";
import { ACTING_USER_FEATURE, MESSAGE_AUTHORITY_FEATURE, WORKSPACE_REPOSITORIES_FEATURE } from "./contract.js";
import { CLOUD_PROMPT_SPEED_FEATURE } from "./prompt-contract.js";
import { SYNC_CONTEXT_FEATURE } from "./workspace-sync/contract.js";

// Include conditional configuration requirements before we ask the machine to start.
// Prompt speed and Bot model admission also rely on the versions that a wake can use.
const common = ["runtime-update-v1", "prompt-outbox-v1", "workspace-environment-v1", "repository-setup-v1",
  WORKSPACE_REPOSITORIES_FEATURE, ACTING_USER_FEATURE, SYNC_CONTEXT_FEATURE, MESSAGE_AUTHORITY_FEATURE, CLOUD_PROMPT_SPEED_FEATURE];
const parent = [...common, "bot-parent-v1", "agent-interactions-v1", "bot-claude-56-v1", "bot-claude-reply-v1"];
export const requiredWakeFeatures = (bot: boolean): readonly string[] => bot ? parent : common;

type Hello = { sha256: string; features: ReadonlySet<string> };
export type InstalledRuntime = (id: string, bot: boolean, evidence?: Hello | { installed: string }) => Promise<string | undefined>;

/** Only immutable feature records are cached. A block between wake and hello takes effect at hello. */
export function installedRuntime(pool: pg.Pool, runtime: { sha256: string; previousSha256?: string },
  read: (pin: string) => Promise<readonly string[] | undefined>): InstalledRuntime {
  const records = new Map<string, Promise<readonly string[] | undefined>>();
  const previous = runtime.previousSha256 ? SqlFragment.text(runtime.previousSha256, /^[a-f0-9]{64}$/) : sql`NULL::text`;
  return async (id, bot, evidence) => {
    try {
      const hello = evidence && "features" in evidence ? evidence : undefined;
      // A create first reports the verified link. At hello trust only the selection
      // stored with that credential, never a missing pin on a new machine.
      const source = evidence && "installed" in evidence
        ? SqlFragment.text(evidence.installed, /^[a-f0-9]{64}$/)
        : sql`CASE WHEN state='creating' THEN worker_runtime_sha256 ELSE coalesce(worker_runtime_sha256, ${previous}) END`;
      // The rollout exception only covers the previous channel pin. After the first
      // block (including a date cut), even that pin must have a positive record.
      const result = await withSystemStatement<{ pin: string }>(pool, sql`
        SELECT candidate.pin FROM (
          SELECT ${source} AS pin
          FROM cloud_v2_workspaces WHERE id=${SqlFragment.uuid(id.toLowerCase())}
        ) candidate LEFT JOIN cloud_v2_released_runtimes r ON r.sha256=candidate.pin
        WHERE r.blocked_at IS NULL AND (r.last_current_at >= statement_timestamp()-interval '14 days'
          OR (r.sha256 IS NULL AND candidate.pin=${previous} AND NOT EXISTS (
            SELECT 1 FROM cloud_v2_released_runtimes
            WHERE blocked_at IS NOT NULL OR first_current_at <= statement_timestamp()-interval '14 days'
          )))`, { timeoutMs: 2000 });
      const pin = result.rows[0]?.pin;
      if (!pin || pin === runtime.sha256 || (hello && hello.sha256 !== pin)) return undefined;
      let pending = records.get(pin);
      if (!pending) {
        pending = read(pin).catch(() => undefined);
        if (records.size >= 256) records.delete(records.keys().next().value!);
        records.set(pin, pending);
      }
      const features = await pending;
      if (!features && records.get(pin) === pending) records.delete(pin);
      return features && requiredWakeFeatures(bot).every(name => features.includes(name) && (!hello || hello.features.has(name)))
        ? pin : undefined;
    } catch {
      // Missing evidence always falls back to the current pin.
      return undefined;
    }
  };
}
