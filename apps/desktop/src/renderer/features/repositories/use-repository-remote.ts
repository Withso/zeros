import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { gitRepoBranchCatalog, type RepoRemote } from "../../platform/git";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { useNativeRuntime } from "../../platform/runtime";
import { createBranchCatalogCache, GIT_READ_MAX_AGE_MS } from "../../state/read-caches";
import { useCachedRead } from "../../state/use-cached-read";
import { isGithubDotComRemote, parseRemote } from "../../shell/pr/github-url";

export function repositoryRemoteUrl(remote: RepoRemote): string {
  return remote.githubUrl ?? remote.url;
}

async function readCatalog(key: string) {
  const [repoRoot] = JSON.parse(key) as [string, string | null];
  const catalog = await gitRepoBranchCatalog({ repoRoot, fetch: false });
  if (!catalog || !Array.isArray(catalog.remotes)) {
    throw new Error("Repository remotes are unavailable.");
  }
  return catalog;
}

/** A blank origin can mean a local-only repo or a configured remote with a
 * different name. Reuse Create's exact-repository, local-ref catalog to tell
 * them apart; active consumers share one read and never fetch or wake a VM. */
export function useRepositoryRemote(
  repoRoot: string | null | undefined,
  originUrl: string | null,
  active = true,
): { remoteUrl: string | null; localOnly: boolean; pending: boolean } {
  const nativeReady = useNativeRuntime().ready;
  const origin = originUrl?.trim() || null;
  const needsCatalog = !origin || (!isGithubDotComRemote(origin) &&
    !!parseRemote(origin) && (!origin.includes("://") || origin.startsWith("ssh://")));
  const key = needsCatalog && repoRoot && !isCloudWorkspace(repoRoot) && !isRemoteDestinationValue(repoRoot)
    ? JSON.stringify([repoRoot, originUrl])
    : null;
  const { data: catalog, error } = useCachedRead(createBranchCatalogCache, key, readCatalog, {
    enabled: active && nativeReady,
    maxAgeMs: GIT_READ_MAX_AGE_MS,
  });
  const remote = catalog?.remotes.find(candidate => origin
    ? candidate.url === origin
    : candidate.name === catalog.effectiveRemote);
  return {
    remoteUrl: remote ? repositoryRemoteUrl(remote) : origin,
    pending: key !== null && !catalog && !error,
    localOnly: !origin && (!catalog || catalog.remotes.length === 0),
  };
}

/** Origin-only consumers must not switch to the configured remote when origin is absent. */
export function useRepositoryOrigin(
  repoRoot: string | null | undefined,
  originUrl: string | null,
  active: boolean,
) {
  return useRepositoryRemote(originUrl?.trim() ? repoRoot : null, originUrl, active);
}
