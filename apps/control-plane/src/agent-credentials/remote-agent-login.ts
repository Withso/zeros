import { createPublicKey, randomUUID, verify } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { AuthedUser } from "../auth.js";
import { securityStreamAuthoritySql } from "../security-events.js";
import { secretForms } from "../secret-forms.js";
import { sql } from "../sql-fragment.js";
import { withSystemTx } from "../db.js";
import { memberNotOnHoldSql } from "../organization-seats.js";
import { CloudExecutionLogins, type ExecutionPayer } from "../cloud/execution/logins.js";
import { CloudV2AgentSchema } from "../cloud/agent-providers.js";
import { cloudAgentModelAllowed, cloudAgentModels } from "./agent-models.js";
import type { CloudAgentCredentialKeys, CloudAgentCredentialMaterial } from "./agent-credential-envelope.js";

const id = z.uuid().refine(s => s === s.toLowerCase());
const revision = z.number().int().positive().safe();
const encoded = (length: number) => z.string().length(Math.ceil(length * 4 / 3))
  .refine(s => Buffer.from(s, "base64url").toString("base64url") === s);
const scope = z.strictObject({
  hostId: id, profileId: id, controllerId: id, grantEpoch: revision,
  repositoryId: z.string().min(1).max(256), provider: CloudV2AgentSchema, model: z.string().min(1).max(256),
});
const approval = scope.extend({
  consent: z.enum(["remote-text", "remote-provider-text"]), remember: z.boolean().optional(), organizationId: id, hostKey: encoded(32),
  credentialId: id, credentialRevision: revision, connectionRevision: revision,
});
const text = z.string().min(1).max(100_000).refine(s => Buffer.byteLength(s) <= 100_000 && !!s.trim());
const turn = scope.extend({ grantId: id, turnId: id, prompt: text, signature: encoded(64) });

export type Owner = Pick<AuthedUser, "id" | "accountRevision" | "identity"> & {
  authentication: Pick<AuthedUser["authentication"], "sessionId" | "tokenExpiresAt">;
};
export type Dependencies = {
  pool: pg.Pool;
  keys: CloudAgentCredentialKeys;
  now?: () => number;
  /** Live model use requires a separate approval even for an otherwise identical fixture grant. */
  provider?: {
    supports(kind: CloudAgentCredentialMaterial["kind"], model: string): boolean;
    maxPromptBytes: number;
  };
  /** Trusted control-plane provider only. Never a host-supplied endpoint or callback. */
  run(input: { material: CloudAgentCredentialMaterial; model: string; prompt: string; signal: AbortSignal }): Promise<string>;
};
type Result = { ok: true; text: string } | { ok: false };

function signedBytes(t: z.infer<typeof turn>) {
  return Buffer.from(JSON.stringify(["zeros.remote.agent-text.v1", t.grantId, t.hostId, t.profileId,
    t.controllerId, t.grantEpoch, t.repositoryId, t.provider, t.model, t.turnId, t.prompt]));
}

const DAY = 86_400_000;
type Stored = {
  id: string; approval: unknown; payer: ExecutionPayer; sessionId: string; subject: string;
  expiresAt: Date; grantExpiresAt: Date; grantId: string;
};

async function load(deps: Dependencies, lookup: { grantId: string } | { consentId: string }) {
  const byGrant = "grantId" in lookup;
  const value = byGrant ? lookup.grantId : lookup.consentId;
  if (!id.safeParse(value).success) return null;
  return withSystemTx(deps.pool, async tx => (await tx.query<Stored>(`
    SELECT c.id,c.approval,c.expires_at AS "expiresAt",c.grant_id AS "grantId",c.grant_expires_at AS "grantExpiresAt",
      s.provider_session_id AS "sessionId",s.provider_sub AS subject,
      jsonb_build_object('userId',c.owner_user_id,'accountRevision',c.account_revision::text,
        'memberRevision',c.member_revision::text,'memberCreatedAt',c.member_created_at::text) AS payer
    FROM remote_agent_consents c JOIN auth_sessions s ON s.id=c.session_id AND s.user_id=c.owner_user_id
    WHERE ${byGrant ? "c.grant_id" : "c.id"}=$1 AND c.expires_at>clock_timestamp()`, [value])).rows[0] ?? null);
}

export function approveRemoteAgentLogin(deps: Dependencies, owner: Owner, input: unknown) {
  return openLogin(deps, owner, input);
}

/** Internal only. The restored handle still requires a fresh host signature for every turn. */
export async function restoreRemoteAgentLogin(deps: Dependencies, grantId: string, actor?: Owner) {
  const record = await load(deps, { grantId });
  if (!record || (actor && !sameSession(actor, record))) return null;
  if (actor) return openLogin(deps, actor, record.approval, record);
  return openLogin(deps, {
    id: record.payer.userId, accountRevision: Number(record.payer.accountRevision),
    identity: { provider: "workos", subject: record.subject },
    authentication: { sessionId: record.sessionId, tokenExpiresAt: Math.ceil(record.grantExpiresAt.getTime() / 1000) },
  }, record.approval, record);
}

function sameSession(owner: Owner, record: Stored) {
  return owner.id === record.payer.userId && owner.authentication.sessionId === record.sessionId &&
    owner.identity.subject === record.subject && String(owner.accountRevision) === record.payer.accountRevision;
}

/** Recover a lost renewal acknowledgement without extending its lifetime or budget. */
export async function currentRemoteAgentLogin(deps: Dependencies, owner: Owner, consentId: string) {
  const record = await load(deps, { consentId });
  if (!record || !sameSession(owner, record)) return null;
  return openLogin(deps, owner, record.approval, record);
}

export async function renewRemoteAgentLogin(deps: Dependencies, owner: Owner, grantId: string, consentId?: string) {
  let record = await load(deps, { grantId });
  if (!record && consentId && id.safeParse(grantId).success) {
    // Both the renewal reply and the current-grant lookup may have been lost.
    // Only recover after the intervening lease expires. The normal owner, payer,
    // remembered consent and atomic grant rotation checks still apply.
    record = await load(deps, { consentId });
    if (!record || record.grantExpiresAt.getTime() > (deps.now ?? Date.now)()) return null;
  }
  if (!record || (consentId !== undefined && record.id !== consentId) || !sameSession(owner, record)) return null;
  return openLogin(deps, owner, record.approval, record, true);
}

export async function revokeRemoteAgentLogin(deps: Dependencies, owner: Owner, consentId: string) {
  if (!id.safeParse(consentId).success) return false;
  return withSystemTx(deps.pool, async tx => (await tx.query(
    "DELETE FROM remote_agent_consents WHERE id=$1 AND owner_user_id=$2", [consentId, owner.id])).rowCount === 1);
}

async function openLogin(deps: Dependencies, owner: Owner, input: unknown, record?: Stored, renew = false) {
  const parsed = approval.safeParse(input);
  if (!parsed.success) return null;
  const a = parsed.data;
  if (a.consent !== (deps.provider ? "remote-provider-text" : "remote-text")) return null;
  if (renew && !a.remember) return null;
  const { id: userId, accountRevision, identity: { subject, provider }, authentication: { sessionId, tokenExpiresAt } } = owner;
  if (provider !== "workos" || !sessionId || !tokenExpiresAt || !cloudAgentModels(a.provider).includes(a.model)) return null;
  const now = deps.now ?? Date.now;
  const consentId = record?.id ?? randomUUID();
  const grantId = record && !renew ? record.grantId : randomUUID();
  const consentExpiry = record?.expiresAt.getTime() ?? now() + (a.remember ? DAY : 300_000);
  if (consentExpiry <= now()) return null;
  const expiresAt = record && !renew ? record.grantExpiresAt.getTime()
    : Math.min(now() + 300_000, tokenExpiresAt * 1000, consentExpiry);
  const revoked = new AbortController();
  const remaining = Math.min(300_000, expiresAt - now());
  if (remaining <= 0) return null;
  const lifetime = AbortSignal.any([revoked.signal, AbortSignal.timeout(remaining)]);
  const live = () => !lifetime.aborted && now() < expiresAt;
  // Deliberately omit the shared-login resolver. Only this person's selected connection is eligible.
  const vault = new CloudExecutionLogins(deps.pool, deps.keys);
  const authority = securityStreamAuthoritySql(sql`$2`, sql`'workos'`, sql`$9`, sql`$4`, sql`$3`, sql`$10`);
  // Renewal rotates the right to claim new work. A committed turn can finish
  // under its original deadline while the same approval is still live.
  const check = ({ expected, open = false, issuing = false, spent }: {
    expected?: ExecutionPayer | undefined; open?: boolean; issuing?: boolean; spent?: string;
  }) => withSystemTx(deps.pool, async tx => {
    const row = (await tx.query<ExecutionPayer & { kind: CloudAgentCredentialMaterial["kind"]; models: string[]; all_models: boolean }>(`
      SELECT u.id AS "userId", u.auth_revision::text AS "accountRevision", m.authorization_revision::text AS "memberRevision",
        m.created_at::text AS "memberCreatedAt", k.kind, c.models, c.all_models
      FROM organization_members m
      JOIN organizations o ON o.id=m.org_id AND o.deleted_at IS NULL AND cloud_organization_enabled(o)
      JOIN users u ON u.id=m.user_id AND u.auth_status='active' AND u.deleted_at IS NULL
      JOIN cloud_agent_organization_connections c ON c.org_id=m.org_id AND c.owner_user_id=u.id AND c.provider=$5
      JOIN cloud_agent_credential_organizations a ON a.org_id=c.org_id AND a.owner_user_id=u.id AND a.credential_id=c.credential_id
      JOIN cloud_agent_credentials k ON k.id=c.credential_id AND k.owner_user_id=u.id AND k.revision=c.credential_revision
      JOIN cloud_agent_credential_versions v ON v.credential_id=k.id AND v.version=k.current_version
      WHERE m.org_id=$1 AND m.user_id=$2 AND ${authority.text}
        AND ($11::uuid IS NULL OR EXISTS (SELECT 1 FROM remote_agent_consents consent
          WHERE consent.id=$11 AND consent.expires_at>clock_timestamp()
            AND ((consent.grant_id=$12 AND consent.grant_expires_at>clock_timestamp())
              OR ($13::uuid=ANY(consent.spent) AND $14::timestamptz>clock_timestamp()))))
        AND u.staff_role IN ('developer','platform_owner')
        AND ${memberNotOnHoldSql("m.org_id", "m.user_id")}
        AND CASE WHEN nullif(current_setting('app.organization_plans',true),'') IS NULL
          THEN account_pro_user_live(u.id)
          ELSE EXISTS (
            SELECT 1 FROM organization_members eligible JOIN organizations org ON org.id=eligible.org_id
            WHERE eligible.user_id=u.id AND org.deleted_at IS NULL AND org.lifecycle_status='active'
              AND cloud_organization_enabled(org)
              AND organization_cloud_start_allowed(org,u.id,account_pro_user_live(u.id))
              AND ${memberNotOnHoldSql("eligible.org_id", "eligible.user_id")}
          ) END
        AND c.credential_id=$6 AND c.credential_revision=$7 AND c.revision=$8
        AND k.revoked_at IS NULL AND coalesce(v.material_mode,'local')='local'
        AND (v.material_expires_at IS NULL OR v.material_expires_at>clock_timestamp()+interval '60 seconds')`,
    [a.organizationId, userId, sessionId, accountRevision, a.provider, a.credentialId, a.credentialRevision, a.connectionRevision, subject,
      tokenExpiresAt, issuing ? null : consentId, grantId, spent ?? null, new Date(expiresAt)])).rows[0];
    if (!row || (deps.provider && !deps.provider.supports(row.kind, a.model)) ||
        !cloudAgentModelAllowed(a.provider, a.model, row.models, row.all_models)) return null;
    const selection = {
      version: 2, source: "personal", payer: expected ?? row, credentialId: a.credentialId,
      credentialRevision: String(a.credentialRevision), connectionRevision: String(a.connectionRevision),
    } as const;
    if (expected && !open) await vault.assertPayer(tx, a.organizationId, selection, row);
    const login = open ? await vault.select(a.organizationId, userId, a.provider, selection, tx, row) : null;
    return { payer: row, material: login?.material };
  }, { consistentRead: true });

  const selected = live() && await check({ expected: record?.payer, issuing: !record || renew }).catch(() => null);
  if (!selected || !live()) return null;
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: a.hostKey }, format: "jwk" });
  if (!record || renew) {
    const written = await withSystemTx(deps.pool, async tx => {
      if (record) {
        return tx.query(`UPDATE remote_agent_consents SET grant_id=$3,grant_expires_at=$4,remaining=4
          WHERE id=$1 AND grant_id=$2 AND expires_at>clock_timestamp() AND cardinality(spent)<64
            AND (remaining=0 OR grant_expires_at<=$5)`,
        [consentId, record.grantId, grantId, new Date(expiresAt), new Date(now())]);
      }
      await tx.query("DELETE FROM remote_agent_consents WHERE owner_user_id=$1 AND expires_at<=clock_timestamp()", [userId]);
      return tx.query(`INSERT INTO remote_agent_consents
        (id,owner_user_id,org_id,session_id,account_revision,member_revision,member_created_at,approval,expires_at,grant_id,grant_expires_at)
        SELECT $1,$2,$3,id,$4,$5,$6,$7,$8,$9,$10 FROM auth_sessions
        WHERE provider='workos' AND provider_session_id=$11 AND user_id=$2 AND status='active' AND revoked_at IS NULL`,
      [consentId, userId, a.organizationId, accountRevision, selected.payer.memberRevision,
        selected.payer.memberCreatedAt, a, new Date(consentExpiry), grantId, new Date(expiresAt), sessionId]);
    });
    if (!written.rowCount || !live()) return null;
  }
  return Object.freeze({
    id: grantId, consentId, expiresAt,
    revoke() {
      revoked.abort();
      return revokeRemoteAgentLogin(deps, owner, consentId);
    },
    async execute(value: unknown, signal?: AbortSignal): Promise<Result> {
      try {
        const t = turn.parse(value);
        if (!live() || t.grantId !== grantId || signal?.aborted ||
            (deps.provider && Buffer.byteLength(t.prompt) > deps.provider.maxPromptBytes) ||
            scope.keyof().options.some(k => t[k] !== a[k]) ||
            !verify(null, signedBytes(t), key, Buffer.from(t.signature, "base64url"))) return { ok: false };
        // Commit the spend before provider I/O, even if the reply or this process is lost.
        const claimed = await withSystemTx(deps.pool, tx => tx.query(`
          UPDATE remote_agent_consents SET remaining=remaining-1,spent=array_append(spent,$3::uuid)
          WHERE id=$1 AND grant_id=$2 AND grant_expires_at>clock_timestamp()
            AND remaining>0 AND cardinality(spent)<64 AND NOT ($3=ANY(spent))`, [consentId, grantId, t.turnId]));
        if (!claimed.rowCount || !live() || signal?.aborted) return { ok: false };
        const deadline = AbortSignal.timeout(Math.max(1, Math.min(90_000, expiresAt - now())));
        const stop = AbortSignal.any([lifetime, deadline, ...(signal ? [signal] : [])]);
        const login = await check({ expected: selected.payer, open: true, spent: t.turnId });
        if (!login?.material || !live() || stop.aborted) return { ok: false };
        const material = login.material;
        // Renewal belongs to the vault. No provider call needs its refresh token.
        if (material.kind === "codex-chatgpt") delete material.refreshToken;
        const secret = "apiKey" in material ? material.apiKey : material.accessToken;
        const reply = await deps.run({ material, model: t.model, prompt: t.prompt, signal: stop });
        if (stop.aborted || !await check({ expected: selected.payer, spent: t.turnId }) || !live() || stop.aborted) return { ok: false };
        const answer = text.parse(reply);
        if (secretForms(secret).some(form => answer.includes(form))) return { ok: false };
        return { ok: true, text: answer };
      } catch {
        return { ok: false };
      }
    },
  });
}
