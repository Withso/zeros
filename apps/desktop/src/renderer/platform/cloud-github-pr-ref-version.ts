/** A leaf (no imports) so the PR ref-version module and the cloud PR transport can share one reader without an import
 * chain: ref hints (new commits) end a PR answer shared between views. */
let read: (workspaceKey: string) => number = () => 0;
export function setCloudGithubPrRefVersion(reader: (workspaceKey: string) => number): void { read = reader; }
export function cloudGithubPrRefVersion(workspaceKey: string): number { return read(workspaceKey); }
