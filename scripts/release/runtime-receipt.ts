import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { HostedReceipt, requireCheck, SHA } from "./contracts";
import { command } from "./io";
import { readRuntimeJson } from "./runtime-artifacts";
import { RuntimeBuildSchema, RuntimePublication, RuntimeReleaseReceiptSchema, type RuntimePin } from "./runtime-contracts";
import { assertRuntimePublication, Jobs, runtimeJson, runtimeJsonSha256, runtimePublicationAttempt, WorkflowRun } from "./runtime-proof";

const missing = "No verified Alpha receipt from the last 90 days for this commit. Release a commit that Alpha served successfully.";
const latest = "The latest attempt of this Alpha run must succeed. Release a later commit that passed Alpha. Only if Alpha still serves this commit, rerun the entire Alpha workflow and check again.";
const buildMissing = "The Alpha build proof is missing or expired. GitHub keeps it for 30 days. Publish and qualify a fresh Alpha build.";
const trusted = "The receipt must come from this repository's Alpha release on main for the exact commit.";
const runs = z.object({ total_count: z.number().int().max(100), workflow_runs: z.array(WorkflowRun) });
const artifacts = z.object({ total_count: z.number().int().max(100), artifacts: z.array(z.object({
  id: z.number().int().positive(), name: z.string(), expired: z.boolean(), created_at: z.string().datetime(),
  workflow_run: z.object({ id: z.number(), head_sha: z.string() }),
})) });
type Run = z.infer<typeof WorkflowRun>;
type Options = {
  repository: string; sourceSha: string; token: string;
  read(path: string): Promise<unknown>;
  verifyBuild?: boolean;
  download?(id: number, name: string, file: string): Promise<unknown>;
};

function checkRun(run: Run, repository: string, sha: string) {
  requireCheck(run.path === ".github/workflows/release-alpha.yml" && run.event === "push" && run.head_branch === "main" &&
    run.repository.full_name === repository && run.head_repository.full_name === repository && run.head_sha === sha, trusted);
  requireCheck(run.status === "completed" && run.conclusion === "success", latest);
}
function fresh(date: string, days: number) {
  const elapsed = Date.now() - Date.parse(date);
  return elapsed >= -30_000 && elapsed <= days * 86_400_000;
}

async function evidence(run: Run, options: Options) {
  const path = `/actions/runs/${run.id}/artifacts?per_page=100`;
  async function list() {
    const page = artifacts.parse(await options.read(path));
    requireCheck(page.artifacts.length === page.total_count, missing);
    return page.artifacts;
  }
  const files = await list();
  const ids: number[] = [];
  function find(name: string, build = false) {
    const matches = files.filter(file => file.name === name), file = matches[0];
    requireCheck(matches.length === 1 && file && !file.expired && file.workflow_run.id === run.id &&
      file.workflow_run.head_sha === run.head_sha && fresh(file.created_at, build ? 30 : 90), build ? buildMissing : missing);
    ids.push(file.id);
    return file;
  }
  async function json(name: string, file: string) {
    find(name, file === "runtime-build.json");
    if (options.download) return options.download(run.id, name, file);
    const directory = await mkdtemp(join(tmpdir(), "zeros-alpha-receipt-"));
    try {
      await command("gh", ["run", "download", String(run.id), "--repo", options.repository, "--name", name, "--dir", directory],
        { env: { PATH: process.env.PATH, HOME: process.env.HOME, GH_TOKEN: options.token }, timeout: file === "runtime-build.json" ? 180_000 : 60_000 });
      return await readRuntimeJson(join(directory, file));
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  // Hosted artifacts can be overwritten by a rerun. Fence name-based downloads with immutable IDs.
  async function confirm() {
    const after = await list();
    requireCheck(ids.every(id => after.some(file => file.id === id && !file.expired)), missing);
    const current = WorkflowRun.parse(await options.read(`/actions/runs/${run.id}`));
    checkRun(current, options.repository, run.head_sha);
    requireCheck(current.id === run.id && current.run_attempt === run.run_attempt, latest);
    return ids;
  }
  return { json, find, confirm };
}

/** Only the hosted receipt predates the worker step. It identifies the worker for an explicit skip. */
export async function readAlphaReceipt(options: Options) {
  const { repository, sourceSha, read } = options;
  requireCheck(SHA.test(sourceSha), trusted);
  const page = runs.parse(await read(`/actions/workflows/release-alpha.yml/runs?head_sha=${sourceSha}&branch=main&event=push&per_page=100`));
  const run = page.workflow_runs.sort((a, b) => b.id - a.id || b.run_attempt - a.run_attempt)[0];
  requireCheck(run && page.total_count === page.workflow_runs.length, missing);
  checkRun(run, repository, sourceSha);
  const jobs = Jobs.parse(await read(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`));
  requireCheck(jobs.total_count === jobs.jobs.length, latest);
  const succeeded = (name: string, step?: string, conclusion = "success") => jobs.jobs.filter(job =>
    job.run_id === run.id && job.run_attempt === run.run_attempt && job.head_sha === sourceSha &&
    job.name === "Alpha publication / " + name && job.status === "completed" && job.conclusion === conclusion &&
    (!step || job.steps.some(s => s.name === step && s.conclusion === "success"))).length === 1;
  requireCheck(succeeded("Hosted promotion (alpha) / Hosted mutation", "Save success receipt") &&
    succeeded("Resolve cloud runtime", "Resolve exact runtime") && succeeded("Publish Alpha feed"), latest);
  const kept = succeeded("Cloud runtime", undefined, "skipped");
  requireCheck(kept !== succeeded("Cloud runtime / Runtime release transaction", "Save runtime receipt"), latest);

  const own = await evidence(run, options);
  const hosted = HostedReceipt.parse(await own.json(`hosted-promotion-alpha-${sourceSha}`, "hosted-receipt.json"));
  const { backend } = hosted;
  requireCheck(hosted.runAttempt === String(run.run_attempt), latest);
  requireCheck(hosted.repository === repository && hosted.channel === "alpha" && hosted.branch === "main" &&
    hosted.sourceSha === sourceSha && hosted.runId === String(run.id) &&
    fresh(hosted.completedAt, 90) && backend.channel === "alpha" && backend.sourceSha === sourceSha &&
    backend.migrations.head === backend.migrations.expectedHead && backend.cloud.enabled && backend.cloud.state === "healthy", missing);

  const prior = kept ? RuntimeReleaseReceiptSchema.shape.runtime.omit({ version: true }).parse(backend.worker) : undefined;
  requireCheck(!kept || backend.workerQualified === true, missing);
  const producer = prior ? WorkflowRun.parse(await read(`/actions/runs/${prior.qualification.runId}`)) : run;
  checkRun(producer, repository, prior?.sourceSha ?? sourceSha);
  requireCheck(!prior || String(producer.id) === prior.qualification.runId && producer.run_attempt === prior.qualification.runAttempt, latest);
  const proof = { runId: String(producer.id), runAttempt: producer.run_attempt };
  const verified = await runtimePublicationAttempt(repository, proof, read);
  requireCheck(verified?.workflowSha === producer.head_sha, latest);
  const published = kept ? await evidence(producer, options) : own;
  const name = `runtime-release-${producer.id}-${producer.run_attempt}`;
  const receipt = RuntimeReleaseReceiptSchema.parse(await published.json(name, "runtime-receipt.json"));
  const publication = RuntimePublication.parse(await published.json(name, "runtime-qualification.json"));
  assertRuntimePublication(publication);
  requireCheck(receipt.repository === repository && receipt.action === "publish" && receipt.channel === "alpha" &&
    receipt.workflowSha === producer.head_sha && receipt.cpSourceSha === producer.head_sha && receipt.runtime.sourceSha === producer.head_sha &&
    receipt.runId === proof.runId && receipt.runAttempt === proof.runAttempt && fresh(receipt.completedAt, 90) &&
    runtimeJson(receipt) === runtimeJson(publication.receipt) && (!prior || runtimeJson({ version: 1, ...prior }) === runtimeJson(receipt.runtime)), missing);
  const archive = `runtime-archive-${producer.id}-${producer.run_attempt}`;
  // The large archive includes the manifest. Download it once before hosted changes, then
  // bind its immutable ID on every recheck. The runtime runner also verifies it before staging.
  if (options.verifyBuild) {
    const build = RuntimeBuildSchema.safeParse(await published.json(archive, "runtime-build.json"));
    requireCheck(build.success && build.data.repository === repository && build.data.workflowSha === producer.head_sha &&
      build.data.runId === proof.runId && build.data.runAttempt === proof.runAttempt &&
      runtimeJson(build.data.manifest) === runtimeJson(publication.manifest), buildMissing);
  } else published.find(archive, true);
  const ids = await own.confirm(), producerIds = kept ? await published.confirm() : ids;
  return { release: receipt.runtime, publication, fingerprint: runtimeJsonSha256({ hosted, publication, ids, producerIds }) };
}

export function requireCheckedReceipt(expected: string | undefined, digest: string, result: Awaited<ReturnType<typeof readAlphaReceipt>>) {
  requireCheck(expected === result.fingerprint && digest === result.release.sha256,
    "The Alpha release evidence changed after the initial check. Reconcile this release before retrying.");
}

/** Once the drain starts, the verified archive and qualification are already in destination storage. */
export function requireReceiptPin(release: RuntimePublication["release"], pin: RuntimePin) {
  const producer = pin.release?.qualification;
  requireCheck(pin.sha256 === release.sha256 && producer?.runId === release.qualification.runId &&
    producer.runAttempt === release.qualification.runAttempt, "The runtime pin differs from the checked Alpha publication");
}
