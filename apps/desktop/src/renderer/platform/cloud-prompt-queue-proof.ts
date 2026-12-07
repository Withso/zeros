import type { CloudCacheTarget } from "../../../shared/cloud-chat-cache";

type Proof = (target: CloudCacheTarget) => number | undefined;
type Pushed = (target: CloudCacheTarget) => boolean;
let proof: Proof | null = null;
let pushed: Pushed | null = null;

/** The prompt runtime answers which conversation queue revision this Mac can prove current, and whose receipts a live
 * stream pushes. */
export function provideCloudPromptQueueProof(next: Proof, nextPushed?: Pushed): () => void {
  proof = next; pushed = nextPushed ?? null;
  return () => { if (proof === next) { proof = null; pushed = null; } };
}

/** A conversation's queue revision this Mac holds proof is the server's current one, or undefined. */
export function provenCloudPromptQueueRevision(target: CloudCacheTarget): number | undefined {
  try { return proof?.(target); } catch { return undefined; }
}

/** A live stream pushes this conversation's receipts: an open chat's queue comes from them, so a history read needs no
 * receipts read of its own (the cached snapshot only paints a cold open, which refreshes it). */
export function cloudPromptReceiptsPushed(target: CloudCacheTarget): boolean {
  try { return pushed?.(target) === true; } catch { return false; }
}
