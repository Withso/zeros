// ──────────────────────────────────────────────────────────
// pr-status-stability — keep the island from flapping through "Checking…"
// ──────────────────────────────────────────────────────────
//
// GitHub computes `mergeable_state` LAZILY: the first pulls.get after any
// push/merge/base-move — or simply after its cache expires while the app was
// in the background — returns "unknown" while it recomputes (usually a few
// seconds). Deriving that batch verbatim produces the flap the 2026-07-19 UX
// spec forbids: "Ready to merge" → "Checking mergeability…" → "Ready to
// merge" with no user action in between.
//
// The rule (2026-07-21, hardened): "checking" is a TRANSIENT, never a status.
// When a batch derives it, keep rendering the LAST DEFINITIVE state — actions
// included — for the SAME head/base generation, with no time limit. The
// island keeps probing in the background (fast re-probes, then the slow
// poll); the row changes only when GitHub settles on a state that actually
// differs. The generation-scoped key is the safety boundary: a new push
// (this client or another) changes the key, so a fresh head can never wear
// the previous head's "Ready to merge". An action clicked off a masked state
// is server-validated anyway (e.g. merge on a PR that silently became
// conflicted fails with an error toast, and the refetch re-derives).
//
// "Checking mergeability…" therefore renders only when there is nothing
// definitive to hold: a true first look at this generation (fresh PR, app
// restart, post-push new head).
//
// Direct actions call clearPrIslandStability first: the action deliberately
// invalidated the old state, so masking with it would read as a dead click.
//
// Module-level (not React state) so the mask survives the unmount/remount of
// workbench tab switches and workspace hops, exactly like the island's last-known
// data cache.
// ──────────────────────────────────────────────────────────

import type { PrIslandState } from "./pr-status";
import { isPrStatusViewChecking, type PrStatusView } from "../workbench/tabs/review-model";
import { registerPrWorkspaceCacheForget } from "./pr-cache-forget";

const MAX_STABILITY_ENTRIES = 64;
const lastDefinitive = new Map<string, PrIslandState>();
const lastGitStatus = new Map<string, PrIslandState>();
const lastReviewDefinitive = new Map<string, PrStatusView>();

// Stability keys start with the workspace ID, so permanent deletion purges every status mask.
registerPrWorkspaceCacheForget((workspaceId) => {
  const prefix = `${workspaceId}#`;
  for (const key of lastDefinitive.keys()) {
    if (key.startsWith(prefix)) lastDefinitive.delete(key);
  }
  for (const key of lastGitStatus.keys()) {
    if (key.startsWith(prefix)) lastGitStatus.delete(key);
  }
  for (const key of lastReviewDefinitive.keys()) {
    if (key.startsWith(prefix)) lastReviewDefinitive.delete(key);
  }
});

function remember<T>(states: Map<string, T>, key: string, state: T): void {
  states.delete(key);
  states.set(key, state);
  while (states.size > MAX_STABILITY_ENTRIES) {
    const oldest = states.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    states.delete(oldest);
  }
}

/** Resolve what the island should RENDER for this derivation. Definitive
 *  states pass through (and become the mask anchor); a "checking" derivation
 *  is masked by the generation's last definitive state — however long ago it
 *  settled — so background re-checks never repaint an unchanged status.
 *  `verdictHoldsMerge`: only GitHub's verdict can tell that every check
 *  passed, so an old Ready to merge can't stand in while it is recomputed. */
export function stabilizePrIslandState(
  key: string,
  derived: PrIslandState,
  options: { verdictHoldsMerge?: boolean } = {},
): PrIslandState {
  if (derived.kind !== "checking") {
    remember(lastDefinitive, key, derived);
    return derived;
  }
  const held = lastDefinitive.get(key);
  // Auto-merge is reported independently of mergeability. An armed PR never derives "checking".
  if (held?.kind === "auto-merge") {
    lastDefinitive.delete(key);
    return derived;
  }
  return held && !(options.verdictHoldsMerge && held.kind === "ready-to-merge") ? held : derived;
}

export function stabilizeGitStatusState(
  key: string,
  derived: PrIslandState | null,
): PrIslandState | null {
  if (derived && derived.kind !== "checking") {
    remember(lastGitStatus, key, derived);
    return derived;
  }
  return lastGitStatus.get(key) ?? derived;
}

export function stabilizeReviewPrStatusView(
  key: string,
  derived: PrStatusView,
): PrStatusView | null {
  if (derived.autoMerge) {
    lastReviewDefinitive.delete(key);
    return derived;
  }
  if (!isPrStatusViewChecking(derived)) {
    remember(lastReviewDefinitive, key, derived);
    return derived;
  }
  return lastReviewDefinitive.get(key) ?? null;
}

export function clearReviewPrStatusView(key: string): void {
  lastReviewDefinitive.delete(key);
}

/** Arm the mask from a PERSISTED state (pr-island-last-state hydration) so
 *  the first fetch after an app relaunch / dev reload is masked exactly like
 *  an in-session one. Live derivations always win: the seed applies only when
 *  the generation has no anchor yet. */
export function seedPrIslandStability(key: string, state: PrIslandState): void {
  if (state.kind === "checking") return;
  if (lastDefinitive.has(key)) return;
  remember(lastDefinitive, key, state);
}

/** Forget the definitive state for a key — called by direct actions right
 *  before their optimistic patch (the previous state is intentionally void,
 *  so a following transient must not be masked by it) and available for a
 *  PR-number change. */
export function clearPrIslandStability(key: string): void {
  lastDefinitive.delete(key);
  lastGitStatus.delete(key);
}

export function resetPrIslandStabilityForTesting(): void {
  lastDefinitive.clear();
  lastGitStatus.clear();
  lastReviewDefinitive.clear();
}
