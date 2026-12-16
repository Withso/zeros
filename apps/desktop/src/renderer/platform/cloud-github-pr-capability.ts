import {
  cloudWorkspaceKey,
  type CloudWorkspaceTarget,
} from "./bridge/cloud-workspace-key";
import type { CloudWorkspaceDocument } from "./cloud-workspace-contract";

// Keep the catalog capability independent of UI and state so reads and writes share one authority.
/** The admitted catalog's pin for one repository: the server-pinned GitHub repository and the workspace's branch. */
export type CloudGithubPrPin = Readonly<{ repository: string; repositoryId: string; branch: string }>;
type CatalogContext = Readonly<{ signature: string; presentation: string; version: number; pin: CloudGithubPrPin | null;
  head: string | null }>;
let contexts: ReadonlyMap<string, CatalogContext> = new Map();
/** Workspace keys whose control plane accepts `deleteBranch` on a merge, and gh.prAutoMerge. */
let deleteBranchKeys: ReadonlySet<string> = new Set();
let autoMergeKeys: ReadonlySet<string> = new Set();
let version = 0, documentVersion = 0;
/** Each key's own document, as last published: its revision moves only when that document changed (its update time or
 * GitHub state), never for another workspace's change or an unchanged re-read. */
let documents: ReadonlyMap<string, Readonly<{ signature: string; revision: number }>> = new Map();
export function cloudGithubPrDocumentRevision(key: string): number {
  return documents.get(key)?.revision ?? 0;
}
const listeners = new Set<(key: string, retainPresentation: boolean) => void>();
export function onCloudGithubPrContextChange(
  listener: (key: string, retainPresentation: boolean) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function publishCloudGithubPrCapabilities(
  workspaces: Iterable<CloudWorkspaceDocument>,
): void {
  const next = new Map<string, CatalogContext>(), nextDocuments = new Map<string, { signature: string; revision: number }>();
  const nextDeleteBranch = new Set<string>(), nextAutoMerge = new Set<string>();
  const publish = (key: string, repository: unknown, github: CloudWorkspaceDocument["github"], updatedAt: unknown) => {
    const shown = JSON.stringify([updatedAt, github]), held = documents.get(key);
    nextDocuments.set(key, held?.signature === shown ? held : { signature: shown, revision: ++documentVersion });
    const presentation = JSON.stringify([repository, github?.repositoryId, github?.branch, github?.baseBranch]);
    const signature = JSON.stringify([presentation, github?.headSha]);
    const previous = contexts.get(key);
    const slug = typeof repository === "string" ? repository
      : repository && typeof repository === "object" && "owner" in repository && "name" in repository
        ? `${String(repository.owner)}/${String(repository.name)}` : null;
    const pin = slug && github?.repositoryId && github.branch ? { repository: slug, repositoryId: github.repositoryId, branch: github.branch } : null;
    const head = typeof github?.headSha === "string" ? github.headSha : null;
    next.set(key, previous?.signature === signature ? previous : { signature, presentation, version: ++version, pin, head });
  };
  for (const document of workspaces) {
    if (document.capabilities?.githubPullRequests !== 1) continue;
    const key = cloudWorkspaceKey({
      organizationId: document.organizationId,
      workspaceId: document.id,
    });
    publish(key, document.repository, document.github, document.updatedAt);
    if (document.capabilities.githubDeleteBranch === 1) nextDeleteBranch.add(key);
    if (document.capabilities.githubAutoMerge === 1) nextAutoMerge.add(key);
    // A workspace of several repositories: each repository's own context, under
    // its key, so a branch or head change in one retires only its authority.
    const root = document.root, list = document.repositories;
    if (root && list && list.length > 1) list.forEach((entry, index) => {
      if (!entry.checkoutPath.startsWith(`${root}/`)) return;
      publish(`${key}/${entry.checkoutPath.slice(root.length + 1)}`, entry.repository, entry.github ?? (index === 0 ? document.github : undefined),
        document.updatedAt);
    });
  }
  const previous = contexts;
  contexts = next; documents = nextDocuments; deleteBranchKeys = nextDeleteBranch; autoMergeKeys = nextAutoMerge;
  // Notify only after publishing new authority; switching A → B → A must not revive the original lifetime.
  for (const key of new Set([...previous.keys(), ...next.keys()])) {
    if (previous.get(key) !== next.get(key))
      for (const listener of listeners) listener(key, !!next.get(key) && previous.get(key)?.presentation === next.get(key)?.presentation);
  }
}
export function hasCloudGithubPrCapability(
  target: CloudWorkspaceTarget,
): boolean {
  return contexts.has(cloudWorkspaceKey(target));
}
export function cloudGithubPrAcceptsDeleteBranch(target: CloudWorkspaceTarget): boolean {
  return deleteBranchKeys.has(cloudWorkspaceKey(target));
}
export function cloudGithubPrAcceptsAutoMerge(target: CloudWorkspaceTarget): boolean {
  return autoMergeKeys.has(cloudWorkspaceKey(target));
}
/** `repositoryKey`: one repository of a workspace of several, by its key. */
export function cloudGithubPrCatalogContext(
  target: CloudWorkspaceTarget,
  repositoryKey?: string,
): CatalogContext | undefined {
  // A repository missing from the catalog falls back to its workspace's context.
  return (repositoryKey && contexts.get(repositoryKey)) || contexts.get(cloudWorkspaceKey(target));
}

export function cloudGithubPrCatalogKeys(): IterableIterator<string> {
  return contexts.keys();
}

/** The pin for exactly this key (a workspace of one, or one repository of several), with no fallback; null when the
 * catalog does not admit GitHub pull requests there or has not pinned the repository and branch yet. */
export function cloudGithubPrPin(key: string): CloudGithubPrPin | null {
  return contexts.get(key)?.pin ?? null;
}

/** The head the catalog records for exactly this key (the workspace checkout's branch head), or null. */
export function cloudGithubPrHead(key: string): string | null {
  return contexts.get(key)?.head ?? null;
}
