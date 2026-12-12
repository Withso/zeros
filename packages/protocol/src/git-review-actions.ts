import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
export { hasIndependentHeadRoots, configuredPullStrategy, validateGitReference, requireGitPaths, validateGitReset, gitResetArgs, gitRestoreArgs } from "./git-operations";
export type { GitPullStrategy, GitResetMode } from "./git-operations";
export { parseGitRemotes, parseGitCatalogRefs, parseGitBranchRefs, parseGitWorktrees } from "./git-branches";
export { EMPTY_GIT_BLAME, GIT_BLAME_ARGS, isGitBlameUnavailable, parseGitBlame } from "./git-blame";
export type { GitBlameCommit, GitBlameRange, GitBlameResult } from "./git-blame";
export {
  parseMergeConflicts,
  applyConflictChoices,
  conflictReplacement,
} from "./merge-conflicts";
export type {
  MergeConflict,
  MergeConflictParseResult,
  ConflictChoice,
} from "./merge-conflicts";

const utf8 = new TextEncoder();

/** An absent file and empty text have distinct revisions. */
export function reviewContentRevision(content: string | null): string {
  return bytesToHex(
    sha256(utf8.encode(content === null ? "absent" : `text\0${content}`)),
  );
}
