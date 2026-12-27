import { createHmac, createSecretKey, hkdfSync, type KeyObject } from "node:crypto";
import type { CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";
import { z } from "zod";
import type { Tx } from "../db.js";
import type { CloudPlanObservation } from "./contract.js";
import type { CloudV2WorkerSession } from "./store.js";
import { CLOUD_V2_CREATOR_ACCESS_SQL } from "./workspace-access.js";

const timestamp = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const PlanUsageSchema = z.object({
  provider: z.string(), plan: z.string().nullable(),
  windows: z.array(z.object({
    id: z.string(), usedPercent: z.number().min(0).max(100).nullable(),
    resetsAt: timestamp.nullable(), observedAt: timestamp, cycleId: z.string().nullable(),
  }).strict()).nullable(),
}).strict();

type Usage = z.infer<typeof PlanUsageSchema>;
type Window = NonNullable<Usage["windows"]>[number];
type Provider = CloudPlanObservation["provider"];
type Connection = {
  provider: Provider; kind: string; credential_id: string; credential_revision: string; connection_revision: string;
  binding_sha256: Buffer | null; login_revision: string; worker_boot_id: string; active: boolean; context_id: string | null;
};
type Entry = {
  observedAt: number;
  plan: { value: string; observedAt: number } | null;
  windows: Map<string, Window>;
};

const USAGE_TTL_MS = 5 * 60_000;
const fresh = (at: number, now: number) => at <= now && now - at < USAGE_TTL_MS;
const cacheKey = (workspaceId: string, payer: string, row: Connection) => JSON.stringify([
  workspaceId, row.worker_boot_id, row.login_revision, payer, row.provider, row.credential_id, row.credential_revision, row.connection_revision,
]);

export class CloudPlanUsage {
  private readonly entries = new Map<string, Entry>();
  private cleanup?: NodeJS.Timeout;
  private readonly cycleKey?: KeyObject;

  constructor(keys?: CloudAgentCredentialKeys, private readonly capacity = 1024) {
    const encoded = keys?.keys[keys.currentKeyVersion];
    if (!encoded) return;
    const root = Buffer.from(encoded, "base64url");
    try {
      this.cycleKey = createSecretKey(Buffer.from(hkdfSync("sha256", root, Buffer.alloc(0), "zeros/cloud/plan-usage/cycle/v1", 32)));
    } finally { root.fill(0); }
  }

  /** A Codex reconnect keeps its verified binding. Claude setup tokens expose no comparable account identity. */
  private cycleId(payer: string, row: Connection, id: string, reset: number | null): string | null {
    if (reset === null || !this.cycleKey) return null;
    const account = row.provider === "codex" ? row.binding_sha256?.toString("hex") : [row.credential_id, row.credential_revision];
    if (!account) return null;
    const cycle = JSON.stringify([payer, row.provider, account, id, reset]);
    return "w_" + createHmac("sha256", this.cycleKey).update(cycle).digest("base64url").slice(0, 22);
  }

  private scheduleCleanup() {
    if (this.cleanup || !this.entries.size) return;
    this.cleanup = setTimeout(() => {
      delete this.cleanup;
      const now = Date.now();
      for (const [key, entry] of this.entries) {
        if (!fresh(entry.observedAt, now)) this.entries.delete(key);
        if (entry.plan && !fresh(entry.plan.observedAt, now)) entry.plan = null;
        for (const [id, window] of entry.windows) if (!fresh(window.observedAt, now)) entry.windows.delete(id);
      }
      this.scheduleCleanup();
    }, USAGE_TTL_MS).unref();
  }

  /** A legacy driver is bound to its opening login revision (0187). In a shared workspace the lease can predate
   * the installed configuration, so also match its pinned personal selection, even after the turn has finished. */
  private async connections(tx: Tx, workspaceId: string, payer: string, contexts: string[] = []) {
    return (await tx.query<Connection>(`
      SELECT c.provider,k.kind,k.id AS credential_id,k.revision::text AS credential_revision,c.revision::text AS connection_revision,
        a.binding_sha256,w.login_revision::text,w.worker_boot_id,w.execution_mode='active' AS active,e.id AS context_id
      FROM cloud_v2_workspaces w
      JOIN cloud_agent_organization_connections c ON c.org_id=w.org_id AND c.owner_user_id=w.creator_user_id
      JOIN cloud_agent_credentials k ON k.id=c.credential_id AND k.owner_user_id=c.owner_user_id AND k.revision=c.credential_revision
      JOIN cloud_agent_credential_versions v ON v.credential_id=k.id AND v.version=k.current_version
      LEFT JOIN cloud_codex_auth_caches a ON a.credential_id=k.id AND a.credential_revision=k.revision AND a.material_version=k.current_version
      LEFT JOIN cloud_v2_execution_contexts e ON e.id=ANY($3::uuid[]) AND e.workspace_id=w.id AND e.worker_boot_id=w.worker_boot_id
        AND e.kind='turn' AND e.agent=c.provider AND e.credential_id=k.id AND e.selection->>'source'='personal'
        AND e.selection->>'version'='2' AND e.selection#>>'{payer,userId}'=w.creator_user_id::text
        AND e.selection->>'credentialRevision'=k.revision::text AND e.selection->>'connectionRevision'=c.revision::text
      WHERE w.id=$1 AND w.creator_user_id=$2 AND w.bot_parent IS NULL AND w.state<>'deleted' AND ${CLOUD_V2_CREATOR_ACCESS_SQL.text}
        AND ((c.provider='claude' AND k.kind IN ('claude-api-key','claude-setup-token'))
          OR (c.provider='codex' AND k.kind IN ('codex-api-key','codex-chatgpt')))
        AND k.revoked_at IS NULL AND (v.material_mode IS NULL OR v.material_mode='local')`,
    [workspaceId, payer, contexts])).rows;
  }

  async observe(tx: Tx, workspace: CloudV2WorkerSession, bootId: string, readings: CloudPlanObservation[]) {
    const payer = workspace.creatorUserId;
    if (!payer || workspace.botParent) return;
    const rows = await this.connections(tx, workspace.id, payer, readings.flatMap(r => r.contextId ? [r.contextId] : []));
    const now = Date.now();
    for (const reading of readings) {
      const { provider, observedAt, loginRevision, contextId } = reading;
      if (!fresh(observedAt, now) || loginRevision !== workspace.loginRevision) continue;
      const row = rows.find(r => r.provider === provider && r.worker_boot_id === bootId && r.login_revision === loginRevision &&
        (r.active ? contextId && r.context_id === contextId : !contextId));
      if (!row) continue;
      const key = cacheKey(workspace.id, payer, row);
      const entry = this.entries.get(key) ?? { observedAt, plan: null, windows: new Map<string, Window>() };
      if (!row.kind.endsWith("-api-key")) {
        if (!reading.plan && !reading.windows) continue;
        if (reading.plan && (!entry.plan || observedAt >= entry.plan.observedAt)) entry.plan = { value: reading.plan, observedAt };
        for (const window of reading.windows ?? []) {
          const prior = entry.windows.get(window.id);
          if (prior && prior.observedAt > observedAt) continue;
          if (!prior && entry.windows.size >= 8) continue;
          entry.windows.set(window.id, { ...window, observedAt, cycleId: this.cycleId(payer, row, window.id, window.resetsAt) });
        }
      }
      entry.observedAt = Math.max(observedAt, entry.observedAt);
      this.entries.delete(key);
      if (this.entries.size >= this.capacity) this.entries.delete(this.entries.keys().next().value!);
      this.entries.set(key, entry);
    }
    this.scheduleCleanup();
  }

  async read(tx: Tx, workspaceId: string, userId: string): Promise<Partial<Record<Provider, Usage>>> {
    const result: Partial<Record<Provider, Usage>> = {};
    if (!this.entries.size) return result;
    const rows = await this.connections(tx, workspaceId, userId);
    const now = Date.now();
    for (const row of rows) {
      const entry = this.entries.get(cacheKey(workspaceId, userId, row));
      if (!entry || !fresh(entry.observedAt, now)) continue;
      const provider = row.provider;
      if (row.kind.endsWith("-api-key")) {
        result[provider] = { provider, plan: null, windows: [] };
        continue;
      }
      const plan = entry.plan && fresh(entry.plan.observedAt, now) ? entry.plan.value : null;
      const windows = [...entry.windows.values()].filter(w => fresh(w.observedAt, now) && (w.resetsAt === null || w.resetsAt > now));
      if (plan || windows.length) result[provider] = { provider, plan, windows: windows.length ? windows : null };
    }
    return result;
  }
}
