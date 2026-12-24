import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AlphaTestStaffError, changeAlphaTestStaff, type AlphaTestStaffResult } from "../../apps/control-plane/src/alpha-test-staff.js";
import { createMigrationPool } from "../../apps/control-plane/src/db.js";
import { planetScaleClient, type PlanetScaleRequest } from "../../apps/control-plane/src/manage-release-migration.js";
import { PromotionError, releaseSource, requireCheck } from "./contracts";
import { prepareRuntimeDatabase, withRuntimeDatabase, type RuntimeDatabaseJournal } from "./runtime-database";

const JOURNAL = ".context/release/alpha-test-staff.json";
type Pool = ReturnType<typeof createMigrationPool>;

export function alphaTestStaffConfig(env: NodeJS.ProcessEnv) {
  const source = releaseSource(env), { repository, sourceSha, branch } = source;
  const input = z.object({ change: z.enum(["give", "take"]), mode: z.enum(["look", "apply"]) }).safeParse({ change: env.TEST_STAFF_CHANGE, mode: env.TEST_STAFF_MODE });
  requireCheck(input.success && source.channel === "alpha" && env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REF === "refs/heads/main" &&
    env.GITHUB_WORKFLOW_SHA === sourceSha && env.GITHUB_WORKFLOW_REF === `${repository}/.github/workflows/alpha-test-staff.yml@refs/heads/main`,
  "Only this workflow, started by hand from main, changes the test accounts' role");
  return { ...input.data, source: {
    channel: "alpha" as const, repository, workflowSha: sourceSha, branch, runId: env.GITHUB_RUN_ID!, runAttempt: Number(env.GITHUB_RUN_ATTEMPT),
    // The short login's record belongs to releases of the cloud runtime. This run releases none, so both name this source alone.
    action: "publish" as const, expectedCpSha: sourceSha, expectedRuntimeSha256: "0".repeat(64),
  } };
}

/** The database login is made for this run, ends with it, and by itself after an hour. */
export async function alphaTestStaffMain(env: NodeJS.ProcessEnv, options: {
  planetScale?: PlanetScaleRequest; createPool?: (url: string) => Pool; save?: (journal: RuntimeDatabaseJournal) => Promise<void>; signal?: AbortSignal;
} = {}): Promise<{ change: "give" | "take"; mode: "look" | "apply"; result: AlphaTestStaffResult }> {
  const { change, mode, source } = alphaTestStaffConfig(env), journal = prepareRuntimeDatabase(source, env);
  let url = "";
  const result = await withRuntimeDatabase(source, env, journal, {
    planetScale: options.planetScale ?? planetScaleClient({ organization: env.PLANETSCALE_ORG!, tokenId: env.PLANETSCALE_SERVICE_TOKEN_ID!, token: env.PLANETSCALE_SERVICE_TOKEN! }),
    createPool: options.createPool ?? (target => createMigrationPool(target, { role: "postgres", maxConnections: 1, applicationName: "zeros-alpha-test-staff" })),
    verifyDatabaseRoute: async target => { url = target; },
    save: options.save ?? (async value => { await mkdir(path.dirname(JOURNAL), { recursive: true, mode: 0o700 }); await writeFile(JOURNAL, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 }); }),
    ...(options.signal ? { signal: options.signal } : {}),
  }, async pool => {
    try { return await changeAlphaTestStaff(pool, url, change, mode === "apply"); }
    catch (error) { throw error instanceof AlphaTestStaffError ? new PromotionError(error.message) : error; }
  });
  return { change, mode, result };
}

export function alphaTestStaffReport({ change, mode, result }: Awaited<ReturnType<typeof alphaTestStaffMain>>): string {
  const role = (value: string | null) => value ?? "no role";
  return [...result.map(({ email, before, now }) => mode === "look" ? `${email}: ${role(now)}, would get ${change === "give" ? "developer" : "no role"}` : `${email}: ${role(before)} -> ${role(now)}, read back`),
    ...(result.every(({ now }) => now === null) ? ["Both without role."] : [])].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cancellation = new AbortController(), cancel = () => cancellation.abort();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  void alphaTestStaffMain(process.env, { signal: cancellation.signal }).then(done => console.log(alphaTestStaffReport(done))).catch(error => {
    console.error(error instanceof PromotionError ? error.message : "Changing the test accounts' role failed; details withheld.");
    process.exitCode = 1;
  });
}
