import { z } from "zod";
import { CHANNELS, PromotionError, ReleaseIdentity, ReleaseIdentityBase, SHA, requireCheck } from "./contracts";
import { ProviderUnavailableError } from "./io";
import { buildReleaseLedger, previousReleaseLedger, ReleaseLedger } from "./release-ledger";

type Read = (route: string) => Promise<any>;
export function alphaForwardOnlyMode(env: NodeJS.ProcessEnv) {
  return env.ZEROS_ALPHA_FORWARD_ONLY === "admitted" || env.ZEROS_ALPHA_FORWARD_ONLY === "enabled"
    ? env.ZEROS_ALPHA_FORWARD_ONLY : "off";
}

export const AlphaAdmissionReceipt = z.object({ version: z.literal(1), channel: z.literal("alpha"),
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/), branch: z.literal("main"), sourceSha: z.string().regex(SHA),
  runId: z.string().regex(/^[1-9]\d*$/), runAttempt: z.string().regex(/^[1-9]\d*$/), mode: z.enum(["admitted", "enabled"]),
}).strict();
export const alphaAdmissionArtifact = (sourceSha: string) => `alpha-admission-${sourceSha}`;

/** Preparation completion and lock acquisition are unordered. The parent
 * workflow's immutable counter owns every Alpha version, so reject an older
 * order before provider mutation even when it has the same source SHA. Stable
 * tag snapshots can also invert across candidates: fence the immutable full
 * prepared version with the same semantic policy used by final publication. */
export function assertAlphaReleaseOrder(sourceSha: string, runNumber: number, previous: unknown | null, preparedVersion: string | undefined) {
  requireCheck(SHA.test(sourceSha) && Number.isSafeInteger(runNumber) && runNumber > 0, "Alpha publication order is invalid");
  requireCheck(typeof preparedVersion === "string" && preparedVersion.endsWith(`-alpha.${runNumber}`), "Alpha prepared version does not belong to its immutable parent order");
  const candidate = { version: preparedVersion, sourceSha, publishedAt: new Date().toISOString() };
  if (previous === null) { buildReleaseLedger("alpha", null, candidate); return; } // Existing unflagged legacy bootstrap.
  const parsed = ReleaseLedger.safeParse(previous);
  requireCheck(parsed.success && parsed.data.channel === "alpha" && parsed.data.releases.length > 0, "Alpha publication ledger is invalid");
  const latest = parsed.data.releases.at(-1)!;
  buildReleaseLedger("alpha", parsed.data, latest);
  for (const release of parsed.data.releases) {
    const prior = BigInt(release.version.split("-alpha.")[1]);
    requireCheck(BigInt(runNumber) > prior || BigInt(runNumber) === prior && release.sourceSha === sourceSha && release.version === preparedVersion,
      "Alpha publication order would regress or replace another source; no provider mutation is authorized");
  }
  buildReleaseLedger("alpha", parsed.data, candidate);
}

/** Compare immutable Git identities, never run IDs, timestamps or tree equality.
 * Unknown responses and request failures are errors, not benign supersession. */
export async function alphaAncestor(base: string, head: string, read: Read): Promise<boolean> {
  requireCheck(SHA.test(base) && SHA.test(head), "Alpha ancestry source is invalid");
  let value: any;
  // Changed files and patches appear only on the first compare page; page 2
  // keeps the status and merge base without exceeding the JSON size bound.
  try { value = await read(`/compare/${base}...${head}?per_page=1&page=2`); }
  catch (error) {
    if (error instanceof ProviderUnavailableError) throw error;
    throw new PromotionError("Alpha ancestry comparison is unavailable; no destination mutation is authorized");
  }
  requireCheck(value && ["identical", "ahead", "behind", "diverged"].includes(value.status) &&
    value.base_commit?.sha === base && typeof value.merge_base_commit?.sha === "string" && SHA.test(value.merge_base_commit.sha),
  "Alpha ancestry comparison is invalid; no destination mutation is authorized");
  if (value.status === "behind" || value.status === "diverged") return false;
  requireCheck(value.merge_base_commit.sha === base && (value.status !== "identical" || base === head),
    "Alpha ancestry comparison has an inconsistent merge base");
  return true;
}

/** Deduplicate equal source pairs only within one freshness snapshot. Later
 * checkpoints must read main and every destination again. */
export function alphaAncestry(read: Read) {
  const comparisons = new Map<string, Promise<boolean>>();
  return (base: string, head: string) => {
    const key = `${base}...${head}`;
    if (!comparisons.has(key)) comparisons.set(key, alphaAncestor(base, head, read));
    return comparisons.get(key)!;
  };
}

/** Only the initial, proven unmutated barrier may skip an unsafe or unavailable
 * live destination. Ancestry errors and downstream callers remain red. */
export class AlphaAdmissionRejectedError extends PromotionError {
  constructor(reason = "An Alpha destination is newer than or divergent from this candidate; forward-only admission refused") { super(reason); }
}

/** A live destination could not be read: typically another Alpha release is
 * mid-publication (API maintenance, Pages deploy). The initial barrier waits
 * for it instead of skipping this candidate; elsewhere it stays red. */
export class AlphaDestinationUnavailableError extends AlphaAdmissionRejectedError {}

function requireAvailable(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new AlphaDestinationUnavailableError(reason);
}

/** A publisher uploads the ledger before moving the rolling tag. Only a
 * schema- and ancestry-checked mismatch may wait at initial admission; it is
 * never an admission or a green pre-mutation skip on its own. */
export class AlphaPublicationPendingError extends PromotionError {
  constructor(tag: string, ledger: string) {
    super(`Alpha rolling tag and release ledger disagree (tag=${tag}, ledger=${ledger}); reconcile publication before admission`);
  }
}

/** Tag and ledger name two accepted sources, and neither is this candidate. */
class AlphaDestinationsApartError extends AlphaAdmissionRejectedError {}

function requireDestination(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new AlphaAdmissionRejectedError(reason);
}

// Admission and pre-deploy Alpha preparation need the deployed source even when cloud readiness is false.
// Retain the shared identity constraints, relaxing only readiness fields.
const AlphaFrontierIdentity = ReleaseIdentityBase.extend({ ready: z.boolean(),
  cloud: ReleaseIdentityBase.shape.cloud.extend({ ready: z.boolean(),
    state: z.enum(["healthy", "disabled", "unready", "unknown"]) }),
});

const defaultSleep = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds));
const RETRY_IDENTITY = Symbol("retry identity transport");

async function readAlphaFrontierIdentity(fetcher: typeof fetch): Promise<z.infer<typeof AlphaFrontierIdentity> | null | typeof RETRY_IDENTITY> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error("identity timeout")); }, 5_000);
  });
  try {
    return await Promise.race([(async () => {
      const response = await fetcher(`${CHANNELS.alpha.api}/v1/release-identity`, { method: "GET", credentials: "omit",
        redirect: "error", cache: "no-store", headers: { accept: "application/json" }, signal: controller.signal });
      if ([408, 429, 500, 502, 504].includes(response.status)) {
        await response.body?.cancel();
        return RETRY_IDENTITY;
      }
      if (response.status !== 200 && response.status !== 503) return null;
      const text = await response.text();
      if (text.length > 64 * 1024) return null;
      let value: unknown;
      try { value = JSON.parse(text); }
      catch { return response.status === 503 ? RETRY_IDENTITY : null; }
      const parsed = (response.status === 503 ? AlphaFrontierIdentity : ReleaseIdentity).safeParse(value);
      return parsed.success && parsed.data.channel === "alpha" && parsed.data.migrations.head === parsed.data.migrations.expectedHead ? parsed.data : null;
    })(), deadline]);
  } catch { return RETRY_IDENTITY; } finally { clearTimeout(timer); }
}

/** A slow connection must not discard a signed release after one failed read.
 * Each attempt still aborts after five seconds; three attempts plus backoff
 * take at most eighteen seconds. A received but invalid identity fails closed
 * immediately. Only the final fresh identity can reach the ancestry checks. */
export async function alphaFrontierIdentity(fetcher: typeof fetch = fetch, sleep = defaultSleep) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await readAlphaFrontierIdentity(fetcher);
    if (result !== RETRY_IDENTITY) return result;
    if (attempt < 2) await sleep(1_000 * (attempt + 1));
  }
  return null;
}

async function alphaTagSource(read: Read) {
  const ref = await read("/git/ref/tags/alpha");
  requireDestination(ref?.ref === "refs/tags/alpha", "Alpha rolling tag identity is unavailable");
  let object = ref.object;
  const seen = new Set<string>();
  for (let depth = 0; depth <= 5; depth++) {
    requireDestination(object && typeof object.sha === "string" && SHA.test(object.sha), "Alpha rolling tag source is invalid");
    if (object.type === "commit") return object.sha as string;
    requireDestination(object.type === "tag" && depth < 5 && !seen.has(object.sha), "Alpha rolling tag does not resolve to a bounded commit identity");
    seen.add(object.sha);
    object = (await read(`/git/tags/${object.sha}`))?.object;
  }
  throw new AlphaAdmissionRejectedError("Alpha rolling tag source is unavailable");
}

// The parallel desktop publisher replaces the feed ledger asset (delete, then
// upload). A read inside that window finds no asset; a few short retries let
// it settle. A ledger that stays missing or unreadable still refuses below.
const LEDGER_READ_ATTEMPTS = 6, LEDGER_READ_RETRY_MS = 5_000;

async function liveReleaseLedger(repository: string, token: string | undefined, fetcher: typeof fetch,
  sleep: (milliseconds: number) => Promise<void>): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    const last = attempt >= LEDGER_READ_ATTEMPTS;
    try {
      const value = await previousReleaseLedger(repository, "alpha", token, fetcher);
      if (value !== null || last) return value;
    } catch (error) {
      if (last) throw error;
    }
    await sleep(LEDGER_READ_RETRY_MS);
  }
}

// GitHub can answer with the earlier tag or ledger for a minute after another
// release was published. Only the checkpoint inside the lock, before the first
// mutation, reads the destinations again, and what stays apart still refuses.
// The first admission has its own wait, and later callers refuse at once.
const SETTLE_READS = 12, SETTLE_MS = 10_000;

export async function assertAlphaDestinations(...input: Parameters<typeof alphaDestinationsNow>) {
  const [, env, , , , sleep = defaultSleep] = input;
  for (let left = env.GITHUB_JOB === "entry" ? SETTLE_READS : 0; ; left--) {
    try { return await alphaDestinationsNow(...input); }
    catch (error) {
      if (!(error instanceof AlphaDestinationsApartError) || left === 0) throw error;
      await sleep(SETTLE_MS);
    }
  }
}

async function alphaDestinationsNow(candidate: { repository: string; sourceSha: string }, env: NodeJS.ProcessEnv,
  read: Read, ancestor: ReturnType<typeof alphaAncestry>, fetcher: typeof fetch = fetch,
  sleep: (milliseconds: number) => Promise<void> = defaultSleep) {
  // Load the existing bounded, schema-aware Pages reader at use time. Its
  // guard also uses githubClient; this avoids a module initialization cycle.
  const { publicPagesSource } = await import("./guard");
  const [identity, app, ops, tag, previous] = await Promise.all([
    alphaFrontierIdentity(fetcher, sleep),
    publicPagesSource(CHANNELS.alpha.app, "app", fetcher),
    publicPagesSource(CHANNELS.alpha.ops, "ops", fetcher),
    alphaTagSource(read),
    liveReleaseLedger(candidate.repository, env.GH_TOKEN, fetcher, sleep),
  ]).catch(error => {
    if (error instanceof AlphaAdmissionRejectedError) throw error;
    throw new AlphaDestinationUnavailableError("Alpha live destination identity is unavailable; forward-only admission refused");
  });
  requireAvailable(identity, "Alpha live API/schema identity is unavailable; forward-only admission refused");
  requireAvailable(app && ops, "Alpha live Pages identity is unavailable; forward-only admission refused");
  const parsed = ReleaseLedger.safeParse(previous);
  requireAvailable(parsed.success && parsed.data.channel === "alpha" && parsed.data.releases.length > 0,
    "Alpha live release ledger is unavailable; forward-only admission refused");
  const entry = parsed.data.releases.at(-1)!;
  // Reuse the feed's version, duplicate and idempotency checks. Missing feeds
  // or malformed ledgers are unknown, never fabricated genesis frontiers.
  try { buildReleaseLedger("alpha", parsed.data, entry); }
  catch { throw new AlphaAdmissionRejectedError("Alpha live release ledger is invalid; forward-only admission refused"); }
  const sources = [identity.sourceSha, app, ops, tag, entry.sourceSha];
  const accepted = await Promise.all(sources.map(source => ancestor(source, candidate.sourceSha)));
  if (accepted.some(value => !value)) throw new AlphaAdmissionRejectedError();
  // Feed assets precede the tag update. A publication checkpoint can
  // observe that intermediate write; both identities
  // must still be <= X and at least one must identify this admitted X.
  const aligned = tag === entry.sourceSha || env.GITHUB_JOB !== "ci" && (tag === candidate.sourceSha || entry.sourceSha === candidate.sourceSha);
  if (!aligned && env.GITHUB_JOB === "ci") throw new AlphaPublicationPendingError(tag, entry.sourceSha);
  if (!aligned) throw new AlphaDestinationsApartError(
    `Alpha rolling tag and release ledger disagree (tag=${tag}, ledger=${entry.sourceSha}); reconcile publication before admission`);
  return parsed.data;
}
