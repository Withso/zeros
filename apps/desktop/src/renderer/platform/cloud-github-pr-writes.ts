/** Advances as each cloud PR write starts and settles: a PR read reused across refreshes (cloud-pr-direct) never
 * spans one. Kept apart from cloud-github-pr so the reuse can read it without importing the transport. */
let version = 0;
export function noteCloudGithubPrWrite(): void { version++; }
export function cloudGithubPrWriteVersion(): number { return version; }
