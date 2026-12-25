import { z } from "zod";
import { HttpError } from "../../authz.js";
import type { CloudV2Computers } from "../computer.js";
import type { CloudGithubConnections } from "../github-connections.js";
import type { CloudProjects } from "../projects.js";
import { CLOUD_SOURCE_PARALLEL, mapBounded } from "../source-authority.js";
import type { CloudV2Store, CloudV2InstalledRepository } from "../store.js";
import type { ApiScope } from "./reads.js";

type Access = Awaited<ReturnType<CloudGithubConnections["access"]>>;
const unverified = () => new HttpError(503, "github_unavailable", "Repository access could not be verified");
/** The repository as its GitHub account reads it now. Null where it can't. */
async function readable(access: Access, target: { repository: string; repositoryId: string }) {
  try {
    const current = await access.api.repository(target);
    await access.api.http.json(`/repositories/${current.repositoryId}/branches?per_page=1`, z.array(z.unknown()).max(1));
    return current;
  } catch (error) {
    if (!(error instanceof HttpError) || ![403, 404].includes(error.status)) throw error;
    return null;
  }
}

/** `repository` is what a create takes. One that is a project's ID also names that project's `repositories`. */
export type ApiRepository = { repository: string; defaultBranch: string | null; name?: string; current?: true; repositories?: string[] };

/** The first `end` projects that this person can begin a workspace from: those whose every repository they can read. */
export async function readApiProjects(scope: ApiScope & { workspaceId?: string | null }, projects: Pick<CloudProjects, "sources">,
  connections: CloudGithubConnections | undefined, end: number): Promise<ApiRepository[]> {
  const sources = await projects.sources(scope.organizationId, scope.userId, scope.workspaceId ?? null);
  if (!sources.length) return [];
  if (!connections) throw unverified();
  const access = await connections.access(scope), read = new Map<string, ReturnType<typeof readable>>(), allowed: ApiRepository[] = [];
  const once = (target: { repository: string; repositoryId: string }) => {
    const known = read.get(target.repositoryId) ?? readable(access, target);
    read.set(target.repositoryId, known);
    return known;
  };
  for (let at = 0; at < sources.length && allowed.length < end; at += CLOUD_SOURCE_PARALLEL)
    for (const row of await mapBounded(sources.slice(at, at + CLOUD_SOURCE_PARALLEL), CLOUD_SOURCE_PARALLEL, async ({ repository, current, project }): Promise<ApiRepository | null> => {
      let defaultBranch: string | null = null;
      for (const [index, entry] of project.repositories.entries()) {
        const found = await once(entry);
        if (!found) return null;
        if (index === 0) defaultBranch = entry.defaultBranch ?? found.defaultBranch;
      }
      return { repository, defaultBranch, name: project.name, ...(current ? { current } : {}),
        ...(repository === project.id ? { repositories: project.repositories.map(entry => entry.repository) } : {}) };
    })) if (row) allowed.push(row);
  await access.assertCurrent();
  return allowed;
}

export async function readApiRepositories(scope: ApiScope, store: CloudV2Store, computers: Pick<CloudV2Computers, "buildSourceTargets">,
  connections: CloudGithubConnections | undefined): Promise<CloudV2InstalledRepository[]> {
  const active = await store.activeComputer(scope.organizationId);
  // Projects off again: creates come from the build that the base had replaced.
  const computer = active?.baseOnly ? (await store.legacyComputer(scope.organizationId)) ?? active : active;
  if (!computer) return [];
  if (!connections) throw unverified();
  const targets = await computers.buildSourceTargets(scope.organizationId, computer.buildId);
  // Credential renewal owns its short refresh lease; listing never enters
  // source admission or a VM lifecycle operation.
  const access = await connections.access(scope);
  const allowed: CloudV2InstalledRepository[] = [];
  for (const entry of computer.repositories) {
    const target = targets.find(target => target.repository.toLowerCase() === entry.repository.toLowerCase());
    if (!target) throw new HttpError(409, "cloud_source_review_required", "The original repository identity needs verification");
    const current = await readable(access, target);
    if (current) allowed.push({ repository: current.repository, defaultBranch: entry.defaultBranch });
  }
  await access.assertCurrent();
  if ((await store.activeComputer(scope.organizationId))?.buildId !== active!.buildId)
    throw new HttpError(409, "cloud_computer_changed", "The Cloud Computer changed. Try again");
  return allowed;
}
