/** Direct reads (direct-reads-v1), Mac half. Only file and Git reads use this Mac's read socket; chat, message and
 * turn reads stay on the relay, whose history mirror and change feed they share. The worker's own filter
 * (isDirectReadFrame) still applies on top of this list. */
export const MAC_DIRECT_READ_OPS: ReadonlySet<string> = new Set([
  "fs.listDir", "file.tree", "file.read", "file.readRange", "file.ignored", "file.search",
  "git.status", "git.changeCounts", "git.changeLineCounts", "git.hasChanges", "git.diff", "git.show", "git.blame", "git.log",
  "git.branches", "git.remoteBranches", "git.listAllBranches", "git.stashList", "git.tagList", "git.repoBranchCatalog",
]);

/** Main → renderer: a workspace's read socket closed; its next read goes over the relay and dials again. */
export const CLOUD_READ_CLOSED_EVENT = "cloud-read:closed";
export type CloudReadClosedEvent = { workspaceId: string };

/** Why a read went over the relay instead (closed names: the census carries nothing else). */
export type CloudReadRelayReason = "not_open" | "closed" | "refused" | "instance" | "expiring" | "invalid";
/** `engine`: the desktop Design capabilities the VM serves on a Design socket (direct-design-engine-v1). `again`: only
 * the line of a Design socket broke, and a dial after this many milliseconds may open it. */
export type CloudReadDialReply = { open: true; instanceId: string; engine?: string[] } | { open: false; again?: number };
export type CloudReadRequestReply = { frame: Record<string, unknown> } | { relay: CloudReadRelayReason };
