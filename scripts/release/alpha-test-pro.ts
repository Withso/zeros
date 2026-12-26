// Temporary. Remove with the Alpha test role workflow and both scripts in Z-11.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { manageAccountPro, type AccountProChange } from "../../apps/control-plane/src/account-pro.js";
import { createMigrationPool, withSystemTx } from "../../apps/control-plane/src/db.js";
import { planetScaleClient } from "../../apps/control-plane/src/manage-release-migration.js";
import { PromotionError, releaseSource, requireCheck } from "./contracts";
import { prepareRuntimeDatabase, withRuntimeDatabase } from "./runtime-database";

const until = "2027-01-10T00:00:00.000Z";
const journalPath = ".context/release/alpha-test-pro.json";
const owner = "1a1932820296c50324d23543752dac96966bc5711b11acabacf67fba74cbaf18";
// Pin each ID and exact address together without publishing either. Separate operation
// IDs let a retry finish only missing grants and let withdrawal recognize our own rows.
const targets = [
  ["a65e9f5a5fd3df2fcffa309140f3ac8de428d596c709391976d17b9f73d75ff8", "9878389e-c91f-431d-bd96-2ca406601147", "09b079c2-9dbe-4ba5-8f5a-b21c20e17f2b"],
  ["9bfe309ad13ee3332476d558a434b2ce58c91d6ba072ba43ca59a244fa2b74de", "41ef161b-4a12-4aa2-8ed3-b6746b23058f", "c18f1af9-da38-47cc-869e-af3ea9398744"],
  ["7d08470912538ebc875a65d840cbc14bee9737dc94e7ae9585dd6fc0c45bb47c", "24a32d5d-3d97-4e5a-b2e7-fa18bbecca08", "0e997799-e02f-46b5-a8e8-54afc59c507a"],
  ["035958952aee84d92958505ddc57a6e644a2ba1d67b6d6db7d84ec849bee6e0d", "0e2db3c3-d740-4eac-9f77-b7dfab7d63c9", "a41f3181-eadb-422e-b254-e77f86362669"],
  ["6350de50b17022b6ddd6c5725d4115d0b84027a1c7639e623e0983ac7f08233b", "6e4c0e2c-2199-4511-a30b-3f5dcfa061ae", "601cc4a5-a3cb-4df0-96f0-bb3b9532be85"],
] as const;
const dispatch = z.object({
  change: z.enum(["give", "take"]), mode: z.enum(["look", "apply"]),
  reason: z.string().max(512).refine(value => createHash("sha256").update(value).digest("hex") ===
    "3fdcc8d4c5446b1380a85a50ae742a5ddec3f9f2b84e2cc6a57a139318510b05"),
}).strict();
type Pool = ReturnType<typeof createMigrationPool>;
type Account = { slot: number; id: string; email: string; actor: string; state: "absent" | "active" | "cancelled" | "foreign" };

export function alphaTestProConfig(env: NodeJS.ProcessEnv) {
  const { channel, repository, sourceSha, branch } = releaseSource(env);
  requireCheck(channel === "alpha" && env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REF === "refs/heads/main" &&
    env.GITHUB_WORKFLOW_SHA === sourceSha && env.GITHUB_WORKFLOW_REF === `${repository}/.github/workflows/alpha-test-pro.yml@refs/heads/main`,
    "Only the manual Alpha workflow on main can change test access");
  return {
    channel: "alpha" as const, repository, workflowSha: sourceSha, branch, runId: env.GITHUB_RUN_ID!, runAttempt: Number(env.GITHUB_RUN_ATTEMPT),
    action: "publish" as const, expectedCpSha: sourceSha, expectedRuntimeSha256: "0".repeat(64),
  };
}

async function accounts(pool: Pool) {
  const { rows } = await withSystemTx(pool, tx => tx.query<Account>(`
    SELECT t.slot::int, u.id, u.email, a.id AS actor,
      CASE WHEN e.user_id IS NULL THEN 'absent'
        WHEN e.source='operator' AND e.plan='pro' AND e.valid_until=$5 AND e.status='active'
          AND e.cloud_workspaces_allowed AND e.source_reference=t.grant_id AND e.revision=1 THEN 'active'
        WHEN e.source='operator' AND e.plan='pro' AND e.valid_until=$5 AND e.status='cancelled'
          AND NOT e.cloud_workspaces_allowed AND e.source_reference=t.undo_id AND e.revision=2 THEN 'cancelled'
        ELSE 'foreign' END AS state
    FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY AS t(pin,grant_id,undo_id,slot)
    JOIN users u ON encode(sha256(convert_to(u.id::text || '|' || u.email::text,'UTF8')),'hex')=t.pin
    JOIN users a ON a.staff_role='platform_owner' AND a.auth_status='active' AND a.deleted_at IS NULL
      AND encode(sha256(convert_to(a.id::text,'UTF8')),'hex')=$4
    LEFT JOIN account_entitlements e ON e.user_id=u.id
    WHERE u.staff_role IS NULL AND u.auth_status='active' AND u.deleted_at IS NULL ORDER BY t.slot`,
  [targets.map(t => t[0]), targets.map(t => t[1]), targets.map(t => t[2]), owner, until]));
  requireCheck(rows.length === targets.length && rows.every((r, i) => r.slot === i + 1 && r.state !== "foreign"),
    "Expected test identities or entitlements differ");
  return rows;
}

export async function changeTestPro(pool: Pool, databaseUrl: string, input: z.infer<typeof dispatch>, now = new Date()) {
  const enabled = input.change === "give", apply = input.mode === "apply";
  requireCheck(!enabled || now.toISOString() < until, "The access period ended");
  const before = await accounts(pool);
  const changes: { request: AccountProChange; approval: string }[] = [];
  for (const { slot, state, id, email, actor } of before) {
    if (enabled ? state === "active" : state !== "active") continue;
    requireCheck(!enabled || state === "absent", "This grant was already withdrawn");
    const request: AccountProChange = {
      operationId: targets[slot - 1]![enabled ? 1 : 2], channel: "alpha", subjectUserId: id, expectedEmail: email,
      actorUserId: actor, enabled, validFrom: enabled ? now.toISOString() : "2026-12-26T00:00:00.000Z",
      validUntil: until, reason: input.reason,
    };
    const plan = await manageAccountPro(pool, request, { databaseUrl, channel: "alpha" });
    requireCheck(plan.state === "planned" && (enabled ? plan.previous === null : plan.previous?.revision === "1" && plan.previous.validUntil === until),
      "An entitlement changed while planning");
    changes.push({ request, approval: plan.planSha256 });
  }
  if (apply) {
    for (const { request, approval } of changes)
      await manageAccountPro(pool, request, { databaseUrl, channel: "alpha", execute: true, approval });
    const after = await accounts(pool);
    requireCheck(after.every(row => enabled ? row.state === "active" : row.state !== "active"), "Readback differs");
  }
  return `${input.mode} ${input.change}: ${changes.length} changes, ${before.length} accounts checked, expiry ${until}`;
}

async function main(env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const source = alphaTestProConfig(env);
  const input = dispatch.parse(JSON.parse(await readFile(env.GITHUB_EVENT_PATH!, "utf8")).inputs);
  const journal = prepareRuntimeDatabase(source, env);
  let url = "";
  return withRuntimeDatabase(source, env, journal, {
    planetScale: planetScaleClient({ organization: env.PLANETSCALE_ORG!, tokenId: env.PLANETSCALE_SERVICE_TOKEN_ID!, token: env.PLANETSCALE_SERVICE_TOKEN! }),
    createPool: target => createMigrationPool(target, { role: "postgres", maxConnections: 1, applicationName: "zeros-alpha-test-pro" }),
    verifyDatabaseRoute: async target => { url = target; },
    save: async value => {
      await mkdir(path.dirname(journalPath), { recursive: true, mode: 0o700 });
      await writeFile(journalPath, JSON.stringify(value) + "\n", { mode: 0o600 });
    },
    signal,
  }, pool => changeTestPro(pool, url, input));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cancellation = new AbortController(), cancel = () => cancellation.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  void main(process.env, cancellation.signal).then(result => console.log(result)).catch(error => {
    console.error(error instanceof PromotionError ? error.message : "Test access check failed. Details withheld.");
    process.exitCode = 1;
  });
}
