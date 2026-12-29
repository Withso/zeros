import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { PromotionError, releaseSource, requireCheck } from "./contracts";
import { CandidateSupersededError } from "./alpha-ci";
import { AlphaAdmissionReceipt, AlphaAdmissionRejectedError, AlphaDestinationUnavailableError, AlphaPublicationPendingError,
  alphaForwardOnlyMode } from "./alpha-frontier";

/** Another Alpha release's hosted promotion and runtime publication take about
 * 25 minutes; a destination unavailable for longer than this is red. */
const DESTINATION_WAIT_MS = 45 * 60_000;
/** GitHub counts this repository's requests by the hour, for every run together. A candidate that still waits has
 * changed nothing, so it outlasts that hour. */
const PROVIDER_WAIT_MS = 75 * 60_000;
/** Many candidates wait at once when runners are short, and their questions alone can use that hour up. */
const WAIT_PACE_MS = 60_000, FRESHNESS_MS = 3 * 60_000;
import { waitForRequiredCI } from "./ci";
import { githubClient } from "./github";
import { command, ProviderUnavailableError, sleep } from "./io";
import { alphaIdentity, requireAlphaRanFirst } from "./alpha-first";
import { migrationManifest } from "./source";

async function main() {
  const mode = process.argv[2];
  requireCheck(mode === "--wait" || mode === "--verify", "Usage: ci-cli.ts --wait|--verify [--alpha-first]");
  const source = releaseSource(process.env);
  requireCheck(process.argv.length <= 4 && (process.argv[3] === undefined || mode === "--verify" && process.argv[3] === "--alpha-first" && source.channel === "production"),
    "Alpha-first proof is available only with Production --verify --alpha-first");
  requireCheck((await command("git", ["rev-parse", "HEAD"])).trim() === source.sourceSha, "CI gate checkout differs from the event SHA");
  const github = githubClient(source, process.env);
  const expectedAlphaBarrier = source.channel === "alpha" && mode === "--wait" && process.env.GITHUB_JOB === "ci" &&
    process.env.GITHUB_WORKFLOW_REF?.includes("/.github/workflows/release-alpha.yml@");
  let refusedSince: number | undefined;
  const outlast = (error: unknown) => {
    if (!expectedAlphaBarrier || !(error instanceof ProviderUnavailableError)) throw error;
    refusedSince ??= Date.now();
    if (Date.now() - refusedSince >= PROVIDER_WAIT_MS) throw new PromotionError(`${error.message} It was refused for ${PROVIDER_WAIT_MS / 60_000} minutes.`);
  };
  const patiently = async <T>(read: () => Promise<T>): Promise<T> => {
    for (;;) {
      try { return await read(); } catch (error) { outlast(error); }
      await sleep(WAIT_PACE_MS);
    }
  };
  const automaticAlpha = source.channel === "alpha" && await patiently(() => github.automaticAlpha());
  requireCheck(!expectedAlphaBarrier || automaticAlpha,
    "Automatic Alpha barrier identity could not be authenticated; verify the release-alpha.yml parent run, run attempt, repository, source SHA and GITHUB_WORKFLOW_REF before retrying.");
  const barrier = automaticAlpha && mode === "--wait" && process.env.GITHUB_JOB === "ci";
  const ready = async (value: boolean) => {
    requireCheck(process.env.GITHUB_OUTPUT, "Automatic Alpha barrier requires a readiness output destination");
    await appendFile(process.env.GITHUB_OUTPUT, `ready=${value}\n`);
  };
  const required = await patiently(() => github.requiredWorkflows());
  const warnings = new Set<string>();
  let publicationPending: { since: number; observations: number; error: AlphaPublicationPendingError } | undefined;
  let destinationUnavailableSince: number | undefined, freshAt = -Infinity;
  try {
    if (mode === "--wait") await waitForRequiredCI(async () => {
      if (publicationPending && Date.now() - publicationPending.since >= 120_000) throw publicationPending.error;
      try {
        // Asked again below before a green gate counts, whenever it was asked last.
        if (!barrier || publicationPending || destinationUnavailableSince !== undefined || Date.now() - freshAt >= FRESHNESS_MS) {
          await github.assertCurrent();
          freshAt = Date.now();
        }
        const evidence = await github.requiredChecks();
        for (const { warning } of evidence) {
          if (!warning || warnings.has(warning)) continue;
          console.warn(`::warning::${warning}`);
          warnings.add(warning);
        }
        // Keep the completion check inside the poll: an overlapping publisher
        // here must retry CI as well as every frontier, not reuse old green CI.
        if (barrier && required.every(check => evidence.some(item => item.workflow === check.name && item.succeeded))) await github.assertCurrent();
        if (publicationPending && Date.now() - publicationPending.since >= 120_000) throw publicationPending.error;
        publicationPending = undefined;
        destinationUnavailableSince = refusedSince = undefined;
        return evidence;
      } catch (error) {
        if (barrier && error instanceof ProviderUnavailableError) {
          outlast(error);
          return [];
        }
        // Skipping here left the newest green commit off Alpha until the next
        // push (160ba5e, 2026-11-11). Wait for the other release instead.
        if (barrier && error instanceof AlphaDestinationUnavailableError) {
          destinationUnavailableSince ??= Date.now();
          if (Date.now() - destinationUnavailableSince >= DESTINATION_WAIT_MS)
            throw new PromotionError(`${error.message}; destinations stayed unavailable for ${DESTINATION_WAIT_MS / 60_000} minutes`);
          return [];
        }
        if (!barrier || !(error instanceof AlphaPublicationPendingError)) throw error;
        publicationPending ??= { since: Date.now(), observations: 0, error };
        publicationPending.error = error;
        // The initial barrier is read-only and outside the publication lock.
        // Waiting grants no authority, including on a previously mutated run.
        // Two minutes / twelve observations bound a persistent disagreement.
        if (++publicationPending.observations >= 12 || Date.now() - publicationPending.since >= 120_000) throw error;
        return [];
      }
    }, { failFast: barrier, sleep: ms => sleep(barrier && !publicationPending ? WAIT_PACE_MS : ms) }, required);
    else await github.assertRequiredChecks();
    if (!barrier) await github.assertCurrent();
  } catch (error) {
    if (barrier && (error instanceof CandidateSupersededError || error instanceof AlphaAdmissionRejectedError) && await patiently(() => github.alphaBarrierUnmutated())) {
      await ready(false);
      console.log(error instanceof CandidateSupersededError
        ? "::notice::Automatic Alpha candidate was superseded before any destination mutation; downstream publication skipped."
        : "::notice::Automatic Alpha candidate was not admitted before any destination mutation; downstream publication skipped.");
      return;
    }
    throw error;
  }
  // Before Apple submission: Alpha has applied every migration this release carries.
  if (process.argv[3] === "--alpha-first" && process.env.ZEROS_HOSTED_PROMOTION === "enabled")
    await requireAlphaRanFirst([(await migrationManifest()).head], alphaIdentity());
  const admissionMode = alphaForwardOnlyMode(process.env);
  if (barrier && admissionMode !== "off") {
    const receipt = AlphaAdmissionReceipt.parse({ version: 1, ...source, runId: process.env.GITHUB_RUN_ID,
      runAttempt: process.env.GITHUB_RUN_ATTEMPT, mode: admissionMode });
    await mkdir(".context/release", { recursive: true, mode: 0o700 });
    await writeFile(".context/release/alpha-admission.json", `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
    await appendFile(process.env.GITHUB_OUTPUT!, "admission_issued=true\n");
  }
  if (barrier) await ready(true);
  const checks = required.length === 1 ? "Alpha gate" : "Preflight and CodeQL";
  console.log(`${checks} succeeded for the exact ${source.channel} source ${source.sourceSha}.`);
}

void main().catch(error => {
  console.error(error instanceof PromotionError ? error.message : "Required CI proof failed; provider and feed mutation refused.");
  process.exitCode = 1;
});
