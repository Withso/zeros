import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMigrationPool } from "../../apps/control-plane/src/db.js";
import { planetScaleClient, type PlanetScaleRequest } from "../../apps/control-plane/src/manage-release-migration.js";
import { StaffOwnerBootstrapError, staffOwnerBootstrapConfig, prepareStaffOwnerBootstrap, readStaffOwnerBootstrapTarget, runStaffOwnerBootstrap,
  type StaffOwnerBootstrapConfig, type StaffOwnerBootstrapDeps, type StaffOwnerBootstrapJournal } from "./staff-owner-bootstrap";
import { githubClient } from "./github";
import { command, jsonClient, type Command } from "./io";

async function readJson(file: string, code: "configuration" | "intent"): Promise<unknown> {
  try {
    const handle = await open(file, "r");
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile() || metadata.size > 64 * 1024) throw new Error();
      const bytes = Buffer.alloc(64 * 1024 + 1);
      let size = 0;
      while (size < bytes.length) {
        const result = await handle.read(bytes, size, bytes.length - size, null);
        if (result.bytesRead === 0) break;
        size += result.bytesRead;
      }
      if (size > 64 * 1024) throw new Error();
      return JSON.parse(bytes.subarray(0, size).toString("utf8"));
    } finally {
      await handle.close();
    }
  } catch { throw new StaffOwnerBootstrapError(code); }
}

async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new StaffOwnerBootstrapError("journal");
  }
}

async function saveJournal(file: string, journal: StaffOwnerBootstrapJournal, initial = false) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(initial ? file : temporary, `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    if (!initial) await rename(temporary, file);
  } catch { throw new StaffOwnerBootstrapError("journal"); }
  finally { await rm(temporary, { force: true }).catch(() => undefined); }
}

/** The trusted workflow places this job in production-approval. Bind its actual
 * completion to this workflow/source/run/attempt, never an operator input flag. */
async function assertProductionApproval(config: StaffOwnerBootstrapConfig, env: NodeJS.ProcessEnv, fetcher?: typeof fetch) {
  try {
    const json = jsonClient(fetcher);
    const read = (route: string) => json(`https://api.github.com/repos/${config.repository}${route}`, { headers: {
      authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
    } });
    const attempt = Number(config.runAttempt), route = `/actions/runs/${config.runId}/attempts/${config.runAttempt}`;
    const run = await read(route);
    if (!Number.isSafeInteger(run.id) || String(run.id) !== config.runId || !Number.isSafeInteger(attempt) ||
      run.run_attempt !== attempt || run.head_sha !== config.sourceSha || run.head_branch !== config.branch ||
      run.path !== ".github/workflows/staff-owner-bootstrap.yml" || run.event !== "workflow_dispatch" ||
      run.repository?.full_name !== config.repository || run.repository?.fork !== false ||
      run.head_repository?.full_name !== config.repository || run.head_repository?.fork !== false || run.actor?.login !== env.GITHUB_ACTOR) throw new Error();
    const jobs: any[] = [], ids = new Set<number>();
    let total: number | undefined;
    for (let page = 1; page <= 10; page++) {
      const result = await read(`${route}/jobs?per_page=100&page=${page}`);
      if (!Number.isSafeInteger(result.total_count) || result.total_count < 0 || result.total_count > 1000 ||
        !Array.isArray(result.jobs) || result.jobs.length > 100 || total !== undefined && total !== result.total_count) throw new Error();
      total = result.total_count;
      for (const job of result.jobs) {
        if (!Number.isSafeInteger(job.id) || job.id <= 0 || ids.has(job.id)) throw new Error();
        ids.add(job.id); jobs.push(job);
      }
      if (jobs.length === total) break;
      if (jobs.length > total! || result.jobs.length < 100 || page === 10) throw new Error();
    }
    const matches = jobs.filter(job => job.name === "Approve Production staff owner bootstrap"), job = matches[0];
    if (matches.length !== 1 || job.run_id !== run.id || job.run_attempt !== attempt || job.head_sha !== config.sourceSha ||
      job.status !== "completed" || job.conclusion !== "success" || !Array.isArray(job.steps) ||
      !job.steps.some((step: any) => step.name === "Record the approved staff bootstrap" && step.status === "completed" && step.conclusion === "success")) throw new Error();
  } catch { throw new StaffOwnerBootstrapError("approval"); }
}

export async function staffOwnerBootstrapMain(args: string[], env: NodeJS.ProcessEnv, options: {
  cwd?: string; fetch?: typeof fetch; command?: Command; createPool?: StaffOwnerBootstrapDeps["createPool"]; signal?: AbortSignal;
} = {}): Promise<StaffOwnerBootstrapJournal> {
  if (args.length !== 1 || !["--prepare", "--run"].includes(args[0]) || !env.GITHUB_EVENT_PATH || !env.GH_TOKEN?.trim()) {
    throw new StaffOwnerBootstrapError("configuration");
  }
  const config = staffOwnerBootstrapConfig(env, await readJson(env.GITHUB_EVENT_PATH, "configuration"));
  const cwd = options.cwd ?? process.cwd(), directory = path.join(cwd, ".context/release");
  const intentPath = path.join(directory, `${config.channel}-staff-bootstrap-intent.json`), resultPath = path.join(directory, `${config.channel}-staff-bootstrap-result.json`);
  const runCommand = options.command ?? command, github = githubClient(config, env, { fetch: options.fetch, command: runCommand });
  let provider: PlanetScaleRequest | undefined;
  const planetScale: PlanetScaleRequest = (method, route, body) => {
    provider ??= planetScaleClient({ organization: config.organization, tokenId: env.PLANETSCALE_SERVICE_TOKEN_ID!,
      token: env.PLANETSCALE_SERVICE_TOKEN!, fetch: options.fetch });
    return provider(method, route, body);
  };
  const verifySource = async () => {
    try {
      if ((await runCommand("git", ["rev-parse", "HEAD"], { cwd })).trim() !== config.sourceSha) throw new Error();
      await github.assertRequiredChecks(); await github.assertCurrent();
      await assertProductionApproval(config, env, options.fetch);
    } catch (error) {
      if (error instanceof StaffOwnerBootstrapError) throw error;
      throw new StaffOwnerBootstrapError("source");
    }
  };
  if (args[0] === "--prepare") {
    await verifySource();
    if (await exists(intentPath) || await exists(resultPath)) throw new StaffOwnerBootstrapError("intent");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const journal = prepareStaffOwnerBootstrap(config);
    Object.assign(journal.target, await readStaffOwnerBootstrapTarget(config, planetScale));
    await saveJournal(intentPath, journal, true);
    return journal;
  }
  const artifactId = env.STAFF_BOOTSTRAP_INTENT_ARTIFACT_ID ?? "";
  if (!/^[1-9]\d*$/.test(artifactId) || !Number.isSafeInteger(Number(artifactId))) throw new StaffOwnerBootstrapError("intent");
  try {
    const artifact = await jsonClient(options.fetch)(`https://api.github.com/repos/${config.repository}/actions/artifacts/${artifactId}`, {
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (artifact.id !== Number(artifactId) || artifact.name !== `${config.channel}-staff-owner-intent-${config.runId}-${config.runAttempt}` ||
      artifact.expired !== false || String(artifact.workflow_run?.id) !== config.runId || artifact.workflow_run?.head_sha !== config.sourceSha ||
      artifact.workflow_run?.head_branch !== config.branch) throw new Error();
  } catch { throw new StaffOwnerBootstrapError("intent"); }
  const retained = await readJson(await exists(resultPath) ? resultPath : intentPath, "intent");
  return runStaffOwnerBootstrap(config, retained, {
    planetScale,
    createPool: options.createPool ?? (url => createMigrationPool(url, { role: "postgres", maxConnections: 1, applicationName: `zeros-${config.channel}-staff-bootstrap` })),
    verifySource, saveJournal: journal => saveJournal(resultPath, journal), signal: options.signal,
  });
}

export function staffOwnerBootstrapSummary(journal: StaffOwnerBootstrapJournal): string {
  if (!journal.staff) return "Production staff role-create intent prepared. No provider mutation.";
  if ("first" in journal.staff) {
    const { state, first, second } = journal.staff;
    if (state === "unchanged") return "Nothing to do.";
    if (first.nextRole === null) {
      return state === "planned" ? "Both accounts will lose their staff roles." : "Both staff roles were removed.";
    }
    const verb = state === "planned" ? "becomes" : "became";
    const owner = first.previousRole === first.nextRole ? "The first account is already a platform owner."
      : `The first account ${verb} platform owner.`;
    const developer = second.previousRole === second.nextRole ? "The second account is already a developer."
      : `The second account ${verb} a developer.`;
    return `${owner} ${developer}`;
  }
  return `Production staff ${journal.staff.state}. Temporary owner role absence verified.`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cancellation = new AbortController();
  const cancel = () => cancellation.abort();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  void staffOwnerBootstrapMain(process.argv.slice(2), process.env, { signal: cancellation.signal }).then(journal => {
    console.log(staffOwnerBootstrapSummary(journal));
  }).catch(error => {
    console.error(error instanceof StaffOwnerBootstrapError ? error.message : "Production staff bootstrap failed; details withheld.");
    process.exitCode = 1;
  }).finally(() => { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); });
}
