import { PromotionError, requireCheck, SHA, type Channel } from "./contracts";
import { REQUIRED_CI, requiredCIEvidence, waitForRequiredCI } from "./ci";
import { RuntimeLiveIdentity, type RuntimeReleaseConfig } from "./runtime-contracts";
import { identityPin } from "./runtime-identity";
import { runtimeJson } from "./runtime-proof";
import type { RuntimeRelease } from "../../apps/control-plane/src/cloud/runtime-release";

export type RuntimeAutoPlan = { action: "skip"; reason: "cloud_disabled" | "unchanged" | "current" | "kept" } | {
  action: "publish" | "promote"; reason: "unqualified" | "inputs_changed" | "qualification_changed" | "promotion";
  expected_cp_sha: string; expected_runtime_sha256: string; source_sha?: string; runtime_sha256?: string;
  alpha_run_id?: string; alpha_run_attempt?: string;
};
export type RuntimeAutoDependencies = {
  identity(channel: Channel): Promise<unknown>;
  ancestor(before: string, after: string): Promise<boolean>;
  changes(before: string, after: string): Promise<string[]>;
  published(proof: RuntimeRelease["qualification"]): Promise<boolean>;
  /** Whether the worker contract at this source is one the release tree keeps, so CI replays it against this control plane. */
  keptContract(sourceSha: string): Promise<boolean>;
};
/** This release would not take Alpha's runtime along. Known, unlike a service that can't answer now. */
export class RuntimeLeftBehindError extends PromotionError {}
function requireAlong(value: unknown, message: string): asserts value {
  if (!value) throw new RuntimeLeftBehindError(message);
}
const qualificationChanged = (files: string[]) => files.some(file => file.startsWith("apps/control-plane/") || file.startsWith("packages/protocol/"));

/** `ahead`: before the hosted promotion, so the destination still serves its previous release. `keepFor`: the one release
 * whose destination may keep its current runtime. */
export async function resolveRuntimeRelease(input: { channel: Channel; sourceSha: string; cloudEnabled: boolean; ahead?: boolean; keepFor?: string | undefined },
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
  const alphaRaw = await deps.identity("alpha"), alphaIdentity = RuntimeLiveIdentity.parse(alphaRaw), alpha = identityPin(alphaRaw);
  requireAlong(alphaIdentity.channel === "alpha" && alpha.release, "Alpha has no qualified runtime; publish and qualify Alpha before releasing");
  const related = await deps.ancestor(alpha.release.sourceSha, input.sourceSha);
  const files = related ? await deps.changes(alpha.release.sourceSha, input.sourceSha) : [];
  if (!related || runtimeSourcePaths(files).length || qualificationChanged(files)) {
    // Alpha has moved past this release's code, so nothing current qualifies it. The destination
    // may keep its own published pin when CI replays its worker contract against this control
    // plane (released-clients.integration.test.ts); the new backend gates any newer configuration
    // on that runtime's advertised features. Those features then stay off, so it is never the default.
    if (current.release && await deps.published(current.release.qualification) && await deps.keptContract(current.release.sourceSha)) {
      if (input.keepFor === input.sourceSha) return { action: "skip", reason: "kept" };
      throw new RuntimeLeftBehindError(`${input.channel} would keep its current cloud runtime, because Alpha's was not qualified from this release's code. ` +
        "Release the commit that Alpha serves, or set ZEROS_RUNTIME_KEEP_FOR to this release's commit to keep it");
    }
    throw new RuntimeLeftBehindError(related ? "Alpha runtime inputs or qualifying code differ from this release; publish and qualify the matching Alpha source"
      : "Alpha runtime is newer than or unrelated to this release");
  }
  requireAlong(await deps.published(alpha.release.qualification), "Alpha publication has not succeeded; qualify Alpha before releasing");
  if (current.release && runtimeJson(current.release) === runtimeJson(alpha.release)) return { action: "skip", reason: "current" };
  const proof = alpha.release.qualification;
  return { action: "promote", reason: "promotion", ...expected, runtime_sha256: alpha.sha256,
    alpha_run_id: proof.runId, alpha_run_attempt: String(proof.runAttempt) };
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
