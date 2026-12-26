import { pathToFileURL } from "node:url";
import type { JsonValue } from "./generated/serde_json/JsonValue";
import type { GuardianApprovalReview } from "./generated/v2/GuardianApprovalReview";
import type { GuardianApprovalReviewAction } from "./generated/v2/GuardianApprovalReviewAction";
import type { ItemGuardianApprovalReviewCompletedNotification } from "./generated/v2/ItemGuardianApprovalReviewCompletedNotification";

/** Codex 0.180.0 rates the risk of everything it judged, a bare no included. Without a rating its check broke, whatever the login or provider. */
export function codexCheckFailed({ status, riskLevel }: GuardianApprovalReview): boolean {
  return status === "timedOut" || (status === "denied" && !riskLevel);
}

/** What the adapter notes about Codex's own check, and whether a turn ends with it. */
export const CODEX_REVIEW_NOTICES = {
  review_unavailable: "now", subagent_folder_hidden: "now", review_refusals: "refusal", command_folder_hidden: "refusal",
} as const;

const snake = (name: string) => name.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);

function snakeKeys(value: unknown): JsonValue {
  if (Array.isArray(value)) return value.map(snakeKeys);
  if (value === null || typeof value !== "object") return value as JsonValue;
  return Object.fromEntries(Object.entries(value).flatMap(([key, field]) => field === undefined ? [] : [[snake(key), snakeKeys(field)]]));
}

/** `thread/approveGuardianDeniedAction` takes the review in Codex's own form, not in the one it was announced in. */
export function codexDeniedAction({ threadId: _thread, reviewId, review, action, ...rest }: ItemGuardianApprovalReviewCompletedNotification): JsonValue {
  return {
    id: reviewId,
    ...snakeKeys(rest) as object,
    ...snakeKeys({ ...review, status: snake(review.status) }) as object,
    action: snakeKeys({ ...action, type: snake(action.type), ...nativeFields(action) }),
  };
}

function nativeFields(action: GuardianApprovalReviewAction): object {
  switch (action.type) {
    case "command": case "execve": return { source: snake(action.source) };
    case "networkAccess": return { protocol: snake(action.protocol) };
    case "writeStdin": return { cwd: pathToFileURL(action.cwd).href };
    case "requestPermissions": {
      const { network, fileSystem } = action.permissions;
      if (!fileSystem) return {};
      // Either the entries or the two older lists, never both, and no empty ones.
      const { entries, globScanMaxDepth, read, write } = fileSystem;
      return { permissions: { network, fileSystem: entries ? { entries, globScanMaxDepth } : { ...(read && { read }), ...(write && { write }) } } };
    }
    default: return {};
  }
}
