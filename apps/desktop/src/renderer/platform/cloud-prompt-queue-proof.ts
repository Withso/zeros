import type { CloudCacheTarget } from "../../../shared/cloud-chat-cache";

type Proof = (target: CloudCacheTarget) => number | undefined;
let proof: Proof | null = null;

/** The prompt runtime answers which conversation queue revision this Mac can prove current. */
export function provideCloudPromptQueueProof(next: Proof): () => void {
  proof = next;
  return () => { if (proof === next) proof = null; };
}

/** A conversation's queue revision this Mac holds proof is the server's current one, or undefined. */
export function provenCloudPromptQueueRevision(target: CloudCacheTarget): number | undefined {
  try { return proof?.(target); } catch { return undefined; }
}
