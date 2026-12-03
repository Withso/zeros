// ──────────────────────────────────────────────────────────
// Diff CodeView reconciliation version
// ──────────────────────────────────────────────────────────
//
// @pierre/diffs keeps a virtualized item record by `id` and only replaces its
// content when the numeric `version` changes. Derive a stable version from the
// complete rendered content and view state.
// Combining two independent 32-bit accumulators gives a safe 53-bit integer;
// equal-length edits no longer collapse onto the same length-based version.
// ──────────────────────────────────────────────────────────

/** Fast, non-cryptographic content version for a CodeView item. */
export function diffViewVersion(patch: string): number {
  let low = 0x811c9dc5;
  let high = 0x9e3779b9;
  for (let index = 0; index < patch.length; index += 1) {
    const code = patch.charCodeAt(index);
    low = Math.imul(low ^ code, 0x01000193);
    high = Math.imul(high ^ code ^ index, 0x85ebca6b);
  }
  // 21 high bits + 32 low bits stays within Number.MAX_SAFE_INTEGER.
  return (high >>> 11) * 0x1_0000_0000 + (low >>> 0);
}
