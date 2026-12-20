// ──────────────────────────────────────────────────────────
// Create link request — a one-shot "pre-fill Create" intent
// ──────────────────────────────────────────────────────────
//
// A `create?repo=&branch=` link opens Create and asks it to choose that
// repository and branch. It never submits: any web page can fire the link.
// Like the Create-from request, this is ephemeral dialog state and is never
// persisted. The Create page resolves it once the side it shows has listed
// its repositories, then consumes it.

import { useSyncExternalStore } from "react";
import { projectForRepository, type CloudProjects } from "../../platform/cloud-github-levels";
import { githubRepository } from "../../state/project-identity";
import type { Project } from "../../state/projects-store";
import type { CreatePlacement } from "./create-placement";

export interface CreateLinkRequest {
  /** `owner/name`, as the link wrote it. */
  repository: string;
  branch: string | null;
  /** Monotonic identity, so a repeated link applies again. */
  id: number;
}

let current: CreateLinkRequest | null = null;
let nextId = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Publish immediately before the navigation that opens Create. */
export function requestCreateLink(target: { repository: string; branch: string | null }): void {
  current = { repository: target.repository, branch: target.branch, id: ++nextId };
  emit();
}

/** Settle one request. A newer request is left untouched. */
export function consumeCreateLinkRequest(id: number): void {
  if (current?.id !== id) return;
  current = null;
  emit();
}

export function peekCreateLinkRequest(): CreateLinkRequest | null {
  return current;
}

export function useCreateLinkRequest(): CreateLinkRequest | null {
  return useSyncExternalStore(subscribe, peekCreateLinkRequest, () => null);
}

export type CreateLinkDecision =
  | { kind: "wait" }
  | { kind: "local"; projectId: string }
  | { kind: "cloud-repository"; repositoryId: string }
  | { kind: "cloud-project"; projectId: string }
  | { kind: "switch-to-cloud" }
  | { kind: "missing" };

/** Where a link's repository is on the side Create shows. Local projects are
 * known at once; the cloud side waits for its lists. When the repository is
 * only on the other side and Create can switch, it switches; never both ways,
 * so a repository on neither side ends with a note. */
export function resolveCreateLinkRequest(args: {
  request: CreateLinkRequest;
  placement: CreatePlacement;
  /** Create offers both sides (This Mac and Cloud) to this owner. */
  canSwitch: boolean;
  localProjects: readonly Pick<Project, "id" | "originUrl">[];
  selectedProjectId: string | null;
  /** Null while the cloud side is still reading. */
  cloud: { repositoryIds: readonly string[]; projects: CloudProjects | null } | null;
}): CreateLinkDecision {
  const wanted = githubRepository(args.request.repository);
  if (!wanted) return { kind: "missing" };
  const key = `${wanted.owner}/${wanted.name}`;
  const local = args.localProjects.filter(project => {
    const repository = githubRepository(project.originUrl);
    return repository?.owner === wanted.owner && repository.name === wanted.name;
  });
  const localProject = local.find(project => project.id === args.selectedProjectId) ?? local[0];
  if (args.placement === "local") {
    if (localProject) return { kind: "local", projectId: localProject.id };
    return args.canSwitch ? { kind: "switch-to-cloud" } : { kind: "missing" };
  }
  if (!args.cloud) return { kind: "wait" };
  if (args.cloud.projects) {
    const project = projectForRepository(args.cloud.projects, key);
    if (project) return { kind: "cloud-project", projectId: project.id };
  } else if (args.cloud.repositoryIds.includes(key)) {
    return { kind: "cloud-repository", repositoryId: key };
  }
  return localProject && args.canSwitch ? { kind: "local", projectId: localProject.id } : { kind: "missing" };
}

/** Test-only reset for the module singleton. */
export function resetCreateLinkRequestForTests(): void {
  current = null;
  nextId = 0;
  listeners.clear();
}
