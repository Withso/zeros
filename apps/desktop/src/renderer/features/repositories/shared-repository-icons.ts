import { useEffect, useSyncExternalStore } from "react";
import { z } from "zod";
import { cloudAccountRequest } from "../../platform/cloud-workspaces";
import { isCloudRepositorySlug } from "../../platform/bridge/cloud-workspace-key";
import { getOrganizationStoreGeneration } from "../team/team-store";
import type { RepositoryIconChoice } from "./repository-icons";

/** What the control plane accepts for an icon every member sees. */
export const MAX_SHARED_ICON_UPLOAD_CHARS = 64_000;

const Icon = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("lucide"), value: z.string().min(1).max(64) }),
  z.object({ kind: z.literal("emoji"), value: z.string().min(1).max(32) }),
  z.object({ kind: z.literal("upload"), dataUrl: z.string().max(MAX_SHARED_ICON_UPLOAD_CHARS).regex(/^data:image\/(?:png|jpeg);base64,/) }),
]);
const Document = z.object({
  icons: z.array(z.object({ repository: z.string(), icon: Icon.nullable().catch(null) })).max(5000),
  canEdit: z.boolean(),
});

export type SharedRepositoryIcons = { icons: ReadonlyMap<string, RepositoryIconChoice>; canEdit: boolean };

const path = (organizationId: string) => `/v1/cloud-v2/organizations/${encodeURIComponent(organizationId)}/repository-icons`;
const documents = new Map<string, { generation: number; value: SharedRepositoryIcons }>();
const flights = new Map<string, Promise<void>>();
// An older control plane has no list; ask again only after a while.
const failures = new Map<string, number>();
const RETRY_AFTER_MS = 5 * 60_000;
const listeners = new Set<() => void>();
let version = 0;
const notify = () => { version++; for (const listener of listeners) listener(); };

/** The organization and `owner/name` a cloud repository group names
 * (`cloud-<organization>:github.com:<owner>/<name>`). Project groups of
 * several repositories have none. */
export function cloudRepositoryOfSlug(slug: string | null | undefined): { organizationId: string; repository: string } | null {
  if (!isCloudRepositorySlug(slug)) return null;
  const match = /^cloud-([0-9a-f-]{36}):github\.com:([^/]+\/[^/]+)$/i.exec(slug);
  return match ? { organizationId: match[1]!.toLowerCase(), repository: match[2]! } : null;
}

const repositoryKey = (repository: string) => repository.toLowerCase();

export function sharedRepositoryIconsSnapshot(organizationId: string | null | undefined): SharedRepositoryIcons | null {
  if (!organizationId) return null;
  const entry = documents.get(organizationId);
  return entry && entry.generation === getOrganizationStoreGeneration() ? entry.value : null;
}

export function sharedRepositoryIcon(organizationId: string, repository: string): RepositoryIconChoice | null {
  return sharedRepositoryIconsSnapshot(organizationId)?.icons.get(repositoryKey(repository)) ?? null;
}

function publish(organizationId: string, generation: number, value: SharedRepositoryIcons): void {
  if (generation !== getOrganizationStoreGeneration()) return;
  documents.set(organizationId, { generation, value });
  notify();
}

/** One shared read per organization and account; failures keep the last list. */
export function loadSharedRepositoryIcons(organizationId: string, force = false): Promise<void> {
  const generation = getOrganizationStoreGeneration();
  if (!force && sharedRepositoryIconsSnapshot(organizationId)) return Promise.resolve();
  const key = `${generation}:${organizationId}`;
  const existing = flights.get(key);
  if (existing) return existing;
  if (!force && Date.now() - (failures.get(key) ?? -Infinity) < RETRY_AFTER_MS) return Promise.resolve();
  const flight = cloudAccountRequest(path(organizationId), Document).then(document => {
    const icons = new Map<string, RepositoryIconChoice>();
    for (const row of document.icons) if (row.icon) icons.set(repositoryKey(row.repository), row.icon);
    publish(organizationId, generation, { icons, canEdit: document.canEdit });
  }).catch(() => { failures.set(key, Date.now()); }).finally(() => { flights.delete(key); });
  flights.set(key, flight);
  return flight;
}

/** Sets or clears the icon every member of the organization sees. */
export async function saveSharedRepositoryIcon(organizationId: string, repository: string, icon: RepositoryIconChoice | null): Promise<void> {
  const generation = getOrganizationStoreGeneration();
  await cloudAccountRequest(`${path(organizationId)}?repository=${encodeURIComponent(repository)}`, z.object({}).passthrough(),
    { method: "PUT", body: { icon }, idempotencyKey: crypto.randomUUID() });
  const current = sharedRepositoryIconsSnapshot(organizationId);
  const icons = new Map(current?.icons ?? []);
  if (icon) icons.set(repositoryKey(repository), icon);
  else icons.delete(repositoryKey(repository));
  publish(organizationId, generation, { icons, canEdit: current?.canEdit ?? true });
}

export function subscribeSharedRepositoryIcons(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const sharedRepositoryIconsVersion = (): number => version;

/** The organization's shared icons, read once while `active`. */
export function useSharedRepositoryIcons(organizationId: string | null | undefined, active: boolean): SharedRepositoryIcons | null {
  useSyncExternalStore(subscribeSharedRepositoryIcons, sharedRepositoryIconsVersion, sharedRepositoryIconsVersion);
  useEffect(() => {
    if (active && organizationId) void loadSharedRepositoryIcons(organizationId);
  }, [active, organizationId]);
  return sharedRepositoryIconsSnapshot(organizationId);
}

export function resetSharedRepositoryIconsForTests(): void { documents.clear(); flights.clear(); failures.clear(); notify(); }
