import { CloudDrive } from "./drive";
import { DesignBoardStore } from "@zeros/design-runtime/board";
import { ChromiumPreview, previewExecutable } from "./design-chromium";
import { DesignPreviews } from "./design-preview";
import { designFiles } from "./design";
import { sessionToolQuerySchema, countedSessionToolInventory, labeledSessionToolInventory, legacySessionToolInventory, scopedSessionToolInventory, withExcludedMcpServers, COUNTED_SESSION_INVENTORY_OP, LABELED_SESSION_INVENTORY_OP, REPOSITORY_SESSION_INVENTORY_OP, SCOPED_SESSION_INVENTORY_OP,
  MCP_SERVER_OUTPUT_CAPABILITY, MCP_SERVER_OUTPUT_OP, mcpServerOutputRequestSchema, type McpServerOutput } from "@zeros/protocol/agent-extensions";
import { McpServerLogs } from "@zeros/protocol/mcp-server-logs";
import { filterRunActionsForPlatform, parseRunActions } from "@zeros/protocol/run-actions";
import { CLOUD_AGENT_PROVIDER_IDS } from "@zeros/protocol/agent-providers";
import { formatCloudWorkspaceLink } from "@zeros/protocol/cloud-workspace-link";
import type { LocalLinkScheme } from "@zeros/protocol/local-orchestration";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { writeWorkspaceInstructions } from "./workspace/instructions";
import { workspaceAgentInstructions } from "./workspace/agent-instructions";
import { access, mkdir, lstat, realpath, rm } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { CloudV2ClientOperationSchema, CloudV2ControlFrameSchema, type CloudV2BootCleanRefusal, type CloudV2ClientLease, CLOUD_V2_RELAY_PROTOCOL, CLOUD_WORKSPACE_RESOURCES_CAPABILITY, CLOUD_WORKSPACE_RESOURCES_PUSH_MS, CLOUD_WORKSPACE_RESOURCES_WATCH_CAPABILITY, ENVIRONMENT_RELOAD_WAIT_MS, PUSH_SIGNALS_REPORT_MS, type CloudV2ControlFrame, type CloudV2SetupStatus, type CloudV2WorkerFrame, type RuntimeMcpServer } from "@zeros/protocol/cloud-v2-relay";
import { CloudV2PromptPullReplySchema } from "@zeros/protocol/cloud-v2-prompts";
import { createMessage, type BridgeMessage, type ClientOperationFailure } from "@zeros/protocol/messages";
import { safeParseClientBridgeMessage } from "@zeros/protocol/schemas";
import { CodeReviewError, CODE_REVIEW_DELETE_CAPABILITY, CODE_REVIEW_FILE_EDIT_CAPABILITY } from "@zeros/protocol/code-review";
import { MIN_SUPPORTED_PROTOCOL, PROTOCOL_VERSION } from "@zeros/protocol/version";
import { prepareBotHome } from "./bot-parent";
import { releasedForm } from "./sessions/interaction-history";
import { Agents, type AppClient, type DriverFactories } from "./agents";
import { CLOUD_ANSWER_RECEIPTS_FEATURE, CLOUD_PLAN_REVIEW_FEATURE } from "@zeros/protocol/cloud-v2-prompts";
import type { TimingObserver } from "./agent-timings";
import { CodexDriver } from "./drivers/codex/driver";
import { ClaudeDriver } from "./drivers/claude/driver";
import { CursorDriver } from "./drivers/cursor/driver";
import { SessionStore } from "./sessions/session-store";
import { DEFAULT_HISTORY_CADENCE, HistoryMirror, TURN_30S_HISTORY_CADENCE, type HistoryCadence } from "./sessions/history-mirror";
import { HistoryMirrorMetrics } from "./sessions/history-mirror-metrics";
import { MessageChangeNotices } from "./sessions/message-change-notices";
import type { Transport } from "./transport";
import { ChatService } from "./workspace/chat-service";
import { checkoutFailureOf, cloneMissingCheckout, fixtureGitEnvironment, prepareCheckout, type CheckoutRefresh, type CheckoutResult } from "./workspace/checkout";
import { fetchPlannedSubmodules } from "./workspace/submodules";
import { setupNotice, setupOutput, setupDetails } from "./workspace/setup-notices";
import { WorkspaceSetup, type SetupRunner } from "./workspace/setup";
import { untilRealDisk } from "./resources/real-disk";
import { NotifyUserService } from "./notify-user/service";
import { SyncService } from "./workspace/sync-service";
import { SyncBudget } from "./workspace/sync-budget";
import type { SyncLayout } from "./inbound-bridge";
import type { SyncRepositoryClaim } from "./worker-auth";
import { SYNC_CAPABILITY, SYNC_HINT_KIND, SYNC_BATCH_CAPABILITY, SYNC_HAVE_V2_CAPABILITY, SYNC_TRANSFER_OPS } from "@zeros/protocol/workspace-sync";
import { unsupported, WorkspaceError, WorkspaceScope, type WorkerConfig, type WorkerRepository } from "./workspace/scope";
import { FileService } from "./workspace/files";
import { AttachmentBudget } from "./workspace/attachments";
import { canArchiveMergedCheckouts, WorkspaceService, hasWorkspaceState, workspaceStateNames, type WorkspaceServiceOptions } from "./workspace/service";
import { isGitMutation } from "./workspace/git";
import { GithubBroker, GithubTokens, githubEnvironment, type GithubPullRequestCreated, type GithubToken } from "./credentials/github";
import { githubAuthenticationError } from "./credentials/github-failure";
import { GithubCredentialRecovery } from "./credentials/github-recovery";
import { configureGitIdentity } from "./credentials/git-identity";
import { commandRunner } from "./workspace/commands";
import { reconcileGithubRemote } from "./workspace/github-remote";
import { Terminals, type TerminalPeople, withoutApi } from "./terminals/service";
import { TERMINAL_CLIENT_FRAME_TYPES } from "@zeros/protocol/cloud-v2-terminal";
import { TERMINAL_COMMANDS_CAPABILITY } from "@zeros/protocol/terminal-command";
import { DIRECT_GITHUB_CAPABILITY, DIRECT_READ_REFUSED_CODE, DirectGithubPrReadParamsSchema, isDirectGithubFrame, isDirectReadFrame } from "@zeros/protocol/cloud-v2-reads";
import { readDirectGithubPr } from "./github/direct-pr-read.js";
import { ClosedFailure, classOf, closedFailure, errorCode, failureLine, tagged } from "./sharing/closed-failure";
import { ContextCommitIdentities, reviewRequesterName } from "./sharing/identity";
import { PersonalEnvironments, unexportedLine } from "./sharing/personal-env";
import { GitCommandError } from "./workspace/commands";
import type { SweepSummary } from "./sharing/boot-clean";
import { operationEnvironment } from "./sharing/operation-environment";
import type { DesignEngine } from "./design-server/engine";
import type { DesignHostConfig } from "./design-server/host-state";
import { DESIGN_ENGINE_CAPABILITIES, DESIGN_PICTURE_CAPABILITIES, designCheckoutsFor, isDesignEngineWrite } from "./design-server/checkouts";
import { retireContext } from "./sharing/retire";
import { removeLegacyMaterial } from "./sharing/legacy-material";
import type { ModelDiscoveryOptions } from "./credentials/model-availability";
import { PromptInbox } from "./prompt-inbox";
import type { Readable } from "node:stream";
import { McpGateway } from "./mcp/gateway";
import { MCP_OUTPUT_DIRECTORY, MCP_OUTPUT_LINES, mcpOutputKey } from "./mcp/server-output";
import { WorkspaceToolsMcp } from "./mcp/workspace-tools";
import { WorkspaceAgentTools } from "./mcp/agent-tools";
import { ProgramActivity } from "./resources/program-activity";
import { MemoryWatchdog, type KillReport } from "./resources/watchdog";
import { WorkerCodeReview } from "./workspace/code-review";
import { measureStartup, recordStartupTiming, type StartupTimingObserver } from "./startup-timings";
import { EnvironmentSeedError, reloadSeededEnvironment, seedEnvironment } from "./workspace/environment-seed";
import { NoFollowRefusal } from "./sharing/no-follow";
import { ApplicationEnvironment } from "./credentials/application-environment";
import { WorkspaceApiEnvironment } from "./credentials/workspace-api";
import { runCommand } from "./local-commands/runner";
import { WorkspaceCommands } from "./local-commands/workspace-commands";
import { workerChildEnvironment } from "./drivers/shared/agent-environment";
import { RuntimeQuiescence, type RuntimeCensus } from "./runtime-quiescence";
import { RuntimeUpdate } from "./runtime-update";
import { RecoveryQuiesce } from "./recovery-quiesce";
import { openRecoveryTurnHold, releaseRecoveryTurnHold } from "./recovery-turn-hold";
import type { RuntimePermit } from "./runtime-permit";
import { ExecutionContexts } from "./sharing/execution-contexts";
import { FILE_LINK_LIST_OP, FILE_LINK_READ_OP, FILE_LINK_REFUSED, FILE_LINK_WRITE_OP, FileLinkListParamsSchema, FileLinkReadParamsSchema, FileLinkWriteParamsSchema, type FileLinkRole } from "@zeros/protocol/cloud-v2-file-links";
import { FileLinkFiles } from "./workspace/file-links";

const ENVIRONMENT_POLL_MIN_MS = 1000;
const ENVIRONMENT_REPOSITORY_LIMIT = 10;

interface WorkerOptions {
  directory: string;
  homeDirectory?: string;
  /** Team sharing §7a: this boot's pre-boot process sweep, returning what it could not end or prove. Only the
   * production entry supplies the real /proc sweep; without one an activated boot is unproven and acts for no one. */
  bootClean?: (note?: (refusal: CloudV2BootCleanRefusal) => void, summary?: (summary: SweepSummary) => void) => Promise<number>;
  /** One worker journal line per notable step (boot-clean's outcome); closed words and counts only. */
  log?(line: string): void;
  /** Where a legacy restore leaves its token directory (tests); /dev/shm otherwise. */
  sharedMemory?: string;
  /** Context renewal cadence override (tests); 10 s otherwise. */
  contextRenewMs?: number;
  workspaceId?: string;
  /** The paired desktop's link scheme from the boot settings, for ZEROS_WORKSPACE_URL. */
  linkScheme?: LocalLinkScheme;
  runtimeResume?: { instanceId: string; handoffId?: string; ready?(): void };
  runtimePermit?: RuntimePermit;
  runtimeClock?: () => number;
  transport: Transport;
  drivers?: DriverFactories;
  prepareCheckout?: (workspace: WorkerConfig["workspace"], gitEnvironment: NodeJS.ProcessEnv, timing?: StartupTimingObserver,
    options?: { owned?: boolean; resumed?: boolean }) => Promise<CheckoutResult | void>;
  /** A repository after the first that is not on disk: cloned before its branch is prepared. */
  cloneCheckout?: (workspace: WorkerConfig["workspace"], repository: string, gitEnvironment: NodeJS.ProcessEnv) => Promise<boolean>;
  setupRunner?: SetupRunner;
  /** Waits for the machine's real disk before the setup for newer code (tests replace it). */
  realDisk?: typeof untilRealDisk;
  gitAskpassPath?: string;
  githubFetch?: typeof fetch;
  /** Waits before each retry of a created PR's report (tests shorten them). */
  githubPullRequestRetryMs?: readonly number[];
  workspaceServices?: WorkspaceServiceOptions;
  /** R1: how often a watching client gets a pushed resources sample (tests shorten it). */
  resourcesPushMs?: number;
  onError?: (code: "configuration" | "storage" | "transport") => void;
  onTiming?: TimingObserver;
  /** Closed configuration paths only; never values or user-defined keys. */
  onReconfigure?: (changed: readonly string[]) => void;
  modelDiscovery?: ModelDiscoveryOptions;
  /** Production only: the directories the shipped runtime runs from. */
  memoryWatchdog?: { runtimeRoots: readonly string[] };
  /** Closed codes only. */
  onMemory?: (event: "memory_stopped" | "memory_pressure") => void;
  /** Worker journal lines for Sync to Mac: counts, sizes and durations; never a path. */
  onSync?: (line: string) => void;
}
/** passive (Order 3): a syncing Mac; never activity, never in the census, sync reads only. */
function releasedInteractionFrame(frame: BridgeMessage): BridgeMessage {
  if (frame.type === "AGENT_SESSION_LOADED" || frame.type === "AGENT_PERMISSION_REQUEST" || frame.type === "AGENT_QUESTION_REQUEST") {
    const { actingUserId: _actor, ...released } = frame;
    return released;
  }
  if (frame.type === "AGENT_PERMISSION_SETTLED") {
    const { permission: _permission, result: _result, ...released } = frame;
    return released;
  }
  if (frame.type === "AGENT_QUESTION_SETTLED") {
    const { result: _result, ...released } = frame;
    return released;
  }
  return frame;
}

interface Client extends AppClient { cutRevision?: boolean; setupRerun?: boolean; interactionResults?: boolean; fileSizes?: boolean; attachmentResume?: boolean; rejected: boolean; passive?: boolean; device?: string; served?: number;
  /** sync-repositories-v1: the one repository a syncing client's grant names (inbound bridge). */
  repository?: SyncRepositoryClaim;
  /** direct-terminals-v1: a Mac's direct terminal socket; `PTY_*` frames only. */
  terminal?: true;
  /** direct-reads-v1: a Mac's direct read socket; read-list requests only. */
  reader?: true;
  /** Activated acting-user-v1: the control plane's person and client context for this connection. */
  userId?: string; contextId?: string;
  /** The control plane's own id for this client (inbound bridge): what its terminal and client leases name; id is the carrier's local routing id. */
  authorityId?: string;
  /** file-link-v1: a link client (inbound bridge, verified grant); like passive, never activity and never in the census. */
  link?: { id: string; role: FileLinkRole; paths: ReadonlySet<string>; folders: ReadonlySet<string>; each: boolean; repository?: SyncRepositoryClaim; reads: number; writes: number } }

const TERMINAL_CLIENT_TYPES: ReadonlySet<string> = new Set(TERMINAL_CLIENT_FRAME_TYPES);
/** How long a person's last input on a direct terminal counts as activity; the relay marks its own once a minute too. */
const TYPING_MS = 60_000;
/** The relay's rule for a terminal frame (`personInput`): a key or a command a person runs, never a terminal's own answer. */
const typedByPerson = (frame: BridgeMessage): boolean => frame.type === "PTY_WRITE" ? !!frame.data && frame.inputSource !== "auto"
  : frame.type === "PTY_CREATE" && !!frame.command && "run" in frame.command;
const stableJson = (value: unknown): string => Array.isArray(value) ? `[${value.map(stableJson).join(",")}]`
  : value && typeof value === "object" ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`
  : JSON.stringify(value) ?? "null";
/** Digests per closed schema path. The control plane mints a new Codex proxy
 * token for every configuration it builds, so that token is not compared. */
function configurationSections(config: WorkerConfig): Map<string, string> {
  // Transport flags applied directly (messageAuthority is one-way; historyBatch only picks the history route): a
  // configuration differing only in them, as the relay's and HTTP's may, is not a change that reconfigures agents.
  const { agents: { codex, ...agents }, workspace, messageAuthority: _authority, historyBatch: _batch, turnEvents: _events, liveWaiting: _waiting, planUsage: _usage, historyCadence: _cadence, historyGzip: _gzip, ...rest } = config;
  const digest = (value: unknown) => createHash("sha256").update(stableJson(value)).digest("hex");
  const sections = new Map<string, string>();
  for (const [key, value] of Object.entries(rest)) sections.set(key, digest(value));
  for (const [key, value] of Object.entries(workspace)) sections.set(`workspace.${key}`, digest(value));
  for (const [key, value] of Object.entries(agents)) sections.set(`agents.${key}`, digest(value));
  if (codex) sections.set("agents.codex", digest({ baseUrl: codex.baseUrl }));
  return sections;
}
const changedSections = (previous: Map<string, string>, next: Map<string, string>): string[] =>
  [...new Set([...previous.keys(), ...next.keys()])].filter(key => previous.get(key) !== next.get(key)).sort();

/** One VM, one checkout, many app sockets. The relay is a carrier for ordinary
 * bridge frames; this process owns validation, agent work and durable history. */
export class CloudWorker {
  /** Only a quiescent handoff preserves identity; ordinary restarts lose PTYs. */
  private readonly instanceId: string;
  private readonly clients = new Map<string, Client>();
  private readonly pendingClients = new Map<string, object>();
  private readonly runtimeGate = new RuntimeQuiescence(() => this.runtimeCensus, () => this.options.runtimeClock?.() ?? Date.now());
  private runtimeUpdater?: RuntimeUpdate;
  /** recovery-quiesce-v1: fences and seals this worker for a fresh-checkpoint replacement. */
  private recoveryQuiesce?: RecoveryQuiesce;
  /** A recovery replacement holds new turns until its restored setup succeeds (or is a confirmed no-op). */
  private turnsHeld = false;
  private runtimePublished = false;
  private configurations = 0;
  private drive?: CloudDrive;
  private scope?: WorkspaceScope;
  private projectFiles?: FileService;
  private archiveConfirmation?: { keepBranch: true } | { keepBranch: false; expires: number; heads: Map<WorkspaceService, string> };

  private async archiveRead(params: Record<string, unknown>) {
    this.scope?.assertId(params.workspaceId);
    const services = [this.workspace, ...[...this.repositories.values()].map(entry => entry.service)];
    if (!this.scope || services.length !== this.scope.repositories.length || services.some(service => !service))
      throw new WorkspaceError("WORKSPACE_UNAVAILABLE", "A repository is still loading.");
    const merged = params.mergedPullRequest as { head?: unknown; branch?: unknown } | undefined;
    const release = merged ? this.runtimeGate.holdArchive() : undefined;
    if (merged && !release) return { eligible: false, reason: "busy" as const };
    let heldForStop = false;
    try {
      const checkouts = await Promise.all(services.map(service => service!.archiveStatus()));
      const keepBranch = params.keepBranch === true;
      const needsApproval = checkouts.flatMap((row, i) => !keepBranch && row.deletesBranch && !row.published ? [[i, row.head] as const] : []);
      const confirmation = needsApproval.length ? createHash("sha256").update(JSON.stringify([this.instanceId, needsApproval])).digest("hex") : undefined;
      this.archiveConfirmation = keepBranch ? { keepBranch: true } : undefined;
      if (confirmation && confirmation === params.confirmedUnpushedHead)
        this.archiveConfirmation = { keepBranch: false, expires: Date.now() + 60_000, heads: new Map(needsApproval.map(([i, head]) => [services[i]!, head])) };
      if (merged && (this.busy || this.runtimeGate.archiveInUse())) return { eligible: false, reason: "busy" as const };
      const eligible = !merged || canArchiveMergedCheckouts(checkouts, merged);
      if (release && eligible && !confirmation) {
        heldForStop = true;
        setTimeout(release, 30_000).unref(); // Lost renderer or rejected lifecycle request.
      }
      return { eligible, confirmation: confirmation === params.confirmedUnpushedHead ? undefined : confirmation };
    } finally { if (!heldForStop) release?.(); }
  }

  private parentBinding?: string | null;
  private store?: SessionStore;
  private agents?: Agents;
  private mcp?: McpGateway;
  /** D87: the agent sessions that were running when a configuration left out a server they may still call. */
  private mcpKeepers?: ReadonlySet<object>;
  /** config.mcpOffHere: servers Used in leaves out of this workspace's repositories, by name (U6). */
  private mcpOffHere: readonly string[] = [];
  private readonly workspaceMcp = new WorkspaceToolsMcp(async () => this.runtimeGate.admit());
  private reviews?: WorkerCodeReview;
  private chats?: ChatService;
  private history?: HistoryMirror;
  private promptInbox?: PromptInbox;
  private readonly firstWordDeliveries = new Set<string>();
  private workspace?: WorkspaceService;
  private readonly attachmentBudget: AttachmentBudget;
  /** workspace-repositories-v1: the repositories after the first, each with its own checkout, services and setup. */
  private repositories = new Map<string, RepositoryRuntime>();
  /** Created-PR reports per repository (lowercase name): the newest one's context, and whether one is being delivered. */
  private readonly pullRequestReports = new Map<string, { revision: number; contextId?: string; running: boolean }>();
  private sync?: SyncService;
  /** sync-repositories-v1, a workspace of several: each repository's sync service, by position, with the identity it
   * was opened for; and the repositories the latest configuration names. */
  private syncRepositories = new Map<number, { identity: SyncRepositoryClaim; service: SyncService }>();
  private syncLayout?: SyncLayout;
  private terminals?: Terminals;
  private application?: ApplicationEnvironment;
  private programs?: ProgramActivity;
  private watchdog?: MemoryWatchdog;
  private workspaceApi?: WorkspaceApiEnvironment;
  private setup?: WorkspaceSetup;
  private checkoutRefresh?: CheckoutRefresh;
  private initialSetupNeeded = false;
  private checkoutSequence = 0;
  private readonly tokens: GithubTokens;
  private readonly githubCredentials: GithubCredentialRecovery;
  private githubUserTokensEnabled = false;
  private historyReplacementEnabled = false;
  /** The control plane must opt in before digest fields enter history frames. */
  private historyDigestEnabled = false;
  private historyBatchEnabled = false;
  private interactionResults = false;
  private historyCadence: HistoryCadence = DEFAULT_HISTORY_CADENCE;
  /** Read when a native execution's tools are admitted. */
  private promptDeliveryEnabled = false;
  private localCommandsEnabled = false;
  private localCommandReason = false;
  private deviceCommands = false;
  private workspaceCommandTargets = false;
  /** Commands an agent in another workspace may run here. */
  private workspaceCommands?: WorkspaceCommands;
  private notifyUserEnabled = false;
  private notifyUserService?: NotifyUserService;
  private readonly github: GithubBroker;
  private readonly gitEnvironment: NodeJS.ProcessEnv;
  /** Team sharing slice B: the leased people this boot runs work as (in memory only). */
  private readonly contexts?: ExecutionContexts;
  private acting = false;
  private readonly personal: PersonalEnvironments;
  /** creator-commit-identity-v1: each context's Git include, following the current Creator rule. */
  private readonly commitIdentities: ContextCommitIdentities;
  private readonly identityEnds = new Set<string>();
  /** One GitHub credential flight per live context; it ends with its context. */
  private readonly contextGithub = new Map<string, { tokens: GithubTokens; recovery: GithubCredentialRecovery }>();
  /** A context's own MCP servers, behind its own gateway; closed when the context ends. */
  private readonly contextMcp = new Map<string, Promise<McpGateway>>();
  /** U11: each MCP server's output, masked and bounded, per person, under the state directory. */
  private readonly mcpOutput: McpServerLogs;
  private configuring: Promise<void> = Promise.resolve();
  private appliedSections?: Map<string, string>;
  private disconnects = 0;
  private online = false;
  private disposed = false;
  private started = false;
  private stopping?: Promise<void>;
  private acceptedConfigurationRevision?: bigint;
  private fixture?: WorkerConfig["workspace"]["devFixture"];
  private configurationRevision?: bigint;
  /** The highest login revision the transport has named (loginRevisionSeen). */
  private githubRevision?: bigint;
  private configuredReviewAvailable = false;
  private planReviewAvailable = false;
  private environmentVersion?: string;
  private readonly environmentLifetime = new AbortController();
  private realDisk?: Promise<void>;
  /** One wait for the whole workspace, so that several repositories together never wait longer. */
  private readonly homeOnRealDisk = (): Promise<void> => this.realDisk ??= (this.options.realDisk ?? untilRealDisk)(this.options.homeDirectory ?? homedir(),
    { signal: this.environmentLifetime.signal, log: line => this.options.log?.(line) });
  private readonly environmentUpdates = new Map<string, string>();
  private readonly environmentFileRetries = new Map<string, string>();
  private environmentReloadEnabled = false;
  /** direct-github-v1: a creator-path workspace's read socket answers github.prRead (with config.directGithub). */
  private directGithubEnabled = false;
  private environmentPolling = false;
  private environmentMutation?: Promise<number>;
  private idle?: boolean;
  private readonly designBrowser = new ChromiumPreview();
  private readonly previews = new DesignPreviews(this.designBrowser);
  private readonly designSources = new DesignBoardStore();
  private designEngine?: Promise<DesignEngine>;
  private activeMutations = 0;
  private heartbeat?: ReturnType<typeof setInterval>;
  /** Finds within a minute what began or ended without a word, and a step (a push, a pull) that runs longer than that. */
  private minuteCheck?: ReturnType<typeof setInterval>;
  private longStep = false;
  private typing?: ReturnType<typeof setTimeout>;
  private unsubscribers: Array<() => void> = [];

  constructor(private readonly options: WorkerOptions) {
    this.attachmentBudget = new AttachmentBudget(undefined, options.directory);
    this.instanceId = options.runtimeResume?.instanceId ?? randomUUID();
    this.tokens = new GithubTokens((frame, timeoutMs) => this.send(frame, timeoutMs));
    this.githubCredentials = new GithubCredentialRecovery(this.tokens, { fetch: options.githubFetch, supportsRecovery: () => this.githubUserTokensEnabled });
    this.github = new GithubBroker(`/tmp/zeros-github-${this.instanceId}/github.sock`, (purpose, failed, contextId, repository) => this.githubToken(purpose, failed, contextId, repository), created => {
      // A gh mutation can be in any repository of a workspace of several: each one rereads its own.
      this.workspace?.githubChanged();
      for (const entry of this.repositories.values()) entry.service?.githubChanged();
      if (created) this.reportPullRequest(created);
    });
    this.gitEnvironment = githubEnvironment(this.github.socketPath, options.gitAskpassPath ?? fileURLToPath(new URL("../bin/git-askpass", import.meta.url)));
    this.personal = new PersonalEnvironments(options.homeDirectory ?? homedir());
    this.mcpOutput = new McpServerLogs(join(options.directory, MCP_OUTPUT_DIRECTORY), { lines: MCP_OUTPUT_LINES });
    this.commitIdentities = new ContextCommitIdentities(options.homeDirectory ?? homedir());
    const transport = options.transport;
    if (transport.contextRequest) this.contexts = new ExecutionContexts({ post: (path, body) => transport.contextRequest!(path, body),
      ...(options.contextRenewMs ? { renewMs: options.contextRenewMs } : {}) });
    const contexts = this.contexts;
    transport.setDesignHandler?.(async (frame, connected, signal) => {
      const scope = this.scope;
      const live = () => connected() && this.scope === scope && !this.acting && !this.stopping && !this.disposed &&
        !this.configurations && this.runtimeGate.open && (!this.options.runtimeResume || this.runtimePublished);
      if (!scope || !this.workspace || !live()) throw new Error("Design unavailable.");
      scope.assertId(frame.params.workspaceId);
      const entry = scope.repositoryFor(frame.params);
      const secondary = entry && entry !== scope.repositories[0];
      const runtime = secondary ? this.repositories.get(entry.repository.toLowerCase()) : undefined;
      const service = secondary ? runtime?.service : this.workspace;
      if (!service) throw new Error("Design repository unavailable.");
      const leave = await this.runtimeGate.admit();
      const writing = (frame.op === "design.library" && frame.params.action.kind !== "styles") || frame.op === "design.canvas.apply" || frame.op === "design.source.write" || frame.op === "design.layers.apply";
      if (writing) this.activeMutations++;
      try {
        if (writing) {
          if (secondary) await runtime?.refresh?.touch();
          else await this.touchCheckout();
        }
        if (frame.op === "design.preview.catalog" || frame.op === "design.preview.live" || frame.op === "design.preview.render" || frame.op === "design.preview.sheet")
          return await this.previews.run(service.files, frame, live, signal);
        if (frame.op === "design.library") return await this.designSources.library(designFiles(service, live), frame.params.action, live);
        if (frame.op === "design.canvas.apply") return await this.designSources.board(designFiles(service, live), frame, live);
        if (frame.op === "design.layers.read" || frame.op === "design.layers.apply")
          return await this.designSources.layers(designFiles(service, live), frame, live,
            optionsOnly => this.previews.inspect(service.files, frame.params, live, signal, optionsOnly));
        return await this.designSources.run(designFiles(service, live), frame, live);
      } finally {
        if (writing) this.activeMutations--;
        leave();
      }
    });
    // direct-design-engine-v1: the desktop's own Design engine on this VM's checkouts, behind the same gates as the Design handler above.
    const designService = (workspaceId: unknown) => {
      const scope = this.scope;
      const checkout = scope && designCheckoutsFor(scope).find(entry => entry.id === workspaceId);
      const entry = checkout && scope.repositories.find(repository => resolve(repository.checkoutPath) === checkout.path);
      if (!scope || !entry) throw new WorkspaceError("WORKSPACE_NOT_FOUND", "This request belongs to another workspace.");
      const secondary = entry !== scope.repositories[0];
      const runtime = secondary ? this.repositories.get(entry.repository.toLowerCase()) : undefined;
      const service = secondary ? runtime?.service : this.workspace;
      if (!service) throw new WorkspaceError("WORKSPACE_UNAVAILABLE", "Design repository unavailable.");
      return { scope, service, touch: () => secondary ? runtime?.refresh?.touch() ?? Promise.resolve() : this.touchCheckout() };
    };
    const host: DesignHostConfig = {
      dataDir: join(options.directory, "design"),
      checkouts: () => this.scope ? designCheckoutsFor(this.scope) : [],
      agentsAtWork: () => this.agents?.busy ?? false,
      commit: (workspaceId, message) => {
        const { scope, service } = designService(workspaceId);
        return service.git.handle("git.commit", { workspaceId: scope.workspace.id, message });
      },
      gitRead: (workspaceId, op, params) => {
        const { scope, service } = designService(workspaceId);
        return service.git.handle(op, { ...params, workspaceId: scope.workspace.id });
      },
    };
    // Evaluated on the first Design request, so a VM whose Design tab never opens never loads it.
    const designEngine = () => this.designEngine ??= Promise.all([import("./design-server/engine"), import("./design-server/host-state")])
      .then(([{ DesignEngine }, { configureDesignHost }]) => { configureDesignHost(host); return new DesignEngine({ pictures: this.designBrowser, fontsReady: () => {
        if (this.scope) void this.broadcast(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["designStyles"], workspaceIds: [this.scope.workspace.id] }));
      } }); })
      .catch(error => { this.designEngine = undefined; throw error; });
    transport.setDesignEngine?.({
      organizationId: () => this.scope?.workspace.organizationId.toLowerCase(),
      capabilities: () => previewExecutable() ? [...DESIGN_ENGINE_CAPABILITIES, ...DESIGN_PICTURE_CAPABILITIES] : DESIGN_ENGINE_CAPABILITIES,
      retire: connectionId => { void this.designEngine?.then(engine => engine.retire(connectionId), () => {}); },
      handle: async (request, connected, signal, connection) => {
        const scope = this.scope;
        const live = () => connected() && this.scope === scope && !this.acting && !this.stopping && !this.disposed &&
          !this.configurations && this.runtimeGate.open && (!this.options.runtimeResume || this.runtimePublished);
        if (!scope || !this.workspace || !live()) throw new WorkspaceError("WORKSPACE_UNAVAILABLE", "Design is unavailable while the workspace starts or stops.");
        const target = designService(request.params.workspaceId);
        const leave = await this.runtimeGate.admit();
        const writing = isDesignEngineWrite(request.op);
        if (writing) this.activeMutations++;
        try {
          if (writing) await target.touch();
          signal.throwIfAborted();
          return await (await designEngine()).handle(request.op, request.params, { connectionId: connection.id, authority: connection.authority, authorized: live });
        } finally {
          if (writing) this.activeMutations--;
          leave();
        }
      },
    });
    // sync-context-v1: an activated workspace's sync socket reads only while its person's handle lives.
    if (contexts) transport.setSyncContexts?.({ required: () => this.acting, admit: (contextId, userId) => contexts.admitHandle(contextId, userId),
      ended: (contextId, listener) => contexts.onEnd(contextId, listener), release: contextId => contexts.release(contextId), live: contextId => contexts.live(contextId) });
  }

  private async contextGateway(context: { contextId: string; servers: readonly RuntimeMcpServer[] }, workspaceRoot: string, agents: Agents): Promise<McpGateway> {
    const { contextId } = context;
    // R2: the first turn after a quiet spell asks for fresh authority at once rather than failing its driver.
    if (!this.contexts || !await this.contexts.admitted(contextId))
      throw new ClosedFailure("context_not_admitted", this.contexts?.live(contextId) ? "authority_stale" : "context_ended");
    let gateway = this.contextMcp.get(contextId);
    if (!gateway) {
      const transport = this.options.transport;
      const owner = this.contexts.userOf(contextId) ?? null;
      const created = new McpGateway({ workspaceRoot, admit: async () => this.runtimeGate.admit(),
        // A context's runs are its person's; without a person its output is kept for no one.
        ...(owner ? { output: this.mcpOutputSink(owner) } : {}),
        ...(transport.mcpAuthorization ? { authorization: (id: string, force?: boolean, signal?: AbortSignal) => transport.mcpAuthorization!(id, force, signal, contextId) } : {}),
        onFailure: (executionId, failure, during) => agents.mcpFailure(executionId, failure, during),
        onConnection: (executionId, serverId, outcome) => agents.mcpConnection(executionId, serverId, outcome),
        approve: (executionId, request, signal) => agents.mcpApproval(executionId, request, signal) });
      gateway = created.configure(context.servers, contextId).then(() => created, async error => { await created.dispose(); throw error; });
      this.contextMcp.set(contextId, gateway);
      this.contexts.onEnd(contextId, () => {
        const ending = this.contextMcp.get(contextId); this.contextMcp.delete(contextId);
        void ending?.then(value => value.dispose()).catch(() => {});
      });
    }
    return gateway;
  }

  /** Activated: a client's mutation runs as the connection's person, from an operation lease retired when the request ends. */
  private async asClient<T>(client: Client, requestId: string, op: string, params: Record<string, unknown>, work: () => Promise<T>): Promise<T> {
    if (this.acting && op === "codeReview.list" && client.userId)
      return operationEnvironment.run({ git: {}, zeros: {}, requester: { userId: client.userId } }, work);
    const operation = CloudV2ClientOperationSchema.safeParse(op);
    if (!this.acting || !operation.success || (op === "git.repoBranchCatalog" && params.fetch !== true) ||
        (op === "git.status" && params.includeFirstPush !== true)) return work();
    if (!this.contexts || !client.userId) throw tagged(new WorkspaceError("CLOUD_V2_UNSUPPORTED", "Reconnect to the workspace to make changes as yourself."), "no_person");
    let lease: CloudV2ClientLease;
    try { lease = await this.contexts.clientLease({ clientId: client.authorityId ?? client.id, requestId, operation: operation.data }); }
    catch (error) { throw tagged(error, "lease_refused"); }
    const followUps: Promise<void>[] = [];
    try {
      if (lease.userId !== client.userId) throw tagged(new WorkspaceError("CLOUD_V2_UNSUPPORTED", "Reconnect to the workspace to make changes as yourself."), "lease_person_mismatch");
      const userName = reviewRequesterName(lease, this.commitIdentities.identitySource);
      return await operationEnvironment.run({ git: this.contextGit(lease.contextId, lease.gitIdentity), zeros: { ZEROS_EXECUTION_CONTEXT: lease.contextId },
        holdLeaseUntil: followUp => { followUps.push(followUp); },
        // A code review mutation is authored by this person (never the Creator, whose identity authors commits).
        requester: { userId: lease.userId, ...(userName ? { userName } : {}) } }, work);
    } finally {
      const retire = () => retireContext(this.contexts!, lease.contextId, "operation_done");
      if (followUps.length) void Promise.allSettled(followUps).then(retire).catch(() => this.options.onError?.("storage"));
      else await retire();
    }
  }

  /** Activated: a shell runs from its opener's terminal lease (identity, context, API and own variables). */
  private terminalPeople(contexts: ExecutionContexts, application: ApplicationEnvironment): TerminalPeople {
    return {
      of: client => (client as Client).userId,
      // A new shell needs the control plane's terminal.create issuance, which only the relay's forward makes.
      creates: client => !(client as Client).terminal,
      lease: async (client, terminalId, requestId) => {
        const lease = await contexts.terminalLease({ clientId: (client as Client).authorityId ?? client.id, terminalId, requestId });
        let env: Awaited<ReturnType<PersonalEnvironments["materialize"]>> | undefined;
        try { env = lease.environment ? await this.personal.materialize(lease.contextId, lease.environment) : undefined; }
        catch (error) {
          // Granted but unusable: retired now (its files erased), not left to lapse.
          void retireContext(contexts, lease.contextId, "terminal_closed", { personal: this.personal }).catch(() => {});
          throw closedFailure("personal_env_failed", error);
        }
        const skipped = env && unexportedLine(env.unexported);
        if (skipped) this.options.log?.(skipped);
        const variables = env?.variables ?? {};
        application.protect([...Object.values(variables), ...(lease.environment?.files.map(file => file.content) ?? []), ...(lease.api ? [lease.api.token] : [])]);
        return { contextId: lease.contextId, userId: lease.userId, git: this.contextGit(lease.contextId, lease.gitIdentity),
          zeros: { ZEROS_EXECUTION_CONTEXT: lease.contextId, ...(lease.api ? { ZEROS_API_URL: lease.api.url, ZEROS_API_TOKEN: lease.api.token } : {}),
            ...(env ? { ZEROS_PERSONAL_ENV_DIR: env.directory } : {}) },
          application: variables };
      },
      ended: (contextId, listener) => contexts.onEnd(contextId, listener),
      retire: contextId => retireContext(contexts, contextId, "terminal_closed", { personal: this.personal }),
    };
  }

  /** Tell the control plane the agent created a PR in one of this workspace's repositories, so it runs its own lookup
   * instead of every Mac asking it to after each turn. Anything naming none of them is left to the Macs' lookup. */
  private reportPullRequest(created: GithubPullRequestCreated): void {
    if (!this.options.transport.reportGithubPullRequest || !this.scope) return;
    void this.createdIn(created).then(name => {
      if (!name || this.disposed) return;
      const key = name.toLowerCase(), state = this.pullRequestReports.get(key) ?? { revision: 0, running: false };
      state.revision++; state.contextId = created.contextId;
      this.pullRequestReports.set(key, state);
      if (state.running) return;
      state.running = true;
      void (async () => {
        // Reports arriving meanwhile coalesce into one more delivery, with the newest context.
        for (let revision = -1; revision !== state.revision && !this.disposed;) {
          revision = state.revision;
          await this.deliverPullRequest(name, state.contextId);
        }
      })().finally(() => { state.running = false; });
    }, () => {});
  }

  private async createdIn(created: GithubPullRequestCreated): Promise<string | undefined> {
    const scope = this.scope!;
    if ("repository" in created) return scope.named(created.repository)?.repository;
    for (const [index, entry] of scope.repositories.entries()) {
      const root = index === 0 ? await realpath(scope.root).catch(() => scope.root) : this.repositories.get(entry.repository.toLowerCase())?.checkoutRoot;
      const path = root === undefined ? ".." : relative(root, created.cwd);
      if (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)) return entry.repository;
    }
    return undefined;
  }

  private async deliverPullRequest(name: string, contextId: string | undefined): Promise<void> {
    const transport = this.options.transport, delays = this.options.githubPullRequestRetryMs ?? [2_000, 10_000, 30_000];
    for (let attempt = 0; !this.disposed; attempt++) {
      const first = this.scope?.repositories[0]?.repository.toLowerCase() === name.toLowerCase();
      const service = first ? this.workspace : this.repositories.get(name.toLowerCase())?.service;
      let outcome: "delivered" | "retry" | "refused";
      try {
        // The control plane's lookup reads the branch it holds: wait until it acknowledged this checkout's current one.
        if (!service || !await service.confirmGithubCheckout()) return;
        outcome = await transport.reportGithubPullRequest!({ ...(first ? {} : { repository: name }), ...(contextId ? { contextId } : {}) });
      } catch { outcome = "retry"; }
      if (outcome !== "retry" || attempt >= delays.length) return;
      await new Promise<void>(resolve => { setTimeout(resolve, delays[attempt]).unref(); });
    }
  }

  /** An activated workspace never gives a credential outside a live context: no Creator fallback. */
  private githubToken(purpose: "git" | "gh", failed: string | undefined, contextId: string | undefined, repository?: string): Promise<GithubToken> {
    // A repository after the first of a workspace of several: its own token, asked for by the name the control plane stored.
    const names = repository && this.naming?.several ? this.naming : undefined, named = names?.named(repository!);
    if (named && named !== names!.repositories[0]) return this.repositoryToken(named.repository, purpose, failed, this.acting ? contextId : undefined);
    // A submodule this workspace fetches (workspace-submodules-v1): its own token, which the control plane mints read-only.
    const submodule = repository && purpose === "git" && this.submoduleRepositories.has(repository.toLowerCase()) ? repository : undefined;
    if (submodule) return this.repositoryToken(submodule, purpose, failed, this.acting ? contextId : undefined);
    if (names?.lostName(repository!)) return Promise.reject(githubAuthenticationError("access-denied"));
    if (!this.acting) return this.githubCredentials.get(purpose, failed);
    if (!contextId || !this.contexts) return Promise.reject(githubAuthenticationError("connection-changed"));
    if (!this.contexts.admits(contextId)) return this.contexts.admitted(contextId).then(admitted => admitted
      ? this.githubToken(purpose, failed, contextId) : Promise.reject(githubAuthenticationError("connection-changed")));
    let flight = this.contextGithub.get(contextId);
    if (!flight) {
      const tokens = new GithubTokens((frame, timeoutMs) => this.send(frame, timeoutMs), { contextId });
      if (this.online) tokens.connect();
      flight = { tokens, recovery: new GithubCredentialRecovery(tokens, { fetch: this.options.githubFetch, supportsRecovery: () => this.githubUserTokensEnabled }) };
      this.contextGithub.set(contextId, flight);
      this.contexts.onEnd(contextId, () => { tokens.dispose(); flight!.recovery.invalidate(); this.contextGithub.delete(contextId); });
    }
    return flight.recovery.get(purpose, failed);
  }

  /** The repositories by name, from before the first checkout asks for a token (`scope` is set once they are ready). */
  private naming?: WorkspaceScope;
  private readonly repositoryGithub = new Map<string, { tokens: GithubTokens; recovery: GithubCredentialRecovery }>();
  /** The configuration's planned submodule repositories, from before the first checkout fetches them. */
  private submoduleRepositories: ReadonlySet<string> = new Set();
  private repositoryToken(repository: string, purpose: "git" | "gh", failed: string | undefined, contextId: string | undefined): Promise<GithubToken> {
    if (this.acting && (!contextId || !this.contexts?.admits(contextId))) return Promise.reject(githubAuthenticationError("connection-changed"));
    const key = JSON.stringify([contextId ?? null, repository.toLowerCase()]);
    let flight = this.repositoryGithub.get(key);
    if (!flight) {
      const tokens = new GithubTokens((frame, timeoutMs) => this.send(frame, timeoutMs), { repository, ...(contextId ? { contextId } : {}) });
      if (this.online) tokens.connect();
      flight = { tokens, recovery: new GithubCredentialRecovery(tokens, { fetch: this.options.githubFetch, supportsRecovery: () => this.githubUserTokensEnabled }) };
      this.repositoryGithub.set(key, flight);
      if (contextId) this.contexts!.onEnd(contextId, () => { flight!.tokens.dispose(); flight!.recovery.invalidate(); this.repositoryGithub.delete(key); });
    }
    return flight.recovery.get(purpose, failed);
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.armIdleHeartbeat();
    this.options.transport.start({
      open: async () => {
        if (this.disposed) return;
        this.online = true; this.idle = undefined; this.tokens.connect();
        for (const { tokens } of this.contextGithub.values()) tokens.connect();
        for (const { tokens } of this.repositoryGithub.values()) tokens.connect();
        await this.send({ t: "hello", protocol: CLOUD_V2_RELAY_PROTOCOL, workerVersion: "0.0.0",
          capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: [...CLOUD_AGENT_PROVIDER_IDS], mcp: 1 } });
        // setup-status-v1: once after each hello; a first hello has no workspace yet and configuration reports it.
        void this.setup?.reportCurrent();
        for (const entry of this.repositories.values()) void entry.setup?.reportCurrent();
      },
      frame: (raw) => this.receive(raw),
      runtimeUpdate: () => { this.runtimeUpdater?.hint(); void this.runtimeUpdater?.tick(); },
      loginRevision: revision => this.loginRevisionSeen(revision),
      close: () => {
        this.online = false; this.appliedSections = undefined; this.disconnects++;
        for (const client of this.clients.values()) this.terminals?.detach(client);
        for (const client of this.clients.values()) if (client.contextId) this.contexts?.release(client.contextId);
        this.clients.clear(); this.history?.disconnect(); this.tokens.disconnect(); this.githubCredentials.disconnect();
        for (const flight of this.repositoryGithub.values()) { flight.tokens.disconnect(); flight.recovery.disconnect(); }
        for (const { tokens, recovery } of this.contextGithub.values()) { tokens.disconnect(); recovery.disconnect(); }
      },
    });
  }

  async flush(): Promise<void> {
    await this.configuring;
    await this.flushServices();
  }

  private async flushServices(): Promise<void> {
    // Let resolved native promises enter their durable turn-end section.
    await new Promise<void>((resolve) => setImmediate(resolve));
    await this.agents?.flush();
    await this.store?.flush();
    await this.history?.flush();
    await this.workspace?.flush();
    await this.terminals?.flush();
  }

  async dispose(): Promise<void> {
    for (const timer of this.resourceWatchers.values()) clearInterval(timer);
    this.resourceWatchers.clear();
    if (this.disposed) return;
    this.disposed = true; this.runtimeUpdater?.stop(); this.recoveryQuiesce?.stop(); this.watchdog?.stop(); this.programs?.stop(); clearInterval(this.heartbeat); clearInterval(this.minuteCheck); clearTimeout(this.typing); this.tokens.dispose(); this.githubCredentials.invalidate();
    void this.designEngine?.then(engine => engine.stop(), () => {});
    for (const flight of this.repositoryGithub.values()) { flight.tokens.dispose(); flight.recovery.invalidate(); }
    const workspaceTools = this.workspaceMcp.dispose();
    const agentsClosing = this.agents?.dispose();
    this.environmentLifetime.abort();
    void agentsClosing?.catch(() => {});
    await Promise.all([this.configuring.catch(() => {}), this.previews.dispose()]);
    await this.environmentMutation?.catch(() => {});
    await this.stopCheckout();
    await this.promptInbox?.dispose();
    await Promise.all([this.terminals?.dispose(), this.workspaceCommands?.dispose()]);
    this.sync?.dispose();
    await this.workspace?.dispose();
    await Promise.allSettled([...this.repositories.values()].map(entry => entry.dispose()));
    await agentsClosing;
    await this.drive?.stop();
    await this.mcp?.dispose();
    await workspaceTools;
    this.reviews?.close();
    await this.store?.flush();
    await this.history?.flush();
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    await this.history?.dispose();
    this.contexts?.dispose();
    await this.github.dispose();
    await this.options.transport.dispose();
  }

  private async receive(raw: unknown): Promise<void> {
    if (this.disposed) return;
    const parsed = CloudV2ControlFrameSchema.safeParse(raw);
    if (!parsed.success) return;
    const message = parsed.data;
    // A syncing Mac never admits work, holds a runtime update, or counts as activity.
    const passive = message.t === "open" ? message.passive === true || !!message.link
      : (message.t === "frame" || message.t === "close") && (this.clients.get(message.clientId)?.passive === true || !!this.clients.get(message.clientId)?.link);
    if (passive) return this.control(message);
    if (["stop", "close", "prompts"].includes(message.t)) this.runtimeGate.activity();
    if (["stop", "close", "prompts", "reply", "refusal", "revoke-context"].includes(message.t)) return this.control(message);
    const opening = {};
    if (message.t === "open") this.pendingClients.set(message.clientId, opening);
    const admission = this.runtimeGate.admit();
    const leave = typeof admission === "function" ? admission : await admission;
    if (message.t === "config") this.configurations++;
    try {
      if (message.t !== "open" || this.pendingClients.get(message.clientId) === opening) await this.control(message);
    } finally {
      if (message.t === "open" && this.pendingClients.get(message.clientId) === opening) this.pendingClients.delete(message.clientId);
      if (message.t === "config") this.configurations--; leave();
    }
  }

  private async control(message: CloudV2ControlFrame): Promise<void> {
    if (this.disposed) return;
    if (message.t === "config") {
      this.configuring = this.configuring.catch(() => {}).then(() => this.configure(message));
      await this.configuring.catch(error => {
        if (this.parentBinding) {
          this.promptInbox?.pause("parent-configuration");
          this.workspaceMcp.revoke();
          void this.agents?.fenceOutbox().catch(() => this.options.onError?.("storage"));
        }
        this.options.onError?.("configuration");
        // One closed line per failed start: which step refused, and its closed code (never an id, path or value).
        this.options.log?.(failureLine("startup", classOf(error) ??
          new ClosedFailure(error instanceof EnvironmentSeedError ? "environment_seed_failed" : "configuration_failed", errorCode(error))));
        throw error;
      });
      return;
    }
    // Checkout preparation can be waiting for this reply. Never queue control
    // replies behind configuration or behind ordinary app work.
    // Activated: the control plane ended this context (a lost push is caught by renewal or expiry).
    if (message.t === "revoke-context") { this.contexts?.revoke(message.contextId, message.reason); return; }
    if (message.t === "reply" || message.t === "refusal") {
      this.tokens.receive(message);
      for (const { tokens } of this.contextGithub.values()) tokens.receive(message);
      for (const { tokens } of this.repositoryGithub.values()) tokens.receive(message);
      return;
    }
    if (message.t === "prompts") { this.promptInbox?.hint(); return; }
    if (message.t === "stop") {
      this.runtimeUpdater?.stop();
      // The VM can stop only after the native turn's final rows reach the HTTP
      // mirror. Keep the transport alive until this correlated ack is sent.
      this.stopping ??= this.prepareStop(message.archive === true);
      await this.stopping;
      // A lost HTTPS response may need a retry after quiescing. Do not cache a
      // mirror failure in the promise that prevents new work from starting.
      await this.flushServices();
      if (this.history && !await this.history.flush()) throw new Error("History mirror is unavailable.");
      await this.send({ t: "stop-ack", id: message.id });
      return;
    }
    if (message.t === "close") {
      this.pendingClients.delete(message.clientId);
      const client = this.clients.get(message.clientId); if (client) this.terminals?.detach(client);
      if (client?.passive) this.options.onSync?.(`sync served client=${client.id.slice(0, 8)} reads=${client.served ?? 0}`);
      if (client?.link) this.options.log?.(`file link served client=${client.id.slice(0, 8)} role=${client.link.role} reads=${client.link.reads} writes=${client.link.writes}`);
      if (client?.contextId) this.contexts?.release(client.contextId);
      clearInterval(this.resourceWatchers.get(message.clientId)); this.resourceWatchers.delete(message.clientId);
      this.clients.delete(message.clientId); return;
    }
    if (this.stopping || this.parentBinding) return;
    if (message.t === "open") {
      const previous = this.clients.get(message.clientId); if (previous) this.terminals?.detach(previous);
      if (previous?.contextId && previous.contextId !== message.contextId) this.contexts?.release(previous.contextId);
      // The connection's client handle lives as long as the connection: adopted now, renewed in every batch.
      if (message.userId && message.contextId) {
        this.contexts?.adopt(message.contextId, message.userId);
        // Phase 3: that person lost access. The control plane closes the leg; here the client is dropped at once.
        this.contexts?.onEnd(message.contextId, () => {
          const current = this.clients.get(message.clientId);
          if (!current || current.contextId !== message.contextId) return;
          current.rejected = true;
          this.terminals?.detach(current);
          this.clients.delete(message.clientId);
        });
      }
      const client: Client = { id: message.clientId, cutRevision: message.cutRevision === true, setupRerun: message.setupRerun === true, interactionResults: message.interactionResults === true, fileSizes: message.fileSizes === true, attachmentResume: message.attachmentResume === true, mcpFormFields: message.mcpFormFields === true, contextCompact: message.contextCompact === true, rejected: false, ...(message.passive ? { passive: true } : {}), ...(message.terminal ? { terminal: true } : {}), ...(message.reader ? { reader: true } : {}),
        ...(message.passive && message.device ? { device: message.device } : {}),
        ...(message.passive && message.repository ? { repository: message.repository } : {}),
        ...(message.link ? { link: { id: message.link.id, role: message.link.role, paths: new Set(message.link.paths), folders: new Set(message.link.folders), each: message.link.v === 2, reads: 0, writes: 0,
          ...(message.link.repository ? { repository: message.link.repository } : {}) } } : {}),
        ...(message.userId && message.contextId ? { userId: message.userId, contextId: message.contextId } : {}),
        ...(message.authorityClientId ? { authorityId: message.authorityClientId } : {}), send: async (frame) => {
        if (!client.mcpFormFields && frame.type === "AGENT_QUESTION_REQUEST") frame = { ...frame, request: releasedForm(frame.request) };
        if (this.clients.get(client.id) === client && !client.rejected) await this.send({ t: "frame", clientId: client.id,
          frame: client.interactionResults ? frame : releasedInteractionFrame(frame) });
      } };
      this.clients.set(client.id, client);
      await this.configuring;
      if (!this.scope || !this.online || this.disposed || this.stopping || this.clients.get(client.id) !== client) return;
      await client.send(this.readyFrame());
      return;
    }
    if (message.t !== "frame") return;
    const client = this.clients.get(message.clientId);
    if (!client || client.rejected) return;
    await this.configuring;
    if (!this.scope || !this.online || this.disposed || this.stopping || this.clients.get(client.id) !== client) return;
    const frame = safeParseClientBridgeMessage(message.frame);
    if (!frame) return;
    if (client.link) return this.linkRequest(client, frame);
    if (client.terminal && !TERMINAL_CLIENT_TYPES.has(frame.type)) return;
    if (client.reader && this.directGithubEnabled && frame.type === "WORKSPACE_REQUEST" && isDirectGithubFrame(frame)) {
      await this.directGithubRead(client, frame);
      return;
    }
    if (client.reader && frame.type !== "CONNECTED" && frame.type !== "HEARTBEAT" && (!isDirectReadFrame(frame) || this.namesNoRepository(frame))) {
      // Anything outside the read list goes over the relay instead; the socket stays open.
      if (frame.type === "WORKSPACE_REQUEST")
        await client.send(createMessage({ type: "WORKSPACE_ERROR", source: "engine", requestId: frame.id, op: frame.op, code: DIRECT_READ_REFUSED_CODE, message: "This request goes over the relay." }));
      return;
    }
    if (client.passive && (frame.type !== "WORKSPACE_REQUEST" || !SyncService.ops.has(frame.op))) {
      // Passivity is self-declared: a passive client may ONLY call sync.snapshot and sync.read.
      if (frame.type === "WORKSPACE_REQUEST")
        await client.send(createMessage({ type: "WORKSPACE_ERROR", source: "engine", requestId: frame.id, op: frame.op, code: "PASSIVE_CLIENT", message: "A syncing Mac may only read sync data." }));
      return;
    }
    if (frame.type === "CONNECTED") {
      const version = frame.protocolVersion ?? PROTOCOL_VERSION;
      if (version < MIN_SUPPORTED_PROTOCOL || version > PROTOCOL_VERSION) {
        await client.send(createMessage({ type: "CONNECTION_REJECTED", source: "engine", reason: version < MIN_SUPPORTED_PROTOCOL ? "protocol-too-old" : "protocol-too-new",
          message: "The app and worker use different protocol versions. Update Zeros to reconnect.", engineProtocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_SUPPORTED_PROTOCOL }));
        client.rejected = true;
      }
      return;
    }
    if (frame.type === "HEARTBEAT") return;
    if (frame.type === "WORKSPACE_REQUEST" && SyncService.ops.has(frame.op)) {
      try {
        const result = await this.syncFor(client).handle(frame.op, frame.params ?? {});
        if (client.passive && SYNC_TRANSFER_OPS.has(frame.op)) {
          client.served = (client.served ?? 0) + 1;
        }
        await client.send(createMessage({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: frame.id, op: frame.op, result }));
      } catch (error) {
        await client.send(createMessage({ type: "WORKSPACE_ERROR", source: "engine", requestId: frame.id, op: frame.op,
          code: error instanceof WorkspaceError ? error.code : "WORKSPACE_ERROR",
          message: error instanceof WorkspaceError ? error.message : "The sync request could not be completed." }));
      }
      return;
    }
    if (frame.type.startsWith("AGENT_")) {
      if (frame.type !== "AGENT_LIST_AGENTS" && frame.type !== "AGENT_INIT_AGENT") await this.touchCheckout();
      if ((frame.type === "AGENT_PROMPT" || frame.type === "AGENT_STEER") && this.localCommandsEnabled) await this.retireLocalCommandSender(frame.sessionId);
      return this.agents!.handle(client, frame);
    }
    if (frame.type.startsWith("PTY_")) {
      if (client.terminal && typedByPerson(frame)) this.typed();
      if (frame.type !== "PTY_LIST") await this.touchCheckout();
      return this.terminals!.handle(client, frame);
    }
    if (frame.type === "WORKSPACE_REQUEST" && frame.op === "workspace.resources" && typeof (frame.params as { watch?: unknown } | undefined)?.watch === "boolean") {
      this.watchResources(client, (frame.params as { watch: boolean }).watch);
      if (!(frame.params as { watch: boolean }).watch) {
        await client.send(createMessage({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: frame.id, op: frame.op, result: { watching: false } }));
        return;
      }
    }
    if (frame.type === "WORKSPACE_REQUEST") {
      const checkoutChange = frame.op === "file.write" || frame.op === "settings.write" || frame.op === "workspace.prepareGithub" || isGitMutation(frame.op, frame.params ?? {});
      const mutation = checkoutChange || frame.op === "workspace.rerunSetup" ||
        ["codeReview.create", "codeReview.reply", "codeReview.setResolved", "codeReview.deleteComment", "codeReview.editComment", "turns.reset", "turns.undoReset", "messages.truncateFrom"].includes(frame.op);
      let activeMutation = false;
      try {
        if (checkoutChange && this.scope?.several && typeof frame.params?.repository !== "string") {
          // Older editors retry WORKSPACE_ERROR silently. A file result keeps the draft and shows the refusal.
          if (frame.op === "file.write" && frame.params?.project !== true) {
            await client.send(createMessage({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: frame.id, op: frame.op,
              result: { kind: "error", path: frame.params?.path, bytes: 0, error: "Couldn’t tell which repository this file belongs to. Try again." } }));
            return;
          }
          throw new WorkspaceError("VALIDATION_FAILED", "Couldn’t tell which repository this change belongs to. Try again.");
        }
        if (frame.op === "workspace.rerunSetup") {
          if (!client.setupRerun || this.parentBinding) return unsupported();
          if (typeof frame.params?.repository !== "string") throw new WorkspaceError("VALIDATION_FAILED", "Choose a repository for setup.");
        }
        if (frame.op === "attachment.write" && frame.params?.resume !== undefined && !client.attachmentResume)
          throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "Reconnect to resume this upload.");
        if (mutation || frame.op === "attachment.write") await this.touchCheckout();
        if (mutation) {
          this.activeMutations++;
          activeMutation = true;
        }
        const params = frame.op === "file.tree"
          ? { ...frame.params, includeSizes: client.fileSizes === true && frame.params?.includeSizes === true }
          : frame.params ?? {};
        const service = /^(chats|messages|turns)\./.test(frame.op) ? this.chats! : this.workspaceFor(params);
        const result = await this.asClient(client, frame.id, frame.op, frame.params ?? {}, async () => {
          if (frame.op === REPOSITORY_SESSION_INVENTORY_OP || frame.op === LABELED_SESSION_INVENTORY_OP || frame.op === COUNTED_SESSION_INVENTORY_OP || frame.op === SCOPED_SESSION_INVENTORY_OP || frame.op === "tools.session.inventory") {
            // U6: the servers this workspace's Used in leaves out, by name, as "Off for this repository".
            const snapshot = withExcludedMcpServers(await this.agents!.toolsInventory(sessionToolQuerySchema.parse(frame.params)), this.mcpOffHere,
              name => `excluded:${createHash("sha256").update(name).digest("hex")}`);
            return frame.op === REPOSITORY_SESSION_INVENTORY_OP ? snapshot : frame.op === LABELED_SESSION_INVENTORY_OP ? labeledSessionToolInventory(snapshot)
              : frame.op === COUNTED_SESSION_INVENTORY_OP ? countedSessionToolInventory(snapshot)
              : frame.op === SCOPED_SESSION_INVENTORY_OP ? scopedSessionToolInventory(snapshot) : legacySessionToolInventory(snapshot);
          }
          if (frame.op === "workspace.get" && frame.params?.archiveCheck === true)
            return { archiveCheck: await this.archiveRead(frame.params) };
          if (frame.op === "workspace.runInfo") {
            this.scope!.assertId(frame.params?.workspaceId);
            return this.terminals!.runInfo(client, frame.params?.sessionIds);
          }
          if (frame.op === MCP_SERVER_OUTPUT_OP) return this.mcpServerOutput(client, frame.params ?? {});
          if (frame.op === "workspace.runLog") {
            this.scope!.assertId(frame.params?.workspaceId);
            const id = frame.params?.sessionId;
            const output = typeof id === "string" ? await this.terminals!.output({
              kind: "run_script", terminalId: id, userId: client.userId, maxLines: 512,
            }) : undefined;
            return { log: output?.lines.join("\n") ?? "", truncated: output?.truncated ?? false };
          }
          return service.handle(frame.op, params, client);
        });
        await client.send(createMessage({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: frame.id, op: frame.op, result }));
      } catch (error) {
        // Activated: one journal line names the refusing step (closed class and code, never a path or value).
        const failure = classOf(error) as ClosedFailure<ClientOperationFailure> | undefined;
        // A failed Git command adds its closed detail (credential_missing, permission_denied, …), never its stderr.
        const detail = error instanceof GitCommandError ? error.detail : undefined;
        if (this.acting) this.options.log?.(failureLine(`workspace-request op=${/^[A-Za-z]{1,32}(?:\.[A-Za-z]{1,32}){0,2}$/.test(frame.op) ? frame.op : "other"}`,
          failure ?? new ClosedFailure("operation_failed", errorCode(error))) + (detail ? ` detail=${detail}` : ""));
        await client.send(createMessage({ type: "WORKSPACE_ERROR", source: "engine", requestId: frame.id, op: frame.op,
          code: error instanceof WorkspaceError || error instanceof CodeReviewError ? error.code : "WORKSPACE_ERROR",
          message: error instanceof WorkspaceError || error instanceof CodeReviewError ? error.message : "The workspace request could not be completed.",
          ...(this.acting && failure ? { failure: failure.failure } : {}), ...(detail ? { detail } : {}) }));
      } finally {
        if (activeMutation) this.activeMutations--;
      }
    }
  }

  private mcpOutputSink(owner: string | null) {
    return (serverId: string, streams: readonly Readable[], secrets: readonly string[]) => this.mcpOutput.capture(mcpOutputKey(owner, serverId), streams, secrets);
  }

  /** U11: one server's kept output, only from the asking person's own runs. */
  private async mcpServerOutput(client: Client, params: Record<string, unknown>): Promise<McpServerOutput> {
    const request = mcpServerOutputRequestSchema.safeParse(params);
    if (!request.success) throw new WorkspaceError("VALIDATION_FAILED", "Choose an MCP server.");
    this.scope!.assertId(request.data.workspaceId);
    if (this.acting && !client.userId) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "Reconnect to the workspace to read your own logs.");
    const output = await this.mcpOutput.read(mcpOutputKey(this.acting ? client.userId! : null, request.data.serverId));
    return { lines: output?.lines ?? [], updatedAt: output?.updatedAt ?? null };
  }

  private dropGithubGrants(): void {
    this.tokens.invalidate(); this.githubCredentials.invalidate();
    for (const flight of this.repositoryGithub.values()) { flight.tokens.invalidate(); flight.recovery.invalidate(); }
  }

  /** github-token-hold-v2: a login revision above the highest seen drops every held GitHub grant at once, before its
   * configuration is read or applied, and even when that read fails or waits behind another configuration. */
  private loginRevisionSeen(value: string): void {
    if (this.disposed || !/^[0-9]{1,19}$/.test(value)) return;
    const revision = BigInt(value), known = this.githubRevision;
    if (known !== undefined && revision <= known) return;
    this.githubRevision = revision;
    if (known !== undefined) this.dropGithubGrants();
  }

  private async configure(received: WorkerConfig): Promise<void> {
    // A boot cannot cross between the private inbox and a general-purpose workspace,
    // or silently replace the checkout behind a turn's read grant.
    const binding = received.botParent ? stableJson([received.botParent, Object.keys(received.agents), received.workspace.id, received.workspace.organizationId,
      received.workspace.checkoutPath, received.workspace.repository, received.workspace.baseCommit,
      received.workspace.repositories?.map(r => [r.repository, r.checkoutPath, r.baseCommit])]) : null;
    if (this.parentBinding !== undefined && this.parentBinding !== binding)
      throw new Error("Bot parent binding changed.");
    this.parentBinding = binding;
    if (received.botParent) {
      this.clients.clear();
      if (received.actingUser || received.bootstrapContextId || Object.keys(received.agents).length !== 1 ||
          !(received.agents.claude || received.agents.cursor))
        throw new Error("Bot parent requires one supported creator login.");
      if (received.botParent.projectless && !this.options.transport.botSource)
        throw new Error("Projectless Bot parent requires source access.");
      if (!received.promptOutbox || !received.agentInteractions || !this.options.transport.botReply || !this.options.transport.promptRequest)
        throw new Error("Bot parent requires private delivery.");
      received = { ...received, api: undefined, mcpServers: [], codeReview: undefined, localCommands: undefined,
        notifyUser: undefined, environment: undefined, environmentReload: undefined,
        workspace: { ...received.workspace, setup: undefined, setupScript: undefined, builtCommit: undefined, behavior: undefined,
          repositories: received.workspace.repositories?.map(repo => ({ ...repo, setup: undefined, setupScript: undefined, builtCommit: undefined, behavior: undefined, environment: undefined })) } };
    }
    // Activated: a global personal environment never applies (each lease brings its person's); one is ignored, not seeded.
    const config: WorkerConfig = received.actingUser === 1 && received.environment ? (({ environment: _ignored, ...rest }) => rest)(received) : received;
    if (this.disposed || (!this.scope && this.stopping)) return;
    const started = performance.now(), initial = !this.scope;
    const reviewAvailable = this.configuredReviewAvailable;
    const timing = this.options.transport.reportTiming?.bind(this.options.transport);
    const revision = BigInt(config.loginRevision);
    if (this.acceptedConfigurationRevision !== undefined && revision < this.acceptedConfigurationRevision) return;
    // A new login revision can be a GitHub disconnect or account switch: no held credential outlives it, even when the rest
    // of this configuration then fails.
    if (this.configurationRevision !== revision) this.dropGithubGrants();
    this.acting = config.actingUser === 1;
    this.environmentReloadEnabled = !this.acting && config.environmentReload === 1 && !!this.options.transport.environmentUpdates;
    // The Dev fixture's GitHub is its assigned broker, not api.github.com: its PR reads stay on the relay.
    this.directGithubEnabled = !config.botParent?.projectless && !this.acting && config.directGithub === 1 && !config.workspace.devFixture;
    if (this.acting && this.contexts) {
      await this.environmentMutation?.catch(() => {});
      const sweep = this.options.bootClean, workspaceRoot = config.workspace.checkoutPath;
      // Slice D (Q-D2): after the sweep (nothing old can rewrite it), the phase-1 Creator material goes, with proof.
      // Only a boot with a real sweep cleans; without one it is unproven anyway.
      void this.contexts.clean(async () => {
        // Each refused class goes with the attestation and into one journal line (no paths or values).
        const refusals = new Set<CloudV2BootCleanRefusal>(), note = (refusal: CloudV2BootCleanRefusal) => { refusals.add(refusal); };
        // No real sweep (not a production boot): unproven, and it says so.
        if (!sweep) note("proc_unreadable");
        // One closed line about what the sweep met: counts by class, command names only from a fixed allowlist.
        const summarize = (value: SweepSummary) => this.options.log?.(`boot-clean sweep targets=${value.targets} zombies=${value.zombies} zombie_leaders_with_threads=${value.zombieLeadersWithThreads} unreadable=${value.unreadable} ` +
          Object.entries(value.survivors).map(([kind, count]) => `${kind}=${count}`).join(" ") +
          ` comms=${Object.entries(value.comms).sort().map(([comm, count]) => `${comm}:${count}`).join(",") || "none"}`);
        const processes = sweep ? await sweep(note, summarize) : 1;
        const legacyMaterial = sweep ? await removeLegacyMaterial({ root: workspaceRoot, state: this.options.directory, home: this.options.homeDirectory ?? homedir(),
          ...(this.options.sharedMemory ? { shm: this.options.sharedMemory } : {}) }, note) : "refused" as const;
        const classes = [...refusals].sort();
        this.options.log?.(`boot-clean processes=${processes} legacy=${legacyMaterial} refusals=${classes.join(",") || "none"}`);
        return { processes, legacyMaterial, refusals: classes };
      });
    }
    const sections = configurationSections(config), disconnects = this.disconnects;
    // Only a configuration applied in full on this connection is a baseline.
    const changed = this.scope && !this.stopping && this.appliedSections ? changedSections(this.appliedSections, sections) : undefined;
    // Transport flags, applied even when nothing else changed (the flag may turn on under a running worker).
    this.options.transport.setLiveWaiting?.(config.liveWaiting === 1);
    this.historyCadence = config.historyCadence === "turn-30s" ? TURN_30S_HISTORY_CADENCE : DEFAULT_HISTORY_CADENCE;
    this.options.transport.setHistoryGzip?.(config.historyBatch === 1 && config.historyGzip === 1);
    // Repeating checkout, MCP and review setup would hold every waiting open.
    if (changed?.length === 0) {
      this.agents!.configure(config);
      if (config.botParent) this.promptInbox?.resume("parent-configuration");
      return;
    }
    if (changed) this.options.onReconfigure?.(changed);
    this.appliedSections = undefined;
    this.githubUserTokensEnabled = config.githubUserTokens === 1;
    if (this.options.workspaceId && config.workspace.id !== this.options.workspaceId) throw new Error("Workspace identity changed.");
    const scope = new WorkspaceScope(config.workspace, { projectless: config.botParent?.projectless });
    this.fixture = config.workspace.devFixture;
    // A public one needs no token and gets none: its fetch can't ask, and Git never names it here.
    this.submoduleRepositories = new Set(config.workspace.submodules?.filter(entry => !entry.public).map(entry => entry.repository.toLowerCase()));
    if (this.scope && (this.scope.key !== scope.key || this.scope.root !== scope.root || this.scope.workspace.repository !== scope.workspace.repository)) throw new Error("Workspace identity changed.");
    this.scope?.rename(config.workspace.repositoryNames);
    this.naming = this.scope ?? scope;
    // sync-repositories-v1: the repositories a sync grant may name now. A socket whose repository left closes.
    this.syncLayout = syncLayoutOf(scope);
    this.options.transport.setSyncLayout?.(this.syncLayout);
    if (this.scope && this.environmentVersion !== config.environment?.versionId) throw new EnvironmentSeedError("cloud_environment_pin_changed");
    if (this.reviews && !this.stopping) this.reviews.validateConfiguration(config.codeReview);
    this.acceptedConfigurationRevision = revision;
    if (this.reviews && !this.stopping && this.agents!.fenceReviewConfiguration(config.codeReview)) {
      this.reviews.suspend();
      this.workspaceMcp.revoke();
    }
    this.historyReplacementEnabled = config.historyReplacement === 1;
    this.historyDigestEnabled = config.historyDigest === 1;
    this.historyBatchEnabled = config.historyBatch === 1;
    this.interactionResults = config.interactionResults === 1;
    this.options.transport.setTurnEvents?.(config.historyBatch === 1 && config.turnEvents === 1);
    this.promptDeliveryEnabled = config.promptOutbox === 1;
    this.localCommandsEnabled = config.localCommands === 1;
    this.localCommandReason = config.localCommandReason === 1;
    this.deviceCommands = config.deviceCommands === 1;
    this.workspaceCommandTargets = config.workspaceCommands === 1;
    this.notifyUserEnabled = config.notifyUser === 1;
    const planReviewChanged = this.planReviewAvailable !== (config.agentInteractions === 1);
    this.planReviewAvailable = config.agentInteractions === 1;
    if (!config.botParent?.projectless && (!changed || changed.includes("gitIdentity") || changed.includes("gitIdentitySource"))) {
      // Activated with a Creator: the VM-wide managed identity is the Creator's; open contexts follow (identity.ts).
      await configureGitIdentity(this.options.homeDirectory ?? homedir(), config.gitIdentity, { managed: config.gitIdentitySource === "creator" });
      this.commitIdentities.configure(config.gitIdentitySource, config.gitIdentity ?? null);
    }
    if (!this.scope) {
      if (!await this.initialize(scope, config, timing)) return;
    } else {
      this.application!.protect([this.fixture?.capability]);
      if (!changed || changed.includes("api")) { this.application!.protect([config.api?.token]); this.workspaceApi!.configure(config.api); }
      if (!changed || changed.some(key => key.startsWith("workspace.")))
        await measureStartup("worker_reconfigure_workspace", async () => {
          await this.workspace!.configure(config.workspace);
          for (const repository of scope.repositories.slice(1)) {
            const entry = this.repositories.get(repository.repository.toLowerCase());
            await entry?.service?.configure(scope.forRepository(repository).workspace);
          }
        }, timing);
      // D87: a server left out by its person's choice stays for the turns already running, so the change applies from the
      // next turn; a turn that starts meanwhile never gets it. Anything else left out goes at once.
      await measureStartup("worker_reconfigure_mcp", () => this.reconfigureMcp(config), timing);
      if (!this.stopping) await (config.actingUser === 1 ? this.reviews!.configurePerRequester() : this.reviews!.configure(config.codeReview));
      if (!this.reviews!.enabled) this.workspaceMcp.revokeReview();
      this.agents!.configure(config);
      // The agents and their model lists follow the login revision (and, activated, the Creator's logins and models):
      // every client re-reads them now instead of polling.
      if (changed?.some(key => key === "loginRevision" || key === "agentLogins" || key === "agentModels"))
        void this.broadcast(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["agents"], workspaceIds: [scope.workspace.id] }));
    }
    if (this.disposed) return;
    if (this.acting) await this.agents!.dismissCreatorPlans().catch(() => this.options.onError?.("storage"));
    this.applyPushSignals(config.pushSignals === 1);
    this.contexts?.setMessageAuthority(config.messageAuthority === 1);
    if (this.stopping) {
      // Stop can need refreshed credentials to finish its final mirror receipt.
      this.history!.connect();
      this.configurationRevision = revision;
      return;
    }
    const driveBinding = config.botParent ? undefined : config.drive;
    if (this.drive && (driveBinding?.project !== this.drive.binding.project || driveBinding.private !== this.drive.binding.private)) {
      await this.drive.stop();
      this.drive = undefined;
    }
    await measureStartup("worker_reconfigure_ready", async () => { await this.options.transport.readyRuntime?.(); }, initial ? undefined : timing);
    if (this.disposed || this.stopping) return;
    if (driveBinding && !this.drive && this.options.transport.driveTicket) {
      this.drive = new CloudDrive(driveBinding, scope, this.options.directory, this.options.transport.driveTicket,
        this.options.log, this.options.runtimeClock);
      this.drive.start();
    }
    this.pollEnvironment();
    this.options.runtimeResume?.ready?.();
    this.runtimePublished = true;
    if (initial && this.options.runtimeResume) {
      this.resumeRepositorySetup(this.setup);
      for (const entry of this.repositories.values()) this.resumeRepositorySetup(entry.setup);
    }
    this.history!.connect();
    if (config.promptOutbox === 1 && this.options.transport.promptRequest) {
      this.promptInbox ??= new PromptInbox(this.store!, this.agents!, async (op, body, signal, reuseContextId) => {
        const reply = await this.options.transport.promptRequest!(op, body, signal, reuseContextId);
        // The HTTP inbox bypasses app bridge dispatch. Fence it before the
        // inbox can materialize attachments or open a native driver.
        if (op === "pull") {
          const batch = CloudV2PromptPullReplySchema.safeParse(reply);
          if (batch.success && config.botParent && batch.data.chatEdits?.length) throw new Error("Unexpected Bot chat edit.");
          if (batch.success && batch.data.prompts.length) {
            const until = this.options.transport.firstWordsUntil;
            if (until !== undefined && this.agents?.firstWords) for (const { deliveryId, receipt } of batch.data.prompts) {
              if (this.firstWordDeliveries.size < 1024 && Date.parse(receipt.acceptedAt) <= until)
                this.firstWordDeliveries.add(deliveryId);
            }
            await this.touchCheckout();
          }
        }
        return reply;
      }, (chatId, version) => this.history?.acknowledgeChatEdit(chatId, version), config.botParent?.chatId);
      const inbox = this.promptInbox;
      if (config.botParent) inbox.resume("parent-configuration");
      // The negotiated cadence applies from the inbox's first poll, not from the next configuration.
      inbox.pushSignals = this.pushSignals;
      if (this.options.transport.recovery) {
        const request = this.options.transport.recovery.bind(this.options.transport);
        this.recoveryQuiesce ??= new RecoveryQuiesce({ gate: this.runtimeGate, request: input => request(input),
          flush: async () => { await this.store?.flush(); await this.history?.flush(); },
          pausePrompts: paused => { if (paused) this.promptInbox?.pause("recovery"); else this.promptInbox?.resume("recovery"); } });
        const recovery = this.recoveryQuiesce;
        inbox.onRecovery = hint => recovery.requested(hint);
        if (recovery.frozen) inbox.pause("recovery");
      }
      inbox.onCommands = () => this.workspaceCommands?.hint();
      if (this.turnsHeld) inbox.pause("setup");
      inbox.start();
    } else if (this.promptInbox) { await this.promptInbox.dispose(); this.promptInbox = undefined; }
    this.configurationRevision = revision;
    if (config.runtimeUpdate === 1 && this.options.transport.runtimeUpdate && this.options.runtimePermit && !this.runtimeUpdater) {
      this.runtimeUpdater = new RuntimeUpdate({ gate: this.runtimeGate, permit: this.options.runtimePermit, instanceId: this.instanceId,
        revision: () => this.configurationRevision?.toString(), request: this.options.transport.runtimeUpdate.bind(this.options.transport),
        flush: async () => {
          await this.flushServices();
          if (!await this.history!.flush()) throw new Error("History mirror is unavailable.");
        } });
      this.runtimeUpdater.setPushSignals(this.pushSignals);
      this.runtimeUpdater.start();
    }
    if (!initial && (reviewAvailable !== this.reviews?.enabled || planReviewChanged)) await this.broadcast(this.readyFrame());
    this.configuredReviewAvailable = this.reviews?.enabled === true;
    if (disconnects === this.disconnects) this.appliedSections = sections;
    // Readiness never waits for the history backfill: a cold wake's first client gets ENGINE_READY as soon as the
    // services are configured, while the idle report flushes sessions and history in the background (reportIdle reports
    // idle only after both flushes, so idle-stop still sees persisted work).
    void this.reportIdle(true).catch(() => this.options.onError?.("storage"));
    if (initial) recordStartupTiming("worker_configure", started, timing);
    else recordStartupTiming("worker_reconfigure", started, timing);
  }

  private workspaceGitEnvironment(repository: string): NodeJS.ProcessEnv {
    // In a shared workspace each commit is a person's own, and these entries would win over theirs.
    return this.fixture ? fixtureGitEnvironment(this.gitEnvironment, repository, this.fixture, !this.acting) : this.gitEnvironment;
  }

  private async initialize(scope: WorkspaceScope, config: WorkerConfig, timing?: StartupTimingObserver): Promise<boolean> {
    if (this.disposed || this.stopping) return false;
    let refresh: CheckoutRefresh | undefined, store: SessionStore | undefined, workspace: WorkspaceService | undefined;
    let mcp: McpGateway | undefined, agents: Agents | undefined, terminals: Terminals | undefined, commands: WorkspaceCommands | undefined, history: HistoryMirror | undefined, setup: WorkspaceSetup | undefined;
    let reviews: WorkerCodeReview | undefined;
    // Opened beside the checkout; cleanup below waits for them on any failure.
    let storeOpening: Promise<SessionStore> | undefined, reviewConfiguring: Promise<void> | undefined;
    const unsubscribers: Array<() => void> = [];
    let published = false;
    try {
      const projectless = config.botParent?.projectless;
      if (projectless) await prepareBotHome(scope.root);
      else await this.github.start();
      if (this.disposed || this.stopping) return false;
      // Activated: checkout and setup run as the persisted starter, from the bootstrap lease; no Creator fallback.
      // Activated with no bootstrap context: only an existing checkout may start (a later process on a boot whose
      // setup completed, or an earlier boot's checkout). A fresh one is never cloned or set up as nobody.
      if (this.acting && !config.bootstrapContextId && !this.options.runtimeResume && !await lstat(join(config.workspace.checkoutPath, ".git")).then(() => true, () => false))
        throw tagged(new WorkspaceError("WORKSPACE_UNAVAILABLE", "This workspace is still being prepared. Try again shortly."), "bootstrap_required");
      const bootstrap = this.acting && config.bootstrapContextId && this.contexts && !this.options.runtimeResume
        ? await this.contexts.bootstrapLease(config.bootstrapContextId).catch(error => { throw tagged(error, "bootstrap_lease_refused"); }) : undefined;
      const bootstrapEnvironment = bootstrap && { git: this.contextGit(bootstrap.contextId, bootstrap.gitIdentity), zeros: { ZEROS_EXECUTION_CONTEXT: bootstrap.contextId } };
      const asStarter = <T>(work: () => T): T => bootstrapEnvironment ? operationEnvironment.run(bootstrapEnvironment, work) : work();
      const checking = measureStartup("worker_checkout", () => projectless || this.options.runtimeResume ? Promise.resolve(undefined)
        : asStarter(async () => {
          // An active create's control plane leaves the clone to the starter: a ready copy's fork may lack the first
          // checkout too, and it is cloned here like any later one (nothing when it is there).
          const gitEnvironment = this.workspaceGitEnvironment(config.workspace.repository);
          if (bootstrapEnvironment) await (this.options.cloneCheckout ?? cloneMissingCheckout)(config.workspace, config.workspace.repository, gitEnvironment);
          return this.withSubmodules(0, config.workspace.submodules, config.workspace.checkoutPath,
            await (this.options.prepareCheckout ?? prepareCheckout)(config.workspace, gitEnvironment, timing,
              { owned: await hasWorkspaceState(this.options.directory), resumed: await workspaceStateNames(this.options.directory, config.workspace.id) }));
        }), timing)
        .catch(async error => {
          const cause = checkoutFailureOf(error);
          this.options.log?.(`checkout failed step=${cause.step} reason=${cause.reason}`);
          await this.options.transport.reportCheckoutFailure?.(cause).catch(() => {});
          throw tagged(error, "checkout_failed");
        });
      // The session store and review database live in the worker's state
      // directory, not the checkout. Git switches branches in a child process,
      // so they open meanwhile (0.97 s and 0.63 s one after another on Alpha).
      storeOpening = measureStartup("worker_session_store", () => SessionStore.open(join(this.options.directory, "sessions"), scope.key), timing);
      storeOpening.catch(() => {});
      reviews = new WorkerCodeReview(scope, this.options.directory, deletion => {
        if (this.reviews !== reviews) return;
        void this.broadcast(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["codeReview"], workspaceIds: [scope.workspace.id],
          ...(deletion ? { reviewDeletion: deletion } : {}) }));
      });
      // Activated: each review mutation is its requester's; no workspace-wide reviewer (config.codeReview is ignored).
      reviewConfiguring = measureStartup("worker_services_review", () => config.actingUser === 1 ? reviews!.configurePerRequester() : reviews!.configure(config.codeReview), timing);
      reviewConfiguring.catch(() => {});
      const checkout = await checking;
      refresh = checkout?.refresh;
      this.initialSetupNeeded ||= checkout?.createdBranch === true;
      if (this.disposed || this.stopping) return false;
      if (config.environment && !this.options.transport.reportEnvironment) throw new EnvironmentSeedError("cloud_environment_runtime_required");
      // Activated: the legacy seed journal belongs to boot-clean's removal, never to seeding.
      try { if (!projectless && config.actingUser !== 1) await seedEnvironment(scope, this.options.directory, config.environment, this.environmentLifetime.signal); }
      catch (error) {
        if (error instanceof EnvironmentSeedError && config.environment && !this.environmentLifetime.signal.aborted)
          await this.options.transport.reportEnvironment?.({ versionId: config.environment.versionId, sequence: 1, state: "failed", errorCode: error.code }, this.environmentLifetime.signal);
        throw error;
      }
      if (this.disposed || this.stopping) return false;
      const application = new ApplicationEnvironment(config.environment && { variables: config.environment.variables, files: config.environment.files });
      application.protect([config.api?.token, config.workspace.devFixture?.capability]);
      const workspaceApi = new WorkspaceApiEnvironment(scope.workspace.id,
        this.options.linkScheme && formatCloudWorkspaceLink(this.options.linkScheme, { organizationId: scope.workspace.organizationId, workspaceId: scope.workspace.id }));
      workspaceApi.configure(config.api);
      const restoreMarker = join(this.options.directory, "restored-from-checkpoint");
      const restored = await access(restoreMarker).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return false;
      });
      // The marker has one meaning: this restored boot still owes something. It clears only when the restored history
      // replacement was delivered AND, if a setup is selected, that setup was admitted. A crash before either keeps
      // it, so the next boot repeats the forced replacement (the safe direction).
      let restoredHistoryDelivered = false, restoredSetupAdmitted = false;
      const settleRestoreMarker = async () => {
        if (!restored || !restoredHistoryDelivered || !(projectless || restoredSetupAdmitted || setup?.selected() === false)) return;
        await rm(restoreMarker, { force: true }).catch(() => {});
      };
      // Before setup starts, so a restart mid-setup still holds new turns.
      const holdTurns = await openRecoveryTurnHold(this.options.directory);
      store = await storeOpening;
      const servicesStarted = performance.now();
      // Earlier worker snapshots stored a cloud key in chat metadata. Native
      // bridge rows must round-trip through the renderer's existing mapper.
      // Agents, terminals and chats start at the workspace root: the project folder for several repositories.
      const rootScope = scope.atRoot();
      for (const chat of store.list().chats) if (chat.folder !== rootScope.root) await store.upsert({ ...chat, folder: rootScope.root });
      if (this.disposed || this.stopping) return false;
      const run: ReturnType<typeof commandRunner> = this.options.workspaceServices?.run ?? ((program, args, options) =>
        commandRunner(scope.root, program === "git" ? this.workspaceGitEnvironment(config.workspace.repository) : this.gitEnvironment)(program, args, options));
      await reviewConfiguring;
      if (this.disposed || this.stopping) return false;
      // sync-repositories-v1: a workspace of several shares one mirror's totals across its repositories, in position order.
      const budget = scope.several ? new SyncBudget() : undefined;
      const sync = new SyncService(scope, (program, args, options) => run(program, args, options), () => this.syncHint(sync),
        { bundleDirectory: join(this.options.directory, "sync-bundles"), baseBranch: config.workspace.baseBranch, onActive: () => workspace?.refreshWatch(),
          ...(this.options.onSync ? { log: this.options.onSync } : {}), ...(budget ? { budget: { budget, position: 0 } } : {}) });
      workspace = await measureStartup("worker_services_workspace", () => WorkspaceService.open(scope, this.options.directory, {
        onContentChange: () => sync.changed(), onWatchLossy: () => sync.lossy(), watchContext: () => sync.active,
        onHeadChanged: () => operationEnvironment.exit(() => this.resumeRepositorySetup(setup)),
        historyDiff: params => agents!.turns.historyDiff(params),
        ...this.options.workspaceServices,
        attachmentBudget: this.attachmentBudget,
        createdBranch: checkout?.createdBranch,
        codeReview: reviews,
        onStartupTiming: timing,
        pollingAllowed: () => this.runtimeGate.open && (!this.options.runtimeResume || this.runtimePublished),
        activity: () => this.runtimeGate.activity(),
        ...(config.githubPullRequests === 1 && this.options.transport.reportGithubCheckout
          ? { reportGithubCheckout: this.options.transport.reportGithubCheckout.bind(this.options.transport),
            ...(config.checkoutUpstream === 1 ? { reportUpstream: true } : {}) } : {}),
        nextCheckoutSequence: () => ++this.checkoutSequence,
        run: async (program, args, options) => {
          if (options?.readOnly !== true) { await refresh?.touch(); this.assertCheckoutActive(); }
          return run(program, args, options);
        },
        publish: (frame) => { if (workspace && this.workspace === workspace) void this.broadcast(frame); },
      }), timing);
      if (this.disposed || this.stopping) return false;
      const repositories = await this.openRepositories(scope, asStarter, timing, config.githubPullRequests === 1, config.checkoutUpstream === 1, budget);
      for (const entry of scope.repositories.slice(1)) if (!this.acting && entry.environment) application.protectMaterial(entry.environment);
      // Agents start in the project folder; it names each repository's own instruction files.
      if (!config.botParent) await writeWorkspaceInstructions(scope).catch(() => this.options.log?.("[repositories] workspace instructions could not be written"));
      if (this.disposed || this.stopping) { await Promise.allSettled([...repositories.values()].map(entry => entry.dispose())); return false; }
      mcp = new McpGateway({ workspaceRoot: rootScope.root, authorization: this.options.transport.mcpAuthorization?.bind(this.options.transport), admit: async () => this.runtimeGate.admit(),
        // Without acting users every run is the creator's; with them this gateway serves no person's turn.
        ...(this.acting ? {} : { output: this.mcpOutputSink(null) }),
        onFailure: (executionId, failure, during) => agents?.mcpFailure(executionId, failure, during),
        onConnection: (executionId, serverId, outcome) => agents?.mcpConnection(executionId, serverId, outcome),
        approve: async (executionId, request, signal) => agents ? agents.mcpApproval(executionId, request, signal) : "deny" });
      this.mcpOffHere = config.mcpOffHere ?? [];
      await measureStartup("worker_services_mcp", () => mcp!.configure(config.mcpServers ?? [], config.loginRevision), timing);
      if (this.disposed || this.stopping) return false;
      const currentGitEnvironment = () => projectless ? {} : this.workspaceGitEnvironment(config.workspace.repository);
      const parentDirectory = join(this.options.directory, "parent-provider");
      if (config.botParent) await mkdir(parentDirectory, { recursive: true, mode: 0o700 });
      const setups = () => [setup, ...Array.from(repositories.values(), entry => entry.setup)]
        .filter((value): value is WorkspaceSetup => !!value);
      agents = new Agents(store, rootScope, this.options.drivers ?? {
        codex: () => new CodexDriver({ gitEnvironment: currentGitEnvironment() }),
        claude: () => new ClaudeDriver({ gitEnvironment: currentGitEnvironment(), checkNativeSessions: true }),
        cursor: () => new CursorDriver({ gitEnvironment: currentGitEnvironment() }),
      }, config,
        (frame) => this.broadcast(frame), () => {
          this.runtimeGate.activity(); void this.reportIdle();
          if (agents && mcp?.retaining && !(this.mcpKeepers && agents.mcpSessionsRunning(this.mcpKeepers))) {
            this.mcpKeepers = undefined;
            void mcp.settle().catch(() => {});
          }
        }, this.options.onTiming, this.options.modelDiscovery,
        (executionId, context) => context ? this.contextGateway(context, rootScope.root, agents!).then(gateway => gateway.providers(executionId)) : mcp!.providers(executionId),
        async input => {
          const drive = this.drive;
          await drive?.waitForOpening();
          return this.workspaceMcp.admit(input.executionId, new WorkspaceAgentTools({
          ...(drive?.available && input.assertDriveWrite ? { drive: (args: string[], signal: AbortSignal) =>
            drive.run(args, input.conversationId, signal, input.assertDriveWrite!) } : {}),
          coordination: input.coordination, promptDelivery: () => this.promptDeliveryEnabled,
          ...(this.options.transport.agentHandover ? { handovers: { call: this.options.transport.agentHandover, workspaceId: config.workspace.id, chatId: input.conversationId } } : {}), assertCurrent: () => input.assertExecutionCurrent(),
          terminalOutput: async ({ source, ...request }) => {
            if (source !== "setup") {
              const contextId = config.actingUser === 1 ? agents!.activeTurn(input.nativeExecutionId)?.contextId : undefined;
              const userId = contextId ? this.contexts?.userOf(contextId) : undefined;
              return terminals!.output({ ...request, ...(source === "auto" ? {} : { kind: source }), ...(userId ? { userId } : {}) });
            }
            const output = await setupOutput(setups(), request.maxLines, scope.several);
            const details = await setupDetails(setups(), scope.several);
            return { terminalId: "setup", lines: output?.lines.map(line => application.text(line)) ?? [],
              truncated: output?.truncated ?? false, setup: details };
          }, diff: request => workspace!.git.agentDiff(request),
          ...(this.localCommandsEnabled && this.options.transport.localCommand ? { localCommands: { checkout: scope.root, reason: this.localCommandReason,
            run: (command, signal) => {
              // Activated: the active turn's context names whose Mac this may reach.
              const contextId = agents!.activeTurn(input.nativeExecutionId)?.contextId;
              return this.options.transport.localCommand!({ chatId: input.conversationId, executionId: input.nativeExecutionId, input: command, ...(contextId ? { contextId } : {}) }, signal);
            },
            ...(this.deviceCommands && this.options.transport.localCommandTargets ? { targets: (signal: AbortSignal) => {
              const contextId = agents!.activeTurn(input.nativeExecutionId)?.contextId;
              return this.options.transport.localCommandTargets!({ chatId: input.conversationId, ...(contextId ? { contextId } : {}) }, signal);
            }, workspaces: this.workspaceCommandTargets } : {}) } } : {}),
          ...(this.notifyUserEnabled && this.notifyUserService ? { notifyUser: { notify: (request, signal) => this.notifyUserService!.notify(input.executionId, request, signal) } } : {}),
          ...(reviews!.enabled ? { review: reviews!.tools(input) } : {}) }));
        }, application, !!this.options.runtimeResume, workspaceApi,
        config.botParent ? { directory: parentDirectory, mcp: this.workspaceMcp,
          ...(projectless ? { source: this.options.transport.botSource!.bind(this.options.transport) } : { scope }),
          send: (body, signal) => this.options.transport.botReply!(body, signal) } : undefined);
      // A waiting send can be answered long after the first minute, with no relay connected.
      if (this.options.transport.reportAgentProgress)
        agents.reportAgentProgress = delivery => this.options.transport.reportAgentProgress?.(delivery);
      if (this.options.transport.firstWordsUntil !== undefined) agents.firstWords = deliveryId => {
        if (!this.firstWordDeliveries.has(deliveryId)) return;
        this.firstWordDeliveries.clear();
        agents!.firstWords = undefined;
        this.options.transport.reportFirstWords?.(deliveryId);
      };
      agents.reportPlanUsage = reading => this.options.transport.reportPlanUsage?.(reading);
      if (!config.botParent) agents.setupNotice = (previous, first) => setupNotice(setups(), previous, scope.several, first);
      agents.instructions = async () => [await workspaceAgentInstructions(scope, entry => (entry.checkoutPath === scope.workspace.checkoutPath ? workspace
        : repositories.get(entry.repository.toLowerCase())?.service)?.agentInstructionContext()), this.drive?.guide()].filter(Boolean).join("\n\n");
      this.notifyUserService = new NotifyUserService({ activeTurn: executionId => agents!.activeTurn(executionId),
        publish: (executionId, update) => agents!.attention(executionId, update),
        ...(this.options.transport.notifyUser ? { deliver: (request, signal) => this.options.transport.notifyUser!(request, signal) } : {}) });
      const applicationAt = (cwd: string) => {
        if (this.acting) return application.variables;
        const repository = [...repositories.values()].find(entry => {
          const path = relative(entry.checkoutRoot, cwd);
          return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
        });
        return repository?.application.variables ?? application.variables;
      };
      if (this.options.transport.workspaceCommand && !config.botParent) commands = new WorkspaceCommands({ call: this.options.transport.workspaceCommand,
        admit: () => this.runtimeGate.admit(), changed: () => { this.runtimeGate.activity(); void this.reportIdle(); },
        run: async (command, signal) => runCommand(command, { signal, env: workerChildEnvironment(process.env, currentGitEnvironment(), applicationAt(command.cwd), this.acting ? withoutApi(workspaceApi.variables()) : workspaceApi.variables()),
          redact: text => [...repositories.values()].reduce((value, entry) => entry.application.text(value), application.text(text)) }) });
      terminals = new Terminals(rootScope, { currentGitEnvironment, currentApplicationEnvironment: applicationAt,
        zerosEnvironment: () => workspaceApi.variables(), redact: text => application.text(text),
        ...(config.actingUser === 1 && this.contexts ? { people: this.terminalPeople(this.contexts, application) } : {}),
        ...(this.options.log ? { log: this.options.log } : {}),
        records: join(this.options.directory, "terminals"), broadcast: frame => this.broadcast(frame), activity: () => this.runtimeGate.activity("terminal") });
      const chats = new ChatService(store, rootScope, (chatId) => agents!.closeChat(chatId), agents.turns, {
        historyReplacement: () => this.historyReplacementEnabled,
        mutate: agents.mutateChat.bind(agents),
        switchIdleAgent: agents.switchIdleChatAgent.bind(agents),
        files: action => workspace!.git.mutate(action),
      });
      agents.acceptEdit = item => chats.acceptEdit(item);
      history = new HistoryMirror(store, this.options.transport, () => this.historyReplacementEnabled, value => application.value(value),
        { enabled: () => this.historyDigestEnabled, restored: () => restored,
          delivered: () => { restoredHistoryDelivered = true; void settleRestoreMarker(); } },
        () => this.historyBatchEnabled && !this.options.transport.historyBatchRefused,
        new HistoryMirrorMetrics(line => this.options.log?.(line)), () => this.historyCadence, () => this.interactionResults);
      const chatEpoch = store.chatFeed().epoch;
      const messageNotices = new MessageChangeNotices(chatId => void this.broadcast(createMessage({ type: "DB_CHANGED", source: "engine",
        kinds: ["messages"], chatIds: [chatId] })));
      unsubscribers.push(() => messageNotices.dispose(), store.onChange((change) => {
        this.runtimeGate.activity();
        if (!change.chat && !change.deleted && !change.rows.length && !change.replace) return;
        // A streamed transcript edit is paced; chat rows, replacements and durable boundaries go out at once.
        if (!change.chat && !change.deleted && !change.replace && !change.flush) { messageNotices.changed(change.chatId); return; }
        // This notice already tells clients the transcript changed, or that it is gone. If it is not sent,
        // the paced notice it replaced goes out instead, so a viewer still re-reads.
        const announces = !!(change.rows.length || change.replace || change.deleted);
        if (announces) messageNotices.announced(change.chatId);
        void this.send({ t: "frame", clientId: "*", frame: createMessage({ type: "DB_CHANGED", source: "engine", kinds: [...(change.chat || change.deleted ? ["chats"] : []), ...(change.rows.length || change.replace ? ["messages"] : []), ...(change.replace ? ["conversationContext"] : []), ...(change.deleted ? ["workspaces"] : [])],
          ...(change.deleted ? { workspaceIds: [scope.workspace.id] } : {}),
          ...(change.rows.length || change.replace ? { chatIds: [change.chatId] } : {}),
          // The changed row itself, exactly as chats.list returns it, so clients apply it without re-reading the list.
          ...(change.chat ? { chats: [change.chat] } : {}), ...(change.deleted ? { chatDeletions: [change.chatId] } : {}),
          // A client that has every number in order needs no list read; a gap asks for chats.changes after its last.
          ...(change.chatSequence ? { chatFeed: { epoch: chatEpoch, sequence: change.chatSequence } } : {}) }) })
          .then(sent => { if (!sent && announces) messageNotices.changed(change.chatId); });
      }), store.onError((chatId) => {
        this.options.onError?.("storage"); void agents!.closeChat(chatId).catch(() => {});
      }));
      if (!projectless) setup = new WorkspaceSetup({ directory: this.options.directory, workspace: config.workspace, gitEnvironment: this.gitEnvironment, application,
        unborn: checkout?.unborn,
        signal: this.environmentLifetime.signal,
        recordNoop: holdTurns,
        ...(!this.acting ? { startRun: async () => { await this.startRepositoryRun(workspace!); },
          startRunOnCreate: () => this.startRunOnCreate(workspace!) } : {}),
        runner: this.options.setupRunner, activity: () => { void this.reportIdle(); }, onStorageError: () => this.options.onError?.("storage"),
        homeOnRealDisk: this.homeOnRealDisk,
        ...(this.options.transport.reportSetup ? { report: (status: CloudV2SetupStatus) => this.options.transport.reportSetup!(status) } : {}),
        beforeRun: async () => {
          if (refresh?.mayFastForward) await refreshing;
          await refresh?.touch();
        },
        onAdmitted: async kind => {
          this.initialSetupNeeded = false;
          if (kind === "setup") { restoredSetupAdmitted = true; await settleRestoreMarker(); }
        },
      });
      if (config.environment) await this.options.transport.reportEnvironment!({ versionId: config.environment.versionId, sequence: 1, state: "ready" }, this.environmentLifetime.signal);
      if (this.environmentReloadEnabled) await this.reloadEnvironment(scope, application, repositories, 0).catch(() => {
        if (!this.environmentLifetime.signal.aborted) this.options.log?.("[environment] Current defaults could not be loaded during startup. Retrying.");
      });
      if (this.disposed || this.stopping) return false;
      this.environmentVersion = config.environment?.versionId;
      this.sync?.dispose(); this.sync = sync;
      for (const entry of this.repositories.values()) void entry.dispose();
      this.repositories = repositories;
      this.syncRepositories = syncServicesOf(scope, sync, repositories);
      this.store = store; this.workspace = workspace; this.mcp = mcp; this.agents = agents; agents.setExecutionContexts(this.contexts, this.personal, this.options.log, this.options.transport.reportTurnFailure?.bind(this.options.transport));
      agents.commitIdentity = (contextId, identity) => this.contextGit(contextId, identity); this.reviews = reviews;
      agents.turnsHeld = () => this.turnsHeld;
      const transport = this.options.transport;
      if (transport.mcpAlwaysAllow) agents.mcpAlwaysAllow = request => transport.mcpAlwaysAllow!(request);
      this.terminals = terminals; this.workspaceCommands = commands; this.application = application; this.workspaceApi = workspaceApi; this.chats = chats; this.history = history; this.setup = setup; this.checkoutRefresh = refresh;
      this.unsubscribers.push(...unsubscribers); this.scope = scope; published = true;
      recordStartupTiming("worker_services", servicesStarted, timing);
      if (this.options.memoryWatchdog && process.platform === "linux" && process.getuid) this.startWatchdog(this.options.memoryWatchdog.runtimeRoots, process.getuid());
      if (transport.reportProgramActivity && process.platform === "linux") {
        this.programs = new ProgramActivity({
          workspaceId: scope.workspace.id,
          terminals: () => this.terminals?.programShells() ?? new Map(),
          turn: chat => this.agents?.programTurn(chat),
          progress: (chat, delivery) => this.agents?.busyCommand(chat, delivery),
          program: () => transport.reportProgramActivity?.(),
        });
        this.programs.start();
      }
      const refreshing = refresh?.start();
      // Before start: a file a hard stop left running reads as interrupted, never as this run.
      void setup?.reportCurrent();
      for (const entry of repositories.values()) void entry.setup?.reportCurrent();
      if (!config.botParent && !this.options.runtimeResume) {
        if (!restored) setup!.planForNewerCode(this.initialSetupNeeded, refresh?.mayFastForward ? refreshing : undefined);
        for (const entry of repositories.values()) {
          entry.setup?.planStart(entry.createdBranch || restored);
          if (!restored) entry.setup?.planForNewerCode(entry.createdBranch, entry.refresh?.mayFastForward ? entry.refresh.start() : undefined);
        }
        asStarter(() => setup!.start(this.initialSetupNeeded || restored));
      }
      // Each other repository's setup runs in its own folder after the first's, one at a time.
      for (const entry of repositories.values()) entry.refresh?.start().catch(() => {});
      const startupSetup = config.botParent || this.options.runtimeResume ? undefined : asStarter(async () => {
        try {
          await this.resumeRepositorySetup(setup);
          await setup!.startupDone();
          for (const entry of repositories.values()) {
            entry.setup?.start(entry.createdBranch || restored);
            await this.resumeRepositorySetup(entry.setup);
            await entry.setup?.startupDone();
          }
        } finally {
          // After everything that starts at once: these wait for the real disk, and each can take long.
          for (const each of setups()) await each.runForNewerCode();
        }
      });
      if (holdTurns && config.botParent) await releaseRecoveryTurnHold(this.options.directory);
      else if (holdTurns && setup) {
        this.turnsHeld = true;
        // Only success or a confirmed no-op releases; failed/interrupted keep the hold (the control plane keeps the
        // original VM and names the condition).
        void setup.outcome().then(async outcome => {
          if (outcome !== "succeeded" && outcome !== "noop") return;
          await releaseRecoveryTurnHold(this.options.directory);
          if (this.setup !== setup || this.disposed) return;
          this.turnsHeld = false; this.promptInbox?.resume("setup");
        }).catch(() => this.options.onError?.("storage"));
      }
      if (startupSetup) void startupSetup.finally(() => bootstrap
        ? retireContext(this.contexts!, bootstrap.contextId, "setup_done") : undefined).catch(() => this.options.onError?.("storage"));
      return true;
    } finally {
      if (!published) {
        for (const unsubscribe of unsubscribers) unsubscribe();
        // A failure before they were awaited still owns what they opened.
        store ??= await storeOpening?.catch(() => undefined);
        await reviewConfiguring?.catch(() => undefined);
        const closed = await Promise.allSettled([setup?.dispose(), refresh?.dispose(), terminals?.dispose(), workspace?.dispose(),
          ...[...(this.pendingRepositories?.values() ?? [])].map(entry => entry.dispose()),
          agents?.dispose(), mcp?.dispose(), store?.flush(), history?.dispose(), Promise.resolve().then(() => reviews?.close())]);
        if (closed.some(result => result.status === "rejected")) this.options.onError?.("storage");
      }
    }
  }

  private pendingRepositories?: Map<string, RepositoryRuntime>;

  private pollEnvironment(): void {
    if (!this.environmentReloadEnabled || this.environmentPolling) return;
    this.environmentPolling = true;
    const { signal } = this.environmentLifetime;
    void (async () => {
      let backoff = ENVIRONMENT_POLL_MIN_MS;
      try {
        while (this.environmentReloadEnabled && !signal.aborted) {
          const started = Date.now();
          let retry: boolean;
          try { retry = await this.reloadEnvironment(this.scope!, this.application!, this.repositories, ENVIRONMENT_RELOAD_WAIT_MS); }
          // Cutovers and rate limiting can reject a long poll immediately.
          catch { retry = true; }
          if (retry) {
            await delay(backoff + Math.floor(Math.random() * backoff / 4), undefined, { signal, ref: false });
            backoff = Math.min(backoff * 2, ENVIRONMENT_RELOAD_WAIT_MS / 2);
          } else {
            backoff = ENVIRONMENT_POLL_MIN_MS;
            if (Date.now() - started < ENVIRONMENT_POLL_MIN_MS) await delay(ENVIRONMENT_POLL_MIN_MS, undefined, { signal, ref: false });
          }
        }
      } finally { this.environmentPolling = false; }
    })().catch(() => {});
  }

  private async reloadEnvironment(scope: WorkspaceScope, application: ApplicationEnvironment,
    repositories: ReadonlyMap<string, RepositoryRuntime>, waitMs: number): Promise<boolean> {
    const { signal } = this.environmentLifetime;
    const updates = await this.options.transport.environmentUpdates!([...this.environmentUpdates.values()], waitMs, signal);
    let retry = false;
    for (const { repository, updateId, environment } of updates) {
      if (!this.environmentReloadEnabled || signal.aborted) return false;
      const key = repository.toLowerCase();
      const position = scope.repositories.findIndex(entry => entry.repository.toLowerCase() === key);
      const runtime = position > 0 ? repositories.get(key) : undefined;
      if (position < 0 || position > 0 && !runtime?.setup) {
        this.acknowledgeEnvironmentUpdate(key, updateId);
        continue;
      }
      if (!this.runtimeGate.open) return true;
      const directory = position ? join(this.options.directory, "repositories", String(position)) : this.options.directory;
      // An unavailable Git index is retried before admitting filesystem writes.
      const admit = async () => {
        signal.throwIfAborted();
        if (!this.runtimeGate.open || !this.environmentReloadEnabled) throw new Error("Environment refresh is paused.");
        return this.runtimeGate.admit();
      };
      try {
        if (this.environmentFileRetries.get(key) !== updateId) {
          const leave = await admit();
          try {
            if (!this.environmentReloadEnabled || signal.aborted) return false;
            const selected = runtime?.application ?? application;
            if (environment && selected !== application) application.protectMaterial(environment);
            selected.replace(environment && { variables: environment.variables, files: environment.files });
            this.runtimeGate.activity();
          } finally { leave(); }
        }
        this.environmentMutation = reloadSeededEnvironment(runtime?.scope ?? scope, directory, environment, signal, admit);
        const kept = await this.environmentMutation;
        if (kept) this.options.log?.(`[environment] Kept ${kept} existing, changed or unseeded environment file(s).`);
      } catch (error) {
        if (signal.aborted) return false;
        if (error instanceof EnvironmentSeedError || error instanceof NoFollowRefusal) {
          this.options.log?.("[environment] Environment files were kept where ownership could not be verified.");
        } else {
          if (this.environmentFileRetries.get(key) !== updateId)
            this.options.log?.("[environment] An environment file refresh is delayed. Retrying.");
          this.environmentFileRetries.set(key, updateId);
          retry = true;
          continue;
        }
      } finally {
        this.environmentMutation = undefined;
      }
      if (!this.environmentReloadEnabled || signal.aborted) return false;
      this.acknowledgeEnvironmentUpdate(key, updateId);
    }
    return retry;
  }

  private acknowledgeEnvironmentUpdate(key: string, updateId: string): void {
    this.environmentFileRetries.delete(key);
    this.environmentUpdates.delete(key);
    this.environmentUpdates.set(key, updateId);
    if (this.environmentUpdates.size > ENVIRONMENT_REPOSITORY_LIMIT) {
      this.environmentUpdates.delete(this.environmentUpdates.keys().next().value!);
    }
  }

  /** With several repositories, a file or Git read that names none: workspaceFor would answer it from the first. */
  private namesNoRepository(frame: BridgeMessage): boolean {
    if (frame.type !== "WORKSPACE_REQUEST" || !this.scope?.several || !/^(?:file|fs|git)\./.test(frame.op)) return false;
    const params = frame.params ?? {};
    return params.project !== true && params.repository === undefined && !this.scope.repositoryFor(params);
  }

  /** The service a request is for: its repository's, named or by folder; the first repository's otherwise. */
  private workspaceFor(params: Record<string, unknown>): Pick<WorkspaceService, "handle"> {
    if (params.project === true && this.scope?.several) return { handle: (op, input) => this.readProjectContext(op, input) };
    const entry = this.scope?.repositoryFor(params);
    if (!entry || entry === this.scope!.repositories[0]) return {
      handle: (op, input) => this.handleRepositoryGit(this.workspace!, this.setup, op, input),
    };
    const runtime = this.repositories.get(entry.repository.toLowerCase());
    if (!runtime?.service) throw new WorkspaceError("WORKSPACE_UNAVAILABLE", `${entry.repository} is not available in this workspace yet.`);
    const { repository: _repository, ...rest } = params;
    return { handle: (op: string) => this.handleRepositoryGit(runtime.service!, runtime.setup, op, rest) };
  }

  /** A workspace of several repositories keeps its .context folder in the project folder, outside every checkout. */
  private readProjectContext(op: string, params: Record<string, unknown>): Promise<unknown> {
    const { project: _project, ...rest } = params;
    const path = typeof rest.path === "string" ? rest.path.split("/") : [];
    if ((op !== "file.read" && op !== "file.readRange") || path[0] !== ".context" || path.length < 2 || path.some(part => !part || part === "." || part === ".."))
      throw new WorkspaceError("VALIDATION_FAILED", "Choose a file inside one of the workspace's repositories.");
    this.projectFiles ??= new FileService(this.scope!.atRoot());
    return this.projectFiles.handle(op, rest);
  }

  private async startRepositoryRun(service: WorkspaceService, actionId?: string) {
    if (this.acting || !this.terminals) return unsupported();
    const actions = filterRunActionsForPlatform(parseRunActions(await service.runScripts()), "linux");
    const action = actions.find(row => actionId === undefined ? row.isDefault : row.id === actionId);
    const alreadyRunning = action ? await this.terminals.startRun(service.scope.root, action, this.runFolder(service)) : false;
    return { ok: true, hasCommand: !!action, alreadyRunning };
  }

  /** Like Local's create: every Run on create action, after the new disk's setup. A live one is left running. */
  private async startRunOnCreate(service: WorkspaceService | undefined) {
    if (this.acting || !this.terminals || !service) return;
    for (const action of filterRunActionsForPlatform(parseRunActions(await service.runScripts()), "linux"))
      if (action.runOnCreate) await this.terminals.startRun(service.scope.root, action, this.runFolder(service));
  }

  /** The primary Run belongs to the workspace tab, even when its checkout sits under a project folder. */
  private runFolder(service: WorkspaceService) {
    return service === this.workspace ? service.scope.workspaceRoot : service.scope.root;
  }

  private async handleRepositoryGit(service: WorkspaceService, setup: WorkspaceSetup | undefined, op: string, params: Record<string, unknown>) {
    if (op === "workspace.rerunSetup") {
      service.scope.assertId(params.workspaceId);
      if (!setup) return unsupported();
      const context = operationEnvironment.getStore()?.zeros.ZEROS_EXECUTION_CONTEXT;
      return setup.rerun(params.expectedStartedAt, {
        check: () => {
          if (this.acting && (!context || !this.contexts?.live(context)))
            throw new WorkspaceError("SETUP_UNAVAILABLE", "Reconnect before running setup.");
          if (this.disposed || this.stopping || this.turnsHeld)
            throw new WorkspaceError("SETUP_BUSY", "Wait for the workspace to finish starting or stopping.");
          if (this.terminals?.runBusy(this.runFolder(service)))
            throw new WorkspaceError("SETUP_BUSY", "Stop this repository's Run action before running setup again.");
        },
        onRevoke: cancel => context && this.contexts ? this.contexts.onEnd(context, cancel) : () => {},
      });
    }
    if (op === "workspace.setupInfo") {
      service.scope.assertId(params.workspaceId);
      return setup ? setup.info({ statusOnly: params.statusOnly === true, omitLog: params.omitLog === true })
        : { hasCommand: false, command: null, state: null, log: "", truncated: false };
    }
    if (op === "workspace.startRun" && typeof params.actionId === "string") {
      service.scope.assertId(params.workspaceId);
      return this.startRepositoryRun(service, params.actionId);
    }
    const result = await service.handle(op, params);
    if (op === "git.commit" || (op === "git.push" && (result as { publishedFirstCommit?: boolean })?.publishedFirstCommit) ||
        ((op === "git.pull" || op === "git.rebase") && !(result as { conflicts?: string[] })?.conflicts?.length)) {
      this.resumeRepositorySetup(setup);
    }
    return result;
  }

  private resumeRepositorySetup(setup: WorkspaceSetup | undefined) {
    const operation = operationEnvironment.getStore();
    const contextId = operation?.zeros.ZEROS_EXECUTION_CONTEXT;
    if (this.parentBinding || !setup || (this.acting && (!contextId || !this.contexts?.live(contextId)))) return;
    const finished = setup.startDeferred().then(() => setup.startupDone()).catch(() => this.options.onError?.("storage"));
    operation?.holdLeaseUntil?.(finished);
    return finished;
  }

  /** Creator path: a repository after the first seeds its own pinned environment from its own
   * state directory, and reports under its name. A failure marks only that repository; it never
   * stops the workspace. Activated (shared execution), no file is ever seeded for a repository
   * after the first: whatever a configuration carried, it is not this person's. */
  private async seedRepositoryEnvironment(scope: WorkspaceScope, directory: string, entry: WorkerRepository): Promise<void> {
    if (!entry.environment || this.acting) return;
    const report = this.options.transport.reportRepositoryEnvironment?.bind(this.options.transport);
    if (!report) return;
    const signal = this.environmentLifetime.signal, versionId = entry.environment.versionId;
    try { await seedEnvironment(scope, directory, entry.environment, signal); }
    catch (error) {
      if (!(error instanceof EnvironmentSeedError) || signal.aborted) throw error;
      await report(entry.repository, { versionId, sequence: 1, state: "failed", errorCode: error.code }, signal).catch(() => {});
      return;
    }
    await report(entry.repository, { versionId, sequence: 1, state: "ready" }, signal).catch(() => {});
  }

  /** A new checkout's planned submodules, before its setup runs. A checkout whose branch was already there (a
   * restore, which leaves each gitlink's folder empty, or an earlier start on this disk) gets only those still
   * missing; any that exists is the person's own and never moved. One that can't be fetched is skipped; a closed
   * line, never a path. */
  private async withSubmodules<T extends CheckoutResult | void>(position: number, planned: WorkerConfig["workspace"]["submodules"], checkoutPath: string,
    checkout: T): Promise<T> {
    const entries = planned?.filter(entry => entry.position === position) ?? [];
    if (!entries.length || !checkout) return checkout;
    const outcomes = await fetchPlannedSubmodules(checkoutPath, entries, this.gitEnvironment, checkout.createdBranch ? undefined : { onlyMissing: true });
    const fetched = outcomes.filter(outcome => outcome.fetched).length, skipped = outcomes.filter(outcome => !outcome.fetched && !outcome.kept).length;
    // atPlan: after a restore, the gitlink its superproject records could not be fetched, so it is at the planned commit.
    const atPlan = outcomes.filter(outcome => outcome.atPlan).length;
    if (skipped || atPlan) this.options.log?.(`[submodules] repository ${position}: ${fetched} fetched, ${skipped} skipped${atPlan ? `, ${atPlan} at the planned commit` : ""}`);
    return checkout;
  }

  /** The repositories after the first: each checkout prepared on its branch, its own
   * workspace service (state, Git, files, remote fix-up) and setup. One that cannot be
   * prepared stays unavailable without failing the workspace. */
  private async openRepositories(scope: WorkspaceScope, asStarter: <T>(work: () => T) => T, timing?: StartupTimingObserver, pullRequests = false, reportUpstream = false,
    budget?: SyncBudget): Promise<Map<string, RepositoryRuntime>> {
    const opened = this.pendingRepositories = new Map<string, RepositoryRuntime>();
    for (const [position, entry] of scope.repositories.entries()) {
      if (!position || this.disposed || this.stopping) continue;
      const repositoryScope = scope.forRepository(entry), directory = join(this.options.directory, "repositories", String(position));
      const runtime = new RepositoryRuntime(repositoryScope), github = repositoryScope.workspace.github;
      const run = commandRunner(repositoryScope.root, this.gitEnvironment);
      opened.set(entry.repository.toLowerCase(), runtime);
      try {
        // Not on disk yet (no project build was forked): cloned first, as the starter, with its own token.
        if (!this.options.runtimeResume)
          await asStarter(() => (this.options.cloneCheckout ?? cloneMissingCheckout)(repositoryScope.workspace, github?.repository ?? entry.repository, this.gitEnvironment));
        // Renamed on GitHub: preparing may fetch, and its stored name can be another repository's by now.
        if (!this.options.runtimeResume && github && github.repository !== entry.repository) await reconcileGithubRemote(repositoryScope.root, github, run);
        const checkout = this.options.runtimeResume ? undefined
          : await asStarter(async () => this.withSubmodules(position, scope.workspace.submodules, entry.checkoutPath,
            await (this.options.prepareCheckout ?? prepareCheckout)(repositoryScope.workspace, this.gitEnvironment, timing,
              // Its own saved state, as for the first: a wake keeps the branch it was renamed to (or switched to) with work.
              { owned: await hasWorkspaceState(directory), resumed: await workspaceStateNames(directory, scope.workspace.id) })));
        runtime.refresh = checkout?.refresh; runtime.createdBranch = checkout?.createdBranch === true;
        runtime.checkoutRoot = await realpath(repositoryScope.root);
        await this.seedRepositoryEnvironment(repositoryScope, directory, entry);
        // Its own mirror into its own subfolder (sync-repositories-v1), rooted at its own checkout.
        const sync = runtime.sync = new SyncService(repositoryScope, (program, args, options) => run(program, args, options),
          () => this.syncHint(sync), { bundleDirectory: join(directory, "sync-bundles"), baseBranch: entry.baseBranch, onActive: () => runtime.service?.refreshWatch(),
            ...(this.options.onSync ? { log: this.options.onSync } : {}), ...(budget ? { budget: { budget, position } } : {}) });
        runtime.service = await WorkspaceService.open(repositoryScope, directory, {
          attachmentBudget: this.attachmentBudget,
          onContentChange: () => sync.changed(), onWatchLossy: () => sync.lossy(), watchContext: () => sync.active,
          createdBranch: checkout?.createdBranch, onStartupTiming: timing, nextCheckoutSequence: () => ++this.checkoutSequence,
          onHeadChanged: () => operationEnvironment.exit(() => this.resumeRepositorySetup(runtime.setup)),
          pollingAllowed: () => this.runtimeGate.open && (!this.options.runtimeResume || this.runtimePublished),
          activity: () => this.runtimeGate.activity(),
          run: async (program, args, options) => {
            if (options?.readOnly !== true) await runtime.refresh?.touch();
            return run(program, args, options);
          },
          publish: frame => { if (this.repositories.get(entry.repository.toLowerCase()) === runtime) void this.broadcast(frame); },
          // Its own turn history: the project folder's turns, restricted to this repository's folder.
          historyDiff: params => this.agents ? this.agents.turns.historyDiff(params, relative(scope.workspaceRoot, entry.checkoutPath)) : unsupported(),
          // Its own checkout report, so its pull request follows its branch.
          ...(pullRequests && this.options.transport.reportGithubCheckout && /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(entry.repository)
            ? { reportGithubCheckout: value => this.options.transport.reportGithubCheckout!({ ...value, repository: entry.repository }),
              ...(reportUpstream ? { reportUpstream: true } : {}) } : {}),
        });
        const reportRepositorySetup = this.options.transport.reportRepositorySetup?.bind(this.options.transport);
        if (!this.acting && entry.environment)
          runtime.application.replace({ variables: entry.environment.variables, files: entry.environment.files });
        runtime.setup = new WorkspaceSetup({ directory, workspace: repositoryScope.workspace, gitEnvironment: this.gitEnvironment,
          unborn: checkout?.unborn,
          ...(!this.acting ? { startRun: async () => { await this.startRepositoryRun(runtime.service!); },
            startRunOnCreate: () => this.startRunOnCreate(runtime.service!) } : {}),
          application: runtime.application, signal: this.environmentLifetime.signal,
          // Its own status, under its name; the first repository's stays the workspace's.
          ...(reportRepositorySetup ? { report: (status: CloudV2SetupStatus) => reportRepositorySetup(entry.repository, status) } : {}),
          runner: this.options.setupRunner, activity: () => { void this.reportIdle(); }, onStorageError: () => this.options.onError?.("storage"),
          homeOnRealDisk: this.homeOnRealDisk,
          beforeRun: async () => { await runtime.refresh?.touch(); } });
      } catch {
        // Unavailable on its own; the workspace and the other repositories keep working. A closed line, never a path.
        // Its sync too: it answers SYNC_REPOSITORY_UNAVAILABLE and counts nothing of the totals.
        runtime.sync?.dispose(); delete runtime.sync;
        this.options.log?.(`[repositories] repository ${position} could not be prepared`);
      }
    }
    this.pendingRepositories = undefined;
    return opened;
  }

  private startWatchdog(runtimeRoots: readonly string[], uid: number): void {
    const watchdog = this.watchdog = new MemoryWatchdog({ self: process.pid, uid, runtimeRoots, loginShells: () => new Set(this.terminals?.shellPids().keys()),
      onPressure: () => this.options.onMemory?.("memory_pressure"),
      onKilled: report => { this.options.onMemory?.("memory_stopped"); void this.reportStopped(report).catch(() => {}); } });
    watchdog.start();
  }
  private async reportStopped(report: KillReport): Promise<void> {
    const name = report.name.replace(/[^\x20-\x7e]/g, "?").slice(0, 32) || "a process";
    const size = report.rssBytes >= 2 ** 30 ? `${(report.rssBytes / 2 ** 30).toFixed(1)} GB` : `${Math.round(report.rssBytes / 2 ** 20)} MB`;
    const message = `Zeros stopped ${name} (${size}) because the workspace was almost out of memory.`;
    if (report.owner.kind === "chat") this.agents?.processStopped(report.owner.chatId, message);
    else if (report.owner.kind === "terminal") {
      const sessionId = this.terminals?.shellPids().get(report.owner.shellPid);
      if (sessionId) await this.terminals!.notice(sessionId, `\r\n\x1b[33m${message}\x1b[0m\r\n`);
    }
  }
  /** A legacy relay prompt changes who the chat's latest sender is. The control
   * plane fences that before forwarding; this narrow second fence is best
   * effort and can never restore an authority. */
  private async retireLocalCommandSender(executionId: string): Promise<void> {
    const chatId = this.agents?.chatForExecution(executionId);
    if (!chatId || !this.options.transport.retireLocalCommandSender) return;
    await Promise.race([this.options.transport.retireLocalCommandSender({ chatId, executionId }).catch(() => {}),
      new Promise<void>(resolve => { setTimeout(resolve, 5_000).unref(); })]);
  }
  /** After a recorded batch: only syncing Macs need it, and they pull. With several repositories, only the clients
   * of that repository. */
  private syncHint(sync: SyncService): void {
    if (!this.scope) return;
    const position = [...this.syncRepositories].find(([, entry]) => entry.service === sync)?.[0];
    if (this.scope.several ? position === undefined : this.sync !== sync) return;
    const hint = createMessage({ type: "DB_CHANGED", source: "engine", kinds: [SYNC_HINT_KIND], workspaceIds: [this.scope.workspace.id] });
    for (const client of this.clients.values()) if (client.passive && client.repository?.position === position) void client.send(hint).catch(() => {});
  }

  /** The sync a passive client's grant opened. With several repositories: exactly the repository it names, still the
   * one at that position under that folder, never the first in its place. With one: the checkout, and no named one. */
  private syncFor(client: Client): SyncService { return this.syncOf(client.repository); }
  private syncOf(wanted: SyncRepositoryClaim | undefined): SyncService {
    if (!this.sync || !this.scope) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "Sync is not available.");
    if (!this.scope.several) {
      if (wanted) throw repositoryChanged();
      return this.sync;
    }
    if (!wanted || !this.syncLayout?.repositories.some(current => sameRepository(current, wanted))) throw repositoryChanged();
    const entry = this.syncRepositories.get(wanted.position);
    // Its checkout could not be prepared this boot: the others keep syncing, and this one is asked again later.
    if (!entry) throw new WorkspaceError("SYNC_REPOSITORY_UNAVAILABLE", "This repository is not available in the workspace right now.");
    if (!sameRepository(entry.identity, wanted)) throw repositoryChanged();
    return entry.service;
  }
  /** file-link-v1: a link client's one request. Only its role's operations on exactly its grant's paths or folders; anything else
   * answers FILE_LINK_REFUSED. Never activity: no admission, no checkout touch for reads, no mutation count. Errors are
   * closed codes with fixed copy, never a path or content. */
  private async linkRequest(client: Client, frame: NonNullable<ReturnType<typeof safeParseClientBridgeMessage>>): Promise<void> {
    if (frame.type !== "WORKSPACE_REQUEST") return;
    const link = client.link!, fail = (code: string, message: string) =>
      client.send(createMessage({ type: "WORKSPACE_ERROR", source: "engine", requestId: frame.id, op: frame.op, code, message }));
    const read = frame.op === FILE_LINK_READ_OP ? FileLinkReadParamsSchema.safeParse(frame.params ?? {}) : undefined;
    const write = frame.op === FILE_LINK_WRITE_OP && link.role === "destination" ? FileLinkWriteParamsSchema.safeParse(frame.params ?? {}) : undefined;
    const list = frame.op === FILE_LINK_LIST_OP && link.role === "source" ? FileLinkListParamsSchema.safeParse(frame.params ?? {}) : undefined;
    const start = read?.success && "start" in read.data;
    const paths = read?.success ? start && (link.role !== "source" || !link.each) ? undefined : read.data.paths : write?.success ? [write.data.path] : undefined;
    if (list?.success ? !link.folders.has(list.data.folder) : !paths || paths.some(path => !link.paths.has(path))) return void await fail(FILE_LINK_REFUSED, "This file link may not do that.");
    try {
      const { files, refresh } = this.linkCheckout(link);
      let result: unknown;
      if (list?.success) { result = await files.list(list.data.folder); link.reads++; }
      else if (read?.success) { result = "start" in read.data ? await files.started(read.data.paths) : await files.read(read.data, link.each); link.reads++; }
      else {
        // As every checkout write: no automatic fast-forward moves the checkout from under it. Not activity.
        await refresh?.touch(); this.assertCheckoutActive();
        result = await files.write(write!.data!); link.writes++;
      }
      await client.send(createMessage({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: frame.id, op: frame.op, result }));
    } catch (error) {
      await fail(error instanceof WorkspaceError ? error.code : "WORKSPACE_ERROR",
        error instanceof WorkspaceError ? error.message : "The file link request could not be completed.");
    }
  }

  /** The checkout a link client's grant names, chosen exactly as a syncing client's (syncFor): with several repositories,
   * the one still at that position under that folder; with one, the checkout. */
  private linkCheckout(link: NonNullable<Client["link"]>): { files: FileLinkFiles; refresh?: CheckoutRefresh } {
    this.syncOf(link.repository);
    const scope = this.scope!, position = link.repository?.position ?? 0, entry = scope.repositories[position]!;
    const root = resolve(entry.checkoutPath);
    const runtime = position === 0 ? { service: this.workspace, refresh: this.checkoutRefresh } : this.repositories.get(entry.repository.toLowerCase()), refresh = runtime?.refresh;
    const began = async () => {
      if (!runtime?.service) throw new WorkspaceError("SYNC_REPOSITORY_UNAVAILABLE", "This repository is not available in the workspace right now.");
      return runtime.service.git.start();
    };
    return { files: new FileLinkFiles(root, commandRunner(root, {}), began), ...(refresh ? { refresh } : {}) };
  }

  /** R1 push-not-poll: one pushed sample stream per watching client (bounded), stopped by watch:false, close or dispose. */
  private readonly resourceWatchers = new Map<string, ReturnType<typeof setInterval>>();
  private watchResources(client: Client, watch: boolean): void {
    clearInterval(this.resourceWatchers.get(client.id)); this.resourceWatchers.delete(client.id);
    if (!watch || this.resourceWatchers.size >= 32) return;
    let sampling = false;
    const timer = setInterval(() => {
      if (sampling) return;
      if (this.clients.get(client.id) !== client || client.rejected || this.disposed || this.stopping) {
        clearInterval(timer); if (this.resourceWatchers.get(client.id) === timer) this.resourceWatchers.delete(client.id); return;
      }
      sampling = true;
      void this.workspace!.handle("workspace.resources", {})
        .then(result => client.send(createMessage({ type: "WORKSPACE_RESOURCES", source: "engine", result })))
        .catch(() => {}).finally(() => { sampling = false; });
    }, this.options.resourcesPushMs ?? CLOUD_WORKSPACE_RESOURCES_PUSH_MS);
    timer.unref?.();
    this.resourceWatchers.set(client.id, timer);
  }
  /** R1 push-signals-v1: once the control plane accepts the cadences, the forced idle report runs every 5 min (it is
   * still sent on every busy/idle change), the transport pulse every 5 min, the prompt long poll 60 s and the runtime
   * update check falls back to 15 min. Without it, today's timers stay. */
  private pushSignals = false;
  private applyPushSignals(on: boolean): void {
    if (this.promptInbox) this.promptInbox.pushSignals = on;
    this.runtimeUpdater?.setPushSignals(on);
    if (on === this.pushSignals) return;
    this.pushSignals = on;
    this.options.transport.setPushSignals?.(on);
    this.armIdleHeartbeat();
  }
  private armIdleHeartbeat(): void {
    clearInterval(this.heartbeat); clearInterval(this.minuteCheck);
    if (!this.started || this.disposed) return;
    this.minuteCheck = setInterval(() => { this.longStep = this.activeMutations > 0; void this.reportIdle(); }, 60_000);
    this.minuteCheck.unref?.();
    this.heartbeat = setInterval(() => { void this.reportIdle(this.busy); }, this.pushSignals ? PUSH_SIGNALS_REPORT_MS : 55_000);
    this.heartbeat.unref?.();
  }

  /** A context's Git author env; its include file is removed when the context ends. */
  private contextGit(contextId: string, identity: Parameters<ContextCommitIdentities["environment"]>[1]): Record<string, string> {
    const env = this.commitIdentities.environment(contextId, identity);
    if (this.commitIdentities.identitySource && this.contexts && !this.identityEnds.has(contextId)) {
      this.identityEnds.add(contextId);
      this.contexts.onEnd(contextId, () => { this.identityEnds.delete(contextId); this.commitIdentities.forget(contextId); });
    }
    return env;
  }

  /** github.prRead on a read socket, with the workspace owner's token on this VM. A request for another checkout, or one
   * this worker cannot place, is refused so the client reads through the control plane; GitHub failures decline parts. */
  private async directGithubRead(client: Client, frame: { id: string; op: string; params?: unknown }): Promise<void> {
    const refuse = () => client.send(createMessage({ type: "WORKSPACE_ERROR", source: "engine", requestId: frame.id, op: frame.op,
      code: DIRECT_READ_REFUSED_CODE, message: "This request goes over the relay." }));
    const workspace = this.workspace, scope = this.scope;
    if (!workspace || !scope || scope.repositories.length !== 1) return void await refuse();
    try {
      const checkout = await workspace.currentCheckout();
      if (!checkout.repositoryId || !checkout.branch) return void await refuse();
      const result = await readDirectGithubPr(DirectGithubPrReadParamsSchema.parse(frame.params), {
        workspaceId: scope.workspace.id, repository: scope.workspace.repository, repositoryId: checkout.repositoryId,
        branch: checkout.branch, baseBranch: checkout.baseBranch, headSha: checkout.headSha,
      }, { token: async () => (await this.githubCredentials.get("gh")).token, ...(this.options.githubFetch ? { fetch: this.options.githubFetch } : {}) });
      // Disabled or reconfigured while GitHub answered: this boot no longer serves the read.
      if (!this.directGithubEnabled || this.clients.get(client.id) !== client) return void await refuse();
      await client.send(createMessage({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: frame.id, op: frame.op, result }));
    } catch {
      // DirectGithubRefused (another checkout) or a checkout changing under the read.
      await refuse();
    }
  }

  private async broadcast(frame: BridgeMessage): Promise<void> {
    if (frame.type === "AGENT_QUESTION_REQUEST" && frame.request.mcpForm) {
      const clients = [...this.clients.values()];
      if (clients.some(client => client.mcpFormFields)) {
        await Promise.all(clients.filter(client => !client.passive && !client.link && !client.reader && !client.terminal).map(client => client.send(frame)));
        return;
      }
      frame = { ...frame, request: releasedForm(frame.request) };
    }
    const released = releasedInteractionFrame(frame);
    if (released !== frame && [...this.clients.values()].some(client => client.interactionResults)) {
      // Only relay clients receive broadcasts. Direct readers and links are not chat subscribers.
      await Promise.all([...this.clients.values()].filter(client => !client.passive && !client.link && !client.reader && !client.terminal).map(client => client.send(frame)));
      return;
    }
    await this.send({ t: "frame", clientId: "*", frame: released });
  }
  private readyFrame(): BridgeMessage {
    const ready = this.baseReadyFrame();
    return { ...ready, capabilities: [...(ready.capabilities ?? []), CLOUD_ANSWER_RECEIPTS_FEATURE,
      ...(this.planReviewAvailable ? [CLOUD_PLAN_REVIEW_FEATURE] : [])] };
  }

  private baseReadyFrame() {
    return createMessage({ type: "ENGINE_READY", source: "engine", version: "0.0.0", root: "", framework: "cloud", port: 0,
      protocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_SUPPORTED_PROTOCOL, instanceId: this.instanceId,
      capabilities: [...(this.reviews?.enabled ? ["code-review-v1", CODE_REVIEW_DELETE_CAPABILITY, CODE_REVIEW_FILE_EDIT_CAPABILITY] : []), CLOUD_WORKSPACE_RESOURCES_CAPABILITY, CLOUD_WORKSPACE_RESOURCES_WATCH_CAPABILITY, SYNC_CAPABILITY, SYNC_BATCH_CAPABILITY, SYNC_HAVE_V2_CAPABILITY,
        MCP_SERVER_OUTPUT_CAPABILITY, TERMINAL_COMMANDS_CAPABILITY, ...(this.directGithubEnabled ? [DIRECT_GITHUB_CAPABILITY] : [])] });
  }
  private async touchCheckout(): Promise<void> {
    await this.checkoutRefresh?.touch();
    this.assertCheckoutActive();
  }
  private assertCheckoutActive(): void {
    if (this.disposed || this.stopping) throw new WorkspaceError("WORKSPACE_UNAVAILABLE", "The workspace is stopping.");
  }
  private async stopCheckout(): Promise<void> {
    // Abort setup before releasing its refresh wait; otherwise it could launch
    // as refresh cancellation finishes, while Stop is already checkpointing.
    const setup = this.setup?.dispose();
    const others = [...this.repositories.values()].map(entry => entry.setup?.dispose());
    await this.checkoutRefresh?.dispose();
    await Promise.allSettled([...this.repositories.values()].map(entry => entry.refresh?.dispose()));
    await setup;
    await Promise.allSettled(others);
  }
  private async prepareStop(archive = false): Promise<void> {
    clearInterval(this.heartbeat); clearInterval(this.minuteCheck); this.watchdog?.stop(); this.programs?.stop();
    const openPlans = this.store?.openPlanChats() ?? [];
    const workspaceTools = this.workspaceMcp.dispose();
    // A delivery waiting behind a mutation can hold inbox/configuration drain.
    // Retire native inputs before either wait permits a late approval.
    const agentsClosing = this.agents?.dispose();
    this.environmentLifetime.abort();
    void agentsClosing?.catch(() => {});
    await Promise.all([this.configuring.catch(() => {}), this.previews.dispose()]);
    await this.environmentMutation?.catch(() => {});
    await this.stopCheckout();
    await this.workspace?.stopAttachmentTransfers();
    await this.promptInbox?.dispose();
    await agentsClosing;
    await this.promptInbox?.keepPlans(openPlans);
    await this.drive?.stop(true);
    await Promise.all([this.terminals?.dispose(), this.workspaceCommands?.dispose()]);
    if (archive && !this.parentBinding) {
      const approved = this.archiveConfirmation;
      this.archiveConfirmation = undefined;
      if (!approved?.keepBranch) await Promise.allSettled([this.workspace, ...[...this.repositories.values()].map(entry => entry.service)].map(service =>
        service?.archiveBranch(approved && approved.expires >= Date.now() ? approved.heads.get(service) : undefined,
          commandRunner(service.scope.root, this.acting ? {} : this.gitEnvironment))));
    }
    await this.mcp?.dispose();
    await workspaceTools;
    this.reviews?.close();
  }
  private async send(frame: CloudV2WorkerFrame, timeoutMs?: number): Promise<boolean> {
    if (!this.online) return false;
    try { return await this.options.transport.send(frame, timeoutMs === undefined ? undefined : { timeoutMs }); }
    catch { this.options.onError?.("transport"); return false; }
  }
  private get setupBusy(): boolean | null {
    if (this.scope?.repositories.length === 0) return false;
    for (const entry of this.repositories.values()) if (entry.setup?.busy) return true;
    return this.setup?.busy ?? null;
  }
  private get busy(): boolean {
    return Boolean(this.typing || this.longStep || this.agents?.busy || this.setupBusy || this.workspaceCommands?.busy);
  }
  /** The control plane never sees a direct terminal's frames, so only this report keeps the computer awake for them. */
  private typed(): void {
    if (this.typing) { this.typing.refresh(); return; }
    this.typing = setTimeout(() => { this.typing = undefined; void this.reportIdle(); }, TYPING_MS);
    this.typing.unref?.();
    void this.reportIdle();
  }
  get runtimeCensus(): RuntimeCensus {
    return {
      clients: [...this.clients.values()].some(client => !client.passive && !client.link),
      requests: this.activeMutations > 0,
      agents: this.agents?.runtimeBusy ?? null,
      terminals: this.terminals?.runtimeBusy ?? null,
      setup: this.setupBusy,
      checkout: this.checkoutRefresh ? this.checkoutRefresh.runtimeBusy ?? null : false,
      configuration: !this.scope || !this.online || this.configurations > 0 || this.disposed || !!this.stopping ||
        this.acceptedConfigurationRevision !== this.configurationRevision,
      prompts: this.promptInbox?.runtimeBusy ?? false,
      attachments: this.workspace?.uploading ?? null,
      storage: this.store && this.history ? this.store.runtimeBusy || this.history.runtimeBusy || !!this.drive?.busy : null,
      tools: this.mcp ? this.mcp.runtimeBusy || this.workspaceMcp.runtimeBusy || !!this.workspaceCommands?.busy || (this.options.transport.localCommandsPending ?? 0) > 0 : null,
    };
  }
  private async reconfigureMcp(config: WorkerConfig): Promise<void> {
    const agents = this.agents!, mcp = this.mcp!;
    const keepers = new Set([...this.mcpKeepers && agents.mcpSessionsRunning(this.mcpKeepers) ? this.mcpKeepers : [], ...agents.mcpSessions()]);
    const keep = keepers.size && config.mcpKeepRunning?.length ? new Set(config.mcpKeepRunning) : undefined;
    await mcp.configure(config.mcpServers ?? [], config.loginRevision, keep ? { keep } : {});
    this.mcpOffHere = config.mcpOffHere ?? [];
    this.mcpKeepers = mcp.retaining ? keepers : undefined;
  }

  private async reportIdle(force = false): Promise<void> {
    if (!this.online || !this.agents) return;
    const idle = !this.busy;
    if (force || this.idle !== idle) {
      if (idle) {
        try { await this.store?.flush(); await this.history?.flush(); }
        catch { this.options.onError?.("storage"); return; }
        // New work may have arrived while persistence was draining.
        if (!this.online || this.busy) return;
      }
      this.options.transport.setWaiting?.(this.agents.waitingChats(), false);
      this.idle = idle; await this.send({ t: "idle", idle });
    } else this.options.transport.setWaiting?.(this.agents.waitingChats());
  }
}

/** sync-repositories-v1: a repository is its position, GitHub repository id and folder together. */
const sameRepository = (a: SyncRepositoryClaim, b: SyncRepositoryClaim) =>
  a.position === b.position && a.repositoryId === b.repositoryId && a.folder === b.folder;
const repositoryChanged = () => new WorkspaceError("SYNC_REPOSITORY_CHANGED", "This repository is no longer in that folder of the workspace.");

/** The repositories a sync grant may name: with several, each one whose id and folder are known; with one, none. The
 * folder is the checkout's last segment, which the control plane builds from the folder it signs into the grant
 * (pinned by its repositories.integration and project-routes tests). */
function syncLayoutOf(scope: WorkspaceScope): SyncLayout {
  if (!scope.several) return { several: false, repositories: [] };
  return { several: true, repositories: scope.repositories.flatMap((entry, position) => {
    const repositoryId = entry.github?.repositoryId, folder = basename(entry.checkoutPath);
    return repositoryId && /^[1-9][0-9]{0,15}$/.test(repositoryId) && /^[A-Za-z0-9_.-]{1,100}$/.test(folder) && ![".", "..", ".git"].includes(folder)
      ? [{ position, repositoryId, folder }] : [];
  }) };
}

/** Each repository's sync service, with the identity it was opened for (only for a workspace of several). */
function syncServicesOf(scope: WorkspaceScope, first: SyncService, repositories: ReadonlyMap<string, RepositoryRuntime>) {
  const services = new Map<number, { identity: SyncRepositoryClaim; service: SyncService }>();
  if (!scope.several) return services;
  for (const identity of syncLayoutOf(scope).repositories) {
    const service = identity.position === 0 ? first : repositories.get(scope.repositories[identity.position]!.repository.toLowerCase())?.sync;
    if (service) services.set(identity.position, { identity, service });
  }
  return services;
}

/** One repository after the first, in a workspace of several. */
class RepositoryRuntime {
  readonly application = new ApplicationEnvironment();
  service?: WorkspaceService;
  sync?: SyncService;
  setup?: WorkspaceSetup;
  refresh?: CheckoutRefresh;
  createdBranch = false;
  checkoutRoot: string;
  constructor(readonly scope: WorkspaceScope) { this.checkoutRoot = scope.root; }
  async dispose(): Promise<void> {
    this.sync?.dispose();
    await Promise.allSettled([this.setup?.dispose(), this.refresh?.dispose(), this.service?.dispose()]);
  }
}
