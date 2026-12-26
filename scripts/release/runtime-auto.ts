import { PromotionError, requireCheck, SHA, type Channel } from "./contracts";
import { REQUIRED_CI, requiredCIEvidence, waitForRequiredCI } from "./ci";
import { RuntimeLiveIdentity, type RuntimeReleaseConfig } from "./runtime-contracts";
import { identityPin } from "./runtime-identity";
import type { RuntimeRelease } from "../../apps/control-plane/src/cloud/runtime-release";

export type RuntimeAutoPlan = { action: "skip"; reason: "cloud_disabled" | "unchanged" | "current" } | {
  action: "publish" | "promote"; reason: "unqualified" | "inputs_changed" | "qualification_changed" | "promotion";
  expected_cp_sha: string; expected_runtime_sha256: string; source_sha?: string; runtime_sha256?: string;
  alpha_run_id?: string; alpha_run_attempt?: string; alpha_receipt?: string;
};
export type RuntimeAutoDependencies = {
  identity(channel: Channel): Promise<unknown>;
  ancestor(before: string, after: string): Promise<boolean>;
  changes(before: string, after: string): Promise<string[]>;
  published(proof: RuntimeRelease["qualification"]): Promise<boolean>;
  alphaReceipt(sourceSha: string): Promise<{ release: RuntimeRelease; fingerprint: string }>;
};
/** This release would not take Alpha's runtime along. Known, unlike a service that can't answer now. */
export class RuntimeLeftBehindError extends PromotionError {}
function requireAlong(value: unknown, message: string): asserts value {
  if (!value) throw new RuntimeLeftBehindError(message);
}
const qualificationChanged = (files: string[]) => files.some(file => file.startsWith("apps/control-plane/") || file.startsWith("packages/protocol/"));

/** `ahead`: before the hosted promotion, so the destination still serves its previous release. */
export async function resolveRuntimeRelease(input: { channel: Channel; sourceSha: string; cloudEnabled: boolean; ahead?: boolean },
  deps: RuntimeAutoDependencies): Promise<RuntimeAutoPlan> {
  requireCheck(SHA.test(input.sourceSha), "Automatic runtime source must be immutable");
  if (!input.cloudEnabled) return { action: "skip", reason: "cloud_disabled" };
  const { runtimeSourcePaths } = await import("../../apps/cloud-worker/scripts/package-runtime.mjs");
  const raw = await deps.identity(input.channel), identity = RuntimeLiveIdentity.parse(raw), current = identityPin(raw);
  requireCheck(identity.channel === input.channel && (input.ahead || identity.sourceSha === input.sourceSha),
    "Hosted destination differs from this release; runtime resolution refused");
  const expected = { expected_cp_sha: input.sourceSha, expected_runtime_sha256: current.sha256 };
  if (input.channel === "alpha") {
    const publish = (reason: "unqualified" | "inputs_changed" | "qualification_changed"): RuntimeAutoPlan =>
      ({ action: "publish", reason, ...expected, source_sha: input.sourceSha });
    if (!current.release) return publish("unqualified");
    requireCheck(await deps.ancestor(current.release.sourceSha, input.sourceSha), "Alpha runtime is newer than or unrelated to this release");
    const files = await deps.changes(current.release.sourceSha, input.sourceSha);
    if (runtimeSourcePaths(files).length) return publish("inputs_changed");
    // Promotion compares the entire CP/protocol trees with the qualifying source.
    if (qualificationChanged(files)) return publish("qualification_changed");
    if (!await deps.published(current.release.qualification)) return publish("unqualified");
    return { action: "skip", reason: "unchanged" };
  }
  // Keep the destination's own Alpha-qualified pin when this release has the same
  // archive inputs and CP/protocol trees as that pin's source. Alpha moves on many
  // times a day, so later pushes to a release branch cannot match its live pin.
  if (current.release && await deps.ancestor(current.release.sourceSha, input.sourceSha)) {
    const files = await deps.changes(current.release.sourceSha, input.sourceSha);
    if (!runtimeSourcePaths(files).length && !qualificationChanged(files) && await deps.published(current.release.qualification))
      return { action: "skip", reason: "current" };
  }
  const { release, fingerprint } = await verifiedAlphaRuntime(input.sourceSha, deps);
  const proof = release.qualification;
  return { action: "promote", reason: "promotion", ...expected, runtime_sha256: release.sha256,
    alpha_run_id: proof.runId, alpha_run_attempt: String(proof.runAttempt), alpha_receipt: fingerprint };
}

/** A repair can prove this candidate even while the destination is unreachable. */
export async function verifiedAlphaRuntime(sourceSha: string, deps: RuntimeAutoDependencies) {
  const { runtimeSourcePaths } = await import("../../apps/cloud-worker/scripts/package-runtime.mjs");
  const { release, fingerprint } = await deps.alphaReceipt(sourceSha);
  requireAlong(await deps.ancestor(release.sourceSha, sourceSha), "Alpha runtime is newer than or unrelated to this release");
  const files = await deps.changes(release.sourceSha, sourceSha);
  requireAlong(!runtimeSourcePaths(files).length && !qualificationChanged(files),
    "Alpha runtime inputs or qualifying code differ from this release");
  const proof = release.qualification;
  requireAlong(await deps.published(proof), "Alpha publication has not succeeded for this release");
  return { release, fingerprint };
}

export async function waitForRuntimeCI(config: Pick<RuntimeReleaseConfig, "repository" | "workflowSha" | "sourceSha">,
  read: (path: string) => Promise<unknown>, options: Parameters<typeof waitForRequiredCI>[1] = {}) {
  const sources = [...new Set([config.workflowSha, config.sourceSha].filter((sha): sha is string => !!sha))];
  requireCheck(sources.every(sha => SHA.test(sha)), "Runtime CI source is invalid");
  const checks = sources.flatMap(sourceSha => REQUIRED_CI.map(workflow => ({ sourceSha, workflow, name: `${sourceSha}/${workflow.name}`, file: workflow.file })));
  return waitForRequiredCI(() => Promise.all(checks.map(async check => ({
    ...requiredCIEvidence({ repository: config.repository, sourceSha: check.sourceSha }, check.workflow.file, check.workflow.name,
      await read(`/actions/workflows/${check.file}/runs?head_sha=${check.sourceSha}&per_page=100`)), workflow: check.name,
  }))), { failFast: true, ...options }, checks);
}
