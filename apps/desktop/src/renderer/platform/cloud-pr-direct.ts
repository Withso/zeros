// Conductor's model for a cloud workspace's PR status and Review: this Mac reads them from GitHub itself (Electron
// main, with the GitHub App credential this Mac holds for the person), so polling costs the control plane nothing.
// Views asking for the same PR in the same task share one read (one GitHub query answers every part) until it settles.
//
// The renderer only names the workspace, repository folder and PR. Main decides from its own evidence (the workspace
// document and the cloud connection status it reads from the control plane) which repository, branch and GitHub
// account the read may use, and checks GitHub's reply against them. Main answers MAC_READ_UNAVAILABLE for anything
// it cannot show exactly as the cloud connection would; `readCloudPr` then reads through the control plane, as it does
// once when main's GitHub read fails (GITHUB_API_ERROR). A rate limit keeps its own error.

import { isElectron, nativeInvoke } from "./runtime";
import { cloudGithubPrRoute, cloudPrChangeMarkers, cloudPrDisplayStamp, cloudPrRefVersion } from "./cloud-github-pr";
import { cloudGithubPrWriteVersion } from "./cloud-github-pr-writes";
import { cloudGithubPrDocumentRevision, cloudGithubPrHead, cloudGithubPrPin } from "./cloud-github-pr-capability";
import { cloudWorkspaceKey } from "./bridge/cloud-workspace-key";
import type { PR, PrChecksResult, PrCommitSummary, PrTimelineItem } from "./git";
import type { PrInlineReview } from "@zeros/protocol/github-review";
import { cloudRequestCensus } from "./cloud-request-census";

/** What each view reads: details and checks (one status part on the wire), Review's commits, its reviews and
 * comments, and its inline threads and annotations. */
type Values = { pr: PR; checks: PrChecksResult; commits: PrCommitSummary[]; timeline: PrTimelineItem[]; inline: PrInlineReview };
type Part = keyof Values;
type WirePart = "status" | "commits" | "timeline" | "inline";
type Direct = Partial<Values> & { declined?: unknown; failed?: unknown };
type Waiter = { part: Part; resolve(value: unknown): void; reject(error: unknown): void };
/** `parts`: what main is asked for; views asking before it is sent add theirs, so a refresh is one read. */
type Batch = { waiters: Waiter[]; parts: Set<WirePart>; sent: boolean };

/** After main declines a PR's part, read it through the control plane for this long before asking main again. */
const DECLINED_MS = 60_000;
const batches = new Map<string, Batch[]>();
const declined = new Map<string, number>();
const wirePart = (part: Part): WirePart => part === "pr" || part === "checks" ? "status" : part;
const changed = () => new Error("Your GitHub connection or workspace changed. Refresh before continuing.");
const declinedByMain = (error: unknown) => (error as { code?: unknown } | null)?.code === "MAC_READ_UNAVAILABLE";
const githubFailed = (error: unknown) => (error as { code?: unknown } | null)?.code === "GITHUB_API_ERROR";
/** Main's own read of the parts the VM left failed: those parts fail with its fixed code and copy. */
function failedParts(reply: Direct): { parts: unknown[]; error(): Error } | null {
  const failed = reply.failed as { parts?: unknown; code?: unknown; message?: unknown } | null | undefined;
  if (!failed || !Array.isArray(failed.parts) || typeof failed.code !== "string") return null;
  const { code, message } = failed;
  return { parts: failed.parts, error: () => Object.assign(new Error(typeof message === "string" ? message : ""), { code }) };
}
const declinedReply = () => Object.assign(new Error("This pull request is read through Zeros."), { code: "MAC_READ_UNAVAILABLE" });
const remember = (key: string, part: WirePart) => {
  declined.set(JSON.stringify([key, part]), Date.now() + DECLINED_MS);
  while (declined.size > 256) declined.delete(declined.keys().next().value!);
};
/** Everything a reply, refusal or fallback is bound to: the stamp (account, connection scope, catalog pin) and main's
 * change markers (confirmed connection generation, checkout and ref lifetime). */
const lifetimeOf = (workspaceId: string, prNumber: number) => {
  const stamp = cloudPrDisplayStamp(workspaceId, prNumber), markers = stamp ? cloudPrChangeMarkers(workspaceId, prNumber) : null;
  return stamp && markers ? { markers, key: JSON.stringify([stamp, markers]) } : null;
};

/** The account, connection, catalog pin (repository, branch, base, head) and ref lifetime a workspace's PR work is
 * bound to, or null outside one. */
export function cloudPrLifetime(workspaceId: string): string | null {
  return lifetimeOf(workspaceId, 0)?.key ?? null;
}

/** The revision of this workspace repository's own catalog document (see `cloudGithubPrDocumentRevision`). */
export function cloudPrDocumentRevision(workspaceId: string): number {
  try {
    const scope = cloudGithubPrRoute(workspaceId, "gh.prGet", {});
    return scope ? cloudGithubPrDocumentRevision(scope.repository?.key ?? cloudWorkspaceKey(scope.target)) : 0;
  } catch { return 0; }
}

/** Sign-out or account switch: forget what main declined and the reads in flight. */
export function resetCloudPrDirect(): void {
  declined.clear(); batches.clear(); discoveries.clear(); settledReads.clear(); observedHeads.clear();
  unproducible.clear(); prRevisions.clear(); retries.clear();
}

/** Why GitHub cannot produce a PR's Review diff (406): `too_large` only when GitHub's own error says so. */
export type CloudPrDiffUnavailable = "too_large" | "diff_unavailable";
/** A Review diff GitHub cannot produce for this revision. The Review names it by `category`; the message is diagnostic. */
const diffUnavailable = (category: CloudPrDiffUnavailable) =>
  Object.assign(new Error(category === "too_large"
    ? "GitHub reports this pull request's diff is too large."
    : "GitHub can't produce this pull request's diff."), { code: "GITHUB_DIFF_UNAVAILABLE", category });
const sha = (value: unknown): string | null => typeof value === "string" && /^[a-f0-9]{40}$/.test(value) ? value : null;
/** Review diffs GitHub could not produce, by read key (account, connection, pin, checkout lifetime, PR), with the head
 * and base they were read at and when that read started. Not read again, on this Mac or through Zeros, until the head
 * or base moves or the person retries: a 406 is GitHub's answer for that revision, not an outage. */
const unproducible = new Map<string, { workspaceId: string; prNumber: number; seq: number; category: CloudPrDiffUnavailable;
  headSha: string | null; baseSha: string | null }>();
/** The head and base each PR's latest status or inline review read reported, by when that read started. */
const prRevisions = new Map<string, { seq: number; headSha: string; baseSha: string }>();
/** Workspace PRs whose next Review diff read is an explicit Retry. */
const retries = new Set<string>();
let revisionSeq = 0;
function notePrRevision(workspaceId: string, prNumber: number, seq: number, value: unknown): void {
  const pr = value && typeof value === "object" ? value as { headSha?: unknown; baseSha?: unknown } : {};
  const headSha = sha(pr.headSha), baseSha = sha(pr.baseSha), key = JSON.stringify([workspaceId, prNumber]);
  if (!headSha || !baseSha || (prRevisions.get(key)?.seq ?? 0) > seq) return;
  prRevisions.delete(key);
  prRevisions.set(key, { seq, headSha, baseSha });
  while (prRevisions.size > 128) prRevisions.delete(prRevisions.keys().next().value!);
}

/** An explicit Retry of a PR's Review diff: one GitHub could not produce is read once more, past main's memory of it. */
export function retryCloudPrReviewDiff(workspaceId: string, prNumber: number): void {
  for (const [key, entry] of unproducible)
    if (entry.workspaceId === workspaceId && entry.prNumber === prNumber) unproducible.delete(key);
  if (!lifetimeOf(workspaceId, prNumber)) return;
  retries.add(JSON.stringify([workspaceId, prNumber]));
  while (retries.size > 64) retries.delete(retries.values().next().value!);
}

// One refresh per push. A push reaches this Mac as several signals seconds apart (the worker's ref notice, the
// catalog's pull_request hint, the document re-read after a sync); each moves the read lifetime, and every PR surface
// re-reads. Surfaces reacting to one signal already share its read in flight. A read whose lifetime only such a signal
// moved reuses the settled one, for a short while, while the catalog's head for its repository is the head a PR read
// saw, under the same account, connection, pin and writes, and only for a part read no earlier than that PR read.
// A ref notice since the settled read started is never covered by it: the notice arrives before the catalog's head
// moves, so an equal head is no evidence that read saw the push.
// A read under an unchanged lifetime (an explicit refresh, a poll) and anything else reads again.
const REUSE_MS = 10_000;
const settledReads = new Map<string, { seq: number; at: number; lifetime: string; refs: number; value: unknown }>();
const observedHeads = new Map<string, { seq: number; head: string }>();
let readSeq = 0;

/** As `request`, a workspace that is not routable as a cloud PR scope reuses nothing. */
function reuseGroup(workspaceId: string, prNumber: number): { group: string; head: string | null } | null {
  try {
    const scope = cloudGithubPrRoute(workspaceId, "gh.prGet", { prNumber });
    if (!scope) return null;
    const key = scope.repository?.key ?? cloudWorkspaceKey(scope.target);
    const pin = cloudGithubPrPin(key), markers = cloudPrChangeMarkers(workspaceId, prNumber);
    if (!pin || !markers) return null;
    return { group: JSON.stringify([markers.connection, markers.generation ?? null, cloudGithubPrWriteVersion(), workspaceId,
      pin.repositoryId, pin.branch, prNumber]), head: cloudGithubPrHead(key) };
  } catch { return null; }
}

function reused<T>(workspaceId: string, prNumber: number, part: string, read: () => Promise<T> | null): Promise<T> | null {
  const reuse = reuseGroup(workspaceId, prNumber);
  if (!reuse) return read();
  const key = JSON.stringify([reuse.group, part]);
  const lifetime = lifetimeOf(workspaceId, prNumber)?.key;
  if (!lifetime) return read();
  const held = settledReads.get(key), seen = observedHeads.get(reuse.group), refs = cloudPrRefVersion(workspaceId);
  if (held && seen && reuse.head && seen.head === reuse.head && held.seq >= seen.seq && held.lifetime !== lifetime &&
      held.refs === refs && Date.now() - held.at <= REUSE_MS)
    return Promise.resolve(held.value as T);
  const seq = ++readSeq, at = Date.now();
  const pending = read();
  return pending && pending.then(value => {
    if (reuseGroup(workspaceId, prNumber)?.group !== reuse.group) return value;
    settledReads.delete(key);
    settledReads.set(key, { seq, at, lifetime, refs, value });
    while (settledReads.size > 128) settledReads.delete(settledReads.keys().next().value!);
    const head = part === "pr" && value && typeof value === "object" ? (value as { headSha?: unknown }).headSha : undefined;
    if (typeof head === "string" && (observedHeads.get(reuse.group)?.seq ?? 0) < seq) {
      observedHeads.delete(reuse.group);
      observedHeads.set(reuse.group, { seq, head });
      while (observedHeads.size > 64) observedHeads.delete(observedHeads.keys().next().value!);
    }
    return value;
  });
}

/** The workspace repository a read is for, without a PR: the route needs none to name the repository. */
function request(workspaceId: string) {
  const scope = cloudGithubPrRoute(workspaceId, "gh.prGet", {});
  if (!scope) return null;
  const root = cloudWorkspaceKey(scope.target), key = scope.repository?.key ?? root;
  // Asked only where the admitted catalog pins the repository and branch; main checks against its own copy.
  const pin = cloudGithubPrPin(key);
  if (!pin) return null;
  const folder = scope.repository ? key.slice(root.length + 1) : undefined;
  // Exactly the declared fields: a parsed target can carry more (a relative path, an engine id).
  return { organizationId: scope.target.organizationId, workspaceId: scope.target.workspaceId, ...(folder ? { folder } : {}),
    expected: { repositoryId: pin.repositoryId, branch: pin.branch } };
}

/** A part main answered: the status needs both details and checks (an older or test bridge may send neither). */
function answered(result: Direct, part: Part): unknown {
  if (Array.isArray(result.declined) && result.declined.includes(wirePart(part))) return undefined;
  if (part === "pr" || part === "checks") return result.pr && result.checks ? result[part] : undefined;
  return result[part] ?? undefined;
}

/** A cloud workspace PR's part read on this Mac, or null to use the control-plane path; `why` is told why (census). */
export function readCloudPrDirect<P extends Part>(workspaceId: string, part: P, prNumber: number,
  why?: (reason: "declined_recently" | "not_readable") => void): Promise<Values[P]> | null {
  const unreadable = () => { why?.("not_readable"); return null; };
  // Only the Mac app's main process holds the credential; anywhere else the control-plane path applies.
  if (!isElectron()) return unreadable();
  let body: (NonNullable<ReturnType<typeof request>> & { prNumber: number }) | null;
  try { const named = request(workspaceId); body = named && { ...named, prNumber }; } catch { return unreadable(); }
  // The account, connection generation and catalog pin lifetime this read starts in; its reply or refusal is used
  // only under the same one.
  const stamp = body && cloudPrDisplayStamp(workspaceId, prNumber);
  if (!body || !stamp) return unreadable();
  // Main's change markers, as Conductor's result handler checks the workspace's current branch and PR: a new
  // account or connection generation re-reads the organization's connection, a new checkout lifetime (branch, head
  // or acknowledged ref) re-reads that workspace and never joins a read from before it.
  const lifetime = lifetimeOf(workspaceId, prNumber);
  if (!lifetime) return unreadable();
  const key = JSON.stringify([lifetime.key, workspaceId, body]);
  const current = () => lifetimeOf(workspaceId, prNumber)?.key === lifetime.key;
  const wire = wirePart(part);
  if ((declined.get(JSON.stringify([key, wire])) ?? 0) > Date.now()) { why?.("declined_recently"); return null; }
  return new Promise<Values[P]>((resolve, reject) => {
    const waiter: Waiter = { part, resolve: resolve as (value: unknown) => void, reject };
    // A read already asking for this part answers it; otherwise views asking in the same task share one read.
    const open = batches.get(key) ?? [];
    const joined = open.find(each => each.parts.has(wire)) ?? open.find(each => !each.sent);
    if (joined) { joined.parts.add(wire); joined.waiters.push(waiter); return; }
    const batch: Batch = { waiters: [waiter], parts: new Set([wire]), sent: false };
    batches.set(key, [...open, batch]);
    while (batches.size > 64) batches.delete(batches.keys().next().value!);
    const settle = () => {
      const left = batches.get(key)?.filter(each => each !== batch);
      if (left?.length) batches.set(key, left); else if (batches.get(key)) batches.delete(key);
    };
    queueMicrotask(() => {
      batch.sent = true;
      const parts = [...batch.parts];
      const invoke = { ...body, hint: lifetime.markers, ...(parts.length === 1 && parts[0] === "status" ? {} : { parts }) };
      nativeInvoke<Direct>("cloud_pr_status", invoke).then(result => {
        settle();
        if (!current()) { for (const each of batch.waiters) each.reject(changed()); return; }
        const reply: Direct = result && typeof result === "object" ? result : {};
        const failed = failedParts(reply);
        for (const each of batch.waiters) {
          if (failed?.parts.includes(wirePart(each.part))) {
            const error = failed.error();
            if (githubFailed(error)) remember(key, wirePart(each.part));
            each.reject(error);
            continue;
          }
          const value = answered(reply, each.part);
          // A part main declines is read through the control plane, for a while, under this lifetime.
          if (value === undefined) { remember(key, wirePart(each.part)); each.reject(declinedReply()); }
          else each.resolve(value);
        }
      }, error => {
        settle();
        // A refusal under an earlier account, connection generation or pin neither starts a control-plane read now nor
        // is remembered for the current lifetime.
        if (!current()) { for (const each of batch.waiters) each.reject(changed()); return; }
        // A GitHub error is read through the control plane for a while too, as a decline is.
        if (declinedByMain(error) || githubFailed(error)) for (const asked of batch.parts) remember(key, asked);
        for (const each of batch.waiters) each.reject(error);
      });
    });
  });
}

/** Read on this Mac when it can; otherwise, when main declines, or once when its GitHub read fails, through `server`.
 * A read falls back only under the account, connection generation and catalog pin lifetime it started in, checked as
 * the fallback starts. */
export function readCloudPr<T>(workspaceId: string, part: Part, prNumber: number,
  server: () => Promise<T> | null): Promise<T> | null {
  const seq = ++revisionSeq;
  const read = reused(workspaceId, prNumber, part, () => readCloudPrOnce(workspaceId, part, prNumber, server));
  // The PR's head and base, as either its status or its inline review reports them first, so a Review diff GitHub
  // could not produce is read again once either moves.
  return (part === "pr" || part === "inline") && read ? read.then(value => { notePrRevision(workspaceId, prNumber, seq, value); return value; }) : read;
}

function readCloudPrOnce<T>(workspaceId: string, part: Part, prNumber: number,
  server: () => Promise<T> | null): Promise<T> | null {
  const lifetime = lifetimeOf(workspaceId, prNumber)?.key ?? null;
  let reason: "declined_recently" | "not_readable" = "not_readable";
  const direct = readCloudPrDirect(workspaceId, part, prNumber, why => { reason = why; }) as Promise<T> | null;
  // Counted only where a control-plane read starts: the census names why these still reach Zeros.
  const throughZeros = (why: "declined" | "github_error" | typeof reason) => {
    const read = server();
    if (read) cloudRequestCensus.prRead(wirePart(part), why);
    return read;
  };
  if (!direct) return throughZeros(reason);
  return direct.catch(error => {
    const why = declinedByMain(error) ? "declined" : githubFailed(error) ? "github_error" : null;
    if (!why) throw error;
    if ((lifetimeOf(workspaceId, prNumber)?.key ?? null) !== lifetime) throw changed();
    return throughZeros(why) ?? Promise.reject(error);
  });
}

/** A cloud PR's published Review diff, read on this Mac as the control plane's `gh.prReviewDiff` would (Conductor's
 * model); through `server` when this Mac cannot read it or main declines. Null only where `server` is null, so the
 * caller's own route applies. Bound to the lifetime it started in, as a PR read is. A diff GitHub cannot produce fails
 * with GITHUB_DIFF_UNAVAILABLE and its `category`, and is not read again for that revision (`unproducible`). */
export function readCloudPrReviewDiff<T>(workspaceId: string, prNumber: number, server: () => Promise<T> | null): Promise<T> | null {
  return reused(workspaceId, prNumber, "diff", () => readCloudPrReviewDiffOnce(workspaceId, prNumber, server));
}

/** The control plane's answer for a diff GitHub cannot produce (`gh.prReviewDiff`, 422), as this module names it. */
function serverDiffUnavailable(error: unknown): { category: CloudPrDiffUnavailable; headSha?: unknown; baseSha?: unknown } | null {
  const refused = error as { code?: unknown; details?: { reason?: unknown; headSha?: unknown; baseSha?: unknown } } | null;
  if (refused?.code !== "github_diff_unavailable") return null;
  return { category: refused.details?.reason === "too_large" ? "too_large" : "diff_unavailable",
    headSha: refused.details?.headSha, baseSha: refused.details?.baseSha };
}

function readCloudPrReviewDiffOnce<T>(workspaceId: string, prNumber: number, server: () => Promise<T> | null): Promise<T> | null {
  // Read only through Zeros (no pin, no lifetime, or not on the Mac app): nothing to remember it against, but the Review
  // still names a diff GitHub cannot produce.
  const unreadable = () => {
    const read = server();
    if (read) cloudRequestCensus.prRead("diff", "not_readable");
    return read?.catch((error: unknown) => {
      const unavailable = serverDiffUnavailable(error);
      throw unavailable ? diffUnavailable(unavailable.category) : error;
    }) ?? null;
  };
  if (!isElectron()) return unreadable();
  let body: (NonNullable<ReturnType<typeof request>> & { prNumber: number }) | null;
  try { const named = request(workspaceId); body = named && { ...named, prNumber }; } catch { return unreadable(); }
  const lifetime = body && lifetimeOf(workspaceId, prNumber);
  if (!body || !lifetime) return unreadable();
  const key = JSON.stringify([lifetime.key, workspaceId, body, "diff"]);
  const current = () => lifetimeOf(workspaceId, prNumber)?.key === lifetime.key;
  const seq = ++revisionSeq, retry = retries.delete(JSON.stringify([workspaceId, prNumber]));
  const known = unproducible.get(key), revision = prRevisions.get(JSON.stringify([workspaceId, prNumber]));
  if (known && known.headSha && revision && revision.seq > known.seq &&
      (revision.headSha !== known.headSha || revision.baseSha !== known.baseSha)) unproducible.delete(key);
  else if (known) {
    cloudRequestCensus.prRead("diff", "permanent");
    return Promise.reject(diffUnavailable(known.category));
  }
  const remember = (category: unknown, headSha: unknown, baseSha: unknown) => {
    const why: CloudPrDiffUnavailable = category === "too_large" ? "too_large" : "diff_unavailable";
    if (!current()) return diffUnavailable(why);
    unproducible.delete(key);
    unproducible.set(key, { workspaceId, prNumber, seq, category: why, headSha: sha(headSha), baseSha: sha(baseSha) });
    while (unproducible.size > 128) unproducible.delete(unproducible.keys().next().value!);
    return diffUnavailable(why);
  };
  const throughZeros = (why: "declined" | "declined_recently" | "github_error") => {
    if (!current()) return Promise.reject(changed());
    const read = server();
    if (read) cloudRequestCensus.prRead("diff", why);
    // The control plane's answer for a diff GitHub cannot produce (`gh.prReviewDiff`, 422) holds for this revision too.
    return read?.catch((error: unknown) => {
      const unavailable = serverDiffUnavailable(error);
      if (!unavailable) throw error;
      throw remember(unavailable.category, unavailable.headSha, unavailable.baseSha);
    }) ?? Promise.reject(declinedReply());
  };
  if ((declined.get(key) ?? 0) > Date.now()) return throughZeros("declined_recently");
  const fallBack = (why: "declined" | "github_error") => {
    declined.set(key, Date.now() + DECLINED_MS);
    while (declined.size > 256) declined.delete(declined.keys().next().value!);
    return throughZeros(why);
  };
  type Unproducible = { unavailable: unknown; headSha?: unknown; baseSha?: unknown };
  return nativeInvoke<T | { declined: true } | Unproducible>("cloud_pr_review_diff",
    { ...body, hint: lifetime.markers, ...(retry ? { retry: true } : {}) }).then(reply => {
    if (!current()) throw changed();
    if (reply && typeof reply === "object" && "unavailable" in reply) {
      cloudRequestCensus.prRead("diff", "permanent");
      throw remember(reply.unavailable, reply.headSha, reply.baseSha);
    }
    return reply && typeof reply === "object" && "declined" in reply ? fallBack("declined") : reply as T;
  }, (error: unknown) => {
    if (!current()) throw changed();
    if (declinedByMain(error)) return fallBack("declined");
    if (githubFailed(error)) return fallBack("github_error");
    throw error;
  });
}

/** A failed check run's annotations for a cloud PR, read on this Mac when someone opens the check; through `server` when
 * this Mac cannot read them, main declines, or its GitHub read fails. Null only where `server` is null. Bound to the
 * lifetime it started in, as a PR read is. A rate limit keeps its own error. */
export function readCloudPrCheckAnnotations<T>(workspaceId: string, prNumber: number, checkRunId: number,
  server: () => Promise<T> | null): Promise<T> | null {
  return readCloudPrCheckRun(body => nativeInvoke<T | { declined: true }>("cloud_pr_check_annotations", body),
    workspaceId, prNumber, checkRunId, server);
}

/** A GitHub Actions job's log for a cloud PR, read on this Mac when someone opens the check; otherwise as
 * `readCloudPrCheckAnnotations` falls back. */
export function readCloudPrCheckLog<T>(workspaceId: string, prNumber: number, checkRunId: number,
  server: () => Promise<T> | null): Promise<T> | null {
  return readCloudPrCheckRun(body => nativeInvoke<T | { declined: true }>("cloud_pr_check_log", body),
    workspaceId, prNumber, checkRunId, server);
}

// Each caller names its command literally so the preload allowlist check sees it invoked.
function readCloudPrCheckRun<T>(invoke: (body: Record<string, unknown>) => Promise<T | { declined: true }>,
  workspaceId: string, prNumber: number, checkRunId: number, server: () => Promise<T> | null): Promise<T> | null {
  if (!isElectron()) return server();
  let body: (NonNullable<ReturnType<typeof request>> & { prNumber: number }) | null;
  try { const named = request(workspaceId); body = named && { ...named, prNumber }; } catch { return server(); }
  const lifetime = body && lifetimeOf(workspaceId, prNumber);
  if (!body || !lifetime) return server();
  const current = () => lifetimeOf(workspaceId, prNumber)?.key === lifetime.key;
  const throughZeros = () => {
    if (!current()) throw changed();
    return server() ?? Promise.reject(declinedReply());
  };
  return invoke({ ...body, checkRunId, hint: lifetime.markers })
    .then(reply => {
      if (!current()) throw changed();
      return reply && typeof reply === "object" && "declined" in reply ? throughZeros() : reply as T;
    }, (error: unknown) => {
      if (!current()) throw changed();
      if (declinedByMain(error) || githubFailed(error)) return throughZeros();
      throw error;
    });
}

export type CloudPrFound = { number: number; url: string; state: "ready" | "draft" | "closed" | "merged" };
const discoveries = new Map<string, Promise<CloudPrFound | null>>();
/** The PR the control plane's lookup would find for a cloud workspace repository's branch, read on this Mac; null to
 * use the control plane. Bound to the lifetime it started in, as a PR read is. */
/** `why`: told why it answers null (census reasons). */
export function discoverCloudPr(workspaceId: string, why?: (reason: "declined_recently" | "not_readable") => void): Promise<CloudPrFound | null> | null {
  const unreadable = () => { why?.("not_readable"); return null; };
  if (!isElectron()) return unreadable();
  let body: ReturnType<typeof request>;
  try { body = request(workspaceId); } catch { return unreadable(); }
  // The route and markers name the repository; no PR number is involved yet.
  const lifetime = body && lifetimeOf(workspaceId, 0);
  if (!body || !lifetime) return unreadable();
  const key = JSON.stringify([lifetime.key, workspaceId, body, "discover"]);
  if ((declined.get(key) ?? 0) > Date.now()) { why?.("declined_recently"); return null; }
  const current = () => lifetimeOf(workspaceId, 0)?.key === lifetime.key;
  const pending = discoveries.get(key);
  if (pending) return pending;
  const read = nativeInvoke<CloudPrFound | { declined: true } | null>("cloud_pr_discover", { ...body, hint: lifetime.markers }).then(found => {
    if (!current()) throw changed();
    if (found && "declined" in found) throw declinedReply();
    return found ?? null;
  }).catch((error: unknown) => {
    // A refusal under an earlier lifetime neither starts a control-plane read now nor is remembered.
    if (!current()) throw changed();
    if (declinedByMain(error)) {
      declined.set(key, Date.now() + DECLINED_MS);
      while (declined.size > 256) declined.delete(declined.keys().next().value!);
    }
    throw error;
  }).finally(() => { if (discoveries.get(key) === read) discoveries.delete(key); });
  discoveries.set(key, read);
  return read;
}
