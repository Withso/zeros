import { z } from "zod";
import { CLOUD_ENVIRONMENT_LIMITS, CloudEnvironmentMetadataSchema, CloudEnvironmentPatchSchema,
  CloudEnvironmentRepositoryIdSchema, isCloudEnvironmentPath, type CloudEnvironmentMetadata,
  type CloudEnvironmentPatch } from "@zeros/protocol/cloud-v2-relay";
import { cloudAccountRequest } from "../../platform/cloud-workspaces";
import { nativeInvoke } from "../../platform/runtime";
import type { LocalVariableSummary } from "./cloud-environment-bulk";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { CONTROL_PLANE_URL } from "../team/control-plane";
import { subscribeActiveTeam } from "../team/active-team";
import { getActiveOrganizationSnapshot, getOrganizationStoreGeneration, getTeamStoreState, subscribeOrganizationSnapshots } from "../team/team-store";
import { usableCloudOrganization } from "../team/cloud-owner";
import { desktopOrganizationChoices } from "../team/personal-organization";

export const cloudEnvironmentCache = new KeyedAsyncCache<CloudEnvironmentMetadata>({ maxEntries: 32 });
export type EnvironmentRepository = { id: string; owner: string; name: string };
export const cloudEnvironmentKey = (organizationId: string, repository: EnvironmentRepository) =>
  JSON.stringify([CONTROL_PLANE_URL, getTeamStoreState().me?.user.id, getOrganizationStoreGeneration(),
    organizationId, repository.id, `${repository.owner}/${repository.name}`]);
const scopeSchema = z.tuple([z.string(), z.string(), z.number(), z.string().uuid(), CloudEnvironmentRepositoryIdSchema,
  z.string().max(200).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).refine(value => !value.includes("\n"))]);
function assertScope(key: string) {
  const [backend, user, epoch, organization, repositoryId, repository] = scopeSchema.parse(JSON.parse(key));
  const me = getTeamStoreState().me;
  // The active cloud owner's environment, while this account's snapshot lets it hold cloud work.
  const owner = usableCloudOrganization(getActiveOrganizationSnapshot());
  if (backend !== CONTROL_PLANE_URL || user !== me?.user.id || epoch !== getOrganizationStoreGeneration() ||
      organization !== owner?.id ||
      !desktopOrganizationChoices(me).some(org => org.id === organization && usableCloudOrganization(org) && org.workspaceCapabilities.cloud))
    throw new Error("The environment selection changed. Reopen its settings.");
  return { organization, repositoryId, repository };
}

function intent(key: string, signal?: AbortSignal) {
  assertScope(key);
  const controller = new AbortController();
  const check = () => { controller.signal.throwIfAborted(); signal?.throwIfAborted(); return assertScope(key); };
  const observe = () => { try { check(); } catch { controller.abort(); } };
  const offAccount = subscribeOrganizationSnapshots(observe), offOwner = subscribeActiveTeam(observe);
  signal?.addEventListener("abort", observe, { once: true });
  return { check, signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    dispose: () => { offAccount(); offOwner(); signal?.removeEventListener("abort", observe); } };
}
const response = z.object({ environment: CloudEnvironmentMetadataSchema }).strict();
const path = (scope: ReturnType<typeof assertScope>) => `/v1/cloud-v2/organizations/${scope.organization}/environment/${scope.repositoryId}?repository=${encodeURIComponent(scope.repository)}`;

export async function readCloudEnvironment(key: string): Promise<CloudEnvironmentMetadata> {
  const owner = intent(key);
  try {
    const scope = owner.check();
    const result = await cloudAccountRequest(path(scope), response, undefined, { signal: owner.signal });
    owner.check();
    if (result.environment.repositoryId !== scope.repositoryId) throw new Error("Environment response changed repository.");
    return result.environment;
  } finally { owner.dispose(); }
}

export async function saveCloudEnvironment(key: string, patch: CloudEnvironmentPatch, signal?: AbortSignal): Promise<CloudEnvironmentMetadata> {
  const owner = intent(key, signal);
  try {
    const parsed = CloudEnvironmentPatchSchema.safeParse(patch);
    if (!parsed.success) throw Object.assign(new Error("Invalid environment input."), { code: parsed.error.issues[0]?.message });
    const scope = owner.check();
    const result = await cloudAccountRequest(path(scope), response,
      { method: "PATCH", body: parsed.data, idempotencyKey: crypto.randomUUID() }, { signal: owner.signal });
    owner.check();
    if (result.environment.repositoryId !== scope.repositoryId) throw new Error("Environment response changed repository.");
    const current = cloudEnvironmentCache.getSnapshot(key).data;
    const latest = current && current.revision > result.environment.revision ? current : result.environment;
    cloudEnvironmentCache.setData(key, latest);
    return latest;
  } finally { owner.dispose(); }
}

// Capture the owner, file and path before I/O; recheck the owner after reading and before saving.
export async function saveCloudEnvironmentFile(key: string, expectedRevision: number, selectedPath: string,
  file: Pick<File, "size" | "text">, signal?: AbortSignal): Promise<CloudEnvironmentMetadata> {
  const owner = intent(key, signal);
  try {
    if (!isCloudEnvironmentPath(selectedPath)) throw Object.assign(new Error("Invalid environment path."), { code: "cloud_environment_path_invalid" });
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > CLOUD_ENVIRONMENT_LIMITS.fileBytes)
      throw Object.assign(new Error("Environment file is too large."), { code: "cloud_environment_file_limit" });
    owner.check();
    const content = await file.text();
    owner.check();
    return await saveCloudEnvironment(key, { expectedRevision, files: [{ path: selectedPath, content }] }, owner.signal);
  } finally { owner.dispose(); }
}

const localFailure = z.object({ ok: z.literal(false), code: z.string().max(64) }).strict();
const localList = z.union([z.object({ ok: z.literal(true), variables: z.array(z.object({ name: z.string().max(128),
  tooLarge: z.boolean(), pointsToThisMac: z.boolean() }).strict()).max(1024) }).strict(), localFailure]);
const localCopy = z.union([z.object({ ok: z.literal(true), environment: CloudEnvironmentMetadataSchema }).strict(), localFailure]);
const failed = (code: string) => Object.assign(new Error("Cloud environment copy failed."), { code });

/** This Mac's Local variable names. Main keeps the values. */
export async function listLocalVariables(): Promise<LocalVariableSummary[]> {
  const result = localList.parse(await nativeInvoke("cloud_environment_local", { action: "list" }));
  if (!result.ok) throw failed(result.code);
  return result.variables;
}

/** Saves the named Local variables to this environment in one write. Main
 * reads each value from the Local vault and sends it to the control plane. */
export async function copyLocalVariables(key: string, expectedRevision: number, names: readonly string[],
  signal?: AbortSignal): Promise<CloudEnvironmentMetadata> {
  const owner = intent(key, signal);
  try {
    const scope = owner.check();
    const result = localCopy.parse(await nativeInvoke("cloud_environment_local", { action: "copy",
      organizationId: scope.organization, repositoryId: scope.repositoryId, repository: scope.repository,
      expectedRevision, operationId: crypto.randomUUID(), names: [...names] }));
    owner.check();
    if (!result.ok) throw failed(result.code);
    if (result.environment.repositoryId !== scope.repositoryId) throw new Error("Environment response changed repository.");
    const current = cloudEnvironmentCache.getSnapshot(key).data;
    const latest = current && current.revision > result.environment.revision ? current : result.environment;
    cloudEnvironmentCache.setData(key, latest);
    return latest;
  } finally { owner.dispose(); }
}

export function cloudEnvironmentError(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const messages: Record<string, string> = {
    cloud_environment_changed: "This environment changed elsewhere. Refresh it and save again.",
    cloud_environment_reserved: "That name is reserved for the cloud runtime. Choose an application variable name.",
    cloud_environment_variable_limit: "Keep at most 128 variables per repository.",
    cloud_environment_value_limit: "Each value must be at most 16 KiB.",
    cloud_environment_file_limit: "Choose at most 16 files, each at most 64 KiB.",
    cloud_environment_total_limit: "Keep the complete environment within 256 KiB.",
    cloud_environment_path_invalid: "Use a relative .env or .env.* path outside private and nested repositories.",
    cloud_environment_repository_limit: "The limit of 128 repository environments has been reached.",
    cloud_environment_unreadable: "The saved environment could not be read. Existing values were retained.",
    cloud_environment_invalid: "Check the variable names, values and file paths before saving.",
    local_environment_unreadable: "Your Local variables could not be read on this Mac.",
    local_environment_changed: "Your Local variables changed. Reopen the list and try again.",
    signed_out: "Sign in again to save cloud variables.",
  };
  return typeof code === "string" && Object.hasOwn(messages, code) ? messages[code]! :
    "Cloud environment is unavailable. Check your organization and GitHub connection, then try again.";
}
