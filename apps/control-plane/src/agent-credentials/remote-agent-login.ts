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
  consent: z.literal("remote-text"), organizationId: id, hostKey: encoded(32),
  credentialId: id, credentialRevision: revision, connectionRevision: revision,
});
const text = z.string().min(1).max(100_000).refine(s => Buffer.byteLength(s) <= 100_000 && !!s.trim());
const turn = scope.extend({ grantId: id, turnId: id, prompt: text, signature: encoded(64) });

type Owner = Pick<AuthedUser, "id" | "accountRevision" | "identity"> & {
  authentication: Pick<AuthedUser["authentication"], "sessionId" | "tokenExpiresAt">;
};
type Dependencies = {
  pool: pg.Pool;
  keys: CloudAgentCredentialKeys;
  now?: () => number;
  /** Trusted control-plane provider only. Never a host-supplied endpoint or callback. */
  run(input: { material: CloudAgentCredentialMaterial; model: string; prompt: string; signal: AbortSignal }): Promise<string>;
};
type Result = { ok: true; text: string } | { ok: false };

function signedBytes(t: z.infer<typeof turn>) {
  return Buffer.from(JSON.stringify(["zeros.remote.agent-text.v1", t.grantId, t.hostId, t.profileId,
    t.controllerId, t.grantEpoch, t.repositoryId, t.provider, t.model, t.turnId, t.prompt]));
}

/** Internal proof only, deliberately unmounted. The owner comes from authentication.
 * One process owns a short grant and its replay set. Restart invalidates both. */
export async function approveRemoteAgentLogin(deps: Dependencies, owner: Owner, input: unknown) {
  const parsed = approval.safeParse(input);
  if (!parsed.success) return null;
  const a = parsed.data;
  const { id: userId, accountRevision, identity: { subject, provider }, authentication: { sessionId, tokenExpiresAt } } = owner;
  if (provider !== "workos" || !sessionId || !tokenExpiresAt || !cloudAgentModels(a.provider).includes(a.model)) return null;
  const now = deps.now ?? Date.now;
  const expiresAt = Math.min(now() + 300_000, tokenExpiresAt * 1000);
  const revoked = new AbortController();
  const remaining = Math.min(300_000, expiresAt - now());
  if (remaining <= 0) return null;
  const lifetime = AbortSignal.any([revoked.signal, AbortSignal.timeout(remaining)]);
  const live = () => !lifetime.aborted && now() < expiresAt;
  // Deliberately omit the shared-login resolver. Only this person's selected connection is eligible.
  const vault = new CloudExecutionLogins(deps.pool, deps.keys);
  const authority = securityStreamAuthoritySql(sql`$2`, sql`'workos'`, sql`$9`, sql`$4`, sql`$3`, sql`$10`);
  const check = (expected?: ExecutionPayer, open = false) => withSystemTx(deps.pool, async tx => {
    const row = (await tx.query<ExecutionPayer & { models: string[]; all_models: boolean }>(`
      SELECT u.id AS "userId", u.auth_revision::text AS "accountRevision", m.authorization_revision::text AS "memberRevision",
        m.created_at::text AS "memberCreatedAt", c.models, c.all_models
      FROM organization_members m
      JOIN organizations o ON o.id=m.org_id AND o.deleted_at IS NULL AND cloud_organization_enabled(o)
      JOIN users u ON u.id=m.user_id AND u.auth_status='active' AND u.deleted_at IS NULL
      JOIN cloud_agent_organization_connections c ON c.org_id=m.org_id AND c.owner_user_id=u.id AND c.provider=$5
      JOIN cloud_agent_credential_organizations a ON a.org_id=c.org_id AND a.owner_user_id=u.id AND a.credential_id=c.credential_id
      JOIN cloud_agent_credentials k ON k.id=c.credential_id AND k.owner_user_id=u.id AND k.revision=c.credential_revision
      JOIN cloud_agent_credential_versions v ON v.credential_id=k.id AND v.version=k.current_version
      WHERE m.org_id=$1 AND m.user_id=$2 AND ${authority.text}
        AND u.staff_role IN ('developer','platform_owner')
        AND account_pro_user_live(u.id) AND ${memberNotOnHoldSql("m.org_id", "m.user_id")}
        AND c.credential_id=$6 AND c.credential_revision=$7 AND c.revision=$8
        AND k.revoked_at IS NULL AND coalesce(v.material_mode,'local')='local'
        AND (v.material_expires_at IS NULL OR v.material_expires_at>clock_timestamp()+interval '60 seconds')`,
    [a.organizationId, userId, sessionId, accountRevision, a.provider, a.credentialId, a.credentialRevision, a.connectionRevision, subject, tokenExpiresAt])).rows[0];
    if (!row || !cloudAgentModelAllowed(a.provider, a.model, row.models, row.all_models)) return null;
    const selection = {
      version: 2, source: "personal", payer: expected ?? row, credentialId: a.credentialId,
      credentialRevision: String(a.credentialRevision), connectionRevision: String(a.connectionRevision),
    } as const;
    if (expected && !open) await vault.assertPayer(tx, a.organizationId, selection, row);
    const login = open ? await vault.select(a.organizationId, userId, a.provider, selection, tx, row) : null;
    return { payer: row, material: login?.material };
  }, { consistentRead: true });

  const selected = live() && await check().catch(() => null);
  if (!selected || !live()) return null;
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: a.hostKey }, format: "jwk" });
  const grantId = randomUUID();
  const used = new Set<string>();
  return Object.freeze({
    id: grantId, expiresAt,
    revoke() { revoked.abort(); },
    async execute(value: unknown, signal?: AbortSignal): Promise<Result> {
      try {
        const t = turn.parse(value);
        if (!live() || t.grantId !== grantId || used.size >= 4 || used.has(t.turnId) || signal?.aborted ||
            scope.keyof().options.some(k => t[k] !== a[k]) ||
            !verify(null, signedBytes(t), key, Buffer.from(t.signature, "base64url"))) return { ok: false };
        // Reserve before the first await. A lost response never makes a paid turn repeatable.
        used.add(t.turnId);
        const deadline = AbortSignal.timeout(Math.max(1, Math.min(90_000, expiresAt - now())));
        const stop = AbortSignal.any([lifetime, deadline, ...(signal ? [signal] : [])]);
        const login = await check(selected.payer, true);
        if (!login?.material || !live() || stop.aborted) return { ok: false };
        const material = login.material;
        // Renewal belongs to the vault. No provider call needs its refresh token.
        if (material.kind === "codex-chatgpt") delete material.refreshToken;
        const secret = "apiKey" in material ? material.apiKey : material.accessToken;
        const reply = await deps.run({ material, model: t.model, prompt: t.prompt, signal: stop });
        if (stop.aborted || !await check(selected.payer) || !live() || stop.aborted) return { ok: false };
        const answer = text.parse(reply);
        if (secretForms(secret).some(form => answer.includes(form))) return { ok: false };
        return { ok: true, text: answer };
      } catch {
        return { ok: false };
      }
    },
  });
}
