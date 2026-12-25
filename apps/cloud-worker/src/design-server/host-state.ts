import { resolve } from "node:path";
import type { Workspace } from "@zeros/design-engine/host/git";
import { GitError } from "@zeros/design-engine/git-errors";

/** One checkout the Design engine serves. `id` is the desktop's workspace key
 * (`cloud://<organization>/<workspace>[/<folder>]`), so replies name the same
 * owner the canvas asked about; `path` is the checkout on this VM. */
export interface DesignHostCheckout {
  id: string;
  path: string;
  organizationId: string;
  repository: string;
  branch: string;
  baseBranch: string;
}

export interface DesignHostConfig {
  /** Private Design state (transactions, storage, recognition, fonts): outside every checkout. */
  dataDir: string;
  checkouts(): readonly DesignHostCheckout[];
  /** Whether an agent works on this machine. */
  agentsAtWork?(): boolean;
  /** A Design checkpoint commit, made by the checkout's own Git service. */
  commit?(workspaceId: string, message: string): Promise<unknown>;
  /** A Git panel read (`git.status`, `git.diff`) on the checkout's own Git service, for Design review. */
  gitRead?(workspaceId: string, op: "git.status" | "git.diff", params: Record<string, unknown>): Promise<unknown>;
}

let config: DesignHostConfig | undefined;
const meta = new Map<string, string>();

export function configureDesignHost(next: DesignHostConfig | undefined): void {
  config = next;
  meta.clear();
}

export function designHost(): DesignHostConfig {
  if (!config) throw new GitError({ code: "WORKSPACE_NOT_FOUND", message: "Design is not available in this workspace yet." });
  return config;
}

export const designHostMeta = meta;

export function unavailable(feature: string): GitError {
  return new GitError({ code: "VALIDATION_FAILED", message: `${feature} is not available in cloud workspaces yet.` });
}

export function samePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

export function designWorkspace(checkout: DesignHostCheckout): Workspace {
  return {
    id: checkout.id,
    organizationId: checkout.organizationId,
    placement: "cloud",
    repoSlug: checkout.repository,
    repoRoot: checkout.path,
    branch: checkout.branch,
    baseBranch: checkout.baseBranch,
    path: checkout.path,
    status: "in-progress",
    createdAt: 0,
    archivedAt: null,
    stashRef: null,
    prNumber: null,
    prState: null,
    prUrl: null,
    agentId: null,
    lastActiveAt: null,
  };
}

export function designCheckouts(): Workspace[] {
  return config ? config.checkouts().map(designWorkspace) : [];
}
