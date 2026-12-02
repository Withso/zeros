import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { z } from "zod";
import { manageAccountPro } from "./account-pro.js";
import { createMigrationPool } from "./db.js";

const providerId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const uuid = z.uuid().transform(value => value.toLowerCase());
const instant = z.iso.datetime({ offset: true });
const scopeSchema = z.strictObject({
  actor_principal_id: uuid,
  preview_id: z.string().regex(/^[a-z0-9]{8}$/),
  lease_generation: uuid,
  operation_id: uuid,
  target: z.strictObject({
    organization: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/),
    database: z.literal("zeros-control-plane-alpha"),
    branch: z.string().regex(/^zd-[a-z0-9]{8}$/),
    branch_id: providerId,
    migration_role_id: providerId,
  }),
  fixture: z.strictObject({
    email: z.string().regex(/^zd-test-[1-9][0-9]{0,29}@zeros\.build$/),
    workos_user_id: z.string().regex(/^user_[A-Za-z0-9]{1,128}$/),
  }),
});
const request = scopeSchema.extend({
  version: z.literal(2),
  grant: z.literal("pro"),
  approval: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  deadline: instant,
  lease_expires_at: instant,
});
type Scope = z.infer<typeof scopeSchema>;

/** The trusted host must independently authorize the full scope before issuing
 * owner access. Validity must stay stable across plan, apply and retry. */
export type ResolveDevProAuthority = (scope: Scope, signal: AbortSignal) => Promise<{
  scope: Scope;
  databaseUrl: string;
  migrationRole?: string;
  migrationPrincipal: string;
  operatorUserId: string;
  validFrom: string;
  validUntil: string;
} | undefined>;

export async function runDevPreviewPro(input: unknown, authorize: ResolveDevProAuthority) {
  const command = request.parse(input);
  const deadline = Date.parse(command.deadline);
  const remaining = deadline - Date.now();
  if (remaining <= 0 || remaining > 4000 || deadline >= Date.parse(command.lease_expires_at) ||
    command.target.branch !== "zd-" + command.preview_id)
    throw new Error("Dev Pro preview or deadline mismatch");

  const { version, grant, approval, deadline: deadlineText, lease_expires_at, ...scope } = command;
  const signal = AbortSignal.timeout(remaining);
  const authority = await authorize(scope, signal);
  signal.throwIfAborted();
  if (!authority || !sameScope(scope, authority.scope) ||
    !(Date.parse(authority.validFrom) <= Date.now()) ||
    !(Date.parse(authority.validUntil) >= deadline &&
      Date.parse(authority.validUntil) <= Date.parse(lease_expires_at)))
    throw new Error("Dev Pro authority unavailable");

  const databaseUrl = authority.databaseUrl;
  const pool = createMigrationPool(databaseUrl, {
    ...(authority.migrationRole !== undefined && { role: authority.migrationRole }),
    connectionTimeoutMillis: Math.max(1, deadline - Date.now()),
  });
  try {
    const result = await manageAccountPro(pool, {
      operationId: scope.operation_id,
      channel: "development",
      expectedEmail: scope.fixture.email,
      actorUserId: authority.operatorUserId,
      enabled: true,
      validFrom: authority.validFrom,
      validUntil: authority.validUntil,
      reason: "Dev preview fixture A Pro grant",
    }, {
      channel: "development",
      databaseUrl,
      execute: approval !== undefined,
      approval,
      devBinding: {
        workosSubject: scope.fixture.workos_user_id,
        migrationPrincipal: authority.migrationPrincipal,
        scopeHash: createHash("sha256").update(JSON.stringify([version, grant, scope])).digest("hex"),
        deadline: deadlineText,
      },
    });
    signal.throwIfAborted();
    switch (result.state) {
      case "planned": return { state: "planned" as const, approval: result.planSha256 };
      case "committed": return { state: "unchanged" as const };
      case "changed": return { state: "applied" as const };
      case "replayed": return { state: "replayed" as const };
    }
  } finally {
    await pool.end();
  }
}

function sameScope(scope: Scope, expected: Scope) {
  const trusted = scopeSchema.safeParse(expected);
  return trusted.success && JSON.stringify(scopeSchema.parse(scope)) === JSON.stringify(trusted.data);
}

// The composition root must supply the authority. No standalone entry point or
// environment-based authority is installed with the control plane.
export async function runDevPreviewProFromFd(authorize: ResolveDevProAuthority) {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of createReadStream("", { fd: 3 })) {
      size += chunk.length;
      if (size > 4096) throw new Error("Dev Pro command too large");
      chunks.push(chunk);
    }
    const result = await runDevPreviewPro(JSON.parse(Buffer.concat(chunks).toString("utf8")), authorize);
    console.log(JSON.stringify(result));
  } catch {
    process.exitCode = 1;
  }
}
