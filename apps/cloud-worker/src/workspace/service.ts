import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { CheckedFiles } from "./checked-files";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { createMessage, type BridgeMessage } from "@zeros/protocol/messages";
import { LEGACY_RUN_ACTION_ID } from "@zeros/protocol/run-actions";
import { commandRunner, type CommandRunner } from "./commands";
import { FileService } from "./files";
import { type AttachmentBudget, AttachmentTransfers } from "./attachments";
import { GitService } from "./git";
import { unsupported, WorkspaceError, type WorkerConfig, type WorkspaceScope } from "./scope";
import { CheckoutWatch } from "./watch";
import { listWorkspaceSkills } from "./skills";
import { GithubCheckoutReporter, type ReportGithubCheckout } from "./github-checkout";
import { githubRemoteRepository, reconcileGithubRemote } from "./github-remote";
import type { WorkerCodeReview } from "./code-review";
import { recordStartupTiming, type StartupTimingObserver } from "../startup-timings";
import { ResourceSampler } from "../resources/sampler";

export function canArchiveMergedCheckouts(checkouts: Awaited<ReturnType<WorkspaceService["archiveStatus"]>>[],
  merged: { head?: unknown; branch?: unknown }) {
  const primary = checkouts[0];
  return !!primary?.autoArchive && !!primary.head && primary.head === merged.head && primary.branch === merged.branch &&
    checkouts.every(row => row.clean && row.published);
}

export interface PrSummary { prNumber: number | null; prState: "draft" | "ready" | "merged" | "closed" | null; prUrl: string | null }
const EMPTY_PR: PrSummary = { prNumber: null, prState: null, prUrl: null };
interface State {
  workspaceId: string; root: string; baseBranch: string; configuredBase: string; createdAt: number; ownedBranch?: string; publishedBranch?: { branch: string; repository: string; id: string };
  /** A later repository's names on GitHub this machine was told, newest first. */
  githubNames?: string[];
}
export interface WorkspaceServiceOptions {
  attachmentBudget?: AttachmentBudget;
  /** Order 3: the watcher saw content change, or lost events. */
  onContentChange?(): void;
  onHeadChanged?(): void;
  onWatchLossy?(): void;
  /** Watch `.context` too (a Mac is syncing). */
  watchContext?(): boolean;
  createdBranch?: boolean;
  run?: CommandRunner;
  publish?: (frame: BridgeMessage) => void;
  lookupPr?: (branch: string) => Promise<PrSummary>;
  watch?: boolean;
  historyDiff?: (params: Record<string, unknown>) => Promise<unknown>;
  reportGithubCheckout?: ReportGithubCheckout;
  /** checkout-upstream-v1: checkout reports carry the upstream head, so a push reaches the control plane. */
  reportUpstream?: boolean;
  nextCheckoutSequence?: () => number;
  codeReview?: WorkerCodeReview;
  pollingAllowed?(): boolean;
  activity?(): void;
  onStartupTiming?: StartupTimingObserver;
  resources?: Pick<ResourceSampler, "sample">;
}

/** Whether this disk may hold a workspace's saved state. Only a definitely missing file is a first boot (a Cloud Computer
 * snapshot or a rebuild from GitHub holds none); state that can't be read is never taken for one, as opening refuses it. */
export async function hasWorkspaceState(directory: string): Promise<boolean> {
  try { await stat(join(directory, "workspace.json")); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}

/** Whether this disk's saved state is this workspace's own (a resume, restore or checkpoint retry of it). The worker
 * state path is the same for every workspace, so a disk a build, fork or other workspace left reads false here. */
export async function workspaceStateNames(directory: string, workspaceId: string): Promise<boolean> {
  try { return (JSON.parse(await readFile(join(directory, "workspace.json"), "utf8")) as { workspaceId?: unknown })?.workspaceId === workspaceId; }
  catch { return false; }
}

/** Native wire contract from engine/workspace/service.ts and git/types.ts,
 * snapshot be2801b9. One primary row; the renderer owns cloud key translation. */
const PRIVATE_SETTINGS_NAME = "settings.local.toml";
const PRIVATE_SETTINGS = `.zeros/${PRIVATE_SETTINGS_NAME}`;
const RUN_ACTION_LIMIT = 64;
const RUN_ACTION_FIELDS: Record<string, { type: "string" | "boolean"; max?: number }> = {
  id: { type: "string", max: 128 }, name: { type: "string", max: 200 }, command: { type: "string", max: 16 * 1024 },
  icon: { type: "string", max: 64 }, run_on_create: { type: "boolean" }, default: { type: "boolean" },
};
const isTable = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function privateLayer(layer: unknown): void {
  if (layer !== "repo-local") throw new WorkspaceError("VALIDATION_FAILED", "Only your private run actions can be changed in a cloud workspace.");
}

/** Local's editor patch: `scripts.run_actions` and, optionally, clearing the legacy `scripts.run`. */
function runActionsPatch(patch: unknown): Record<string, unknown>[] {
  const invalid = () => new WorkspaceError("VALIDATION_FAILED", "Run actions are invalid.");
  if (!isTable(patch) || Object.keys(patch).some(key => key !== "scripts") || !isTable(patch.scripts)) throw invalid();
  const { run_actions: actions, ...rest } = patch.scripts;
  if (Object.entries(rest).some(([key, value]) => key !== "run" || value !== null)) throw invalid();
  if (!Array.isArray(actions) || actions.length > RUN_ACTION_LIMIT) throw invalid();
  return actions.map(action => {
    if (!isTable(action) || typeof action.id !== "string" || !action.id || typeof action.name !== "string" || !action.name.trim() ||
        typeof action.command !== "string" || !action.command.trim()) throw invalid();
    for (const [key, value] of Object.entries(action)) {
      const field = RUN_ACTION_FIELDS[key];
      if (!field || typeof value !== field.type || (field.max !== undefined && (value as string).length > field.max)) throw invalid();
    }
    return { ...action };
  });
}

/** The person's repository run actions (behavior.run_actions) under the checkout's files: a file's action replaces the
 * repository one with its id, its own actions follow, and a default it sets wins. */
export function withRepositoryRunActions(scripts: Record<string, unknown>, repository: readonly Record<string, unknown>[] | undefined): Record<string, unknown> {
  if (!repository?.length) return scripts;
  const legacy = typeof scripts.run === "string" && scripts.run.trim();
  const own = Array.isArray(scripts.run_actions) ? scripts.run_actions.filter(isTable)
    : legacy ? [{ id: LEGACY_RUN_ACTION_ID, name: "Run", command: legacy, icon: "play", default: true }] : [];
  const byId = new Map(own.map(action => [action.id, action]));
  const ids = new Set(repository.map(action => action.id));
  const ownDefault = own.some(action => action.default === true);
  const { run: _run, ...rest } = scripts;
  return { ...rest, run_actions: [
    ...repository.map(action => byId.get(action.id) ?? (ownDefault ? { ...action, default: false } : { ...action })),
    ...own.filter(action => !ids.has(action.id)),
  ] };
}

export class WorkspaceService {
  readonly git: GitService;
  private resources?: Pick<ResourceSampler, "sample">;
  readonly files: FileService;
  private readonly attachments: AttachmentTransfers;
  private readonly run: CommandRunner;
  private readonly watcher?: CheckoutWatch;
  private state!: State;
  private persistedStateJson?: string;
  private metadataQueue = Promise.resolve();
  private signature?: string;
  private observedHead?: string | null;
  private refChange = 0;
  private publishedRefChange = 0;
  private checkoutFlight?: Promise<void>;
  private readonly prs = new Map<string, { value: PrSummary; time: number }>();
  private readonly prFlights = new Map<string, Promise<PrSummary>>();
  private prEpoch = 0;
  private disposed = false;
  private readonly githubCheckout?: GithubCheckoutReporter;
  private configurationEpoch = 0;
  private githubRepository?: string;
  private devFixtureUrl?: string;
  private behavior?: WorkerConfig["workspace"]["behavior"];

  private constructor(readonly scope: WorkspaceScope, private readonly directory: string, private readonly options: WorkspaceServiceOptions) {
    this.run = options.run ?? commandRunner(scope.root);
    this.git = new GitService(scope, { run: this.run, historyDiff: options.historyDiff, baseBranch: () => this.state.baseBranch,
      published: async (branch, repository) => {
        const id = this.scope.workspace.github?.repositoryId;
        if (id && this.state.ownedBranch === branch && repository.toLowerCase() === this.githubRepository?.toLowerCase())
          await this.update(state => ({ ...state, publishedBranch: { branch, repository, id } }));
      },
      archiveOnMerge: () => this.behavior?.archive_on_merge === true,
      githubRepository: () => this.githubRepository ?? this.scope.workspace.repository,
      devFixtureUrl: () => this.devFixtureUrl,
      setBaseBranch: branch => this.update(state => ({ ...state, baseBranch: branch })), changed: () => this.invalidate(true) });
    this.files = new FileService(scope, this.run, () => this.invalidate(false));
    this.attachments = new AttachmentTransfers(scope, join(directory, "attachment-uploads"), () => this.invalidate(false), options.attachmentBudget);
    if (!scope.repositories.length) return;
    if (options.reportGithubCheckout) this.githubCheckout = new GithubCheckoutReporter(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const branch = await this.git.branch(), headSha = await this.git.head(), baseBranch = this.state.baseBranch;
        const upstream = options.reportUpstream ? await this.git.upstreamHead() : undefined;
        const upstreamSha = upstream === undefined ? undefined : upstream && /^[a-f0-9]{40}$/.test(upstream) ? upstream : null;
        if (branch === await this.git.branch() && headSha === await this.git.head() && baseBranch === this.state.baseBranch)
          return { branch: branch === "HEAD" ? null : branch, headSha, baseBranch, ...(upstreamSha !== undefined ? { upstreamSha } : {}) };
      }
      throw new WorkspaceError("GIT_STATE_CHANGED", "The checkout changed while confirming its branch.");
    }, options.reportGithubCheckout, options.nextCheckoutSequence);
    if (options.watch !== false) this.watcher = new CheckoutWatch(scope, this.run, content => this.poll(content),
      { ...options, ...(options.onWatchLossy ? { lossy: options.onWatchLossy } : {}), ...(options.watchContext ? { watchContext: options.watchContext } : {}) });
  }

  static async open(scope: WorkspaceScope, directory: string, options: WorkspaceServiceOptions = {}): Promise<WorkspaceService> {
    const service = new WorkspaceService(scope, directory, options);
    try {
      const stateStarted = performance.now();
      await mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        const state = JSON.parse(await readFile(join(directory, "workspace.json"), "utf8")) as State;
        if (state.workspaceId !== scope.workspace.id || state.root !== scope.root || typeof state.baseBranch !== "string" || typeof state.configuredBase !== "string" || !Number.isSafeInteger(state.createdAt)) throw new Error("Invalid workspace state.");
        service.state = state;
        service.persistedStateJson = JSON.stringify(state);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new WorkspaceError("WORKSPACE_UNAVAILABLE", "The saved workspace identity could not be loaded.");
        service.state = { workspaceId: scope.workspace.id, root: scope.root, baseBranch: scope.workspace.baseBranch, configuredBase: scope.workspace.baseBranch, createdAt: Date.now() };
        await service.update(state => state);
      }
      if (options.createdBranch) await service.update(state => ({ ...state, ownedBranch: scope.workspace.branch, publishedBranch: undefined }));
      recordStartupTiming("worker_workspace_state", stateStarted, options.onStartupTiming);
      if (!scope.repositories.length) return service;
      await service.configure(scope.workspace, options.onStartupTiming);
      const pollStarted = performance.now();
      await service.poll(false, { waitForCheckoutReport: false });
      recordStartupTiming("worker_workspace_poll", pollStarted, options.onStartupTiming);
      const watchStarted = performance.now();
      await service.watcher?.start();
      recordStartupTiming("worker_workspace_watch", watchStarted, options.onStartupTiming);
      return service;
    } catch (error) {
      await service.dispose().catch(() => {});
      throw error;
    }
  }

  async configure(workspace: WorkerConfig["workspace"], timing?: StartupTimingObserver): Promise<void> {
    const runActionsChanged = JSON.stringify(this.behavior?.run_actions) !== JSON.stringify(workspace.behavior?.run_actions);
    this.behavior = workspace.behavior;
    if (runActionsChanged) this.options.publish?.(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["settings"], workspaceIds: [this.scope.workspace.id] }));
    const epoch = ++this.configurationEpoch;
    const metadataStarted = performance.now();
    await this.update(state => state.configuredBase === workspace.baseBranch ? state : { ...state, configuredBase: workspace.baseBranch, baseBranch: workspace.baseBranch });
    recordStartupTiming("worker_workspace_metadata", metadataStarted, timing);
    const remoteStarted = performance.now();
    const { github, follow } = await this.githubBinding(workspace);
    if (github && follow) await reconcileGithubRemote(this.scope.root, github, this.run, () => !this.disposed && epoch === this.configurationEpoch);
    recordStartupTiming("worker_workspace_remote", remoteStarted, timing);
    if (!this.disposed && epoch === this.configurationEpoch) {
      this.githubRepository = github?.repository;
      this.devFixtureUrl = workspace.devFixture?.url;
    }
  }

  /** A later repository of several is told only its name now and its stored one, so the names it was told before are kept
   * here: its origin may still be on one of them. Told none (an older control plane, or its stored name again), it stays
   * on the last, as the stored name may be another repository's by now. */
  private async githubBinding(workspace: WorkerConfig["workspace"]): Promise<{ github: WorkerConfig["workspace"]["github"]; follow: boolean }> {
    const github = workspace.github;
    if (!github || this.scope.several) return { github, follow: true };
    const told = workspace.repositoryNames?.some(list => list.repositoryId === github.repositoryId);
    if (told) await this.update(state => ({ ...state, githubNames: [github.repository, ...(state.githubNames ?? []).filter(name => name !== github.repository)] }));
    const [name, ...earlier] = this.state.githubNames ?? [];
    return name ? { github: { ...github, repository: name, previousRepositories: [...github.previousRepositories, ...earlier] }, follow: told === true } : { github, follow: true };
  }

  private async settingsText(file: string): Promise<string | null> {
    const handle = await new CheckedFiles(this.scope).file(`.zeros/${file}`).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
    if (!handle) return null;
    try {
      const buffer = Buffer.alloc(256 * 1024 + 1);
      const { bytesRead } = await handle.read(buffer);
      if (bytesRead === buffer.length) throw new WorkspaceError("VALIDATION_FAILED", "Repository settings are too large.");
      return buffer.toString("utf8", 0, bytesRead);
    } finally { await handle.close(); }
  }

  /** One table of the checkout's repository settings: settings.local.toml over the legacy settings.toml. */
  private async settingsTable(name: string): Promise<Record<string, unknown>> {
    const read = async (file: string) => {
      const text = await this.settingsText(file);
      return text === null ? {} : parseToml(text);
    };
    const current = await read("settings.local.toml");
    const legacy = current.settings_version === 2 ? {} : await read("settings.toml");
    const table = (doc: Record<string, unknown>) => {
      const value = doc[name];
      return typeof value === "object" && value && !Array.isArray(value) ? value as Record<string, unknown> : {};
    };
    return { ...table(legacy), ...table(current) };
  }

  async runScripts() {
    const { run, run_actions } = await this.settingsTable("scripts");
    return withRepositoryRunActions({ run, run_actions }, this.behavior?.run_actions);
  }

  /** The private settings file, as Local's repo-local layer reads it. */
  private async readPrivateSettings(params: Record<string, unknown>) {
    privateLayer(params.layer);
    const text = await this.settingsText(PRIVATE_SETTINGS_NAME);
    return { layer: "repo-local", path: PRIVATE_SETTINGS, doc: text === null ? {} : parseToml(text), exists: text !== null };
  }

  /** Cloud clients change only the private file's run actions; everything else in it is kept. */
  private async writePrivateSettings(params: Record<string, unknown>) {
    privateLayer(params.layer);
    const runActions = runActionsPatch(params.patch);
    await this.keepPrivateSettingsOutOfGit();
    const text = await this.settingsText(PRIVATE_SETTINGS_NAME);
    const doc = text === null ? {} : parseToml(text);
    const scripts = typeof doc.scripts === "object" && doc.scripts && !Array.isArray(doc.scripts) ? { ...doc.scripts as Record<string, unknown> } : {};
    delete scripts.run;
    const next = { ...doc, scripts: { ...scripts, run_actions: runActions } };
    const written = await this.files.handle("file.write", { path: PRIVATE_SETTINGS, content: stringifyToml(next) + "\n",
      ...(text === null ? {} : { expectedContent: text }) }) as { kind?: string };
    if (written.kind !== "success") throw new WorkspaceError("VALIDATION_FAILED", "Run actions changed in this workspace. Reopen them and try again.");
    this.options.publish?.(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["settings"], workspaceIds: [this.scope.workspace.id] }));
    return { layer: "repo-local", path: PRIVATE_SETTINGS, doc: next, warnings: [] };
  }

  /** Private like Local's: never committed, so it is excluded before it first exists. */
  private async keepPrivateSettingsOutOfGit(): Promise<void> {
    if ((await this.run("git", ["ls-files", "--", PRIVATE_SETTINGS], { readOnly: true })).stdout.trim())
      throw new WorkspaceError("VALIDATION_FAILED", `${PRIVATE_SETTINGS} is tracked by Git. Untrack it before saving run actions here.`);
    const ignored = await this.run("git", ["check-ignore", "--quiet", "--", PRIVATE_SETTINGS], { readOnly: true }).then(() => true, () => false);
    if (ignored) return;
    const exclude = (await this.run("git", ["rev-parse", "--git-path", "info/exclude"], { readOnly: true })).stdout.trim();
    const path = isAbsolute(exclude) ? exclude : join(this.scope.root, exclude);
    await mkdir(dirname(path), { recursive: true });
    const current = await readFile(path, "utf8").catch(() => "");
    await appendFile(path, `${current && !current.endsWith("\n") ? "\n" : ""}/${PRIVATE_SETTINGS}\n`);
  }

  /** What a new chat's first-turn instructions need, as Local resolves it: the remote target when it exists. */
  async agentInstructionContext(): Promise<{ targetBranch: string; generalPreferences?: string }> {
    const base = this.state.baseBranch;
    const remote = await this.run("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}`], { readOnly: true }).then(() => true, () => false);
    const general = (await this.settingsTable("prompts").catch(() => ({} as Record<string, unknown>))).general;
    return { targetBranch: remote ? `origin/${base}` : base,
      ...(typeof general === "string" && general.trim() ? { generalPreferences: general } : {}) };
  }

  async archiveStatus(run = this.run) {
    const read = async (args: string[]) => (await run("git", args, { readOnly: true })).stdout.trim();
    const status = (await read(["status", "--porcelain=v2", "--branch", "--untracked-files=all", "--ignore-submodules=none"])).split("\n");
    const oid = status.find(line => line.startsWith("# branch.oid "))?.slice("# branch.oid ".length);
    const branch = status.find(line => line.startsWith("# branch.head "))?.slice("# branch.head ".length) ?? "";
    const head = oid === "(initial)" ? "" : oid;
    if (head === undefined) throw new WorkspaceError("WORKSPACE_UNAVAILABLE", "Could not read the checkout head.");
    const clean = status.every(line => line.startsWith("# "));
    const published = !!head && !(await read(["rev-list", "-1", head, "--not", "--remotes=origin"]));
    return { branch, head, clean, published, autoArchive: this.behavior?.archive_on_merge === true,
      deletesBranch: !!head && this.behavior?.delete_branch_on_archive === true && branch === this.scope.workspace.branch &&
        branch === this.state.ownedBranch && branch !== this.state.baseBranch };
  }

  /** The relay calls this only on an authorized archive stop, after PTYs and agents quiesce. */
  async archiveBranch(confirmedHead?: string, run = this.run) {
    if (!this.behavior?.delete_branch_on_archive) return;
    const { branch, head, published, deletesBranch } = await this.archiveStatus(run);
    if (!deletesBranch || (!published && head !== confirmedHead)) return;
    const ref = `refs/heads/${branch}`;
    await run("git", ["update-ref", `refs/zeros/archived/${branch}`, head]);
    await run("git", ["switch", "--detach", head]);
    const registrations = await run("git", ["worktree", "list", "--porcelain", "-z"], { readOnly: true });
    if (registrations.stdout.split("\0").includes(`branch ${ref}`)) return;
    await run("git", ["update-ref", "--no-deref", "-d", ref, head]);
    const proof = this.state.publishedBranch;
    if (!proof || proof.branch !== branch || proof.id !== this.scope.workspace.github?.repositoryId) return;
    const url = (await run("git", ["remote", "get-url", "--push", "--all", "origin"], { readOnly: true })).stdout.trim();
    if (githubRemoteRepository(url)?.toLowerCase() !== proof.repository.toLowerCase()) return;
    const info = JSON.parse((await run("gh", ["api", `repos/${proof.repository}`], { readOnly: true })).stdout);
    if (String(info.id) !== proof.id || info.fork !== false || info.default_branch === branch) return;
    for (const filter of [`head=${proof.repository.split("/")[0]}:${branch}`, `base=${branch}`]) {
      const pulls = JSON.parse((await run("gh", ["api", "--method", "GET", `repos/${proof.repository}/pulls`, "-f", "state=open",
        "-f", filter, "-f", "per_page=1"], { readOnly: true })).stdout);
      if (!Array.isArray(pulls) || pulls.length) return;
    }
    await run("git", ["push", `--force-with-lease=${ref}:${head}`, "--", url, `:${ref}`], { timeout: 15_000 });
  }

  async handle(op: string, params: Record<string, unknown>): Promise<unknown> {
    this.scope.assertId(params.workspaceId);
    for (const key of ["cwd", "folder", "repoRoot"]) if (params[key] !== undefined) this.scope.folder(params[key]);
    if (op.startsWith("codeReview.")) return this.options.codeReview ? this.options.codeReview.handle(op, params) : unsupported();
    if (op.startsWith("git.")) return this.git.handle(op, params);
    if (op.startsWith("file.") || op.startsWith("fs.")) return this.files.handle(op, params);
    switch (op) {
      case "attachment.write": return this.attachments.write(params);
      case "workspace.prepareGithub": {
        if (!this.githubCheckout) return unsupported();
        const published = await this.git.handle("git.prepareGithub", params) as { branch: string; baseBranch: string; headSha: string };
        const confirmed = await this.githubCheckout.fresh();
        if (published.branch !== confirmed.branch || published.baseBranch !== confirmed.baseBranch || published.headSha !== confirmed.headSha)
          throw new WorkspaceError("GIT_STATE_CHANGED", "The branch changed after publication. Refresh before creating the pull request.");
        return published;
      }
      case "settings.resolve": return { effective: { scripts: await this.runScripts() }, sources: {}, warnings: [] };
      case "settings.read": return this.readPrivateSettings(params);
      case "settings.write": return this.writePrivateSettings(params);
      case "skills.list": return listWorkspaceSkills(this.scope, params.agentId);
      case "workspace.list": {
        if (params.archived === true || (params.status !== undefined && params.status !== "in-progress") || (params.repoSlug !== undefined && params.repoSlug !== this.scope.workspace.repository)) return { workspaces: [] };
        return { workspaces: [await this.row(params.withChanges === true)] };
      }
      case "workspace.get": return this.row();
      case "workspace.resources": return (this.resources ??= this.options.resources ?? new ResourceSampler(this.scope.root)).sample();
      default: return unsupported();
    }
  }

  async poll(content = false, options: { waitForCheckoutReport?: boolean } = {}): Promise<void> {
    if (this.disposed || this.options.pollingAllowed?.() === false) return;
    const [branch, head, refs] = await Promise.all([this.git.branch(), this.git.head(),
      this.run("git", ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/heads/", "refs/remotes/"], { readOnly: true }).then(result => result.stdout, () => ""),
    ]);
    if (this.disposed) return;
    const signature = JSON.stringify([branch, head, refs]), refsChanged = this.signature !== undefined && signature !== this.signature;
    this.signature = signature;
    const headChanged = head !== null && this.observedHead !== undefined && head !== this.observedHead;
    this.observedHead = head;
    if (headChanged) this.options.onHeadChanged?.();
    if (refsChanged) this.invalidatePr();
    if (refsChanged || content) this.publish(false);
    if (content) this.options.onContentChange?.();
    const reporting = this.reportCheckout();
    if (options.waitForCheckoutReport !== false) await reporting;
  }
  /** Rescan what the watcher covers (a Mac started syncing `.context`). */
  refreshWatch(): void { this.watcher?.schedule(true); }
  async flush(): Promise<void> { await this.git.flush(); await this.metadataQueue; await this.watcher?.flush(); await this.checkoutFlight; await this.githubCheckout?.flush(); }
  get uploading(): boolean { return this.attachments.busy; }
  stopAttachmentTransfers(): Promise<void> { return this.attachments.dispose(); }
  githubChanged(): void { this.invalidate(true); }
  /** The checkout as one consistent reading: branch (null when detached), head and base. */
  async currentCheckout(): Promise<{ repositoryId: string | null; branch: string | null; headSha: string | null; baseBranch: string }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const branch = await this.git.branch(), headSha = await this.git.head(), baseBranch = this.state.baseBranch;
      if (branch === await this.git.branch() && headSha === await this.git.head() && baseBranch === this.state.baseBranch)
        return { repositoryId: this.scope.workspace.github?.repositoryId ?? null, branch: branch === "HEAD" ? null : branch, headSha, baseBranch };
    }
    throw new WorkspaceError("GIT_STATE_CHANGED", "The checkout changed while reading its branch.");
  }
  /** Whether this checkout reports its branch to the control plane, once the current one is acknowledged. */
  async confirmGithubCheckout(): Promise<boolean> {
    if (!this.githubCheckout) return false;
    await this.githubCheckout.fresh();
    return true;
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.files.dispose();
    const closed = await Promise.allSettled([this.watcher?.dispose(), this.attachments.dispose(), this.git.flush(), this.metadataQueue, this.checkoutFlight, this.githubCheckout?.dispose()]);
    for (const result of closed) if (result.status === "rejected") throw result.reason;
  }

  private invalidate(refs: boolean): void {
    if (refs) this.invalidatePr();
    this.publish(false); this.watcher?.schedule(true);
    if (refs && !this.watcher) void this.reportCheckout();
  }
  private invalidatePr(): void {
    this.prEpoch++; this.prs.clear(); this.refChange++;
  }
  private reportCheckout(): Promise<void> {
    if (this.checkoutFlight) return this.checkoutFlight;
    const flight = (async () => {
      while (!this.disposed) {
        const revision = this.refChange;
        // The app's next GitHub read must see the acknowledged checkout, even
        // when an older report was already in flight at the time of the push.
        await this.githubCheckout?.fresh();
        if (this.disposed) return;
        if (revision !== this.refChange) continue;
        if (this.publishedRefChange !== revision) {
          this.publishedRefChange = revision;
          this.publish(true);
        }
        if (revision === this.refChange) return;
      }
    })().catch(() => {
      // Keep the pending ref revision for the next existing watcher observation.
    }).finally(() => {
      if (this.checkoutFlight === flight) this.checkoutFlight = undefined;
    });
    this.checkoutFlight = flight;
    return flight;
  }
  private publish(gitRefsChanged: boolean): void {
    if (!this.disposed) this.options.publish?.(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["workspaces"], workspaceIds: [this.scope.workspace.id], ...(gitRefsChanged ? { gitRefsChanged: true } : {}) }));
  }

  private async row(withChanges = false, retries = 2): Promise<Record<string, unknown>> {
    const branch = await this.git.branch(), pr = await this.pr(branch);
    if (await this.git.branch() !== branch) {
      if (retries) return this.row(withChanges, retries - 1);
      throw new WorkspaceError("GIT_STATE_CHANGED", "The branch changed while reading it. Try again.");
    }
    const present = await this.git.head() !== null;
    const hasChanges = withChanges ? (await this.git.handle("git.hasChanges", {}) as { hasChanges: boolean }).hasChanges : undefined;
    return { id: this.scope.workspace.id, canonicalId: this.scope.workspace.id, path: this.scope.root, repoRoot: this.scope.root,
      repoSlug: this.scope.workspace.repository, branch, baseBranch: this.state.baseBranch, status: "in-progress", kind: "code", viewMode: "code",
      placement: "cloud", organizationId: this.scope.workspace.organizationId, createdAt: this.state.createdAt, archivedAt: null, stashRef: null,
      agentId: null, lastActiveAt: null, present, ...pr, ...(withChanges ? { hasChanges } : {}) };
  }

  private async pr(branch: string): Promise<PrSummary> {
    if (this.githubCheckout) return EMPTY_PR;
    if (branch === "HEAD") return EMPTY_PR;
    const cached = this.prs.get(branch); if (cached && Date.now() - cached.time < 30_000) return cached.value;
    const key = `${this.prEpoch}:${branch}`, existing = this.prFlights.get(key); if (existing) return existing;
    const epoch = this.prEpoch;
    const pending = (this.options.lookupPr ? this.options.lookupPr(branch) : this.lookupPr(branch)).catch(() => cached?.value ?? EMPTY_PR).then(value => {
      if (this.prEpoch === epoch) { this.prs.set(branch, { value, time: Date.now() }); if (this.prs.size > 32) this.prs.delete(this.prs.keys().next().value!); }
      return value;
    }).finally(() => { this.prFlights.delete(key); });
    this.prFlights.set(key, pending); return pending;
  }
  private async lookupPr(branch: string): Promise<PrSummary> {
    const { stdout } = await this.run("gh", ["pr", "view", branch, "--repo", this.scope.workspace.repository, "--json", "number,state,url,isDraft"], { readOnly: true, timeout: 15_000, maxBuffer: 128 * 1024 });
    const result: unknown = JSON.parse(stdout);
    if (!result || typeof result !== "object") return EMPTY_PR;
    const raw = result as Record<string, unknown>;
    if (!Number.isSafeInteger(raw.number) || typeof raw.url !== "string" || !raw.url.startsWith("https://github.com/")) return EMPTY_PR;
    const prState = raw.state === "MERGED" ? "merged" : raw.state === "CLOSED" ? "closed" : raw.isDraft === true ? "draft" : "ready";
    return { prNumber: raw.number as number, prState, prUrl: raw.url };
  }

  private update(update: (state: State) => State): Promise<void> {
    const pending = this.metadataQueue.then(async () => {
      const state = update(this.state), json = JSON.stringify(state);
      if (json === this.persistedStateJson) return;
      // A failed directory sync can leave renamed bytes that the next write must repair.
      this.persistedStateJson = undefined;
      const path = join(this.directory, "workspace.json"), temp = `${path}.${randomUUID()}.tmp`;
      try {
        const file = await open(temp, "wx", 0o600);
        try { await file.writeFile(json); await file.sync(); } finally { await file.close(); }
        await rename(temp, path);
        const directory = await open(this.directory, "r"); try { await directory.sync(); } finally { await directory.close(); }
        this.state = state;
        this.persistedStateJson = json;
      } finally { await rm(temp, { force: true }).catch(() => {}); }
    });
    this.metadataQueue = pending.catch(() => {}); return pending;
  }
}
