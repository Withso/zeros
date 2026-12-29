import { createHash } from "node:crypto";
import { z } from "zod";
import { RuntimeCanaryReceiptSchema, RuntimeReleaseSchema, type RuntimeRelease } from "../../apps/control-plane/src/cloud/runtime-release";
import { requireCheck, SHA } from "./contracts";
import { RuntimeBuildSchema, RuntimeQualification, LegacyRuntimeQualification, RuntimePublication, RuntimePublicationIntent,
  type RuntimeManifest, type RuntimeReleaseConfig, type RuntimeReleaseReceipt } from "./runtime-contracts";
import type { ReleaseCanary } from "./runtime-canary";
import { alphaRuntimeWorkflow, runtimeJobNames } from "./runtime-caller";

export function runtimeJson(value: unknown): string {
  const sorted = (entry: unknown): unknown => Array.isArray(entry) ? entry.map(sorted) : entry && typeof entry === "object"
    ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, sorted(item)])) : entry;
  return JSON.stringify(sorted(value)) + "\n";
}
export const runtimeJsonSha256 = (value: unknown) => createHash("sha256").update(runtimeJson(value)).digest("hex");

export function qualifiedRuntime(config: RuntimeReleaseConfig, manifest: RuntimeManifest, canary: ReleaseCanary,
  value: unknown, cleanup: { deleted: true; workspaceId: string | null }): LegacyRuntimeQualification {
  const parsed = RuntimeCanaryReceiptSchema.safeParse(value);
  requireCheck(config.channel === "alpha" && parsed.success, "Runtime qualification receipt is invalid");
  const receipt = parsed.data, claims = canary.claims;
  requireCheck(receipt.cpSourceSha === config.expectedCpSha && receipt.previousRuntimeSha256 === config.expectedRuntimeSha256 &&
    receipt.runId === config.runId && receipt.runAttempt === config.runAttempt && receipt.grantId === claims.jti &&
    receipt.runtimeSha256 === manifest.sha256 && receipt.sourceSha === manifest.sourceSha &&
    claims.runtimeSha256 === manifest.sha256 && claims.sourceSha === manifest.sourceSha &&
    receipt.creatorUserId === claims.creatorUserId && receipt.organizationId === claims.organizationId && receipt.repositoryId === claims.repositoryId &&
    cleanup.deleted === true && cleanup.workspaceId === receipt.workspaceId &&
    Date.parse(receipt.completedAt) >= claims.iat * 1000 - 30_000 && Date.parse(receipt.completedAt) <= Date.now() + 30_000,
    "Runtime qualification does not prove this exact candidate and cleanup");
  const release = RuntimeReleaseSchema.parse({ version: 1, sha256: manifest.sha256, sourceSha: manifest.sourceSha, sourceSha256: manifest.sourceSha256,
    qualification: { channel: "alpha", runId: config.runId, runAttempt: config.runAttempt,
      completedAt: receipt.completedAt, receiptSha256: runtimeJsonSha256(receipt), deleted: true } });
  return LegacyRuntimeQualification.parse({ version: 1, repository: config.repository, workflowSha: config.workflowSha, manifest, receipt, release });
}

export function prepareRuntimePublication(config: RuntimeReleaseConfig, manifest: RuntimeManifest) {
  requireCheck(config.channel === "alpha" && config.action !== "promote" && manifest.repository === config.repository &&
    (config.action !== "publish" || manifest.sourceSha === config.sourceSha), "Alpha publication intent does not match its source");
  const intent = RuntimePublicationIntent.parse({ version: 1, channel: "alpha", action: config.action, repository: config.repository,
    workflowSha: config.workflowSha, runId: config.runId, runAttempt: config.runAttempt, cpSourceSha: config.expectedCpSha,
    previousRuntimeSha256: config.expectedRuntimeSha256, manifest, verifiedAt: new Date().toISOString() });
  // The compatible pin metadata binds an intent; only the terminal publication proof grants promotion authority.
  const release = RuntimeReleaseSchema.parse({ version: 1, sha256: manifest.sha256, sourceSha: manifest.sourceSha, sourceSha256: manifest.sourceSha256,
    qualification: { channel: "alpha", runId: config.runId, runAttempt: config.runAttempt, completedAt: intent.verifiedAt,
      receiptSha256: runtimeJsonSha256(intent), deleted: true } });
  return { intent, release };
}

export function assertRuntimePublication(record: RuntimePublication): void {
  const { intent, receipt, release, manifest } = record, proof = release.qualification;
  requireCheck(record.repository === intent.repository && record.repository === receipt.repository && record.repository === manifest.repository &&
    record.workflowSha === intent.workflowSha && record.workflowSha === receipt.workflowSha && runtimeJson(intent.manifest) === runtimeJson(manifest) &&
    receipt.channel === "alpha" && receipt.action === intent.action && receipt.runId === intent.runId && receipt.runAttempt === intent.runAttempt &&
    receipt.cpSourceSha === intent.cpSourceSha && receipt.previousRuntimeSha256 === intent.previousRuntimeSha256 &&
    runtimeJson(receipt.runtime) === runtimeJson(release) && release.sha256 === manifest.sha256 && release.sourceSha === manifest.sourceSha &&
    release.sourceSha256 === manifest.sourceSha256 && proof.runId === intent.runId && proof.runAttempt === intent.runAttempt &&
    proof.completedAt === intent.verifiedAt && proof.receiptSha256 === runtimeJsonSha256(intent) &&
    Date.parse(receipt.completedAt) >= Date.parse(intent.verifiedAt) && Date.parse(receipt.completedAt) <= Date.now() + 30_000,
    "Alpha publication does not prove the exact intent and successful pin/deploy receipt");
}

export function completeRuntimePublication(prepared: ReturnType<typeof prepareRuntimePublication>, receipt: RuntimeReleaseReceipt): RuntimePublication {
  const { intent, release } = prepared;
  const record = RuntimePublication.parse({ version: 2, repository: intent.repository, workflowSha: intent.workflowSha,
    manifest: intent.manifest, intent, receipt, release });
  assertRuntimePublication(record);
  return record;
}

export const WorkflowRun = z.object({ id: z.number().int().positive(), run_attempt: z.number().int().positive(),
  head_sha: z.string(), head_branch: z.string(), path: z.string(), event: z.string(),
  status: z.enum(["queued", "in_progress", "completed", "waiting", "pending", "requested"]), conclusion: z.string().nullable(),
  repository: z.object({ full_name: z.string() }), head_repository: z.object({ full_name: z.string() }) });
export const Jobs = z.object({ total_count: z.number().int().min(0).max(100), jobs: z.array(z.object({
  run_id: z.number(), run_attempt: z.number().optional(), head_sha: z.string(), name: z.string(), status: z.string(), conclusion: z.string().nullable(),
  steps: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })),
})) });

export function assertRuntimeBuildProducer(config: Pick<RuntimeReleaseConfig, "runId" | "runAttempt" | "workflowSha" | "workflowFile">, value: unknown): void {
  const jobs = Jobs.safeParse(value);
  requireCheck(jobs.success && jobs.data.total_count === jobs.data.jobs.length && jobs.data.jobs.filter(job =>
    String(job.run_id) === config.runId && (job.run_attempt === undefined || job.run_attempt === config.runAttempt) && job.head_sha === config.workflowSha &&
    runtimeJobNames(config.workflowFile ?? "runtime-release.yml", "build").includes(job.name) && job.status === "completed" && job.conclusion === "success" &&
    ["Build exact runtime", "Save runtime archive"].every(name => job.steps.some(step => step.name === name && step.conclusion === "success"))).length === 1,
    "Runtime archive lacks its successful exact-attempt publication producer");
}

export async function runtimePublicationAttempt(repository: string, proof: Pick<RuntimeRelease["qualification"], "runId" | "runAttempt">,
  read: (path: string) => Promise<unknown>): Promise<{ workflowSha: string } | null> {
  requireCheck(/^[1-9][0-9]{0,19}$/.test(proof.runId) && Number.isSafeInteger(proof.runAttempt) && proof.runAttempt > 0 && proof.runAttempt <= 10_000,
    "Runtime publication reference is invalid");
  const run = WorkflowRun.safeParse(await read(`/actions/runs/${proof.runId}/attempts/${proof.runAttempt}`));
  const workflowFile = run.success ? alphaRuntimeWorkflow(run.data.path, run.data.event) : undefined;
  requireCheck(run.success && String(run.data.id) === proof.runId && run.data.run_attempt === proof.runAttempt &&
    SHA.test(run.data.head_sha) && run.data.head_branch === "main" && workflowFile &&
    run.data.repository.full_name === repository && run.data.head_repository.full_name === repository,
    "Runtime qualification has no trusted Alpha workflow attempt");
  if (run.data.status !== "completed" || run.data.conclusion !== "success") return null;
  const jobs = Jobs.safeParse(await read(`/actions/runs/${proof.runId}/attempts/${proof.runAttempt}/jobs?per_page=100`));
  requireCheck(jobs.success && jobs.data.jobs.length === jobs.data.total_count, "Runtime publication jobs are incomplete");
  if (jobs.data.jobs.filter(job => job.run_id === run.data.id && (job.run_attempt === undefined || job.run_attempt === proof.runAttempt) &&
    job.head_sha === run.data.head_sha && runtimeJobNames(workflowFile, "release").includes(job.name) &&
    job.status === "completed" && job.conclusion === "success" &&
    ["Qualify and pin runtime", "Save runtime receipt"].every(name => job.steps.some(step => step.name === name && step.conclusion === "success"))).length !== 1) return null;
  assertRuntimeBuildProducer({ runId: proof.runId, runAttempt: proof.runAttempt, workflowSha: run.data.head_sha, workflowFile }, jobs.data);
  return { workflowSha: run.data.head_sha };
}

export async function verifyRuntimeQualification(config: RuntimeReleaseConfig, manifest: RuntimeManifest, value: unknown, deps: {
  read(path: string): Promise<unknown>;
  artifact(runId: string, attempt: number): Promise<unknown>;
  buildArtifact(runId: string, attempt: number): Promise<unknown>;
  mainSource(sourceSha: string): Promise<void>;
  sameControlPlane(left: string, right: string): Promise<boolean>;
  alphaCurrent(sha256: string): Promise<void>;
}, pinnedPrevious?: RuntimeRelease): Promise<RuntimeQualification> {
  const parsed = RuntimeQualification.safeParse(value);
  requireCheck(parsed.success, "Retained runtime qualification is invalid");
  const record = parsed.data, proof = record.release.qualification, receipt = record.receipt;
  requireCheck(record.repository === config.repository && runtimeJson(record.manifest) === runtimeJson(manifest) &&
    record.release.sha256 === manifest.sha256 && record.release.sourceSha === manifest.sourceSha && record.release.sourceSha256 === manifest.sourceSha256,
    "Retained Alpha qualification does not match this archive");
  if (record.version === 1) {
    const legacy = record.receipt;
    requireCheck(legacy.runtimeSha256 === manifest.sha256 && legacy.sourceSha === manifest.sourceSha && legacy.runId === proof.runId && legacy.runAttempt === proof.runAttempt &&
      runtimeJsonSha256(legacy) === proof.receiptSha256 && legacy.completedAt === proof.completedAt, "Retained Alpha qualification does not match this archive");
  } else assertRuntimePublication(record);
  if (config.action === "rollback") {
    // The prior pin's receipt hash remains authoritative after GitHub artifacts expire.
    const pinned = RuntimeReleaseSchema.safeParse(pinnedPrevious);
    requireCheck(config.channel !== "alpha" && pinned.success && runtimeJson(pinned.data) === runtimeJson(record.release),
      "Rollback qualification differs from the channel's recorded previous pin");
    requireCheck(await deps.sameControlPlane(receipt.cpSourceSha, config.expectedCpSha), "Destination control-plane code differs from the previous runtime qualification");
    return record;
  }
  requireCheck(config.action === "promote" && config.channel !== "alpha" && record.version === 2 && record.receipt.action === "publish" &&
    record.intent.action === "publish" && config.runtimeSha256 === manifest.sha256 && config.alphaRunId === proof.runId && config.alphaRunAttempt === proof.runAttempt,
    "New promotions require the exact successful Alpha publication attempt; rollback and legacy gate0 receipts do not qualify");
  const producer = await runtimePublicationAttempt(config.repository, proof, deps.read);
  requireCheck(producer?.workflowSha === record.workflowSha, "Runtime qualification has no successful trusted Alpha workflow attempt");
  const build = RuntimeBuildSchema.safeParse(await deps.buildArtifact(proof.runId, proof.runAttempt));
  requireCheck(build.success && build.data.repository === config.repository && build.data.workflowSha === record.workflowSha &&
    build.data.runId === proof.runId && build.data.runAttempt === proof.runAttempt && runtimeJson(build.data.manifest) === runtimeJson(manifest),
    "Runtime qualification differs from its exact publication build artifact");
  await deps.mainSource(record.workflowSha);
  if (manifest.sourceSha !== record.workflowSha) await deps.mainSource(manifest.sourceSha);
  const artifact = RuntimeQualification.safeParse(await deps.artifact(proof.runId, proof.runAttempt));
  requireCheck(artifact.success && runtimeJson(artifact.data) === runtimeJson(record), "Runtime qualification differs from its trusted workflow artifact");
  requireCheck(await deps.sameControlPlane(receipt.cpSourceSha, config.expectedCpSha), "Destination control-plane code differs from Alpha qualification; qualify against the matching code before promotion");
  await deps.alphaCurrent(manifest.sha256);
  return record;
}
