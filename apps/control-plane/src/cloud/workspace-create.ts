import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { HttpError } from "../authz.js";
import type { CloudV2RouteDeps } from "./routes.js";
import type { CloudV2InstalledRepository, CloudV2Workspace } from "./store.js";
import { CloudSourceTargetSchema } from "./source-authority.js";
import { refuseRuntimeCanary } from "./runtime-canary.js";
import { projectFolderName, repositoryFolderNames } from "./workspace-layout.js";
import { executionWorkerRequired } from "./execution/errors.js";
import { unreadableSubmoduleCount, workspaceSubmoduleNotice } from "./workspace-submodules.js";
import type { CloudV2BaseState } from "./computer.js";
import type { RemoteBranchHead } from "./pending-create.js";

const uuid = z.string().uuid();
const branchName = z.string().min(1).max(255).regex(/^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock$)[A-Za-z0-9._/-]+$/);
/** A namespace for new branches, as Settings › Git normalizes it: no leading or trailing "/", and every part a valid ref
 * component. Empty is that setting's "None". */
const branchNamespace = z.string().max(64).refine(value => value === "" || (/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)
  && !value.includes("..") && value.split("/").every(part => part !== "" && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"))));
const repositoryName = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).max(200);
/** A create that names one repository: released desktops and the workspace API, unchanged. */
export const CloudWorkspaceRepositoryCreateSchema = z.object({
  organizationId: uuid,
  repository: repositoryName,
  baseBranch: branchName.optional(),
  branch: branchName.optional(),
  name: z.string().trim().min(1).max(200).optional(),
}).strict();
export const CloudWorkspaceCreateSchema = z.object({
  organizationId: uuid,
  devFixturePeerOf: uuid.optional(),
  /** Released desktops name a repository; its one-repository project answers (projects on). */
  repository: repositoryName.optional(),
  /** Projects on: the project to create from, with every one of its repositories. */
  projectId: uuid.optional(),
  /** The first (or only) repository's base branch. */
  baseBranch: branchName.optional(),
  /** A project's other repositories' base branches; each otherwise takes the project's branch, then its default. */
  repositories: z.array(z.object({ repository: repositoryName, baseBranch: branchName }).strict()).max(10).optional(),
  /** One branch name, created in every repository. */
  branch: branchName.optional(),
  /** An existing GitHub branch (a picked branch or a pull request's head) the workspace continues under its own name.
   * baseBranch is then its target: the pull request's base, else the default. A project create starts from it instead. */
  sourceBranch: branchName.optional(),
  /** The creator's own prefix for a new branch (absent from older desktops: the server's). Never renames a continued one. */
  branchPrefix: branchNamespace.optional(),
  name: z.string().trim().min(1).max(200).optional(),
}).strict().refine(value => value.repository !== undefined || value.projectId !== undefined, "A repository or a project")
  .refine(value => value.sourceBranch === undefined || value.branch === undefined, "A source branch is the workspace branch");

export type CloudWorkspaceCreateInput = z.infer<typeof CloudWorkspaceCreateSchema>;
type CreateOptions = {
  phoneCreate?: boolean;
  key?: string | undefined;
  canary?: string | undefined;
  requestHash?: string;
  authorization?: string | undefined;
  workspaceTokenCreate?: true;
  createdBySessionId?: string | null;
  env?: Record<string, string> | undefined;
  initialPrompt?: Parameters<CloudV2RouteDeps["store"]["createWorkspace"]>[0]["initialPrompt"];
  authorize?(): Promise<void>;
  within?: Parameters<CloudV2RouteDeps["store"]["createWorkspace"]>[0]["within"];
} & ({ parent(input: Parameters<CloudV2RouteDeps["store"]["createWorkspace"]>[0]): Promise<Record<string, unknown>>;
  key?: never } | {
  parent?: never;
  receiptDocument(workspace: CloudV2Workspace, repositories?: string[]): Record<string, unknown>;
  document(workspace: CloudV2Workspace, repositories?: string[]): Promise<Record<string, unknown>> | Record<string, unknown>;
});

/** No base yet, and none queued for this create to wait on: being prepared behind another build, or failed (Zeros
 * tries again on its backoff). Neither asks anyone to press a button. */
function basePreparation(base: CloudV2BaseState): HttpError {
  if (base.state === "failed")
    return new HttpError(409, "cloud_computer_preparation_failed", `The Cloud Computer could not be prepared (${base.errorCode}). Zeros tries again automatically.`);
  if (base.state === "unavailable") return new HttpError(409, "cloud_unavailable", "Cloud workspaces are not available for this organization.");
  return new HttpError(409, "cloud_computer_preparing", "Preparing the Cloud Computer… Try again in a minute.");
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "workspace";
}

export function createCloudWorkspaceOperations(deps: CloudV2RouteDeps) {
  const prefix = deps.branchPrefix ?? "zeros/";
  const buildRepository = async (organizationId: string, userId: string, buildId: string, entry: CloudV2InstalledRepository,
    options: { fresh?: true; renew?: true } = {}) => {
    if (!deps.authorizeBuildRepository) throw new HttpError(503, "github_unavailable", "Original source access could not be verified.");
    const target = CloudSourceTargetSchema.safeParse(await deps.authorizeBuildRepository(organizationId, userId, buildId, entry.repository,
      ...(options.fresh || options.renew ? [options] : [])));
    if (!target.success) throw new HttpError(409, "cloud_source_review_required", "The original repository identity needs verification.");
    return { entry, target: target.data };
  };
  const computerUnavailable = async (organizationId: string, userId: string) => {
    if ((await deps.computers.overview(organizationId)).activeBuildId) {
      let admin = true;
      try { await deps.computers.requireAdmin(organizationId, userId); }
      catch (error) { if (!(error instanceof HttpError) || error.status !== 403) throw error; admin = false; }
      return new HttpError(409, "cloud_computer_rebuild_required", admin
        ? "Rebuild the Cloud Computer in Settings → Cloud Computer before creating a workspace."
        : "Ask an organization admin to rebuild the Cloud Computer in Settings → Cloud Computer before creating a workspace.");
    }
    return new HttpError(409, "cloud_computer_build_required", "Build the Cloud Computer first");
  };

  const authorizeReceipt = async (response: Record<string, unknown>, userId: string, organizationId: string) => {
    const original = z.object({ workspace: z.object({ id: uuid }) }).safeParse(response);
    if (!original.success || !deps.authorizeSource) throw new HttpError(503, "github_unavailable", "Original source access could not be verified.");
    const workspace = await deps.store.get(original.data.workspace.id, userId);
    if (workspace.organizationId !== organizationId) throw new HttpError(404, "not_found", "Cloud workspace not found");
    if (!workspace.sourcePending) await deps.authorizeSource(workspace);
  };
  const create = async (userId: string, input: CloudWorkspaceCreateInput, options: CreateOptions) => {
    await deps.computers.requireMember(input.organizationId, userId);
    const key = options.key;
    if (key !== undefined && !/^[\x21-\x7e]{1,200}$/.test(key)) throw new HttpError(400, "invalid_request", "Invalid creation key");
    const requestedFixture = input.repository?.toLowerCase();
    const fixture = requestedFixture && deps.devGithub?.isFixtureRepository(requestedFixture) ? deps.devGithub : undefined;
    if (input.devFixturePeerOf && (!fixture || !deps.promptOutbox || !key))
      throw new HttpError(400, "invalid_request", "A second Dev fixture workspace requires prompt delivery and a creation key.");
    const canary = options.canary;
    if (canary !== undefined && (!deps.runtimeCanary || !key || !canary || canary.length > 4096)) throw refuseRuntimeCanary();
    const hash = options.requestHash ?? createHash("sha256").update(JSON.stringify({ ...input, ...(input.repository ? { repository: input.repository.toLowerCase() } : {}),
      ...(canary === undefined ? {} : { runtimeCanary: createHash("sha256").update(canary).digest("hex") }) })).digest("hex");
    if (key) {
      const previous = await deps.store.readCreateReceipt(userId, key, hash);
      if (previous) {
        await authorizeReceipt(previous.response, userId, input.organizationId);
        await options.authorize?.();
        return previous;
      }
    }
    const fresh = (name: string, id: string) =>
      `${input.branchPrefix === undefined ? prefix : input.branchPrefix && `${input.branchPrefix}/`}${slug(name)}-${id.slice(0, 8)}`;
    // The picked source, unless it is the base itself: that starts a fresh branch as before.
    const continued = (baseBranch: string) => input.sourceBranch !== undefined && input.sourceBranch !== baseBranch ? input.sourceBranch : undefined;
    // A plain branch pick targets the Computer's build branch, which need not be GitHub's default: GitHub's own default
    // is never continued (Push would go straight to it), so such a pick is checked against GitHub before it is recorded.
    const plainPick = (buildBranch: string | null) => input.baseBranch === undefined && buildBranch !== null && continued(buildBranch) !== undefined;
    const runtimeCanary = canary === undefined ? undefined : deps.runtimeCanary!.verify(canary,
      { creatorUserId: userId, organizationId: input.organizationId, createKey: key });
    const record = async (create: Parameters<CloudV2RouteDeps["store"]["createWorkspace"]>[0]) => {
      await options.authorize?.();
      if (options.parent) return { status: 201 as const, response: await options.parent(create) };
      const repositories = create.repositories && create.repositories.length > 1 ? create.repositories.map(entry => entry.repository) : undefined;
      const rows = create.submodules ?? [];
      const count = options.phoneCreate ? unreadableSubmoduleCount(rows) : 0;
      const notice = workspaceSubmoduleNotice(rows);
      const noticed = (document: Record<string, unknown>) => notice
        ? { ...document, submoduleNotice: notice, ...(count > 0 && { unreadableSubmoduleCount: count }) } : document;
      if (options.initialPrompt) create = { ...create, initialPrompt: options.initialPrompt };
      if (options.within) create = { ...create, within: options.within };
      if (options.workspaceTokenCreate) create = { ...create, workspaceTokenCreate: true };
      if (options.createdBySessionId) create = { ...create, createdBySessionId: options.createdBySessionId };
      if (options.env) create = { ...create, env: options.env };
      if (key) {
        const receipt = await deps.store.createWorkspaceOnce(create, key, hash, workspace => noticed(options.receiptDocument(workspace, repositories)));
        // Another request may have committed this key after our initial read.
        await authorizeReceipt(receipt.response, userId, input.organizationId);
        return receipt;
      }
      const workspace = await deps.store.createWorkspace(create);
      return { status: 201 as const, response: noticed(await options.document(workspace, repositories)) };
    };
    if (input.projectId === undefined && input.repository === undefined) {
      // Only the internal parent transaction can create without a source. Public create schemas still require one.
      if (!options.parent || Object.keys(input).some(key => key !== "organizationId" && key !== "name") ||
          options.env || options.initialPrompt || options.workspaceTokenCreate || options.createdBySessionId || runtimeCanary)
        throw new HttpError(400, "invalid_request", "Invalid cloud workspace request");
      const base = await deps.computers.ensureBase(input.organizationId, new Date(), { create: true, botHome: true });
      const computerBuildId = base.state === "ready" || base.state === "preparing" ? base.buildId : null;
      if (!computerBuildId) throw basePreparation(base);
      return record({ id: randomUUID(), organizationId: input.organizationId, creatorUserId: userId,
        name: input.name ?? "Bot", repository: "bot", branch: "bot", baseBranch: "bot", repositories: [], computerBuildId });
    }
    if (requestedFixture && fixture) {
      if (runtimeCanary || input.projectId || input.repositories?.length || options.workspaceTokenCreate ||
          Object.keys(options.env ?? {}).length)
        throw new HttpError(422, "invalid_request", "Select a single Dev fixture repository to create this workspace.");
      const receipt = await fixture.prepare({ organizationId: input.organizationId, userId }, requestedFixture, options.authorization);
      if ((input.branch && input.branch !== receipt.branch) || (input.baseBranch && input.baseBranch !== receipt.baseBranch))
        throw new HttpError(409, "github_authorization_changed", "The fixture uses the branch and base assigned to this Dev run.");
      const executionRuntime = deps.actingUserDefault ? await deps.activeCreateRuntime?.() : undefined;
      if (deps.actingUserDefault && !executionRuntime) throw executionWorkerRequired();
      await deps.authorizeSourceTargets?.(input.organizationId, userId,
        [{ repository: receipt.repository, repositoryId: String(receipt.repositoryId) }]);
      return record({ id: randomUUID(), organizationId: input.organizationId, creatorUserId: userId,
        name: input.name ?? "zd-fixture-1", repository: receipt.repository, sourceRepositoryId: String(receipt.repositoryId),
        branch: receipt.branch, baseBranch: receipt.baseBranch, computerBuildId: null,
        devFixture: input.devFixturePeerOf ? { peerOf: input.devFixturePeerOf } : true,
        ...(executionRuntime ? { executionRuntime } : {}) });
    }
    let computer = await deps.store.activeComputer(input.organizationId);
    // Ready copies off, on a base from when they were on: creates come from the legacy build it replaced, as before.
    if (!deps.projects && computer?.baseOnly) computer = (await deps.store.legacyComputer(input.organizationId)) ?? computer;
    if (!computer && !deps.projects) throw await computerUnavailable(input.organizationId, userId);
    // Ready copies: the Cloud Computer is tools only and a create is answered
    // from the one-repository project for this repository, the organization's
    // first, then the caller's own. Access is checked as the caller's own GitHub.
    let legacyRepository: string | undefined;
    if (deps.projects) {
      const project = input.projectId ? await deps.projects.get(input.organizationId, userId, input.projectId)
        : await deps.projects.forRepository(input.organizationId, userId, input.repository!);
      if (!project) throw new HttpError(409, "repository_not_in_project", "Add this repository to a project first.");
      const first = project.repositories[0]!;
      if (input.repository && input.repository.toLowerCase() !== first.repository)
        throw new HttpError(422, "invalid_request", "The repository is not this project's first.");
      // Each entry only picks a base branch for one of the project's own repositories.
      const unknown = input.repositories?.find(requested => !project.repositories.some(entry => entry.repository === requested.repository.toLowerCase()));
      if (unknown) throw new HttpError(422, "invalid_request", `${unknown.repository} is not one of this project's repositories.`);
      // The base, made sure of now: nobody presses Build for it (computer.ts ensureBase). A live base needs no lock.
      const base: CloudV2BaseState = computer?.baseOnly ? { state: "ready", buildId: computer.buildId }
        : await deps.computers.ensureBase(input.organizationId, new Date(), { create: true });
      // Until a base is live, a repository the organization's pre-switch build installs is created exactly as before
      // the switch; once one is live, never again, so every organization converges.
      const named = input.repository ?? (project.repositories.length === 1 ? first.repository : undefined);
      if (!options.parent && base.state !== "ready" && computer && !computer.baseOnly && named
        && computer.repositories.some(entry => entry.repository.toLowerCase() === named.toLowerCase())) legacyRepository = named;
      else {
        // Ready, or being prepared: the workspace waits for it ("Preparing the Cloud Computer…"). Never a button.
        const computerBuildId = base.state === "ready" ? base.buildId : base.state === "preparing" ? base.buildId : null;
        if (!computerBuildId) throw basePreparation(base);
        if (!deps.projectAccess) throw new HttpError(503, "github_unavailable", "Repository access could not be verified.");
        const several = project.repositories.length > 1;
        // One repository: a picked branch or pull request head is continued under its own name, as for a repository
        // create. Its target is the pull request's base, else GitHub's default, which itself is never continued.
        // Several repositories share one new branch name, so there a picked source is only where it starts.
        let continuedSource: string | undefined, continuedTarget: string | undefined;
        if (!several && input.sourceBranch !== undefined) {
          const target = input.baseBranch ?? (deps.githubDefaultBranch
            ? await deps.githubDefaultBranch(input.organizationId, userId, { repository: first.repository, repositoryId: first.repositoryId })
            : undefined);
          if (target && target !== input.sourceBranch) { continuedSource = input.sourceBranch; continuedTarget = target; }
        }
        const branchFor = (entry: (typeof project.repositories)[number], index: number) => (index === 0 ? input.sourceBranch ?? input.baseBranch : undefined)
          ?? input.repositories?.find(requested => requested.repository.toLowerCase() === entry.repository)?.baseBranch ?? entry.defaultBranch ?? null;
        const checked = await deps.projectAccess(input.organizationId, userId, project.repositories.map((entry, index) => ({
          repository: entry.repository, repositoryId: entry.repositoryId, baseBranch: branchFor(entry, index) })), options.phoneCreate === true);
        if (runtimeCanary && runtimeCanary.repositoryId !== first.repositoryId) throw refuseRuntimeCanary();
        // Bounded in time, never failing the create: the plan for each base commit, as this creator can read it.
        const submodules = !options.parent && deps.projectSubmodules && project.repositories.some(entry => entry.fetchSubmodules)
          ? await deps.projectSubmodules(input.organizationId, userId, project.id, checked.map((entry, position) => ({ position,
            repository: project.repositories[position]!.repository, repositoryId: entry.repositoryId, baseCommit: entry.baseCommit,
            fetchSubmodules: project.repositories[position]!.fetchSubmodules })))
          : [];
        // A Bot always runs as its creator. It cannot accept another member's execution lease.
        const shared = deps.actingUserDefault && !options.parent;
        const executionRuntime = shared ? await deps.activeCreateRuntime?.(runtimeCanary) : undefined;
        if (shared && !executionRuntime) throw executionWorkerRequired();
        const id = randomUUID();
        const name = input.name ?? (several ? project.name : first.repository.split("/")[1]!);
        // One branch name in every repository; the folders are fixed now, whatever the project is called later.
        const branch = continuedSource ?? input.branch ?? fresh(name, id);
        // A continued source starts from its own head (projectAccess read it); its target is recorded as the base.
        const baseFor = (entry: (typeof checked)[number], index: number) => index === 0 && continuedTarget ? continuedTarget : entry.baseBranch;
        const folder = projectFolderName(project.name), folders = repositoryFolderNames(project.repositories.map(entry => entry.repository));
        return record({ id, organizationId: input.organizationId, creatorUserId: userId, name, repository: first.repository, branch,
          baseBranch: baseFor(checked[0]!, 0), computerBuildId, sourceRepositoryId: first.repositoryId, projectId: project.id,
          ...(continuedSource ? { sourceExisting: true as const } : {}),
          repositories: checked.map((entry, index) => ({ repository: project.repositories[index]!.repository, repositoryId: entry.repositoryId,
            folder: folders[index]!, branch, baseBranch: baseFor(entry, index), baseCommit: entry.baseCommit })),
          checkoutFolder: `${folder}/${folders[0]}`, ...(several ? { folder } : {}), ...(submodules.length ? { submodules } : {}),
          ...(runtimeCanary ? { runtimeCanary } : {}), ...(executionRuntime ? { executionRuntime } : {}) });
      }
    }
    // Without projects (or before a base is live) a create names its repository.
    if (!computer) throw await computerUnavailable(input.organizationId, userId);
    const requestedRepository = legacyRepository ?? input.repository;
    if (requestedRepository === undefined) throw new HttpError(400, "invalid_request", "Invalid cloud workspace request");
    const named = (entry: CloudV2InstalledRepository) => entry.repository.toLowerCase() === requestedRepository.toLowerCase();
    // Returns before its GitHub checks, which the lifecycle runs before any VM
    // exists. A canary binds a repository ID, and a renamed repository's name
    // needs GitHub to match it, so both stay on the synchronous path below.
    // N-1 source resolvers insert the default environment pin unconditionally;
    // finish source binding here before writing an explicit workspace pin.
    const pendingEntry = !deps.actingUserDefault && runtimeCanary === undefined && !Object.keys(options.env ?? {}).length && deps.asyncCreate?.() ? computer.repositories.find(named) : undefined;
    if (pendingEntry && !plainPick(pendingEntry.defaultBranch)) {
      const baseBranch = input.baseBranch ?? pendingEntry.defaultBranch;
      if (!baseBranch) throw new HttpError(409, "repository_branch_required", "Select a branch or rebuild the Cloud Computer to record its default branch");
      const id = randomUUID(), name = input.name ?? requestedRepository.split("/")[1]!, source = continued(baseBranch);
      return record({ id, organizationId: input.organizationId, creatorUserId: userId, name,
        repository: pendingEntry.repository, branch: source ?? input.branch ?? fresh(name, id),
        baseBranch, computerBuildId: computer.buildId, pendingSource: true, ...(source ? { sourceExisting: true as const } : {}) });
    }
    // Display names can move. Select among the build's authorized ID bindings,
    // retaining the original recipe entry for checkout, setup and branch pins.
    // The source authority verifies one repository at a time per creator, and
    // a denial invalidates the checks queued behind it, so they run in order,
    // the requested repository first. Only its branch read, a connection call
    // that authority never invalidates, overlaps the rest.
    const requested = named;
    const namedIndex = computer.repositories.findIndex(requested), indices = [...computer.repositories.keys()];
    const resolved: Awaited<ReturnType<typeof buildRepository>>[] = [];
    let originalError: HttpError | undefined, early: Promise<RemoteBranchHead> | undefined;
    for (const index of namedIndex < 0 ? indices : [namedIndex, ...indices.filter(other => other !== namedIndex)]) {
      const entry = computer.repositories[index]!;
      // The other repositories decide whether the creator may take a v3 image
      // holding their source, so read them live. The requested repository's
      // branch read below is live anyway; its check renews a verification near
      // expiry, which the lifecycle and the worker's hello reuse seconds later.
      try { resolved[index] = await buildRepository(input.organizationId, userId, computer.buildId, entry, requested(entry) ? { renew: true } : { fresh: true }); }
      catch (error) {
        if (!(error instanceof HttpError) || ![403, 404].includes(error.status)) throw error;
        if (requested(entry)) originalError = error;
        continue;
      }
      const base = input.baseBranch ?? entry.defaultBranch, branch = base ? continued(base) ?? base : null;
      if (index === namedIndex && branch) { early = deps.remoteHead(input.organizationId, userId, resolved[index].target, branch); early.catch(() => {}); }
    }
    const candidates = resolved.filter(Boolean);
    const selected = candidates.find(({ target }) => target.repository.toLowerCase() === requestedRepository.toLowerCase())
      ?? candidates.find(({ entry }) => requested(entry));
    if (!selected) {
      if (originalError) throw originalError;
      throw new HttpError(409, "repository_not_installed", "Add this repository to the Cloud Computer first");
    }
    const { entry: repository, target } = selected;
    if (runtimeCanary && runtimeCanary.repositoryId !== target.repositoryId) throw refuseRuntimeCanary();
    let baseBranch = input.baseBranch ?? repository.defaultBranch;
    if (!baseBranch) throw new HttpError(409, "repository_branch_required", "Select a branch or rebuild the Cloud Computer to record its default branch");
    // A continued source starts from its own head; the base is only its target.
    let source = continued(baseBranch);
    const startBranch = source ?? baseBranch;
    // A renamed repository can select another entry than the early lookup read.
    const [head, githubDefault] = await Promise.all([early && selected.entry === computer.repositories[namedIndex] ? early
      : deps.remoteHead(input.organizationId, userId, target, startBranch),
    plainPick(baseBranch) ? deps.githubDefaultBranch?.(input.organizationId, userId, target) ?? null : undefined]);
    // GitHub's default, or no way to read it: a new branch from the pick, as before continuation.
    if (githubDefault !== undefined && (githubDefault === null || githubDefault === source)) { baseBranch = startBranch; source = undefined; }
    // A continued plain pick targets the repository's GitHub default, like a Local one, not the Computer's build branch.
    else if (githubDefault) baseBranch = githubDefault;
    if (head === null)
      throw new HttpError(404, "repository_branch_not_found", `Branch ${startBranch} does not exist in ${target.repository}.`);
    const id = randomUUID();
    const name = input.name ?? requestedRepository.split("/")[1]!;
    const executionRuntime = deps.actingUserDefault ? await deps.activeCreateRuntime?.(runtimeCanary) : undefined;
    if (deps.actingUserDefault && !executionRuntime) throw executionWorkerRequired();
    const create = {
      id, organizationId: input.organizationId, creatorUserId: userId, name,
      repository: repository.repository, branch: source ?? input.branch ?? fresh(name, id),
      baseBranch, computerBuildId: computer.buildId, ...(source ? { sourceExisting: true as const } : {}),
      sourceRepositoryId: target.repositoryId,
      // Every build repository the creator can read: a v3 image needs them all.
      readableRepositoryIds: candidates.map(candidate => candidate.target.repositoryId),
      ...(runtimeCanary ? { runtimeCanary } : {}),
      ...(executionRuntime ? { executionRuntime } : {}),
    };
    return record(create);
  };
  return { create, buildRepository, computerUnavailable };
}
