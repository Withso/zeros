import { z } from "zod";
import { cloudRequestCensus } from "./cloud-request-census";
import type { CloudWorkspaceDetailReason } from "../../../shared/cloud-request-census";
import { CloudGithubUnavailableReasonSchema } from "@zeros/protocol/cloud-github-connection";
import { parseWorkspaceDisplayName, WORKSPACE_TITLE_CODE_POINTS_FEATURE } from "@zeros/protocol/workspace-display-name";
import { CloudAgentProviderSchema } from "@zeros/protocol/agent-providers";
import { CloudV2AgentCostSchema, CloudV2SetupStatusSchema, RepositorySetupPathSchema, WORKSPACE_REPOSITORIES_FEATURE } from "@zeros/protocol/cloud-v2-relay";

/** Declared on connect: the control plane refuses a workspace of several repositories to a desktop without it. */
export const WORKSPACE_REPOSITORIES_CLIENT_FEATURE = WORKSPACE_REPOSITORIES_FEATURE;
import { ownershipOf, sharingOf } from "./team-sharing-schema";
import { sharingFor } from "./team-sharing-registry";
import { isCloudWorkspacePageOwner } from "@zeros/protocol/cloud-workspace-link";
import { isWorkspaceNumber, type WorkspaceAddress } from "@zeros/protocol/local-orchestration";
import { prepareCloudPromptErasure } from "./cloud-prompt-erasure";
import { cloudAccountRequest } from "./cloud-workspaces";
import { ControlPlaneError } from "../features/team/control-plane";
import { nativeCloudChatCache } from "./cloud-chat-cache";
import { readNativeCloudHistory } from "./cloud-chat-cache-history";
import type { CloudCacheKnown } from "../../../shared/cloud-chat-cache";
import { NativeCloudCacheError } from "./cloud-chat-cache-client";
import { ListedStatusNoteSchema, CloudLostWorkSchema, CloudUnrestoredSubmodulesSchema, CloudWorkspaceRetentionSchema, WorkspaceDisplayTitleSchema, type CloudWorkspaceDocument, type CloudWorkspaceRetention } from "./cloud-workspace-contract";
import type { CloudWorkspaceTarget } from "./bridge/cloud-workspace-key";

const uuid = z.string().uuid();
export const CloudV2CapabilitiesSchema = z.object({
  design: z.literal(false), browser: z.literal(false), simulators: z.literal(false),
  terminal: z.boolean(), files: z.boolean(), git: z.boolean(),
  agents: z.array(CloudAgentProviderSchema),
  promptOutbox: z.literal(1).optional(),
  githubPullRequests: z.literal(1).optional(),
  /** gh.prMerge accepts `deleteBranch`; older control planes refuse it. */
  githubDeleteBranch: z.literal(1).optional(),
  /** gh.prAutoMerge is available. */
  githubAutoMerge: z.literal(1).optional(),
  designPreview: z.literal(1).optional(),
  /** sync-repositories-v1: this Mac may sync each repository of a workspace of several into its own subfolder. */
  syncRepositories: z.literal(1).optional(),
  fileLinks: z.literal(1).optional(),
});
export type CloudV2Capabilities = z.infer<typeof CloudV2CapabilitiesSchema>;

export const CloudV2WorkspaceSchema = z.object({
  id: uuid,
  organizationId: uuid,
  /** Only a team-owned workspace may lack a current Creator; creator attribution still survives. */
  creatorUserId: uuid.nullable(),
  name: z.string().min(1).max(200),
  /** Permanent within the organization; older control planes omit it. */
  number: z.number().int().positive().max(2_147_483_647).nullable().optional(),
  /** The first title one of its chats received; null is "Untitled". */
  title: WorkspaceDisplayTitleSchema,
  repository: z.string().regex(/^[^/]+\/[^/]+$/),
  branch: z.string().min(1).max(255),
  baseBranch: z.string().min(1).max(255),
  state: z.enum(["creating", "running", "stopping", "stopped", "starting", "deleting", "deleted", "failed"]),
  errorCode: z.string().nullable(),
  /** Set while an archived workspace is stopped; starting it clears the mark. */
  archivedAt: z.string().nullable().optional(),
  /** When a person last stopped or archived it, from any device; null for never. Older control planes omit it. */
  personStoppedAt: z.string().datetime().nullable().optional().catch(undefined),
  /** Sleep rules: see CloudWorkspaceDocumentSchema. Older control planes omit it. */
  wakesOnUseUntil: z.string().datetime().nullable().optional().catch(undefined),
  createdAt: z.string(),
  updatedAt: z.string(),
  version: z.literal(2),
  capabilities: CloudV2CapabilitiesSchema,
  githubUnavailableReason: CloudGithubUnavailableReasonSchema.optional(),
  github: z.object({ repositoryId: z.string().regex(/^[1-9][0-9]*$/), branch: z.string().nullable(), baseBranch: z.string(), headSha: z.string().nullable(),
    prNumber: z.number().int().positive().nullable(), prState: z.enum(["draft", "ready", "merged", "closed"]).nullable(), prUrl: z.string().url().nullable(),
    prTitle: z.string().nullable().optional().catch(undefined) }).optional(),
  checkoutPath: z.string().optional(),
  /** Keep chat-edit opt-in at the top level for older strict capability decoders. */
  promptTakeBack: z.literal(1).optional().catch(undefined),
  chatEdits: z.literal(1).optional().catch(undefined),
  /** A private repository's workspace: its member's alone; never shared or reassigned. */
  privateOwnerUserId: uuid.optional().catch(undefined),
  /** The project it was created from, by its current name. */
  project: z.object({ id: uuid, name: z.string().min(1).max(100) }).optional().catch(undefined),
  /** A workspace of several repositories: the project folder, and each repository with its checkout and pull request. */
  root: z.string().optional().catch(undefined),
  repositories: z.array(z.object({
    repository: z.string().regex(/^[^/]+\/[^/]+$/), checkoutPath: z.string(), branch: z.string().min(1).max(255), baseBranch: z.string().min(1).max(255),
    github: z.object({ repositoryId: z.string().regex(/^[1-9][0-9]*$/), branch: z.string().nullable(), baseBranch: z.string(), headSha: z.string().nullable(),
      prNumber: z.number().int().positive().nullable(), prState: z.enum(["draft", "ready", "merged", "closed"]).nullable(), prUrl: z.string().url().nullable(),
    prTitle: z.string().nullable().optional().catch(undefined) }).optional(),
  })).min(2).max(10).optional().catch(undefined),
}).passthrough()
  // A missing Creator is never accepted without well-formed team ownership and a known creator of record.
  .refine(value => value.creatorUserId !== null || (!!ownershipOf(value) && typeof value.createdByUserId === "string" && uuid.safeParse(value.createdByUserId).success),
    "A workspace without a Creator needs team ownership");
export type CloudV2Workspace = z.infer<typeof CloudV2WorkspaceSchema>;

const STATUS: Record<CloudV2Workspace["state"], string> = {
  creating: "provisioning", running: "ready", starting: "waking", stopping: "stopping",
  stopped: "stopped", deleting: "deleting", deleted: "deleted", failed: "failed",
};

const ERRORS: Record<string, string> = {
  cloud_computer_build_required: "Build the Cloud Computer first.",
  cloud_computer_preparation_failed: "The Cloud Computer could not be prepared, so this workspace was not created. Zeros tries again; create the workspace again later.",
  cloud_create_stopped: "Stopped while the Cloud Computer was being prepared, so this workspace was never created. Create a new one when you need it.",
  cloud_create_archived: "Archived while the Cloud Computer was being prepared, so this workspace was never created.",
  cloud_creator_access_lost: "Its creator no longer has cloud access, so this workspace was never created.",
  cloud_computer_changed: "The Cloud Computer was just rebuilt. Create the workspace again.",
  cloud_source_access_denied: "Your GitHub connection can no longer read this repository. Check repository access in Settings → GitHub, then create a new workspace.",
  repository_branch_not_found: "The base branch no longer exists on GitHub. Choose another branch and create a new workspace.",
  repository_not_installed: "This repository was removed from the Cloud Computer. Add it again, then create a new workspace.",
  cloud_source_review_required: "This repository's identity changed on GitHub. Create a new workspace from it.",
  github_connection_required: "Connect GitHub in Settings → GitHub, then create a new workspace.",
  github_authorization_expired: "Your GitHub connection expired. Reconnect it in Settings → GitHub, then create a new workspace.",
  pro_required: "Creating a cloud workspace requires Pro.",
  cloud_source_checkout_failed: "The repository or base branch could not be checked out. Existing files were retained. Check repository access and the base branch before creating a new workspace.",
  cloud_environment_path_conflict: "An environment file conflicts with an existing file or directory. Choose a different destination in Settings → Environment, then create a new workspace.",
  cloud_environment_path_untracked_required: "Environment file destinations must be untracked. Choose an untracked path in Settings → Environment, then create a new workspace.",
  cloud_environment_path_ignored_required: "Environment file destinations must be ignored by Git. Update the repository's ignore rules or choose an ignored path, then create a new workspace.",
  cloud_environment_seed_uncertain: "The saved environment could not be prepared safely. Existing files were retained. Check your environment defaults, then create a new workspace.",
  cloud_environment_pin_changed: "This workspace's saved environment could not be verified. Check your environment defaults, then create a new workspace.",
  cloud_environment_runtime_required: "This workspace needs a newer cloud runtime to prepare its environment. Update the runtime, then create a new workspace.",
  cloud_create_refused: "The workspace computer could not be created. Delete this workspace and create a new one.",
  worker_boot_timeout: "The workspace computer did not start in time. Delete it and create a new one.",
  sandbox_missing: "This workspace's computer no longer exists. Delete it and create a new one.",
  checkpoint_restore_failed: "This workspace could not be restored from its last checkpoint. Start it to try again.",
  checkpoint_download_failed: "This workspace's last checkpoint could not be downloaded. Start it to try again.",
  checkpoint_prerequisites_missing: "This workspace's last checkpoint needs commits that GitHub could not provide. Start it to try again.",
  checkpoint_repository_missing: "This workspace's repository could not be cloned for its restore. Start it to try again.",
  checkpoint_corrupt: "This workspace's last checkpoint is damaged and cannot be restored.",
  execution_first_boot_failed: "This cloud workspace couldn't start cleanly. Start it again; if it happens again, ask an organization owner.",
};
/** A failed restore keeps its checkpoint; Start tries it again. */
const RETRYABLE = new Set(["checkpoint_restore_failed", "checkpoint_download_failed", "checkpoint_prerequisites_missing", "checkpoint_repository_missing",
  "execution_first_boot_failed"]);
const RECOVER_REPOSITORY = "Zeros can't confirm that this is still the same GitHub repository. The work is kept. Start it to try again.";
const RECOVER_ERRORS: Record<string, string> = {
  worker_boot_timeout: "The workspace computer did not start in time. The work is kept. Start it to try again.",
  cloud_source_checkout_failed: "The checkout couldn't be prepared and your files were kept. Start it to try again.",
  cloud_source_review_required: RECOVER_REPOSITORY,
  mcp_repository_identity_required: RECOVER_REPOSITORY,
  cloud_repository_setup_review_required: "Zeros can't tell which setup script belongs to this workspace. The work is kept. Start it to try again.",
  cloud_environment_not_found: "This workspace's saved environment is missing. The work is kept. Start it to try again.",
  mcp_limit: "More than 128 MCP servers are set up. The work is kept. Remove some in Customize → MCP, then start it again.",
};
const RECOVER_ERROR = "This workspace couldn't start right now. The work is kept. Start it to try again.";
const cloudV2Recoverable = (workspace: CloudV2Workspace) =>
  workspace.state === "failed" && (workspace as Record<string, unknown>).recoverable === true;
const startable = (workspace: CloudV2Workspace) => workspace.state === "stopped" ||
  (workspace.state === "failed" && (RETRYABLE.has(workspace.errorCode ?? "") || cloudV2Recoverable(workspace)));
function errorMessage(workspace: CloudV2Workspace, code: string, sharing: CloudWorkspaceDocument["sharing"]): string {
  if (!startable(workspace) || RETRYABLE.has(code)) return ERRORS[code] ?? "This cloud workspace is unavailable.";
  if (code === "workspace_creator_required" || code === "member_access_revoked") {
    const reason = "This workspace's Creator no longer has cloud access. The work is kept.";
    return sharing?.ownership && sharing.teamWriting && !workspace.privateOwnerUserId
      ? `${reason} An admin can reassign it, then start it again.`
      : `${reason} Start it when they have access again.`;
  }
  return RECOVER_ERRORS[code] ?? RECOVER_ERROR;
}
/** With the sleep rules the button says "Wake workspace", and so do the sentences beside it. */
const inButtonWords = (workspace: CloudV2Workspace, sentence: string) => workspace.wakesOnUseUntil === undefined ? sentence
  : sentence.replace(/\bStart it\b/g, "Wake it").replace(/\bstart it\b/g, "wake it");

export function cloudV2Document(workspace: CloudV2Workspace): CloudWorkspaceDocument {
  const [owner, name] = workspace.repository.split("/") as [string, string];
  const sharing = sharingOf(workspace as Record<string, unknown>);
  const readOnly = sharing?.readOnly === true, canManage = sharing ? sharing.canManage : true;
  const iso = (value: string) => new Date(value).toISOString();
  return {
    id: workspace.id,
    organizationId: workspace.organizationId,
    // The shared document uses the organization ID in its legacy team slot.
    teamId: workspace.organizationId,
    name: workspace.name,
    // Older servers omit the number; labels then use the legacy name.
    ...(workspace.number !== undefined ? { number: workspace.number } : {}),
    ...(workspace.title !== undefined ? { title: workspace.title } : {}),
    createdBy: workspace.creatorUserId ?? String(workspace.createdByUserId),
    ownerUserId: workspace.creatorUserId,
    ...(workspace.privateOwnerUserId ? { privateOwnerUserId: workspace.privateOwnerUserId } : {}),
    placement: "cloud",
    // Archiving a failed workspace marks it without a stop; both read as archived.
    status: workspace.archivedAt && (workspace.state === "stopped" || workspace.state === "failed") ? "archived" : STATUS[workspace.state],
    capabilities: {
      ...(workspace.capabilities.promptOutbox === 1 ? { promptOutbox: 1 as const } : {}),
      ...(workspace.capabilities.githubPullRequests === 1 ? { githubPullRequests: 1 as const } : {}),
      ...(workspace.capabilities.githubDeleteBranch === 1 ? { githubDeleteBranch: 1 as const } : {}),
      ...(workspace.capabilities.designPreview === 1 ? { designPreview: 1 as const } : {}),
      ...(workspace.capabilities.githubAutoMerge === 1 ? { githubAutoMerge: 1 as const } : {}),
      ...(workspace.capabilities.syncRepositories === 1 ? { syncRepositories: 1 as const } : {}),
      ...(workspace.capabilities.fileLinks === 1 ? { fileLinks: 1 as const } : {}),
      ...(workspace.promptTakeBack === 1 ? { promptTakeBack: 1 as const } : {}),
      ...(workspace.chatEdits === 1 ? { chatEdits: 1 as const } : {}),
      canWrite: !readOnly, canEdit: !readOnly || canManage, canManage,
      canStart: !readOnly && startable(workspace),
      startUnavailableReason: workspace.state === "failed" && !startable(workspace) ? "This workspace failed. Create a new one." : null,
      ...(!readOnly && cloudV2Recoverable(workspace) ? { recoverable: true as const } : {}),
    },
    repository: { forge: "github.com", owner, name, revision: workspace.baseBranch },
    ...(workspace.github ? { github: workspace.github } : {}),
    ...(workspace.githubUnavailableReason ? { githubUnavailableReason: workspace.githubUnavailableReason } : {}),
    ...(workspace.checkoutPath ? { checkoutPath: workspace.checkoutPath } : {}),
    ...(workspace.project ? { project: workspace.project } : {}),
    // Keep either hint if the other is malformed. Only a single checkout omits both.
    ...(workspace.root ? { root: workspace.root } : {}),
    ...(workspace.repositories ? { repositories: workspace.repositories } : {}),
    // Malformed optional setup or agent cost must not invalidate the workspace document.
    ...(sharing ? { sharing } : topLevel("pinned", z.boolean(), (workspace as Record<string, unknown>).pinned)),
    ...topLevel("setup", CloudV2SetupStatusSchema, (workspace as Record<string, unknown>).setup),
    ...topLevel("agentCost", CloudV2AgentCostSchema, (workspace as Record<string, unknown>).agentCost),
    ...topLevel("lostWork", CloudLostWorkSchema, (workspace as Record<string, unknown>).lostWork),
    ...topLevel("unrestoredSubmodules", CloudUnrestoredSubmodulesSchema, (workspace as Record<string, unknown>).unrestoredSubmodules),
    ...topLevel("statusNote", ListedStatusNoteSchema, (workspace as Record<string, unknown>).statusNote),
    ...topLevel("preparing", z.literal("computer"), (workspace as Record<string, unknown>).preparing),
    ...retentionOf(workspace as Record<string, unknown>),
    ...(workspace.personStoppedAt !== undefined ? { personStoppedAt: workspace.personStoppedAt } : {}),
    ...(workspace.wakesOnUseUntil !== undefined ? { wakesOnUseUntil: workspace.wakesOnUseUntil } : {}),
    generation: {
      number: 1,
      architecture: "linux/amd64",
      resources: { cpuMillicores: 4000, memoryMiB: 8192, storageMiB: 32768 },
      observedState: workspace.state,
      lastObservedAt: iso(workspace.updatedAt),
    },
    // The catalog orders observations by the server's workspace update time.
    version: Date.parse(workspace.updatedAt),
    error: workspace.errorCode ? { code: workspace.errorCode, message: inButtonWords(workspace, errorMessage(workspace, workspace.errorCode, sharing)) } : null,
    createdAt: iso(workspace.createdAt),
    updatedAt: iso(workspace.updatedAt),
    deletedAt: workspace.state === "deleted" ? iso(workspace.updatedAt) : null,
  };
}

/** Only a server that runs retention sends `keep`; each other field is dropped alone when malformed. */
function retentionOf(raw: Record<string, unknown>): { retention?: CloudWorkspaceRetention } {
  if (typeof raw.keep !== "boolean") return {};
  const parsed = CloudWorkspaceRetentionSchema.safeParse({ keep: raw.keep, archiveReason: raw.archiveReason,
    machineExpectedGoneAt: raw.machineExpectedGoneAt, backupRemovalAt: raw.backupRemovalAt, restores: raw.restores });
  if (!parsed.success) return {};
  const { archiveReason, machineExpectedGoneAt, backupRemovalAt, restores } = parsed.data;
  return { retention: { keep: parsed.data.keep, ...(archiveReason ? { archiveReason } : {}),
    ...(machineExpectedGoneAt ? { machineExpectedGoneAt } : {}), ...(backupRemovalAt ? { backupRemovalAt } : {}), ...(restores ? { restores } : {}) } };
}

function topLevel<K extends string, T>(key: K, schema: z.ZodType<T>, value: unknown): Partial<Record<K, T>> {
  const parsed = schema.safeParse(value);
  return parsed.success ? { [key]: parsed.data } as Partial<Record<K, T>> : {};
}

/** Older documents omit the worker path; fall back to its default checkout layout. */
export function cloudV2CheckoutPath(document: Pick<CloudWorkspaceDocument, "repository" | "checkoutPath">): string {
  return document.checkoutPath ?? `/home/user/${document.repository.owner}/${document.repository.name}`;
}

export const CloudV2WorkspaceReplySchema = z.object({ workspace: CloudV2WorkspaceSchema });
const one = CloudV2WorkspaceReplySchema;
export const workspaceTitleFeatures = { clientFeatures: [WORKSPACE_TITLE_CODE_POINTS_FEATURE] };
const key = () => crypto.randomUUID();
export const CloudV2WorkspaceListReplySchema = z.object({ workspaces: z.array(CloudV2WorkspaceSchema).max(200), teamSharing: z.unknown().optional(),
  nextCursor: z.unknown().optional() }).passthrough();

/** A pre-sharing server ignores the opt-in and returns only the Creator's workspaces. */
export async function listCloudV2Workspaces(organizationId: string): Promise<{ workspaces: CloudV2Workspace[]; teamSharing: boolean; complete: boolean; retention: boolean }> {
  const workspaces: CloudV2Workspace[] = [];
  let cursor: string | null = null, teamSharing = false, complete = true, retention = false;
  for (let page = 0; ; page++) {
    const query = `organizationId=${uuid.parse(organizationId)}&archived=include&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    cloudRequestCensus.route("catalog_list");
    const reply: { workspaces: CloudV2Workspace[]; teamSharing?: unknown; nextCursor?: unknown; retention?: unknown } = await cloudAccountRequest(`/v1/cloud-v2/workspaces?${query}`,
      CloudV2WorkspaceListReplySchema, undefined, { teamSharing: true, ...workspaceTitleFeatures });
    if (reply.workspaces.some(row => row.organizationId.toLowerCase() !== organizationId.toLowerCase())) throw new Error("Cloud catalog returned another organization");
    workspaces.push(...reply.workspaces);
    teamSharing = reply.teamSharing === 1;
    // Its server runs retention (absent from an older server, or with retention off).
    retention = reply.retention === true;
    const next = typeof reply.nextCursor === "string" && reply.nextCursor.length <= 2048 ? reply.nextCursor : null;
    // The legacy creator-only list has no continuation; a full page cannot prove omission.
    if (!teamSharing) { if (reply.workspaces.length >= 200) complete = false; break; }
    if (!next) break;
    if (page >= 49) { complete = false; break; }
    cursor = next;
  }
  return { workspaces, teamSharing, complete, retention };
}

export async function getCloudV2Workspace(target: CloudWorkspaceTarget, reason: CloudWorkspaceDetailReason): Promise<CloudV2Workspace> {
  cloudRequestCensus.detail(reason);
  const { workspace } = await cloudAccountRequest(`/v1/cloud-v2/workspaces/${uuid.parse(target.workspaceId)}`, one, undefined, { teamSharing: true, ...workspaceTitleFeatures });
  if (workspace.id !== target.workspaceId || workspace.organizationId !== target.organizationId)
    throw new Error("Cloud workspace response changed identity");
  return workspace;
}

export async function getCloudV2WorkspaceByNumber(address: WorkspaceAddress): Promise<CloudV2Workspace> {
  if (!isCloudWorkspacePageOwner(address.owner) || !isWorkspaceNumber(address.number))
    throw new Error("Invalid cloud workspace address");
  cloudRequestCensus.detail("by_number");
  const { workspace } = await cloudAccountRequest(
    `/v1/cloud-v2/workspaces/by-number/${address.owner}/${address.number}`,
    one, undefined, { teamSharing: true, ...workspaceTitleFeatures },
  );
  if (workspace.number !== address.number) throw new Error("Cloud workspace response changed identity");
  return workspace;
}

/** The worker checks out origin/<baseBranch>; send a plain branch name, not a full ref. */
const BASE_BRANCH = /^(?!-)(?!refs\/)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock$)[A-Za-z0-9._/-]+$/;
export function isCloudV2BaseBranch(value: string): boolean {
  return value.length <= 255 && BASE_BRANCH.test(value);
}

/** Without a base branch the server uses the branch its Cloud Computer installed. */
export async function createCloudV2Workspace(input: {
  organizationId: string; repository: string; baseBranch?: string; name?: string;
  /** An existing GitHub branch to continue under its own name; baseBranch is then its target (default: the repository's). */
  sourceBranch?: string;
  /** Projects: the project to create from (`repository` is its first), and a base branch for any of its other repositories. */
  projectId?: string; repositories?: readonly { repository: string; baseBranch: string }[];
  /** Settings › Git's namespace for a new branch (null: none); omitted, the server's own. */
  branchPrefix?: string | null;
}, idempotencyKey: string = key()): Promise<CloudV2Workspace> {
  return (await createCloudV2WorkspaceReply(input, idempotencyKey)).workspace;
}

const CreateReplySchema = CloudV2WorkspaceReplySchema.extend({
  /** Cloud submodules: the one sentence naming those this create skipped; absent when none (or from an older server). */
  submoduleNotice: z.string().max(4000).optional().catch(undefined),
});
/** The create's whole reply: the workspace, and what it says to the person once. */
export async function createCloudV2WorkspaceReply(input: Parameters<typeof createCloudV2Workspace>[0], idempotencyKey: string = key()) {
  if ([input.baseBranch, input.sourceBranch, ...(input.repositories ?? []).map(entry => entry.baseBranch)].some(branch => branch !== undefined && !isCloudV2BaseBranch(branch)))
    throw new Error("Choose a branch from GitHub for this cloud workspace.");
  const body = {
    organizationId: uuid.parse(input.organizationId), repository: input.repository,
    ...(input.projectId ? { projectId: uuid.parse(input.projectId) } : {}),
    ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
    ...(input.sourceBranch !== undefined ? { sourceBranch: input.sourceBranch } : {}),
    ...(input.repositories?.length ? { repositories: input.repositories.map(entry => ({ repository: entry.repository, baseBranch: entry.baseBranch })) } : {}),
    ...(input.name ? { name: input.name } : {}),
    ...(input.branchPrefix !== undefined ? { branchPrefix: input.branchPrefix ?? "" } : {}),
  };
  const send = (sent: Record<string, unknown>, sentKey: string) =>
    cloudAccountRequest("/v1/cloud-v2/workspaces", CreateReplySchema, { body: sent, idempotencyKey: sentKey }, workspaceTitleFeatures);
  const refused = (error: unknown) => error instanceof ControlPlaneError && error.status === 400 && error.code === "invalid_request";
  // A control plane that predates a field rejects it before creating anything, so each retry asks the previous way
  // under a distinct key that cannot match the refused request. Without branchPrefix, that server names the branch.
  const { branchPrefix: _branchPrefix, ...unprefixed } = body;
  const previous = (error: unknown, sent: Record<string, unknown>, sentKey: string) => {
    // Without sourceBranch: a new branch from the source, which is that server's behaviour.
    if (input.sourceBranch === undefined || !refused(error)) throw error;
    const { sourceBranch: _sourceBranch, ...rest } = sent;
    return send({ ...rest, baseBranch: input.sourceBranch }, `${sentKey}:previous`);
  };
  try {
    return await send(body, idempotencyKey);
  } catch (error) {
    if (input.branchPrefix === undefined) return previous(error, body, idempotencyKey);
    if (!refused(error)) throw error;
    const unprefixedKey = `${idempotencyKey}:unprefixed`;
    return send(unprefixed, unprefixedKey).catch(retried => previous(retried, unprefixed, unprefixedKey));
  }
}

/** Retention: the person has seen that a restore came back without some work. */
export async function dismissCloudV2LostWork(target: CloudWorkspaceTarget): Promise<CloudV2Workspace> {
  const id = uuid.parse(target.workspaceId);
  const { workspace } = await cloudAccountRequest(`/v1/cloud-v2/workspaces/${id}/lost-work/dismiss`, one, { body: {}, idempotencyKey: key() }, { ...sharingFor(id), ...workspaceTitleFeatures });
  if (workspace.id !== target.workspaceId || workspace.organizationId !== target.organizationId)
    throw new Error("Cloud workspace response changed identity");
  return workspace;
}

/** Retention S3: Keep on (PUT) or off (DELETE). The reply is the workspace as the server now has it. */
export async function setCloudV2WorkspaceKeep(target: CloudWorkspaceTarget, keep: boolean): Promise<CloudV2Workspace> {
  const id = uuid.parse(target.workspaceId);
  const { workspace } = await cloudAccountRequest(`/v1/cloud-v2/workspaces/${id}/keep`, one,
    { body: {}, idempotencyKey: key(), method: keep ? "PUT" : "DELETE" }, { ...sharingFor(id), ...workspaceTitleFeatures });
  if (workspace.id !== target.workspaceId || workspace.organizationId !== target.organizationId)
    throw new Error("Cloud workspace response changed identity");
  return workspace;
}

export async function changeCloudV2Workspace(target: CloudWorkspaceTarget, action: "start" | "stop" | "restart" | "recover" | "archive" | "delete"): Promise<CloudV2Workspace> {
  const id = uuid.parse(target.workspaceId), erase = action === "delete" && prepareCloudPromptErasure(target);
  const options = { ...sharingFor(id), ...workspaceTitleFeatures };
  const { workspace } = action === "delete"
    ? await cloudAccountRequest(`/v1/cloud-v2/workspaces/${id}`, one, { body: {}, idempotencyKey: key(), method: "DELETE" }, options)
    : await cloudAccountRequest(`/v1/cloud-v2/workspaces/${id}/${action}`, one, { body: {}, idempotencyKey: key() }, options);
  if (workspace.id !== target.workspaceId || workspace.organizationId !== target.organizationId)
    throw new Error("Cloud workspace response changed identity");
  if (erase) erase();
  return workspace;
}

export async function renameCloudV2Workspace(target: CloudWorkspaceTarget, name: string): Promise<CloudV2Workspace> {
  const parsed = parseWorkspaceDisplayName(name);
  if ("error" in parsed) throw new Error(parsed.error);
  const { workspace } = await cloudAccountRequest(`/v1/cloud-v2/workspaces/${uuid.parse(target.workspaceId)}/rename`, one,
    { body: { name: parsed.title }, idempotencyKey: key() }, { teamSharing: true, ...workspaceTitleFeatures });
  if (workspace.id !== target.workspaceId || workspace.organizationId !== target.organizationId)
    throw new Error("Cloud workspace response changed identity");
  return workspace;
}

const ChatEditReplySchema = z.object({ chat: z.object({ id: z.string().min(1).max(256), title: z.string().max(200), archived: z.boolean() }) });
/** The control plane applies the edit without starting the worker. */
export async function editCloudV2Chat(target: CloudWorkspaceTarget, chatId: string, change: { title: string } | { archived: boolean }, idempotencyKey = key(), signal?: AbortSignal) {
  const { chat } = await cloudAccountRequest(`/v1/cloud-v2/workspaces/${uuid.parse(target.workspaceId)}/chats/${encodeURIComponent(chatId)}/edit`,
    ChatEditReplySchema, { body: change, idempotencyKey }, { ...sharingFor(target.workspaceId), signal });
  if (chat.id !== chatId) throw new Error("Chat edit response changed identity");
  return chat;
}

export const CloudV2ConnectSchema = z.object({
  url: z.string().url(),
  protocols: z.tuple([z.literal("zeros.cloud.v2"), z.string().regex(/^ticket\.zw2c_[A-Za-z0-9_-]{43}$/)]),
  expiresAt: z.string(),
  /** Older control planes omit admission features. */
  features: z.array(z.string().max(64)).max(32).optional(),
});
/** Activity extends a running lease without waking a stopped VM. */
export async function pingCloudV2WorkspaceActivity(target: CloudWorkspaceTarget, kind?: "file-edit", ageMs?: number): Promise<void> {
  await cloudAccountRequest(`/v1/cloud-v2/workspaces/${uuid.parse(target.workspaceId)}/activity`, z.object({ running: z.boolean() }),
    { body: { kind, ageMs }, idempotencyKey: crypto.randomUUID() }, sharingFor(target.workspaceId));
}

// Pass wake policy in the query to preserve older strict connect bodies.
export async function connectCloudV2Workspace(target: CloudWorkspaceTarget, options: {
  wake: boolean; signal?: AbortSignal;
  clientInstance?: string; notExpiringBefore?: number; presentedTokenExpiry?: (expiresAt: number | null) => void;
}) {
  cloudRequestCensus.route("relay_connect");
  return cloudAccountRequest(`/v1/cloud-v2/workspaces/${uuid.parse(target.workspaceId)}/connect?wakePolicy=explicit`, CloudV2ConnectSchema,
    { body: { wake: options.wake }, idempotencyKey: key() }, { ...sharingFor(target.workspaceId), signal: options.signal,
      // This desktop opens a workspace of several repositories at its project folder.
      clientFeatures: [WORKSPACE_REPOSITORIES_CLIENT_FEATURE],
      ...(options.clientInstance ? { clientInstance: options.clientInstance } : {}),
      ...(options.notExpiringBefore ? { notExpiringBefore: options.notExpiringBefore } : {}),
      ...(options.presentedTokenExpiry ? { presentedTokenExpiry: options.presentedTokenExpiry } : {}) });
}

/** Only a confirmed list can prove `known`. The account stream supplies the minimum revision in `atLeast`. */
export interface CloudHistoryReadOptions {
  known?: CloudCacheKnown;
  atLeast?: number;
  deviceHeaders?: Record<string, string>;
  beforePublish?: () => void;
}

const historyReply = z.object({
  result: z.record(z.string(), z.unknown()),
  workspace: z.object({ id: uuid, organizationId: uuid }).optional(),
});

/** Mirrored history stays readable while the worker is stopped. */
export async function readCloudV2History(target: CloudWorkspaceTarget, op: string, params: Record<string, unknown>,
  options?: CloudHistoryReadOptions): Promise<Record<string, unknown>> {
  const epoch = nativeCloudChatCache.epoch;
  const { workspaceId, organizationId } = target;
  const deviceHeaders = op === "chats.list" ? options?.deviceHeaders : undefined;
  const request = { op, params: { ...params, ...(deviceHeaders ? { transcript: true } : {}) } };
  const native = await readNativeCloudHistory(nativeCloudChatCache, target, op, request.params, options?.known, options?.atLeast);
  if (epoch !== nativeCloudChatCache.epoch) throw new NativeCloudCacheError("owner_changed");
  if (native) return native;
  cloudRequestCensus.history(op);
  const { result, workspace } = await cloudAccountRequest(`/v1/cloud-v2/workspaces/${uuid.parse(workspaceId)}/history`,
    historyReply, { body: request, idempotencyKey: key() },
    // The server requires sharing opt-in for sender reads, even for the Creator.
    op === "messages.senders" ? { teamSharing: true } : { ...sharingFor(workspaceId), ...(deviceHeaders ? { deviceHeaders } : {}) });
  if (epoch !== nativeCloudChatCache.epoch) throw new NativeCloudCacheError("owner_changed");
  if (workspace && (workspace.id !== workspaceId || workspace.organizationId !== organizationId))
    throw new Error("Cloud workspace response changed identity");
  return result;
}

export const CloudV2RepositorySchema = z.object({
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  ref: z.string().optional(),
  commit: z.string().optional(),
  branch: z.string().optional(),
  setup: z.string().max(8000).optional(),
  setupScript: RepositorySetupPathSchema.optional(),
});
export const CloudV2RepositoryDraftSchema = CloudV2RepositorySchema.pick({ repository: true, ref: true, setup: true, setupScript: true });
export type CloudV2RepositoryDraft = z.infer<typeof CloudV2RepositoryDraftSchema>;
export const CloudV2BuildSchema = z.object({
  id: uuid, organizationId: uuid, version: z.number().int().positive(),
  recipe: z.object({ repositories: z.array(CloudV2RepositorySchema), rebuiltFrom: z.number().int().optional() }),
  state: z.enum(["queued", "building", "succeeded", "failed", "cancelled"]),
  snapshotId: z.string().nullable(), errorCode: z.string().nullable(),
  createdAt: z.string(), startedAt: z.string().nullable(), finishedAt: z.string().nullable(),
  /** Absent from older control planes; they only run manual builds. */
  reason: z.enum(["manual", "reactivate", "runtime", "refresh"]).optional(),
  /** Ready copies: prepared by Zeros, with nobody pressing Build. */
  automatic: z.literal(true).optional().catch(undefined),
}).passthrough();
export type CloudV2Build = z.infer<typeof CloudV2BuildSchema>;
const RecipeSchema = z.object({ repositories: z.array(CloudV2RepositoryDraftSchema) });
export const CloudV2ComputerReplySchema = z.object({
  activeBuildId: uuid.nullable(), snapshotName: z.string().nullable(), builds: z.array(CloudV2BuildSchema),
  /** If recipe and revision are absent, the app keeps edits locally and sends the selection at build time. */
  recipe: RecipeSchema.optional(),
  recipeRevision: z.number().int().nonnegative().optional(),
  /** Ready copies are on: builds make the base, and repositories are not listed. */
  readyCopies: z.literal(true).optional(),
  installScript: z.string().max(16_000).nullable().optional(),
  /** Ready copies: the base as the server finds it ("none": Zeros prepares it at first use). Absent from older servers. */
  base: z.object({ state: z.enum(["ready", "preparing", "failed", "unavailable", "none"]), errorCode: z.string().max(64).optional(),
    nextAttemptAt: z.string().optional() }).passthrough().optional().catch(undefined),
  /** Ready copies: each organization project's latest failed copy, the repository and step; detail is a path at most. */
  readyCopyFailures: z.array(z.object({ projectId: uuid, project: z.string().max(100), repository: z.string().max(201).nullable(),
    step: z.string().max(32).nullable(), generation: z.number().int(), reason: z.string().max(64),
    detail: z.string().max(1100).nullable(), finishedAt: z.string(), failures: z.number().int().optional(),
    nextRetryAt: z.string().nullable().optional() }).passthrough()).max(200).optional().catch(undefined),
});
export type CloudV2Computer = z.infer<typeof CloudV2ComputerReplySchema>;
const SavedRecipeSchema = z.object({ recipe: RecipeSchema, recipeRevision: z.number().int().nonnegative() });

/** Lowercase owner/name is the repository ID across builds. */
export type CloudV2InstalledRepository = { id: string; owner: string; name: string; defaultBranch: string | null;
  /** Ready copies only: "building" while the repository's first copy is being made. */
  readyCopy?: "ready" | "building" | null;
  /** Two GitHub levels: the organization's, or only the caller's. */
  level?: "shared" | "private";
  /** Its organization connection's GitHub edge state, when not healthy. */
  connection?: "suspended" | "uninstalled" };
export const CloudV2InstalledRepositoriesReplySchema = z.object({
  repositories: z.array(z.object({
    repository: CloudV2RepositorySchema.shape.repository.max(200),
    defaultBranch: z.string().min(1).max(255).nullable().optional(),
    readyCopy: z.enum(["ready", "building"]).nullable().optional().catch(undefined),
    level: z.enum(["shared", "private"]).optional().catch(undefined),
    connection: z.enum(["suspended", "uninstalled"]).optional().catch(undefined),
  }).passthrough()).max(200).nullable(),
});

/** Null means no live build; an empty list means no accessible repositories. */
export async function getCloudV2InstalledRepositories(organizationId: string): Promise<CloudV2InstalledRepository[] | null> {
  cloudRequestCensus.route("computer_repositories");
  const { repositories } = await cloudAccountRequest(
    `/v1/cloud-v2/organizations/${uuid.parse(organizationId)}/computer/repositories`, CloudV2InstalledRepositoriesReplySchema);
  return repositories?.map(row => {
    const [owner, name] = row.repository.split("/") as [string, string];
    return { id: row.repository.toLowerCase(), owner, name, defaultBranch: row.defaultBranch ?? null,
      ...(row.readyCopy !== undefined ? { readyCopy: row.readyCopy } : {}), ...(row.level ? { level: row.level } : {}),
      ...(row.connection ? { connection: row.connection } : {}) };
  }) ?? null;
}

const WarmedSchema = z.object({ ok: z.literal(true) });
/** Warm GitHub access on create intent; create still checks access. */
export async function warmCloudV2RepositoryAccess(organizationId: string, repository: string): Promise<void> {
  cloudRequestCensus.route("computer_repositories_warm");
  await cloudAccountRequest(`/v1/cloud-v2/organizations/${uuid.parse(organizationId)}/computer/repositories/warm`, WarmedSchema,
    { body: { repository }, idempotencyKey: crypto.randomUUID() });
}

export async function getCloudV2Computer(organizationId: string) {
  return cloudAccountRequest(`/v1/cloud-v2/organizations/${uuid.parse(organizationId)}/computer`, CloudV2ComputerReplySchema);
}

/** Older control planes need the repository selection in the request. */
export async function buildCloudV2Computer(organizationId: string, repositories: z.infer<typeof CloudV2RepositorySchema>[]) {
  return (await cloudAccountRequest(`/v1/cloud-v2/organizations/${uuid.parse(organizationId)}/computer/builds`,
    z.object({ build: CloudV2BuildSchema }), { body: { repositories }, idempotencyKey: key() })).build;
}

/** The revision binds a build to the recipe shown in the editor. */
export async function buildConfiguredCloudV2Computer(organizationId: string, revision: number) {
  return (await cloudAccountRequest(`/v1/cloud-v2/organizations/${uuid.parse(organizationId)}/computer/builds`,
    z.object({ build: CloudV2BuildSchema }), { body: { revision }, idempotencyKey: key() })).build;
}

/** Saving the recipe does not change the live build. */
export async function saveCloudV2ComputerRecipe(organizationId: string, repositories: CloudV2RepositoryDraft[], revision: number) {
  return cloudAccountRequest(`/v1/cloud-v2/organizations/${uuid.parse(organizationId)}/computer/recipe`,
    SavedRecipeSchema, { body: { repositories, revision }, idempotencyKey: key(), method: "PUT" });
}

/** Restore the configured recipe to the live build without starting another build. */
export async function discardCloudV2ComputerRecipe(organizationId: string, revision: number) {
  return cloudAccountRequest(`/v1/cloud-v2/organizations/${uuid.parse(organizationId)}/computer/recipe/discard`,
    SavedRecipeSchema, { body: { revision }, idempotencyKey: key() });
}

const InstallScriptSchema = z.object({ installScript: z.string().max(16_000).nullable(), recipeRevision: z.number().int().nonnegative() });
/** Ready copies: every member reads the install script. */
export async function getCloudV2InstallScript(organizationId: string) {
  return cloudAccountRequest(`/v1/cloud-v2/organizations/${uuid.parse(organizationId)}/computer/install-script`, InstallScriptSchema);
}
/** Owners and admins; the next build runs it. */
export async function saveCloudV2InstallScript(organizationId: string, installScript: string | null, revision: number) {
  return cloudAccountRequest(`/v1/cloud-v2/organizations/${uuid.parse(organizationId)}/computer/install-script`,
    InstallScriptSchema, { body: { installScript, revision }, idempotencyKey: key(), method: "PUT" });
}

/** Owners and admins: a build's log as the control plane saved it, kept to its newest part. */
export async function getCloudV2BuildLog(organizationId: string, buildId: string) {
  return cloudAccountRequest(`/v1/cloud-v2/organizations/${uuid.parse(organizationId)}/computer/builds/${uuid.parse(buildId)}/log`,
    z.string(), undefined, { text: true });
}

export async function activateCloudV2Build(organizationId: string, buildId: string) {
  return (await cloudAccountRequest(`/v1/cloud-v2/organizations/${uuid.parse(organizationId)}/computer/builds/${uuid.parse(buildId)}/activate`,
    z.object({ build: CloudV2BuildSchema }), { body: {}, idempotencyKey: key() })).build;
}
