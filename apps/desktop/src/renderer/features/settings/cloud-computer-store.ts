import { useCallback, useEffect, useRef, useState } from "react";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { getOrganizationStoreGeneration, getTeamStoreState } from "../team/team-store";
import { personalCloudOrganization } from "../team/personal-cloud";
import { CONTROL_PLANE_URL, ControlPlaneError } from "../team/control-plane";
import { getCloudV2Computer, saveCloudV2ComputerRecipe, type CloudV2Computer, type CloudV2RepositoryDraft } from "../../platform/cloud-v2";
import { editableRepositories, newerRecipe, RecipeSaveQueue } from "./cloud-computer-model";

export type CachedComputer = CloudV2Computer & { recipeNeedsRefresh?: true };
export const computers = new KeyedAsyncCache<CachedComputer>({ maxEntries: 16 });
export const MAX_REPOSITORIES = 10;
export const TYPING_SAVE_MS = 600;

export const computerKey = (userId: string, organizationId: string) => JSON.stringify([CONTROL_PLANE_URL, getOrganizationStoreGeneration(), userId, organizationId]);
export function assertComputerOwner(key: string, organizationId: string): void {
  const me = getTeamStoreState().me, organization = (me?.organizations ?? me?.teams)?.find(row => row.id === organizationId);
  // A Personal organization's Computer is its owner's, only while its cloud is usable (Pro).
  const personal = organization?.isPersonal ? personalCloudOrganization(me) : null;
  if (!me || key !== computerKey(me.user.id, organizationId) || !organization ||
      (organization.isPersonal ? personal?.id !== organizationId || personal.seat !== "pro" : organization.role !== "owner" && organization.role !== "admin"))
    throw new Error("The Cloud Computer account changed. Reopen its settings.");
}
// Start intent warming only for organization managers.
export function prefetchCloudComputer(userId: string, organization: ComputerOwner): void {
  if (!managesComputer(organization)) return;
  void computers.load(computerKey(userId, organization.id), () => getCloudV2Computer(organization.id), { maxAgeMs: 30_000 })
    .catch(() => undefined);
}

/** Keep the last confirmed display while an organization deletion makes its recipe unsafe to edit. */
export function refreshCloudComputerRecipe(key: string, organizationId: string): void {
  const current = computers.peekSnapshot(key).data;
  if (current) computers.setData(key, { ...current, recipeNeedsRefresh: true });
  else computers.invalidate(key);
  void computers.load(key, () => {
    assertComputerOwner(key, organizationId);
    return getCloudV2Computer(organizationId);
  }, { force: true }).catch(() => undefined);
}

type ComputerOwner = { id: string; isPersonal: boolean; role?: string; seat?: string; workspaceCapabilities?: { cloud: boolean } };
/** An organization's owners and admins manage its Computer; a Personal cloud's owner does, with Pro. */
function managesComputer(organization: ComputerOwner): boolean {
  if (organization.isPersonal) return organization.workspaceCapabilities?.cloud === true && organization.seat === "pro";
  return organization.role === "owner" || organization.role === "admin";
}

export function message(error: unknown): string {
  if (error instanceof ControlPlaneError) return error.message;
  return "The Cloud Computer request failed. Try again.";
}

// Omit empty recipe fields so a cleared override is sent as absent.
export function patchRepository(rows: readonly CloudV2RepositoryDraft[], repository: string,
  patch: { ref?: string; setup?: string; setupScript?: string }): CloudV2RepositoryDraft[] {
  return rows.map(row => {
    if (row.repository !== repository) return row;
    const next = { ...row, ...patch };
    return { repository: next.repository, ...(next.ref?.trim() ? { ref: next.ref.trim() } : {}), ...(next.setup?.trim() ? { setup: next.setup } : {}),
      ...(next.setupScript ? { setupScript: next.setupScript } : {}) };
  });
}

// Use the newest cached revision, including refreshes not yet reflected in React.
export function publishRecipe(key: string, latest: { current: { data: CloudV2Computer | undefined; revision: number | undefined } },
  saved: { recipe: NonNullable<CloudV2Computer["recipe"]>; recipeRevision: number }): void {
  const current = computers.peekSnapshot(key).data;
  if (current?.recipeNeedsRefresh) return;
  const next = newerRecipe(current ?? latest.current.data, saved);
  if (!next) return;
  latest.current = { data: next, revision: saved.recipeRevision };
  computers.setData(key, next);
}

export function useRecipeDraft(organizationId: string, key: string, data: CloudV2Computer | undefined,
  refresh: () => void, onError: (text: string) => void) {
  const [local, setLocal] = useState<CloudV2RepositoryDraft[] | null>(null);
  const legacy = data !== undefined && data.recipeRevision === undefined;
  const latest = useRef({ data, revision: data?.recipeRevision });
  latest.current = { data, revision: data?.recipeRevision };
  const callbacks = useRef({ refresh, onError });
  callbacks.current = { refresh, onError };
  const [queue] = useState(() => new RecipeSaveQueue<CloudV2RepositoryDraft[]>({
    save: async (repositories, revision) => {
      assertComputerOwner(key, organizationId);
      const saved = await saveCloudV2ComputerRecipe(organizationId, repositories, revision);
      assertComputerOwner(key, organizationId);
      publishRecipe(key, latest, saved);
      return saved.recipeRevision;
    },
    serverRevision: () => latest.current.revision,
    onSaved: () => setLocal(null),
    onError: error => {
      setLocal(null); callbacks.current.refresh();
      callbacks.current.onError(error instanceof ControlPlaneError && error.code === "computer_recipe_changed"
        ? "The Cloud Computer changed elsewhere. The latest repositories are shown." : message(error));
    },
  }));
  // Finish a same-account save on navigation; never send a retired account's queued edit.
  useEffect(() => () => {
    if (!queue.waiting) return;
    try { assertComputerOwner(key, organizationId); void queue.flush(); }
    catch { queue.cancel(); }
  }, [queue, key, organizationId]);

  const edit = useCallback((next: CloudV2RepositoryDraft[], delayMs: number) => {
    setLocal(next);
    if (!legacy) queue.push(next, delayMs);
  }, [legacy, queue]);
  const reset = useCallback(() => { queue.cancel(); setLocal(null); }, [queue]);
  return { local, legacy, edit, settle: () => queue.settle(), revision: () => queue.revision(), reset, latest };
}


export function useCloudComputerRepositories(userId: string | null, organization: ComputerOwner | null,
  enabled: boolean): string[] {
  const manages = !!userId && !!organization && managesComputer(organization);
  const read = useRecoveringRead(computers, manages ? computerKey(userId!, organization!.id) : null,
    (key) => getCloudV2Computer((JSON.parse(key) as string[])[3]!), { enabled, maxAgeMs: 30_000 });
  const data = read.data;
  if (!manages || !data) return [];
  return (data.recipe?.repositories ?? editableRepositories(data.builds.find(build => build.id === data.activeBuildId))).map(row => row.repository);
}
