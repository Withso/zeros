import { expandVisualize } from "@zeros/protocol/visualize-tools";
import { isNativeCommand } from "@zeros/protocol/workspace-read-tools";
import { driveFolders } from "../drive/folders";
import type { CodexProviderCommand, ProviderResult } from "@zeros/protocol/codex-providers";
import { ProviderDeviceSession } from "./adapters/codex/provider-device";
import { gatewayRegistration, MCP_GATEWAY_CAPABILITY_ENV, MCP_GATEWAY_SERVER_NAME, type McpGatewayEndpoint } from "./gateway/capability";
import type { McpGatewayCaller, McpGatewayCallers } from "./gateway/callers";
import { McpToolApprovals } from "./gateway/tool-approvals";
import type { HandoverQuestion } from "../../../shared/agent-handover";
import type { McpRouteSpec, McpRouteUpstream, McpServerRouter } from "./gateway/server-routes";
import {
  deliveredMcpInventory,
  executionMcpDelivery,
  gatewayRowServer,
  withZerosMcp,
  type ExecutionMcpDelivery,
  type McpGatewayChatView,
} from "./gateway/chat-tools";
import { mcpServerEnvironment } from "./mcp-process-env";
import { mcpGatewayServerKey, type McpNoticeNames } from "../../../shared/mcp-tool-identity";
import { mcpGatewayAllEnabled } from "../settings/mcp-gateway-all";
import { McpCheckoutNotOnGitHubError, organizationLocalServers, type OrganizationMcpDelivery, type OrganizationMcpLocalServers } from "./gateway/organization-runtime";
import { McpHostRefusal } from "./gateway/host-control";
import { McpWorkingDirectoryError, validateMcpWorkingDirectory } from "./mcp-working-directory";
import { materializeMcpServerRegistration, unavailableMcpServer, type UnavailableMcpServer } from "./mcp-registration";
import {
  sessionToolsSnapshotSchema,
  sessionToolsInventorySnapshotSchema,
  sessionToolGroups,
  withExcludedMcpServers,
  type SessionToolInventoryEntry,
  type SessionToolsInventorySnapshot,
  type SessionToolsSnapshot,
} from "@zeros/protocol/agent-extensions";
import {
  DESIGN_METADATA_PROTECTED_PATHS,
  DESIGN_METADATA_ROOT,
} from "../design/metadata";
// ──────────────────────────────────────────────────────────
// AgentGateway — orchestrator for per-agent adapters
// ──────────────────────────────────────────────────────────
//
// Native agent gateway. Exposes the same public surface the engine
// entry point (apps/desktop/src/engine/zeros-engine.ts) already uses:
//
//   new AgentGateway({ projectRoot, events })
//   gateway.refreshRegistry() / gateway.listAgents()
//   gateway.initializeAgent(agentId)
//   gateway.ensureAgent(agentId, { env })
//   gateway.authenticate(agentId, methodId)
//   gateway.newSession(agentId, { cwd, env })
//   gateway.loadSession(agentId, sessionId, { cwd, env })
//   gateway.listSessions(agentId, { cwd, cursor })
//   gateway.prompt(agentId, sessionId, prompt)
//   gateway.cancel(agentId, sessionId)
//   gateway.setMode(agentId, sessionId, modeId)
//   gateway.answerPermission(permissionId, response)
//   gateway.dispose()
//
// Internally the gateway routes by agent id to a lazily-instantiated
// AgentAdapter. Each adapter owns its own subprocesses; the gateway
// owns only the adapter cache and the session→agent routing table.
//
// ──────────────────────────────────────────────────────────

import * as fsp from "node:fs/promises";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { tmpdir } from "node:os";

// Resolve workspaceId → cwd before spawning.
// We import directly from the workspace state module (not the git
// barrel) to avoid pulling GitHub auth/Octokit wiring into the engine
// bundle.
import {
  designWorktreesRoot,
  getWorkspaceById,
  legacyWorktreesRoot,
  listWorkspaces,
  worktreesRoot,
} from "../git/state";
import { workspacePushEnvironment } from "../git/workspace-push-default";
import { listKnownRepoRoots } from "../db/projects";
import { maxChatMessageOrd } from "../db/messages";
import { resolveWorkspaceTargetRef } from "../git/target-branch";
import { mergeSpawnEnv } from "../settings/spawn-env";
import { bedrockCredentialFileSignal, isBedrockEnvKey, readClaudeUserSettings, resolveBedrockRegion } from "../settings/bedrock-env";
import { isVertexEnvKey, vertexCredentialFileSignal, vertexRegion, vertexSignInMissing } from "../settings/vertex-env";
import { claudeRoute, type ClaudeRoute } from "@zeros/protocol/claude-route";
import { AGENT_PROVIDERS, agentProviderHas, isAgentProviderId } from "@zeros/protocol/agent-providers";
import {
  applyUserProviderConfig,
  providerAuthMode,
  usesProviderApiKey,
} from "../settings/provider-env";
import {
  assertSafeProspectiveDesignDirectory,
  discoverDesignDirectories,
  previewDesignDirectoryForEnter,
  reserveProspectiveDesignDirectory,
  resolveDesignDirectoryPointerState,
} from "../design/directory";
import {
  DEFAULT_DESIGN_DIRECTORY_NAME,
  DESIGN_CANVAS_FILE,
  designDirectoryNameFor,
  primeDesignDirectoryName,
} from "../design/directory-registry";
import {
  rememberRecognizedDesignDirectories,
  stickyRecognizedDesignDirectories,
} from "../design/recognition-store";
import {
  assertDesignDirHasNoHardlinkAliases,
  resolveDesignDirForLock,
} from "../files/design-lock";
import { repoSettingsPath, repoLocalSettingsPath } from "../settings/files";
import { runGit } from "../git/git-exec";
import { assertPrivateDirectory, createPrivateDirectory } from "../env/private-directory";
import {
  claudeChromeEnabledForWorkspace,
  stripBrowserServiceCredentials,
} from "../browser/browser-tool-client";
import {
  AGENT_MANIFEST,
  bundledRuntimeVersion,
  findAgent,
  toBridgeAgents,
  type AgentVersionInfo,
  type AuthProbe,
} from "./registry";
import { removeSessionDir, sessionsRoot } from "./session-paths";
import { disposeOverrideVersionProbes, overrideBinaryPath, probeOverrideBinaryVersion } from "./provider-binary-override";
import { resolveClaudeCli } from "./adapters/claude-sdk/binary-resolver";
import { resolveCodexBinary } from "./adapters/codex/binary-resolver";
import { resolveCursorHostExecutable } from "./adapters/cursor-sdk/host/host-client";
import { LocalLaunchPathRecovery, missingExecutableError } from "./local-launch-path";
import { cachedLoginShellPath, getLoginShellPath, pendingLoginShellRefresh } from "./adapters/shared/login-shell-path";
import { hostSessionPath, type AgentHostPolicy } from "./host-policy";
import { sanitizeProbedPath } from "../env/launcher-env";
import { applyDirenvChanges, loadDirenv } from "../env/direnv";
import {
  buildCodeAgentDesignTerritoryNotice,
  buildDesignAgentNotice,
  effectiveCodeAgentDesignDirectories,
  buildFirstTurnInstructionBody,
  wrapSystemInstruction,
} from "@zeros/protocol/system-instructions";
import {
  probeCliInstalled,
  evaluateAuthProbe,
  latestAuthFileMtimeMs,
  secretAccountFingerprint,
  probeCliCompatibility,
  clearVersionCache,
  type ProbeCommandRunner,
} from "./probes";
import type {
  AgentAdapter,
  AgentBrowserUse,
  AgentAdapterContext,
  AgentCapabilityPorts,
  AgentGatewayEvents,
  AgentFailure,
  AgentGatewayOptions,
  ContentBlock,
  InitializeResponse,
  ListSessionsResponse,
  LoadSessionResponse,
  McpServerRegistration,
  NewSessionResponse,
  NativePromptStage,
  NativePromptOutputKind,
  PromptResponse,
  QuestionResponse,
  RequestPermissionResponse,
} from "./types";
import type { AgentFilesystemTerritory } from "./types";
import type { AccountDetails, EnrichedRegistryAgent } from "../types";
import { AgentFailureError } from "./types";

import {
  advertiseAgentCapabilities,
  resolveAgentCapabilityPorts,
} from "./capabilities";
import { dedupeMcpServers, resolveMcpServersForRepo, type ResolvedMcpRegistry } from "./mcp-registry";
import { AgentSessionToolRegistry } from "./session-tools";
import {
  coerceProviderBinding,
  legacyProviderBinding,
  type ProviderBinding,
} from "@zeros/protocol/identities";
import {
  EXECUTION_BOUNDARY_PORTS_VERSION,
  type ExecutionBoundaryActor,
  type ExecutionBoundaryPortsSnapshot,
  type ExecutionBoundaryStatus,
} from "@zeros/protocol/containment";
import { redactSensitive } from "@zeros/protocol/scrub";
import type { AgentProviderQuota } from "@zeros/protocol/agent-events";
import {
  AdmissionCancelledError,
  type BoundaryTerritoryContributionSnapshot,
  type BoundaryRequest,
  type ExecutionBoundary,
  type PreparedBoundary,
} from "./containment/types";
import { HostExecutionBoundary, hostOwnedLifecycleSnapshot } from "./containment/host-boundary";
import { RoutingExecutionBoundary } from "./containment/routing-boundary";
import { UtilityBoundaryPool, type UtilityLeasePurpose } from "./containment/utility-boundary-pool";
import {
  WarmSessionBoundaryPool,
  warmSessionBoundariesEnabled,
} from "./containment/warm-session-boundary-pool";
import { AcpModelInventory } from "./adapters/acp/inventory";
import { inspectAcpRuntime, resolveAcpRuntime } from "./adapters/acp/runtime";
import { acpCredentialSnapshot, acpCredentialUnavailable, desktopProviderDetached, desktopProviderSignal, providerAccountProfile } from "./provider-credentials";
import { completeAgentSpawnEnv, preserveAmbientConfigRoots } from "./adapters/shared/config-isolation";
import { withoutAgentGitCredentialBroker } from "../git/credential-broker";
import { CODEX_AUTH_ENV } from "./adapters/shared/provider-connection";
import { deliveredDesignSkillPackage } from "./zeros-skills";
import {
  localPreviewGatewayFactory,
  type BoundaryPreviewGateway,
  type BoundaryPreviewGatewayFactory,
  type PreviewTarget,
} from "./containment/preview-gateway";

/** Provider startup is a control-plane operation, not a model turn. Keep its
 * deadline below the renderer's admission ceiling so the gateway still
 * has time to revoke capabilities, stop the adapter, and prove the kernel
 * boundary retired. Boundary preparation is intentionally outside this clock
 * because kernel-boundary recovery has its own backend deadline. */
const ADAPTER_START_TIMEOUT_MS = 90_000;

function assertDesktopProviderAvailable(agentId: string) {
  if (desktopProviderDetached(agentId)) {
    throw new AgentFailureError({
      kind: "auth-required",
      agentId,
      message: "Reconnect the desktop before using this provider.",
    });
  }
}

function startupCancelled(agentId: string, stage: "newSession" | "loadSession" | "forkSession") {
  return new AgentFailureError({
    kind: "lifecycle-superseded",
    stage,
    agentId,
    message: "The agent session was closed while its provider was starting.",
  });
}

async function awaitAdapterStartup<T>(options: {
  readonly agentId: string;
  readonly stage: "newSession" | "loadSession" | "forkSession";
  readonly operation: Promise<T>;
  readonly signal?: AbortSignal;
  /** Promise.race does not cancel provider work. Reap any adapter allocation
   * that settles after the caller already received a timeout. */
  readonly onLateSettlement?: () => Promise<void>;
}): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abandoned = false;
  let abort: (() => void) | undefined;
  const operation = options.operation.then(
    (value) => {
      if (abandoned && options.onLateSettlement) {
        void Promise.resolve()
          .then(options.onLateSettlement)
          .catch((error) => {
            console.warn(
              `[agents] ${options.agentId} ${options.stage} late-settlement ` +
                `cleanup failed: ${
                  error instanceof Error ? error.message : String(error)
                }`,
            );
          });
      }
      return value;
    },
    (error: unknown) => {
      if (abandoned && options.onLateSettlement) {
        void Promise.resolve()
          .then(options.onLateSettlement)
          .catch((cleanupError) => {
            console.warn(
              `[agents] ${options.agentId} ${options.stage} late-settlement ` +
                `cleanup failed: ${
                  cleanupError instanceof Error
                    ? cleanupError.message
                    : String(cleanupError)
                }`,
            );
          });
      }
      throw error;
    },
  );
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      abandoned = true;
      reject(
        new AgentFailureError({
          kind: "timeout",
          stage: options.stage,
          agentId: options.agentId,
          message:
            `${options.agentId} ${options.stage} startup timed out after ` +
            `${Math.round(ADAPTER_START_TIMEOUT_MS / 1_000)} seconds.`,
          advice:
            "Retry once. If startup times out again, open the engine log and check the provider process diagnostics.",
        }),
      );
    }, ADAPTER_START_TIMEOUT_MS);
  });
  const cancelled = new Promise<never>((_resolve, reject) => {
    if (!options.signal) return;
    abort = () => {
      abandoned = true;
      reject(startupCancelled(options.agentId, options.stage));
    };
    options.signal.addEventListener("abort", abort, { once: true });
    if (options.signal.aborted) abort();
  });
  try {
    return await Promise.race([operation, timeout, cancelled]);
  } finally {
    if (timer) clearTimeout(timer);
    if (abort) options.signal?.removeEventListener("abort", abort);
  }
}

function boundaryRequiresProviderAuthentication(
  agentId: string,
  error: unknown,
): boolean {
  if (agentId !== "claude" || !(error instanceof Error)) return false;
  return [
    "Claude OAuth refresh request was rejected",
    "Claude OAuth refresh token is unavailable",
    "Claude OAuth credential was invalid",
  ].some((message) => error.message.includes(message));
}

/** Whether the normal child environment advertises a container workflow that
 * a kernel-isolated actor may not preserve. Detection is intentionally
 * capability-shaped: endpoint variables and familiar CLIs count. Native Code
 * sessions keep those capabilities untouched. */
export function expectsContainerWorkflow(
  env: Readonly<Record<string, string>> | undefined,
): boolean {
  if (!env) return false;
  if (
    [
      "DOCKER_HOST",
      "CONTAINER_HOST",
      "DOCKER_CONTEXT",
      "PODMAN_HOST",
      "CONTAINER_CONNECTION",
    ].some((name) => Boolean(env[name]?.trim()))
  ) {
    return true;
  }
  const names = new Set([
    "docker",
    "podman",
    "docker-compose",
    "podman-compose",
  ]);
  for (const directory of (env.PATH ?? "").split(path.delimiter)) {
    if (!directory || !path.isAbsolute(directory)) continue;
    for (const name of names) {
      try {
        const executable = realpathSync(path.join(directory, name));
        const metadata = lstatSync(executable);
        if (
          metadata.isFile() &&
          !metadata.isSymbolicLink() &&
          (metadata.mode & 0o111) !== 0
        ) {
          return true;
        }
      } catch {
        // Continue through the trusted PATH snapshot.
      }
    }
  }
  return false;
}

function canonicalExecutable(candidate: string): string | null {
  try {
    const canonical = realpathSync(candidate);
    const metadata = lstatSync(canonical);
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      (process.platform !== "win32" && (metadata.mode & 0o111) === 0)
    ) {
      return null;
    }
    return canonical;
  } catch {
    return null;
  }
}

/** Resolve a provider command before the selected lifecycle supervisor is
 * launched. Both the native process owner and ZSR accept only absolute
 * commands, so resolution happens before admission. */
function resolveProviderExecutable(
  binary: string,
  env: Readonly<Record<string, string>> | undefined,
): string | null {
  const value = binary.trim();
  if (!value || value.includes("\0")) return null;
  if (path.isAbsolute(value)) return canonicalExecutable(value);
  if (value.includes("/") || value.includes("\\")) return null;
  const extensions =
    process.platform === "win32"
      ? (env?.PATHEXT ?? process.env.PATHEXT ?? ".EXE;.BAT;.CMD")
          .split(";")
          .filter(Boolean)
      : [""];
  for (const directory of (env?.PATH ?? process.env.PATH ?? "").split(
    path.delimiter,
  )) {
    if (!directory || !path.isAbsolute(directory)) continue;
    for (const extension of extensions) {
      const resolved = canonicalExecutable(
        path.join(directory, value + extension),
      );
      if (resolved) return resolved;
    }
  }
  return null;
}

function normalizeProviderBinary(
  binary: string | undefined,
  env: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (!binary?.trim() || !path.isAbsolute(binary.trim())) return binary;
  return resolveProviderExecutable(binary, env) ?? binary;
}

function normalizeProviderSpawn<
  T extends { env?: Record<string, string>; cliBinary?: string },
>(spawn: T): T {
  return {
    ...spawn,
    cliBinary: normalizeProviderBinary(spawn.cliBinary, spawn.env),
  };
}

/** Environment variables that carry a provider connection: the API key or
 * token, the gateway URL and the native root that holds a CLI login or saved
 * account. A Local connection change replaces exactly these names. */
const PROVIDER_CONNECTION_ENV: Readonly<Record<string, readonly string[]>> = {
  claude: [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_USE_BEDROCK",
    "AWS_REGION",
    "AWS_PROFILE",
    "CLAUDE_CODE_USE_VERTEX",
    "ANTHROPIC_VERTEX_PROJECT_ID",
    "CLOUD_ML_REGION",
  ],
  codex: ["OPENAI_API_KEY", "CODEX_HOME", CODEX_AUTH_ENV],
  // SDK 1.5.1 prefers GROK_BUILD_API_KEY over CURSOR_API_KEY.
  cursor: ["CURSOR_API_KEY", "GROK_BUILD_API_KEY"],
};

type ClaudeCloud = { route: ClaudeRoute; region: string };

function claudeCloudFor(route: string | undefined, env: Record<string, string> | undefined): ClaudeCloud | undefined {
  if (route === "bedrock") return { route, region: resolveBedrockRegion(env?.AWS_REGION, env?.AWS_PROFILE) };
  if (route === "vertex") return { route, region: vertexRegion(env) };
}

/** A change here means the person refreshed the company cloud's sign-in. */
function claudeRouteFileSignal(route: ClaudeRoute): string {
  return route === "bedrock" ? bedrockCredentialFileSignal()
    : vertexCredentialFileSignal(readClaudeUserSettings(providerAccountProfile("claude")?.configDir ?? undefined));
}

export function agentTerritoryAuthorityIdentity(
  territory: AgentFilesystemTerritory | undefined,
): string | null {
  if (!territory) return null;
  return JSON.stringify({
    role: territory.agentRole,
    workspaceRoot: path.resolve(territory.workspaceRoot),
    designDirectory: path.resolve(territory.designDirectory),
    protectedDesignDirectories: [...territory.protectedDesignDirectories]
      .map((candidate) => path.resolve(candidate))
      .sort(),
    // Part of the authority, so a change here must invalidate a resumed session
    // exactly like a change to the protected set: the recognition inputs are
    // what decide whether that set is still complete.
    designRecognitionPaths: [...territory.designRecognitionPaths]
      .map((candidate) => path.resolve(candidate))
      .sort(),
    deniedPaths: [...territory.writeCapabilities.deniedPaths]
      .map((candidate) => path.resolve(candidate))
      .sort(),
  });
}

export function agentTerritoryIdentity(
  territory: AgentFilesystemTerritory | undefined,
): string | null {
  return agentTerritoryAuthorityIdentity(territory);
}

const MAX_ADDITIONAL_TERRITORY_ROOTS = 32;

interface ResolvedTerritorySet {
  territory: AgentFilesystemTerritory | undefined;
  /** Primary and explicitly attached Code owners. Deny-only registered
   * siblings stay out: registration is not a cross-workspace read grant. */
  contextTerritories: readonly AgentFilesystemTerritory[];
  registeredDesignAuthorityIdentity: string | null;
  contributions: readonly BoundaryTerritoryContributionSnapshot[];
  additionalRoots: readonly string[];
  additionalGitWorkspaceRoots: readonly string[];
  /** Non-fatal orientation defects observed only by unrestricted native Code.
   * They are surfaced to the provider's diagnostics but never select another
   * backend or fail admission. */
  nativeContextDiagnostics?: readonly string[];
}

export function codeTerritoryOwners(
  territories: readonly AgentFilesystemTerritory[],
): NonNullable<BoundaryRequest["codeTerritoryOwners"]> {
  const protectedByOwner = new Map<string, Set<string>>();
  for (const territory of territories) {
    const workspaceRoot = path.resolve(territory.workspaceRoot);
    const protectedDirectories =
      protectedByOwner.get(workspaceRoot) ?? new Set<string>();
    for (const candidate of territory.protectedDesignDirectories) {
      const absoluteCandidate = path.resolve(candidate);
      if (!pathInsideOrEqual(absoluteCandidate, workspaceRoot)) continue;
      protectedDirectories.add(absoluteCandidate);
    }
    if (protectedDirectories.size > 0) {
      protectedByOwner.set(workspaceRoot, protectedDirectories);
    }
  }
  return [...protectedByOwner]
    .map(([workspaceRoot, protectedDirectories]) => ({
      workspaceRoot,
      protectedDesignDirectories: [...protectedDirectories].sort(
        (left, right) => left.localeCompare(right),
      ),
    }))
    .sort((left, right) =>
      left.workspaceRoot.localeCompare(right.workspaceRoot),
    );
}

export interface RegisteredCodeTerritoryOwner {
  path: string;
  repoRoot: string;
}

function registeredOwnerRealpath(candidate: string): string | null {
  try {
    return realpathSync(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    // Permission, malformed-path, I/O, and descriptor-exhaustion failures do
    // not prove absence. Dropping that owner would make its Design tree
    // writable for this admission, so authority discovery fails closed.
    throw error;
  }
}

/** Physical local owners reachable by a host-parity code process. Worktree
 * rows and opened project roots are separate concepts in the DB; both must
 * feed the same deny union, while cloud rows name another filesystem namespace
 * and are intentionally absent. */
export function registeredCodeTerritorySnapshot(): {
  owners: RegisteredCodeTerritoryOwner[];
  workspaces: RegisteredCodeTerritoryOwner[];
} {
  const owners = new Map<string, RegisteredCodeTerritoryOwner>();
  const workspaces: RegisteredCodeTerritoryOwner[] = [];
  // Registry reads are authority discovery, not optional enrichment. Returning
  // a partial union after either query fails would silently make every omitted
  // Design root writable to a newly admitted code process.
  for (const workspace of listWorkspaces({ archived: false })) {
    if (workspace.placement === "cloud") continue;
    let repoRoot = path.resolve(workspace.repoRoot);
    const physicalRepoRoot = registeredOwnerRealpath(repoRoot);
    if (physicalRepoRoot) {
      repoRoot = physicalRepoRoot;
      owners.set(repoRoot, { path: repoRoot, repoRoot });
    } else {
      // A missing main checkout has no currently writable vnode. Resolve the
      // worktree independently below: one stale half of a workspace row must
      // not suppress the other live owner.
    }
    const workspacePath = registeredOwnerRealpath(workspace.path);
    if (workspacePath) {
      const worktree = { path: workspacePath, repoRoot };
      workspaces.push(worktree);
      owners.set(workspacePath, worktree);
    } else {
      // Stale worktree rows with no path contribute no currently reachable
      // vnode. The registry row itself was read successfully.
    }
  }
  for (const repoRoot of listKnownRepoRoots()) {
    const physicalRepoRoot = registeredOwnerRealpath(repoRoot);
    if (physicalRepoRoot) {
      owners.set(physicalRepoRoot, {
        path: physicalRepoRoot,
        repoRoot: physicalRepoRoot,
      });
    } else {
      // Stale project rows do not name a currently reachable vnode.
    }
  }
  return {
    owners: [...owners.values()].sort((left, right) =>
      left.path.localeCompare(right.path),
    ),
    workspaces: workspaces.sort((left, right) =>
      left.path.localeCompare(right.path),
    ),
  };
}

function pathInsideOrEqual(candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/** Resolve missing managed roots through their deepest physical ancestor. A
 * newly-created sibling does not exist when an older boundary is admitted, so
 * exact `realpathSync(root)` with a lexical fallback would split aliases such
 * as macOS `/var` and `/private/var` at the security boundary. */
function canonicalProspectivePath(candidate: string): string {
  const missing: string[] = [];
  let cursor = path.resolve(candidate);
  for (;;) {
    try {
      const existing = realpathSync(cursor);
      return path.join(existing, ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw error;
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/** Stable collection-level subtraction for local actors. These parents
 * exist independently of the workspace registry, so a future sibling is
 * already read-only to every admitted boundary before Git creates it. */
export function protectedManagedWorkspaceDirectories(): string[] {
  return [worktreesRoot(), designWorktreesRoot(), legacyWorktreesRoot()]
    .map(canonicalProspectivePath)
    .filter((candidate, index, all) => all.indexOf(candidate) === index)
    .sort((left, right) => left.localeCompare(right));
}

export function isProtectedManagedWorkspacePath(
  candidate: string,
  protectedDirectories: readonly string[] = protectedManagedWorkspaceDirectories(),
): boolean {
  const canonical = canonicalProspectivePath(candidate);
  return protectedDirectories.some((directory) =>
    pathInsideOrEqual(canonical, directory),
  );
}

function pathsOverlap(left: string, right: string): boolean {
  return pathInsideOrEqual(left, right) || pathInsideOrEqual(right, left);
}

function territoryForGrants(
  territory: AgentFilesystemTerritory | undefined,
  grants: readonly string[],
): AgentFilesystemTerritory | undefined {
  if (!territory) return undefined;
  const overlapsGrant = (candidate: string) =>
    grants.some((grant) => pathsOverlap(candidate, grant));
  const protectedDesignDirectories = territory.protectedDesignDirectories
    .filter(overlapsGrant)
    .map((candidate) => path.resolve(candidate))
    .sort();
  if (protectedDesignDirectories.length === 0) return undefined;
  const deniedPaths = territory.writeCapabilities.deniedPaths
    .filter(overlapsGrant)
    .map((candidate) => path.resolve(candidate))
    .sort();
  const active = protectedDesignDirectories.includes(
    path.resolve(territory.designDirectory),
  )
    ? path.resolve(territory.designDirectory)
    : protectedDesignDirectories[0]!;
  return {
    ...territory,
    designDirectory: active,
    protectedDesignDirectories: [...new Set(protectedDesignDirectories)],
    // Filtered by the same grant test as everything else. Carrying this list
    // through unfiltered would deny paths belonging to an owner the user did not
    // authorize for this session.
    designRecognitionPaths: [
      ...new Set(
        territory.designRecognitionPaths
          .filter(overlapsGrant)
          .map((candidate) => path.resolve(candidate)),
      ),
    ].sort(),
    writeCapabilities: {
      ...territory.writeCapabilities,
      deniedPaths: [...new Set(deniedPaths)],
    },
  };
}

export function mergeCodeAgentTerritories(
  workspaceRoot: string,
  primary: AgentFilesystemTerritory | undefined,
  additions: readonly AgentFilesystemTerritory[],
): AgentFilesystemTerritory | undefined {
  if (primary && additions.length === 0) return primary;
  const first = primary ?? additions[0];
  if (!first) return undefined;
  return {
    ...first,
    workspaceRoot,
    designDirectory: primary?.designDirectory ?? first.designDirectory,
    protectedDesignDirectories: [
      ...new Set(
        [primary, ...additions]
          .filter((entry): entry is AgentFilesystemTerritory => Boolean(entry))
          .flatMap((entry) => entry.protectedDesignDirectories)
          .map((candidate) => path.resolve(candidate)),
      ),
    ].sort(),
    // Unioned, not inherited from `first`: a secondary Git owner brings its own
    // `.zeros` settings directory and canvas markers, and spreading only the
    // primary's would leave that owner's Design folders de-registerable.
    designRecognitionPaths: [
      ...new Set(
        [primary, ...additions]
          .filter((entry): entry is AgentFilesystemTerritory => Boolean(entry))
          .flatMap((entry) => entry.designRecognitionPaths)
          .map((candidate) => path.resolve(candidate)),
      ),
    ].sort(),
    writeCapabilities: {
      workspace: "write",
      deniedPaths: [
        ...new Set(
          [primary, ...additions]
            .filter((entry): entry is AgentFilesystemTerritory =>
              Boolean(entry),
            )
            .flatMap((entry) => entry.writeCapabilities.deniedPaths)
            .map((candidate) => path.resolve(candidate)),
        ),
      ].sort(),
    },
  };
}

/** Identity of the filesystem subtraction itself, independent of which
 * workspace is the current process cwd. Repository tasks use this app-wide
 * value so an external owner change can retire them even when no chat session
 * exists to compare against. */
export function codeAgentWriteAuthorityIdentity(
  territory: AgentFilesystemTerritory | undefined,
): string | null {
  if (!territory) return null;
  return JSON.stringify({
    protectedDesignDirectories: [...territory.protectedDesignDirectories]
      .map((candidate) => path.resolve(candidate))
      .sort(),
    designRecognitionPaths: [...territory.designRecognitionPaths]
      .map((candidate) => path.resolve(candidate))
      .sort(),
    deniedPaths: [...territory.writeCapabilities.deniedPaths]
      .map((candidate) => path.resolve(candidate))
      .sort(),
  });
}

/** Pure snapshot of the Design subtraction shared by every local repository
 * task. Registry failures and invalid owners propagate: a partial identity
 * would make an old boundary look current and reopen writes. */
export async function previewRegisteredCodeWriteAuthorityIdentity(): Promise<
  string | null
> {
  const protectedWorkspaceDirectories = protectedManagedWorkspaceDirectories();
  const owners = registeredCodeTerritorySnapshot().owners.filter(
    (owner) =>
      !isProtectedManagedWorkspacePath(
        owner.path,
        protectedWorkspaceDirectories,
      ),
  );
  const territories: AgentFilesystemTerritory[] = [];
  for (const owner of owners) {
    const territory = await previewCodeAgentTerritory({
      cwd: owner.path,
      workspaceRoot: owner.path,
      repoRoot: owner.repoRoot,
    });
    if (territory) territories.push(territory);
  }
  const merged = mergeCodeAgentTerritories(
    owners[0]?.path ?? path.parse(process.cwd()).root,
    undefined,
    territories,
  );
  return codeAgentWriteAuthorityIdentity(merged);
}

async function canonicalAdditionalTerritoryRoots(
  candidates: readonly string[],
): Promise<string[]> {
  if (candidates.length > MAX_ADDITIONAL_TERRITORY_ROOTS) {
    throw new Error(
      `At most ${MAX_ADDITIONAL_TERRITORY_ROOTS} additional directories may be attached to one agent.`,
    );
  }
  const roots: string[] = [];
  for (const raw of candidates) {
    if (!path.isAbsolute(raw) || raw.includes("\0")) {
      throw new Error(
        "Additional directories must be absolute filesystem paths.",
      );
    }
    const lexical = path.resolve(raw);
    let canonical = lexical;
    try {
      const metadata = await fsp.lstat(lexical);
      if (!metadata.isDirectory()) {
        throw new Error("An additional directory is not a directory.");
      }
      canonical = await fsp.realpath(lexical);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // The normal provider contract permits a user-authorized future path.
      // It has no existing Design authority to discover yet; the immutable
      // boundary still grants only this exact prospective lexical location.
    }
    roots.push(canonical);
  }
  return [...new Set(roots)].sort((left, right) => left.localeCompare(right));
}

/** Every agent spawn must carry an
 *  explicit, non-empty cwd. The earlier silent fallback to engine
 *  projectRoot caused chats labelled with one project in the UI to spawn agents
 *  in the Zeros source tree because cwd resolution invisibly fell
 *  through. Validating here turns the bug into a surfaceable failure
 *  that routes through the existing error pill.
 *
 *  Callers may also pass a
 *  `workspaceId` instead of (or in addition to) `cwd`. If provided and
 *  the workspace is known to ~/.zeros/state.db, the resolved
 *  worktree path is used. Provided `cwd` still wins when both are set
 *  — the renderer is the source of truth for the *current* path even
 *  if the workspace record is stale.
 */
// Exported for unit testing — the function is not part of the public
// gateway API but tests want to verify the three-branch resolution path
// (cwd wins / workspaceId resolves / both missing throws) without
// spinning up adapters.
/** Resolve a workspaceId to its CURRENT on-disk path, but ONLY if that path
 *  still exists — so a stale/archived record never spawns the agent in a
 *  nonexistent cwd. Returns null on any miss (unknown id, empty/missing path). */
function resolveExistingWorkspacePath(workspaceId: string): string | null {
  try {
    const ws = getWorkspaceById(workspaceId);
    if (ws && ws.path && ws.path.length > 0 && existsSync(ws.path)) {
      return ws.path;
    }
  } catch {
    /* unknown id / DB error — fall through to null */
  }
  return null;
}

export function resolveAgentCwd(
  cwd: string | undefined,
  stage: "newSession" | "loadSession" | "forkSession",
  workspaceId?: string,
): string {
  // Prefer explicit cwd when supplied — the renderer knows where the
  // user is right now.
  if (typeof cwd === "string" && cwd.length > 0) {
    // Validate that the folder still exists before handing it to an
    // adapter. A chat bound to a worktree that was since deleted,
    // archived, or renamed would otherwise spawn the CLI with a
    // nonexistent cwd. Node's child_process surfaces that as an ENOENT
    // error event that is indistinguishable from a missing binary, so
    // buildSpawnFailure mislabelled it "<cli> is not installed or not
    // on $PATH" — telling the user to reinstall a CLI that is in fact
    // installed. Fail loud and specific instead so they can re-bind.
    if (existsSync(cwd)) return cwd;
    // The cwd is stale: the chat's folder was deleted/renamed, OR the worktree
    // was archived and RESTORED to a different on-disk path. Before failing,
    // self-heal through the workspaceId — a restored worktree keeps its id but
    // may sit at a new path. (Restore normally rebinds chats to the new folder,
    // so this is a belt-and-suspenders net for a stale tab snapshot or an
    // out-of-band move that still reaches here with the old cwd.)
    if (workspaceId) {
      const healed = resolveExistingWorkspacePath(workspaceId);
      if (healed) {
        console.warn(
          `[gateway] chat cwd no longer exists (${cwd}); self-healing to ` +
            `workspace ${workspaceId} at ${healed}`,
        );
        return healed;
      }
    }
    throw new AgentFailureError({
      kind: "protocol-error",
      message:
        `Agent cannot spawn: the chat's folder no longer exists on disk ` +
        `(${cwd}). It may have been deleted, archived, or renamed — ` +
        `re-bind the chat to an existing folder.`,
      stage,
    });
  }
  // No cwd was passed — resolve from the workspaceId instead. E.5: only trust
  // the stored path if it still exists on disk; an archived/deleted worktree's
  // stale path must fail loud rather than spawn the agent in the wrong place.
  if (workspaceId) {
    const fromWs = resolveExistingWorkspacePath(workspaceId);
    if (fromWs) return fromWs;
  }
  throw new AgentFailureError({
    kind: "protocol-error",
    message:
      `Agent cannot spawn: chat has no project folder bound. ` +
      `Set the chat's folder before starting a session.`,
    stage,
  });
}

/** Refreshable account catalogs own their TTL inside the adapter. Consult its
 * cheap snapshot on an active read even after the first answer; caching that
 * answer forever here would hide both expiry and model-rejection refreshes. */
export function shouldRepollInitialize(init: InitializeResponse): boolean {
  const meta = init._meta;
  return (
    !!meta?.modelsDynamic &&
    (meta.modelsAccountScoped === true || !(Array.isArray(meta.models) && meta.models.length > 0))
  );
}

/** Resolve the active Design subtree for a Code actor at admission time.
 * Missing Design content means there is no territory to describe yet. Existing
 * targets are validated segment-by-segment without following symlinks, then
 * every recognized real subtree is attached to the session's semantic
 * territory. The shared checkout receives no ACL or sparse-checkout rewrite. */
async function canonicalTerritoryWorkspaceRoot(opts: {
  cwd: string;
  workspaceRoot?: string;
}): Promise<string> {
  const cwd = path.resolve(opts.cwd);
  let root: string;
  if (opts.workspaceRoot) {
    root = path.resolve(opts.workspaceRoot);
  } else {
    try {
      const { stdout } = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
      root = path.resolve(stdout.trim());
    } catch {
      root = cwd;
    }
  }
  // macOS exposes the same temporary-directory vnode through both `/var` and
  // `/private/var`. Git reports the physical spelling while callers can retain
  // the lexical spelling returned by `os.tmpdir()`. Compare physical paths so
  // an ordinary code-only admission is not rejected as cross-workspace merely
  // because the two names alias the same directory. Resolve only through the
  // deepest existing ancestor because the normal provider contract also lets
  // a user authorize a future additional directory. Keep an explicitly named
  // root lexical so the Design-bearing path qualification below can still
  // reject user-supplied symlink/case aliases; a Git-derived root is already a
  // discovery result and is returned canonically.
  const physicalRoot = canonicalProspectivePath(root);
  const physicalCwd = canonicalProspectivePath(cwd);
  const relative = path.relative(physicalRoot, physicalCwd);
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("The agent cwd is outside its canonical workspace.");
  }
  return opts.workspaceRoot ? root : physicalRoot;
}

async function gitWorkspaceOwner(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
    const owner = stdout.trim();
    return owner ? path.resolve(owner) : null;
  } catch {
    return null;
  }
}

/** ZSR profiles are keyed by physical absolute paths. Refuse a contained
 * Design session (and qualified cloud boundary) reached through a symlink or
 * case alias instead of assuming every policy backend canonicalizes allow and
 * deny rules identically. Native local Code never calls this validator. */
async function assertCanonicalTerritoryPaths(
  workspaceRoot: string,
  cwd: string,
): Promise<void> {
  const lexicalCwd = path.resolve(cwd);
  const [physicalRoot, physicalCwd] = await Promise.all([
    fsp.realpath(workspaceRoot),
    fsp.realpath(lexicalCwd),
  ]);
  if (physicalRoot !== workspaceRoot || physicalCwd !== lexicalCwd) {
    throw new Error(
      "Design containment requires the canonical physical workspace and cwd paths; " +
        "reopen this workspace without a symlink or case alias.",
    );
  }
}

async function buildCodeAgentTerritory(opts: {
  cwd: string;
  workspaceRoot?: string;
  repoRoot?: string;
  reserveManagedDefault?: boolean;
}): Promise<AgentFilesystemTerritory | undefined> {
  const workspaceRoot = await canonicalTerritoryWorkspaceRoot(opts);
  const repoRoot = path.resolve(opts.repoRoot ?? workspaceRoot);
  const pointer = await resolveDesignDirectoryPointerState({
    repoRoot,
    workspacePath: workspaceRoot,
  });
  if (!pointer.valid) {
    throw new Error(
      pointer.error ??
        "The configured Design directory is not a safe repo-relative path.",
    );
  }
  // Engine memory of what previous admissions protected here. Both repository
  // evidence sources — the marker in Git and the `[design] directory` pointer
  // — can change through ordinary Git, so sticky recognition keeps an existing
  // live Design root protected across that transition.
  const sticky = [
    ...new Set(await stickyRecognizedDesignDirectories(workspaceRoot)),
  ].sort((left, right) => left.localeCompare(right));
  // Publication happens only after the complete territory has been validated.
  // Priming before the existence check could turn a failed admission into
  // shared mutable registry state. The sticky names go in so the ACTIVE Design
  // name and the protected set are resolved from one universe.
  const designName = await previewDesignDirectoryForEnter(
    { path: workspaceRoot, repoRoot },
    { additionalRecognized: sticky },
  );
  const designDirectory = path.join(workspaceRoot, ...designName.split("/"));
  const recognized = [
    ...new Set([
      ...(await discoverDesignDirectories(workspaceRoot)),
      ...sticky,
    ]),
  ].sort((left, right) => left.localeCompare(right));
  const hasExistingOrRecognizedDesign =
    existsSync(designDirectory) || recognized.length > 0;
  const cwdOwner = await gitWorkspaceOwner(opts.cwd);
  // Managed Git workspaces reserve their prospective default before a Code
  // provider starts. That makes first-time Design initialization a pure UI
  // view change: every already-running Code session was admitted with the same
  // read-only subtraction. Neutral provider probe roots and unmanaged/aliased
  // folders remain untouched.
  const reserveManagedDefault =
    !hasExistingOrRecognizedDesign &&
    !pointer.configured &&
    opts.reserveManagedDefault !== false &&
    opts.repoRoot !== undefined &&
    cwdOwner === workspaceRoot;

  // A caller-provided outer workspace cannot erase a more-specific Git
  // owner's Design policy. Git treats nested repositories/submodules as
  // separate control planes, and the outer index does not enumerate their
  // markers. Refuse the ambiguous bind whenever either owner carries Design
  // authority; the chat must be rebound to the exact owner so settings, Git
  // metadata, and the protected subtree are resolved as one unit. Preserve
  // historical behavior for genuinely code-only nested folders.
  if (cwdOwner && cwdOwner !== workspaceRoot) {
    const nestedPointer = await resolveDesignDirectoryPointerState({
      repoRoot: cwdOwner,
      workspacePath: cwdOwner,
    });
    const nestedRecognized = await discoverDesignDirectories(cwdOwner);
    const nestedTarget = path.join(
      cwdOwner,
      ...nestedPointer.directory.split("/"),
    );
    const nestedHasDesign =
      nestedPointer.configured ||
      existsSync(nestedTarget) ||
      nestedRecognized.length > 0;
    if (
      hasExistingOrRecognizedDesign ||
      pointer.configured ||
      nestedHasDesign
    ) {
      await assertCanonicalTerritoryPaths(workspaceRoot, opts.cwd);
      throw new Error(
        "The agent cwd belongs to a nested Git owner that differs from the " +
          "declared workspace; bind the chat to that exact repository before " +
          "starting a Code agent with Design context.",
      );
    }
  }
  if (
    !hasExistingOrRecognizedDesign &&
    !pointer.configured &&
    !reserveManagedDefault
  ) {
    return undefined;
  }

  await assertCanonicalTerritoryPaths(workspaceRoot, opts.cwd);

  const protectedDesignNames = [
    ...new Set([
      designName,
      ...(pointer.configured ? [pointer.directory] : []),
      ...recognized,
    ]),
  ];
  const protectedDesignDirectories: string[] = [];
  let verifiedActiveName = designName;
  for (const candidate of protectedDesignNames) {
    const candidatePath = path.join(workspaceRoot, ...candidate.split("/"));
    if (!existsSync(candidatePath)) {
      if (recognized.includes(candidate)) {
        throw new Error(
          `The recognized Design folder "${candidate}" is missing from this checkout; ` +
            "finish or revert the filesystem/Git transition before starting a code agent.",
        );
      }
      if (
        candidate === designName &&
        (pointer.configured || reserveManagedDefault)
      ) {
        await assertSafeProspectiveDesignDirectory(workspaceRoot, candidate);
        protectedDesignDirectories.push(candidatePath);
        continue;
      }
      throw new Error(
        `The active Design folder "${candidate}" is missing from this checkout.`,
      );
    }
    const verified = await resolveDesignDirForLock(workspaceRoot, candidate);
    await assertDesignDirHasNoHardlinkAliases(workspaceRoot, verified);
    if (candidate === designName) verifiedActiveName = verified;
    protectedDesignDirectories.push(
      path.join(workspaceRoot, ...verified.split("/")),
    );
  }

  // Recognition inputs stay explicit for lifecycle comparison, but they are
  // ordinary repository content. Code actors retain normal Git and settings
  // authority. The Design roots remain live and readable, while native staging,
  // committing, pulling, hooks, and worktree commands behave exactly as they
  // do outside Design view.
  const designRecognitionPaths = [
    path.dirname(repoSettingsPath(workspaceRoot)),
    ...(repoRoot !== workspaceRoot
      ? [path.dirname(repoLocalSettingsPath(repoRoot))]
      : []),
    ...protectedDesignDirectories.map((directory) =>
      path.join(directory, DESIGN_CANVAS_FILE),
    ),
  ];
  const deniedPaths = [
    ...protectedDesignDirectories,
    ...DESIGN_METADATA_PROTECTED_PATHS.map((file) =>
      path.join(workspaceRoot, file),
    ),
  ];
  designRecognitionPaths.push(
    ...DESIGN_METADATA_PROTECTED_PATHS.map((file) =>
      path.join(workspaceRoot, file),
    ),
  );
  return {
    agentRole: "code",
    workspaceRoot,
    designDirectory: path.join(workspaceRoot, ...verifiedActiveName.split("/")),
    protectedDesignDirectories: [...protectedDesignDirectories].sort(),
    designRecognitionPaths: [
      ...new Set(designRecognitionPaths.map((entry) => path.resolve(entry))),
    ].sort(),
    writeCapabilities: {
      workspace: "write",
      deniedPaths: [
        ...new Set(deniedPaths.map((candidate) => path.resolve(candidate))),
      ].sort(),
    },
  };
}

/** Pure authority preview for lifecycle invalidations. It validates the same
 * real tree and hard-link precondition as admission, but does not publish a
 * pointer or mutate shared filesystem permissions. */
export async function previewCodeAgentTerritory(opts: {
  cwd: string;
  workspaceRoot?: string;
  repoRoot?: string;
  reserveManagedDefault?: boolean;
}): Promise<AgentFilesystemTerritory | undefined> {
  return buildCodeAgentTerritory(opts);
}

export async function resolveCodeAgentTerritory(opts: {
  cwd: string;
  workspaceRoot?: string;
  repoRoot?: string;
  reserveManagedDefault?: boolean;
}): Promise<AgentFilesystemTerritory | undefined> {
  let territory = await buildCodeAgentTerritory(opts);
  if (!territory) return undefined;
  const absentProtectedDirectories =
    territory.protectedDesignDirectories.filter(
      (candidate) => !existsSync(candidate),
    );
  for (const candidate of absentProtectedDirectories) {
    const relative = path
      .relative(territory.workspaceRoot, candidate)
      .split(path.sep)
      .join("/");
    await reserveProspectiveDesignDirectory(territory.workspaceRoot, relative);
  }
  // Reservation changes the path from prospective authority to a real vnode.
  // Re-run every recognition, canonicalization, hard-link and Git-metadata
  // check against that exact tree before publishing it or starting a provider.
  if (absentProtectedDirectories.length > 0) {
    territory = await buildCodeAgentTerritory(opts);
    if (!territory) {
      throw new Error(
        "The Design territory disappeared while its isolation lease was established.",
      );
    }
  }
  const activeName = path
    .relative(territory.workspaceRoot, territory.designDirectory)
    .split(path.sep)
    .join("/");
  primeDesignDirectoryName(territory.workspaceRoot, activeName);
  // Remember what this admission actually protected, so a later session still
  // protects it after the repository evidence is edited away. Only the resolve
  // path records — a preview must leave engine state alone — and the store drops
  // names whose directory no longer exists, so this cannot accumulate demands for
  // folders the user has deleted.
  await rememberRecognizedDesignDirectories(
    territory.workspaceRoot,
    territory.protectedDesignDirectories.map((directory) =>
      path
        .relative(territory!.workspaceRoot, directory)
        .split(path.sep)
        .join("/"),
    ),
  );
  return territory;
}

interface NativeCodeContextResolution {
  territory?: AgentFilesystemTerritory;
  diagnostics: string[];
}

/** Resolve Design *orientation* for unrestricted local Code. This deliberately
 * does not canonicalize paths, reserve directories, inspect hard links, or
 * claim a filesystem boundary. Local Code only needs a
 * precise behavioral instruction; security-grade resolution belongs to ZSR
 * Design admission (and the qualified cloud boundary).
 *
 * Every failure is downgraded to a diagnostic so a damaged Design pointer can
 * never select another execution backend or prevent ordinary native coding. */
async function resolveNativeCodeContextTerritory(opts: {
  cwd: string;
  workspaceRoot?: string;
  repoRoot?: string;
}): Promise<NativeCodeContextResolution> {
  const cwd = path.resolve(opts.cwd);
  const workspaceRoot = path.resolve(
    opts.workspaceRoot ?? (await gitWorkspaceOwner(cwd)) ?? cwd,
  );
  const repoRoot = path.resolve(opts.repoRoot ?? workspaceRoot);
  const diagnostics: string[] = [];

  let pointer:
    | Awaited<ReturnType<typeof resolveDesignDirectoryPointerState>>
    | undefined;
  try {
    pointer = await resolveDesignDirectoryPointerState({
      repoRoot,
      workspacePath: workspaceRoot,
    });
    if (!pointer.valid) {
      diagnostics.push(
        "The configured Design directory is invalid; fix [design].directory in Settings.",
      );
    }
  } catch (error) {
    diagnostics.push(
      `The Design directory setting could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  let recognized: string[] = [];
  try {
    recognized = await discoverDesignDirectories(workspaceRoot);
  } catch (error) {
    diagnostics.push(
      `Recognized Design directories could not be enumerated: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const registeredName = designDirectoryNameFor(workspaceRoot);
  const protectedNames = new Set(recognized);
  if (pointer?.valid && pointer.configured) {
    protectedNames.add(pointer.directory);
  }
  // A primed registry value is the Design surface's already-resolved active
  // identity. Keep it even when Git/settings are changing concurrently; this
  // is an instruction snapshot, not an immutable authority lease.
  if (
    registeredName !== DEFAULT_DESIGN_DIRECTORY_NAME ||
    existsSync(path.join(workspaceRoot, registeredName, DESIGN_CANVAS_FILE))
  ) {
    protectedNames.add(registeredName);
  }
  if (
    protectedNames.size === 0 &&
    !existsSync(path.join(workspaceRoot, DESIGN_METADATA_ROOT))
  ) {
    return { diagnostics };
  }

  const sortedNames = [...protectedNames].sort((left, right) =>
    left.localeCompare(right),
  );
  const activeName =
    (pointer?.valid && pointer.configured
      ? pointer.directory
      : sortedNames.includes(registeredName)
        ? registeredName
        : sortedNames.length === 1
          ? sortedNames[0]
          : undefined) ??
    sortedNames[0] ??
    registeredName;
  if (
    !pointer?.configured &&
    !sortedNames.includes(registeredName) &&
    sortedNames.length > 1
  ) {
    diagnostics.push(
      "Several Design directories are recognized but no active pointer is selected; all were marked read-only in the Code instruction.",
    );
  }

  const protectedDesignDirectories = sortedNames.map((name) =>
    path.join(workspaceRoot, ...name.split("/")),
  );
  const metadataPaths = DESIGN_METADATA_PROTECTED_PATHS.map((file) =>
    path.join(workspaceRoot, file),
  );
  return {
    diagnostics,
    territory: {
      agentRole: "code",
      workspaceRoot,
      designDirectory: path.join(workspaceRoot, ...activeName.split("/")),
      protectedDesignDirectories,
      designRecognitionPaths: [
        ...metadataPaths,
        path.dirname(repoSettingsPath(workspaceRoot)),
        ...(repoRoot !== workspaceRoot
          ? [path.dirname(repoLocalSettingsPath(repoRoot))]
          : []),
        ...protectedDesignDirectories.map((directory) =>
          path.join(directory, DESIGN_CANVAS_FILE),
        ),
      ],
      writeCapabilities: {
        workspace: "write",
        deniedPaths: [...protectedDesignDirectories, ...metadataPaths],
      },
    },
  };
}

/** TTL on the listAgents result cache. Short enough that an
 *  install/login change shows up within seconds; long enough to
 *  absorb the typical 5-10 renderer-churn calls/second that hit
 *  this code path. force-refresh (via refreshRegistry) bypasses. */
const LIST_AGENTS_FRESHNESS_MS = 5_000;

// Account details (provider / plan / org / email) are far more expensive to
// fetch than the install/auth/version probes — each can spawn a short-lived
// child (Claude SDK query / Codex app-server). Cache them well past the
// listAgents freshness window so the hot path never re-pays it; the Providers
// panel's Refresh clears this cache (refreshRegistry) to force a re-fetch.
const ACCOUNT_INFO_TTL_MS = 10 * 60_000;
/** The chat's tools row for an organization-owned Local chat that started
 * without its organization's and Myself servers (D41, D91). */
const ORGANIZATION_MCP_UNAVAILABLE: UnavailableMcpServer = {
  name: "Organization and Myself servers",
  detail: "Zeros couldn't load your organization's and Myself servers, so this chat started with This computer's only. Check you're online and signed in, then start a new chat.",
};
/** The same row when GitHub didn't confirm access to the chat's repository,
 * which the organization's servers resolve for (B11). */
const ORGANIZATION_MCP_NO_GITHUB_ACCESS: UnavailableMcpServer = {
  name: ORGANIZATION_MCP_UNAVAILABLE.name,
  detail: "GitHub couldn't confirm your access to this repository, so this chat started with This computer's servers only. Check Settings → GitHub, then start a new chat.",
};

/** Stamp the resolved worktree path into the spawn env as `ZEROS_WORKTREE_PATH`
 *  — the same idiomatic signal Zeros already sets for terminals and git hooks
 *  (pty/shell-setup.ts, git/setup-hooks.ts). It is the AUTHORITATIVE cwd, so it
 *  is applied LAST (wins over any repo `settings.toml` / caller value). Lets
 *  scripts/hooks the agent runs learn which worktree they're in. */
function withWorktreeEnv(
  env: Record<string, string> | undefined,
  cwd: string,
): Record<string, string> {
  return { ...(env ?? {}), ZEROS_WORKTREE_PATH: cwd };
}

/** Stamp `ZEROS_TARGET_BRANCH` — the ref the first-turn instruction tells the
 *  agent to diff against and open PRs onto (parseInstructionCtx reads it; the
 *  preamble otherwise falls back to a literal "origin/main", wrong for any
 *  repo whose base isn't main or whose remote isn't origin). Resolution lives
 *  in git/target-branch.ts (workspace row + configured `git.remote`). A
 *  caller/settings-provided value wins (tests, overrides); plain-folder chats
 *  (no workspaceId) are untouched. */
async function withTargetBranchEnv(
  env: Record<string, string>,
  workspaceId: string | undefined,
): Promise<Record<string, string>> {
  if (!workspaceId || env.ZEROS_TARGET_BRANCH?.trim()) return env;
  const targetRef = await resolveWorkspaceTargetRef(workspaceId);
  if (!targetRef) return env;
  return { ...env, ZEROS_TARGET_BRANCH: targetRef };
}

/** Add an error row for each configured server the execution started
 * without. A provider row with the same name wins. */
function withUnavailableMcp<T extends SessionToolsSnapshot | SessionToolsInventorySnapshot>(
  snapshot: T,
  unavailable: readonly UnavailableMcpServer[] | undefined,
): T {
  if (!unavailable?.length) return snapshot;
  const add = <E extends { name: string }>(entries: readonly E[]): (E | SessionToolInventoryEntry)[] => {
    const reported = new Set(entries.map((entry) => entry.name));
    const rows = unavailable
      .filter((server) => !reported.has(server.name))
      .map((server): SessionToolInventoryEntry => ({
        id: `unavailable:${createHash("sha256").update(server.name).digest("hex")}`,
        name: server.name.slice(0, 512),
        status: "error",
        detail: server.detail.slice(0, 1000),
      }));
    return [...entries, ...rows].slice(0, 1000);
  };
  const groups = "groups" in snapshot ? snapshot.groups : undefined;
  return {
    ...snapshot,
    entries: add(snapshot.entries),
    ...(groups ? { groups: groups.map((group) => group.kind === "mcp" ? { ...group, entries: add(group.entries) } : group) } : {}),
  };
}

/** How providers may spell a server's name in their tool list. */
const labelKey = (name: string) => name.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();

/** The chat's servers that run under a generated name show their label,
 * "Linear · Acme" or "Linear · This computer" (D21, D49). */
function withMcpLabels(
  snapshot: SessionToolsInventorySnapshot,
  labels: ReadonlyMap<string, string> | undefined,
): SessionToolsInventorySnapshot {
  if (!labels?.size || !snapshot.groups) return snapshot;
  // A provider's spelling of a labeled name counts only when it can mean that
  // one server: one labeled name and one listed server spell to it.
  const count = (keys: Iterable<string>) => {
    const counts = new Map<string, number>();
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    return counts;
  };
  const labeledKeys = count([...labels.keys()].map(labelKey));
  const byKey = new Map([...labels].map(([name, label]) => [labelKey(name), label]));
  return {
    ...snapshot,
    groups: snapshot.groups.map((group) => {
      if (group.kind !== "mcp") return group;
      const listedKeys = count(group.entries.map((entry) => labelKey(entry.name)));
      return {
        ...group,
        entries: group.entries.map((entry) => {
          if (entry.source === "local") return entry;
          const key = labelKey(entry.name);
          const label = labels.get(entry.name)
            ?? (labeledKeys.get(key) === 1 && listedKeys.get(key) === 1 ? byKey.get(key) : undefined);
          return label ? { ...entry, label } : entry;
        }),
      };
    }),
  };
}

/** Cursor reports no MCP connection status. An engine-hosted server that
 * served its tool list to this execution's provider connected. A status the
 * provider reported, and rows from its own settings, stay as they are. */
function withListedMcp(
  snapshot: SessionToolsInventorySnapshot,
  listed: readonly string[],
): SessionToolsInventorySnapshot {
  if (!listed.length || !snapshot.groups) return snapshot;
  const names = new Set(listed);
  const detail = "The agent loaded this server's tools in this chat.";
  const confirmed = new Set<string>();
  const groups = snapshot.groups.map((group) =>
    group.kind !== "mcp"
      ? group
      : {
          ...group,
          entries: group.entries.map((entry): SessionToolInventoryEntry => {
            if (entry.status !== "unverified" || entry.source === "local" || !names.has(entry.name)) return entry;
            confirmed.add(entry.id);
            return { ...entry, status: "connected", detail };
          }),
        },
  );
  return {
    ...snapshot,
    // The flat list has no "unverified", so its row follows the grouped one.
    entries: snapshot.entries.map((entry) => confirmed.has(entry.id) ? { ...entry, status: "connected", detail } : entry),
    groups,
  };
}

export interface NewAgentSessionOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** When supplied, resolved against ~/.zeros/state.db. Explicit cwd wins. */
  workspaceId?: string;
  /** Durable Zeros conversation identity owning optional product tools. */
  conversationId?: string;
  /** Optional provider CLI override from Settings. */
  cliBinary?: string;
  /** Publish the engine-owned route before adapter.newSession can emit. */
  onExecutionCreated?: (executionId: string) => void;
  /** Cancel queued admission when its owning conversation disappears. */
  admissionSignal?: AbortSignal;
}

type LocalPromptReservation = {
  kind: "reserved";
  settled: Promise<void>;
  release: () => void;
};

/** The Tools list id of a server Used in leaves out here: stable, and never a running server's (U6). */
const mcpOffHereId = (name: string) => `excluded:${createHash("sha256").update(name).digest("hex")}`;

export class AgentGateway {
  private readonly projectRoot: string;
  private readonly events: AgentGatewayEvents;
  private readonly executionBoundary: ExecutionBoundary;
  private readonly previewGatewayFactory: BoundaryPreviewGatewayFactory;
  private readonly sessionTools: AgentSessionToolRegistry;
  private readonly personAnswersPermissions: boolean;
  private readonly hostPolicy: AgentHostPolicy | undefined;
  private readonly localRuntimeIdle: AgentGatewayOptions["localRuntimeIdle"];
  private readonly localRuntimeClocks: AgentGatewayOptions["localRuntimeClocks"];
  private readonly cursorHost: AgentGatewayOptions["cursorHost"];

  /** The raw MCP registry (may hold dupes; deduped into the view below). */
  private readonly mcpServers: McpServerRegistration[] = [];
  /** Deduped, SHARED view handed by reference to every adapter's
   *  `ctx.mcpServers`. All three adapters read `ctx.mcpServers` LAZILY at
   *  session-build time, so mutating this array in place (setMcpServers →
   *  refreshMcpView) makes the NEXT session each agent starts pick up registry
   *  changes without an app restart — live sessions keep the options they were
   *  already built with. */
  private readonly mcpServersView: McpServerRegistration[] = [];
  private readonly adapters = new Map<string, AgentAdapter>();
  private readonly executionToAgent = new Map<string, string>();
  private readonly executionAuthFingerprint = new Map<string, string>();
  /** Local admission inputs, so a changed provider connection is re-derived
   * for a live execution exactly as its spawn derived it. Cloud executions
   * keep their admitted credential and never have an entry. */
  private readonly executionConnectionSources = new Map<
    string,
    {
      cwd: string;
      mainRepoRoot?: string;
      env: Record<string, string>;
      cliBinary?: string;
    }
  >();
  /** In-flight connection adoption per execution; concurrent callers join. */
  private readonly connectionAdoptions = new Map<
    string,
    Promise<string | undefined>
  >();
  private readonly localPromptReservations = new Map<string, LocalPromptReservation>();
  /** Stop belongs to each accepted send, including time spent adopting a
   * connection before the adapter has a native session to cancel. */
  private readonly promptCancellations = new Map<string, Set<AbortController>>();
  /** Actor identity is fixed at admission and independent of workspace view. */
  private readonly executionToActor = new Map<
    string,
    Extract<ExecutionBoundaryActor, "agent-code" | "design-agent">
  >();
  /** Track which workspace each session belongs
   *  to so adapter callbacks can look it up (e.g. for the background-
   *  rename hook in follow-up C). Sessions without a workspaceId
   *  (chats spawned from a plain folder) simply have no entry here. */
  private readonly executionToWorkspace = new Map<string, string>();
  /** Resolved cwd (worktree path) per session — so `prompt()` can tell an
   *  agent that doesn't self-report its cwd where it is. Set at
   *  newSession/loadSession, cleared on endSession/dispose. */
  private readonly executionToCwd = new Map<string, string>();
  /** Primary lifecycle ownership survives route revocation until all teardown
   * stages succeed. Archive can retry an unproven execution without treating
   * an attached directory as ownership of another workspace's session. */
  private readonly executionOwnership = new Map<
    string,
    { agentId: string; workspaceId?: string; cwd?: string }
  >();
  private readonly sessionRetirements = new Map<string, Promise<void>>();
  private readonly failedBoundaryPreparations = new Set<string>();
  /** Immutable Design boundary captured when the session is admitted. A null
   * entry is intentional: if a Design directory appears or the pointer moves
   * later, the session must be rebuilt rather than silently gaining a new
   * authority map. */
  private readonly executionToDesignDirectory = new Map<
    string,
    string | null
  >();
  /** Canonical serialized write map captured at admission. The engine uses
   * this to decide whether an external settings/Git event changed authority
   * and therefore requires session retirement. */
  private readonly executionToTerritoryIdentity = new Map<
    string,
    string | null
  >();
  /** Per-owner slices of a multi-root territory. The merged identity above is
   * useful for diagnostics; these slices are what make a Design transition in
   * an attached workspace invalidate the otherwise unrelated primary cwd. */
  private readonly executionToTerritoryContributions = new Map<
    string,
    readonly BoundaryTerritoryContributionSnapshot[]
  >();
  /** Behavioral Design context carried by each live Code conversation. Unlike
   * `executionToTerritoryContributions`, this is not filesystem authority:
   * native Code remains an unrestricted host process. Keeping the owner
   * slices lets a settings/Git recognition change replace only the affected
   * workspace and re-assert the current read-only instruction without
   * restarting the provider session. */
  private readonly executionToContextTerritories = new Map<
    string,
    ReadonlyMap<string, AgentFilesystemTerritory>
  >();
  /** Territory snapshots are published as soon as resolution completes, before
   * MCP lookup or kernel-boundary preparation can yield. External Design
   * reconciliation can therefore compare a racing admission with the exact
   * owner state it captured instead of conservatively restarting it. */
  private readonly provisionalTerritoryContributions = new Map<
    string,
    readonly BoundaryTerritoryContributionSnapshot[]
  >();
  private readonly provisionalExecutionActors = new Map<
    string,
    Extract<ExecutionBoundaryActor, "agent-code" | "design-agent">
  >();
  /** Redacted status paired with the exact execution admission. */
  private readonly executionToBoundaryStatus = new Map<
    string,
    ExecutionBoundaryStatus
  >();
  /** Live outer boundary per Zeros execution. It is installed before adapter
   * startup and revoked before any adapter teardown can run user code. */
  private readonly executionBoundaries = new Map<string, PreparedBoundary>();
  /** A rejected teardown proof remains owned by that exact execution. Keeping
   * the boundary and failure lets the recovery loop retry idempotent teardown
   * without turning one stuck process into global agent/auth/Run/Setup state. */
  private readonly failedBoundaryRetirements = new Map<
    string,
    { readonly boundary: PreparedBoundary; readonly error: unknown }
  >();
  /** Pending behavioral proofs for interactive agent executions. Kernel policy
   * is already active before an entry exists here. A rejection is converted to
   * one exact terminal failure after that boundary's tree is proven stopped. */
  private readonly boundaryAttestations = new Map<
    string,
    {
      readonly boundary: PreparedBoundary;
      readonly completion: Promise<void>;
      failure: AgentFailure | null;
      failureSignal: Promise<never>;
    }
  >();
  /** One in-flight recovery schedule per unproven boundary. */
  private readonly boundaryRetirementRecoveryTimers = new Map<
    string,
    NodeJS.Timeout
  >();
  private disposed = false;
  /** Detach diagnostic observers before a session boundary is retired. */
  private readonly boundaryPortSubscriptions = new Map<string, () => void>();
  /** Capability-authenticated browser façades, keyed by execution then the
   * redacted port id. Promises dedupe simultaneous Open Preview clicks. */
  private readonly boundaryPreviews = new Map<
    string,
    Map<string, Promise<BoundaryPreviewGateway>>
  >();
  /** Main-checkout root used by layered settings for each live execution.
   * Plain-folder chats have no entry. */
  private readonly executionToMainRepoRoot = new Map<string, string>();
  /** Configured MCP servers this execution started without. The provider
   * never saw them, so the chat's tool list adds them from here. */
  private readonly executionUnavailableMcp = new Map<string, readonly UnavailableMcpServer[]>();
  /** Labels for the execution's servers that run under a generated name (D21, D49). */
  private readonly executionMcpLabels = new Map<string, ReadonlyMap<string, string>>();
  /** How the execution's chat notices name its servers (B9): This computer
   * servers renamed beside a Zeros one, by their saved name, and each Zeros
   * server's id, by the name it runs under. */
  private readonly executionMcpNoticeNames = new Map<string, { renamed?: ReadonlyMap<string, string>; ids?: ReadonlyMap<string, string> }>();
  /** Servers this person's Used in leaves out of the execution's repository,
   * by name, that the chat's Tools list shows as Off for this repository (U6). */
  private readonly executionMcpOffHere = new Map<string, readonly string[]>();
  /** D39: each execution's routed This computer servers, by the name the chat
   * knows (a both-run rename) to their configured name, with its checkout and
   * the ones its routes now treat as removed. */
  private readonly executionLocalMcpRoutes = new Map<string, { root: string; names: ReadonlyMap<string, string>; removed: ReadonlySet<string> }>();
  /** The MCP servers Zeros gave each execution, for its Tools list: each
   * server by name, also for an agent that reports none (OpenCode,
   * Antigravity), without Zeros' own tool servers (Cust-MCP-Chat #3). */
  private readonly executionMcpDelivery = new Map<string, ExecutionMcpDelivery>();
  /** Sessions already given the one-shot cwd hint (see the `selfReportsCwd` trait).
   *  First prompt per session only — the agent's server keeps it in history. */
  private readonly sessionsCwdHinted = new Set<string>();
  // System-instruction one-shot tracking + captured per-session context. Like
  // the cwd hint: the first-turn <system_instruction> (workspace preamble +
  // /add-dir awareness + repo `[prompts] general`) is injected on the FIRST
  // prompt of a NEW session, then lives in the agent's history. A RESUMED
  // session (loadSession) is pre-marked instructed so the block — already in the
  // resumed transcript — isn't sent twice. See system-instructions/ for the text.
  private readonly sessionsInstructed = new Set<string>();
  /** A true resume already contains the general first-turn preamble, but its
   * Design territory may have changed while it was closed. Re-assert that
   * current actor notice on the first post-load turn. */
  private readonly sessionsTerritoryNoticePending = new Set<string>();
  private readonly executionToInstructionCtx = new Map<
    string,
    {
      additionalDirectories: string[];
      targetBranch?: string;
      customInstructions?: string;
      designDirectory?: string;
      designDirectories?: string[];
      driveGuide?: string;
      agentRole?: "code" | "design";
    }
  >();
  private readonly agentInitializes = new Map<string, InitializeResponse>();
  private readonly agentInitializeIdentities = new Map<string, string>();
  /** Renderer boot, reconnect, and focus warmups are independent triggers and
   * may arrive together. Share the provider's initialization while it is in
   * flight so duplicate bridge clients cannot multiply cold SDK/auth work. */
  private readonly agentInitializeFlights = new Map<
    string,
    { result: Promise<InitializeResponse> }
  >();
  /** Dedupe concurrent listAgents calls. Without this, every render
   *  loop in the renderer that hits sessions.listAgents() spawns its
   *  own round of N PATH+auth+version probes (one per agent). The renderer sometimes
   *  fires listAgents 5-10×/sec on session-state churn, which used
   *  to balloon the engine to 200+ live `--version` subprocesses. */
  private listAgentsInFlight: Promise<EnrichedRegistryAgent[]> | null = null;
  private registryGeneration = 0;
  private listAgentsInFlightGeneration = 0;
  /** Short freshness cache for listAgents. Bursts of render-churn
   *  calls within LIST_AGENTS_FRESHNESS_MS share the prior result
   *  instead of re-spawning probes. Force-refresh (via
   *  refreshRegistry) bypasses by calling listAgents directly after
   *  clearing this cache implicitly — see refreshRegistry below. */
  private cachedAgents: EnrichedRegistryAgent[] | null = null;
  private cachedAgentsAt: number | null = null;

  /** Adapter startups still in flight, keyed by executionId. The engine
   *  publishes an executionId (and the renderer may persist or reuse it)
   *  before the adapter finishes registering the live session, so a prompt
   *  can legally arrive during that window — most visibly for Cursor, whose
   *  host boot is the slowest and whose prompt path refuses ids it has not
   *  registered ("no live session"). Prompt-shaped calls await the flight
   *  instead of failing on that transient gap. */
  private readonly adapterStartupFlights = new Map<
    string,
    {
      readonly promise: Promise<void>;
      readonly settle: () => void;
      readonly controller: AbortController;
      readonly stage: "newSession" | "loadSession";
    }
  >();

  /** Per-agent account-details cache (provider / plan / org / email), keyed
   *  by agent id. Long TTL (ACCOUNT_INFO_TTL_MS) because each miss can spawn
   *  a child; null is cached too (so a logged-out / unsupported agent doesn't
   *  re-probe every call). Cleared by refreshRegistry. */
  private readonly accountInfoCache = new Map<
    string,
    { at: number; value: AccountDetails | null }
  >();

  /** Private challenge for credential-keyed change signatures in this gateway. */
  private readonly providerAuthFingerprintNonce = randomBytes(32);

  /** Runtime auth invalidation. When an adapter throws `auth-required`,
   *  the agent's CLI is the source of truth — even if our file/keychain
   *  probe came back positive (stale / expired / scoped credentials).
   *  We override the probe result for any agent in this set so the
   *  green dot disappears the moment the CLI itself disagrees. Cleared
   *  on a successful prompt, on adapter dispose, when the underlying
   *  credentials file mtime jumps past the failure time (user re-signed
   *  in via Terminal.app), when a secret-store key's blob changes (user
   *  re-pasted the key in Settings → Providers), and after a 30 min TTL
   *  so a long-running app doesn't get stuck. */
  private readonly runtimeAuthFailed = new Map<
    string,
    { at: number; secretFingerprint: string | null; configFingerprint: string; routeFiles?: { route: ClaudeRoute; signal: string } }
  >();
  /** Last provider-owned auth verdict. A utility-boundary outage is not an auth
   * event, so revalidation retains this per-provider snapshot instead of
   * flipping a signed-in agent to unknown/signed-out. */
  private readonly lastConfirmedAuthentication = new Map<string, boolean>();
  private static readonly AUTH_FAIL_TTL_MS = 30 * 60_000;

  /** Called by adapters whenever a prompt fails with auth-required.
   *  Drives the green-dot back to gray on the next listAgents fetch. */
  markAuthFailed(agentId: string): void {
    this.registryGeneration++;
    this.cachedAgents = null;
    this.cachedAgentsAt = null;
    const route = agentId === "claude"
      ? claudeRoute(applyUserProviderConfig(this.projectRoot, agentId, {}).env) ?? this.claudeCloud?.route : undefined;
    this.lastConfirmedAuthentication.set(agentId, false);
    const entry = {
      at: Date.now(),
      secretFingerprint: null as string | null,
      configFingerprint: this.providerAuthConfigFingerprint(agentId),
      ...(route ? { routeFiles: { route, signal: claudeRouteFileSignal(route) } } : {}),
    };
    this.runtimeAuthFailed.set(agentId, entry);
    // Snapshot the credential blob AT failure time (secret-account probes
    // only — null for every other kind) so isAuthRuntimeInvalidated can
    // detect "the user saved a different key since". Async fire-and-forget;
    // only stamps its own entry in case the marker was cleared meanwhile.
    const probe = findAgent(agentId)?.authProbe;
    if (probe) {
      void secretAccountFingerprint(probe)
        .then((fp) => {
          if (this.runtimeAuthFailed.get(agentId) === entry) {
            entry.secretFingerprint = fp;
          }
        })
        .catch(() => {});
    }
  }

  /** True when at least one live session observed a different Design identity.
   * Local callers retire only Design-agent capabilities; native Code uses the
   * result to refresh recognition without treating it as kernel authority.
   * Cloud callers retain their immutable filesystem handoff. */
  workspaceTerritoryChanged(
    workspaceId: string,
    workspaceRoot: string,
    territory: AgentFilesystemTerritory | undefined,
    options: {
      actor?: Extract<ExecutionBoundaryActor, "agent-code" | "design-agent">;
    } = {},
  ): boolean {
    const normalizedWorkspace = path.resolve(workspaceRoot);
    const next = agentTerritoryIdentity(territory);
    const candidates = new Set([
      ...this.executionToAgent.keys(),
      ...this.executionToTerritoryContributions.keys(),
      ...this.provisionalTerritoryContributions.keys(),
    ]);
    for (const sessionId of candidates) {
      const actor =
        this.executionToActor.get(sessionId) ??
        this.provisionalExecutionActors.get(sessionId) ??
        "agent-code";
      if (options.actor && actor !== options.actor) continue;
      const contribution = (
        this.executionToTerritoryContributions.get(sessionId) ??
        this.provisionalTerritoryContributions.get(sessionId)
      )?.find(
        (candidate) =>
          path.resolve(candidate.workspaceRoot) === normalizedWorkspace,
      );
      if (contribution) {
        const nextContribution = contribution.full
          ? territory
          : territoryForGrants(territory, contribution.grants);
        if (
          contribution.identity !==
            agentTerritoryAuthorityIdentity(nextContribution) ||
          (contribution.contextIdentity !== undefined &&
            contribution.contextIdentity !==
              agentTerritoryIdentity(nextContribution))
        ) {
          return true;
        }
        continue;
      }
      const owner = this.executionToWorkspace.get(sessionId);
      const cwd = this.executionToCwd.get(sessionId);
      const relative = cwd
        ? path.relative(normalizedWorkspace, path.resolve(cwd))
        : "..";
      const belongsByPath =
        relative === "" ||
        (relative !== ".." &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative));
      if (owner !== workspaceId && !belongsByPath) continue;
      if ((this.executionToTerritoryIdentity.get(sessionId) ?? null) !== next) {
        return true;
      }
    }
    return false;
  }

  /** Publish a newly resolved Design context to live native Code sessions.
   * This changes only the next model-facing instruction; it never changes the
   * process backend, filesystem permissions, provider configuration, or Git
   * state. Sessions already carrying their first-turn instruction receive one
   * in-band re-assertion on their next prompt. A session that has not received
   * its first prompt simply consumes the updated snapshot there. */
  refreshNativeCodeTerritoryContext(
    workspaceId: string,
    workspaceRoot: string,
    territory: AgentFilesystemTerritory | undefined,
  ): number {
    if (this.executionBoundary.backend !== "none") return 0;
    const normalizedWorkspace = path.resolve(workspaceRoot);
    let refreshed = 0;

    for (const sessionId of this.executionToAgent.keys()) {
      if (
        (this.executionToActor.get(sessionId) ?? "agent-code") !== "agent-code"
      ) {
        continue;
      }
      const cwd = this.executionToCwd.get(sessionId);
      const instructionCtx = this.executionToInstructionCtx.get(sessionId);
      if (!cwd || !instructionCtx) continue;
      const currentContexts = new Map(
        this.executionToContextTerritories.get(sessionId) ?? [],
      );
      const relevant =
        this.executionToWorkspace.get(sessionId) === workspaceId ||
        pathInsideOrEqual(cwd, normalizedWorkspace) ||
        [...currentContexts.keys()].some((owner) =>
          pathsOverlap(owner, normalizedWorkspace),
        ) ||
        instructionCtx.additionalDirectories.some((directory) =>
          pathsOverlap(directory, normalizedWorkspace),
        );
      if (!relevant) continue;

      for (const owner of [...currentContexts.keys()]) {
        if (path.resolve(owner) === normalizedWorkspace) {
          currentContexts.delete(owner);
        }
      }
      if (territory) {
        currentContexts.set(normalizedWorkspace, territory);
      }

      const ordered = [...currentContexts.values()].sort((left, right) => {
        const leftOwnsCwd = pathInsideOrEqual(cwd, left.workspaceRoot);
        const rightOwnsCwd = pathInsideOrEqual(cwd, right.workspaceRoot);
        if (leftOwnsCwd !== rightOwnsCwd) return leftOwnsCwd ? -1 : 1;
        return left.workspaceRoot.localeCompare(right.workspaceRoot);
      });
      const primary = ordered.find((candidate) =>
        pathInsideOrEqual(cwd, candidate.workspaceRoot),
      );
      const merged = mergeCodeAgentTerritories(
        primary?.workspaceRoot ?? cwd,
        primary,
        ordered.filter((candidate) => candidate !== primary),
      );
      const previousDirectories = [
        ...(instructionCtx.designDirectories?.length
          ? instructionCtx.designDirectories
          : instructionCtx.designDirectory
            ? [instructionCtx.designDirectory]
            : []),
      ]
        .map((candidate) => path.resolve(candidate))
        .sort();
      const nextDirectories = [
        ...new Set(
          (merged?.protectedDesignDirectories ?? []).map((candidate) =>
            path.resolve(candidate),
          ),
        ),
      ].sort();
      const previousActive = instructionCtx.designDirectory
        ? path.resolve(instructionCtx.designDirectory)
        : null;
      const nextActive = merged?.designDirectory
        ? path.resolve(merged.designDirectory)
        : null;
      if (
        previousActive === nextActive &&
        previousDirectories.length === nextDirectories.length &&
        previousDirectories.every(
          (candidate, index) => candidate === nextDirectories[index],
        )
      ) {
        this.executionToContextTerritories.set(sessionId, currentContexts);
        continue;
      }

      const {
        designDirectory: _previousDesignDirectory,
        designDirectories: _previousDesignDirectories,
        ...baseInstructionCtx
      } = instructionCtx;
      this.executionToInstructionCtx.set(sessionId, {
        ...baseInstructionCtx,
        ...(nextActive ? { designDirectory: nextActive } : {}),
        ...(nextDirectories.length > 0
          ? { designDirectories: nextDirectories }
          : {}),
      });
      this.executionToContextTerritories.set(sessionId, currentContexts);
      this.executionToDesignDirectory.set(sessionId, nextActive);
      this.executionToTerritoryIdentity.set(
        sessionId,
        merged ? agentTerritoryIdentity(merged) : null,
      );
      if (this.sessionsInstructed.has(sessionId)) {
        this.sessionsTerritoryNoticePending.add(sessionId);
      }
      refreshed += 1;
    }
    return refreshed;
  }

  /** Execution ids whose immutable authority depends on this workspace,
   * including sessions that attached it through `/add-dir`. The engine uses
   * this during a Design transition so the capability is revoked before the
   * pointer or recognized-root set changes. */
  workspaceSessionIds(
    workspaceId: string,
    workspaceRoot: string,
    options: {
      actor?: Extract<ExecutionBoundaryActor, "agent-code" | "design-agent">;
    } = {},
  ): string[] {
    const normalizedWorkspace = path.resolve(workspaceRoot);
    const sessions: string[] = [];
    const candidates = new Set([
      ...this.executionToAgent.keys(),
      ...this.executionOwnership.keys(),
      ...this.executionToTerritoryContributions.keys(),
      ...this.provisionalTerritoryContributions.keys(),
    ]);
    for (const sessionId of candidates) {
      const actor =
        this.executionToActor.get(sessionId) ??
        this.provisionalExecutionActors.get(sessionId) ??
        "agent-code";
      if (options.actor && actor !== options.actor) continue;
      if (
        (this.executionToWorkspace.get(sessionId) ??
          this.executionOwnership.get(sessionId)?.workspaceId) === workspaceId
      ) {
        sessions.push(sessionId);
        continue;
      }
      const contributions =
        this.executionToTerritoryContributions.get(sessionId) ??
        this.provisionalTerritoryContributions.get(sessionId) ??
        [];
      if (
        contributions.some(
          (candidate) =>
            path.resolve(candidate.workspaceRoot) === normalizedWorkspace,
        )
      ) {
        sessions.push(sessionId);
        continue;
      }
      const cwd =
        this.executionToCwd.get(sessionId) ??
        this.executionOwnership.get(sessionId)?.cwd;
      if (cwd && pathInsideOrEqual(cwd, normalizedWorkspace)) {
        sessions.push(sessionId);
      }
    }
    return [...new Set(sessions)].sort();
  }

  /** Archive/delete owns primary sessions only. Design-authority retirement
   * intentionally uses the broader workspaceSessionIds query above. A current
   * most-specific cwd owner overrides an older durable workspace binding. */
  workspaceOwnedSessionIds(
    workspaceId: string,
    workspaceRoot: string,
    ownerOf: (cwd: string) => string | null,
  ): string[] {
    const candidates = new Set([
      ...this.executionToAgent.keys(),
      ...this.executionToWorkspace.keys(),
      ...this.executionToCwd.keys(),
      ...this.executionOwnership.keys(),
    ]);
    return [...candidates].filter((executionId) => {
      const retained = this.executionOwnership.get(executionId);
      const cwd = this.executionToCwd.get(executionId) ?? retained?.cwd;
      const owner = cwd ? ownerOf(cwd) : null;
      if (owner) return owner === workspaceId;
      const bound = this.executionToWorkspace.get(executionId) ?? retained?.workspaceId;
      if (bound) return bound === workspaceId;
      return Boolean(cwd && pathInsideOrEqual(cwd, path.resolve(workspaceRoot)));
    }).sort();
  }

  sessionAgentId(executionId: string): string | null {
    return this.executionToAgent.get(executionId) ??
      this.executionOwnership.get(executionId)?.agentId ?? null;
  }

  sessionWorkspaceBinding(
    executionId: string,
  ): { workspaceId?: string; cwd?: string } | null {
    const retained = this.executionOwnership.get(executionId);
    const workspaceId = this.executionToWorkspace.get(executionId) ?? retained?.workspaceId;
    const cwd = this.executionToCwd.get(executionId) ?? retained?.cwd;
    return workspaceId || cwd ? { workspaceId, cwd } : null;
  }

  private retainExecutionOwnership(executionId: string, agentId: string): void {
    if (this.executionOwnership.has(executionId)) return;
    this.executionOwnership.set(executionId, {
      agentId,
      workspaceId: this.executionToWorkspace.get(executionId),
      cwd: this.executionToCwd.get(executionId),
    });
  }

  workspaceHasSessions(workspaceId: string, workspaceRoot: string): boolean {
    return this.workspaceSessionIds(workspaceId, workspaceRoot).length > 0;
  }

  private async withProvisionalTerritory<T>(
    executionId: string,
    contributions: readonly BoundaryTerritoryContributionSnapshot[],
    run: () => Promise<T>,
    actor: Extract<
      ExecutionBoundaryActor,
      "agent-code" | "design-agent"
    > = "agent-code",
  ): Promise<T> {
    this.provisionalTerritoryContributions.set(executionId, contributions);
    this.provisionalExecutionActors.set(executionId, actor);
    try {
      return await run();
    } catch (error) {
      const owner = this.executionOwnership.get(executionId);
      if (owner) {
        // Keep the admission failure visible while retaining any incomplete
        // exact cleanup for archive/retry after routing is gone.
        await this.endSession(owner.agentId, executionId);
      } else {
        await this.sessionTools.stop(executionId);
        this.executionLocalMcpRoutes.delete(executionId);
        await this.mcpServerRoutes?.release(executionId).catch(() => {});
      }
      throw error;
    } finally {
      this.provisionalTerritoryContributions.delete(executionId);
      this.provisionalExecutionActors.delete(executionId);
    }
  }

  sessionActor(
    executionId: string,
  ): Extract<ExecutionBoundaryActor, "agent-code" | "design-agent"> | null {
    return (
      this.executionToActor.get(executionId) ??
      this.provisionalExecutionActors.get(executionId) ??
      null
    );
  }

  private isNativeCodeActor(
    actor: Extract<ExecutionBoundaryActor, "agent-code" | "design-agent">,
  ): boolean {
    return actor === "agent-code" && this.executionBoundary.backend === "none";
  }

  /** Resolve the actor's Design context before an adapter starts. Local Code
   * receives a non-blocking behavioral snapshot. Design and qualified cloud
   * admissions retain the strict, fail-closed territory resolver used to
   * compile their real filesystem boundary. */
  private async prepareCodeAgentTerritory(
    adapter: AgentAdapter,
    cwd: string,
    workspaceRoot: string | undefined,
    mainRepoRoot: string | undefined,
    stage: "newSession" | "loadSession" | "forkSession",
    opts?: {
      cliBinary?: string;
      persistRecognition?: boolean;
      actor?: Extract<ExecutionBoundaryActor, "agent-code" | "design-agent">;
    },
  ): Promise<AgentFilesystemTerritory | undefined> {
    const actor = opts?.actor ?? "agent-code";
    if (this.isNativeCodeActor(actor)) {
      const context = await resolveNativeCodeContextTerritory({
        cwd,
        workspaceRoot,
        repoRoot: mainRepoRoot,
      });
      if (context.territory) {
        // Native Code has no filesystem boundary, but it still observed a real
        // Design identity. Persist that semantic fact so later mode entry and
        // session instructions remain stable while Git recognition is in
        // flight. The store is best-effort and existence-filtered.
        await rememberRecognizedDesignDirectories(
          context.territory.workspaceRoot,
          context.territory.protectedDesignDirectories.map((directory) =>
            path
              .relative(context.territory!.workspaceRoot, directory)
              .split(path.sep)
              .join("/"),
          ),
        );
      }
      for (const diagnostic of context.diagnostics) {
        this.events.onAgentStderr(
          adapter.agentId,
          `[zeros-design-context] ${diagnostic} Native Code remains available.`,
        );
      }
      return context.territory;
    }

    let territory: AgentFilesystemTerritory | undefined;
    try {
      const resolveTerritory =
        opts?.persistRecognition === false
          ? previewCodeAgentTerritory
          : resolveCodeAgentTerritory;
      territory = await resolveTerritory({
        cwd,
        workspaceRoot,
        repoRoot: mainRepoRoot,
      });
    } catch (error) {
      throw new AgentFailureError({
        kind: "protocol-error",
        message:
          `${actor === "design-agent" ? "Design" : "Cloud Code"} agent cannot start because the active Design territory ` +
          `could not be resolved safely: ${
            error instanceof Error ? error.message : String(error)
          }`,
        stage,
        agentId: adapter.agentId,
        advice:
          "Fix the Design directory setting or its filesystem permissions, then retry.",
      });
    }
    return territory;
  }

  /** Extend a contained actor's primary Design territory across every registered local
   * checkout and every user-authorized `/add-dir` owner before a provider
   * process exists. This makes the behavioral contract app-wide while ordinary
   * native host authority remains unchanged. A second Zeros/Git workspace is
   * not an implicit additional directory: it contributes Design recognition
   * only unless the user explicitly attached it. Resolving by the physical Git
   * owner also covers a selected subdirectory of that workspace.
   *
   * Contributions remain separate for lifecycle comparison. This lets a
   * Design transition in an attached workspace retire the primary session
   * even though its cwd belongs elsewhere. */
  private async resolveTerritorySet(
    primary: AgentFilesystemTerritory | undefined,
    cwd: string,
    workspaceRoot: string | undefined,
    env: Record<string, string> | undefined,
    stage: "newSession" | "loadSession" | "forkSession",
    options: {
      persistRecognition?: boolean;
      actor?: Extract<ExecutionBoundaryActor, "agent-code" | "design-agent">;
    } = {},
  ): Promise<ResolvedTerritorySet> {
    const actor = options.actor ?? "agent-code";
    if (this.isNativeCodeActor(actor)) {
      let additionalRoots: string[];
      try {
        additionalRoots = await canonicalAdditionalTerritoryRoots(
          this.parseInstructionCtx(env).additionalDirectories,
        );
      } catch (error) {
        throw new AgentFailureError({
          kind: "protocol-error",
          stage,
          message: `Code agent cannot attach the requested directories: ${
            error instanceof Error ? error.message : String(error)
          }`,
          advice: "Remove the invalid additional directory and retry.",
        });
      }
      const attachedTerritories: AgentFilesystemTerritory[] = [];
      const nativeContextDiagnostics: string[] = [];
      const primaryOwner = primary
        ? path.resolve(primary.workspaceRoot)
        : path.resolve(workspaceRoot ?? cwd);
      const attachedOwners = new Map<
        string,
        { repoRoot: string; grants: Set<string> }
      >();
      let registeredWorkspaces: ReturnType<typeof listWorkspaces> = [];
      try {
        registeredWorkspaces = listWorkspaces({ archived: false });
      } catch (error) {
        nativeContextDiagnostics.push(
          `Registered attached workspaces could not be enumerated: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      const addAttachedOwner = (
        owner: string,
        repoRoot: string,
        grant: string,
      ) => {
        const normalizedOwner = path.resolve(owner);
        const current = attachedOwners.get(normalizedOwner) ?? {
          repoRoot: path.resolve(repoRoot),
          grants: new Set<string>(),
        };
        current.grants.add(path.resolve(grant));
        attachedOwners.set(normalizedOwner, current);
      };
      for (const grant of additionalRoots) {
        const gitOwner = await gitWorkspaceOwner(grant);
        if (gitOwner) {
          const managed = registeredWorkspaces.find(
            (candidate) => path.resolve(candidate.path) === gitOwner,
          );
          addAttachedOwner(gitOwner, managed?.repoRoot ?? gitOwner, grant);
        } else {
          addAttachedOwner(grant, grant, grant);
        }
        for (const managed of registeredWorkspaces) {
          if (pathInsideOrEqual(managed.path, grant)) {
            addAttachedOwner(managed.path, managed.repoRoot, grant);
          }
        }
      }
      for (const [owner, attachment] of [...attachedOwners].sort(
        ([left], [right]) => left.localeCompare(right),
      )) {
        if (owner === primaryOwner) continue;
        const resolved = await resolveNativeCodeContextTerritory({
          cwd: owner,
          workspaceRoot: owner,
          repoRoot: attachment.repoRoot,
        });
        nativeContextDiagnostics.push(
          ...resolved.diagnostics.map(
            (diagnostic) => `${owner}: ${diagnostic}`,
          ),
        );
        const contribution = territoryForGrants(resolved.territory, [
          ...attachment.grants,
        ]);
        if (!contribution) continue;
        attachedTerritories.push(contribution);
        if (options.persistRecognition !== false) {
          try {
            await rememberRecognizedDesignDirectories(
              resolved.territory!.workspaceRoot,
              resolved.territory!.protectedDesignDirectories.map((directory) =>
                path
                  .relative(resolved.territory!.workspaceRoot, directory)
                  .split(path.sep)
                  .join("/"),
              ),
            );
          } catch (error) {
            nativeContextDiagnostics.push(
              `${owner}: Design recognition could not be remembered: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      }
      const contextTerritories = [
        ...(primary ? [primary] : []),
        ...attachedTerritories,
      ];
      // No registered-owner union, immutable authority identity, or Design
      // transition contribution belongs to unrestricted local Code. These
      // territories compose behavioral instructions only.
      return {
        territory: mergeCodeAgentTerritories(
          primaryOwner,
          primary,
          attachedTerritories,
        ),
        contextTerritories,
        registeredDesignAuthorityIdentity: null,
        contributions: [],
        additionalRoots,
        additionalGitWorkspaceRoots: [],
        nativeContextDiagnostics,
      };
    }

    const canonicalWorkspace = path.resolve(
      primary?.workspaceRoot ??
        (await canonicalTerritoryWorkspaceRoot({ cwd, workspaceRoot })),
    );
    let additionalRoots: string[];
    try {
      additionalRoots = await canonicalAdditionalTerritoryRoots(
        this.parseInstructionCtx(env).additionalDirectories,
      );
    } catch (error) {
      throw new AgentFailureError({
        kind: "protocol-error",
        stage,
        message: `Code agent cannot attach the requested directories: ${
          error instanceof Error ? error.message : String(error)
        }`,
        advice: "Remove the invalid linked directory and retry.",
      });
    }

    const contributions = new Map<
      string,
      {
        grants: Set<string>;
        full: boolean;
        territory?: AgentFilesystemTerritory;
      }
    >();
    contributions.set(canonicalWorkspace, {
      grants: new Set([canonicalWorkspace]),
      full: true,
      ...(primary ? { territory: primary } : {}),
    });

    const registered = registeredCodeTerritorySnapshot();
    const registeredWorkspaces = registered.workspaces;
    const protectedWorkspaceDirectories =
      protectedManagedWorkspaceDirectories();
    const exactRegisteredOwners = registered.owners.filter(
      (owner) =>
        !isProtectedManagedWorkspacePath(
          owner.path,
          protectedWorkspaceDirectories,
        ),
    );
    const exactRegisteredOwnerPaths = new Set(
      exactRegisteredOwners.map((owner) => owner.path),
    );
    const registeredTerritories: AgentFilesystemTerritory[] = [];
    if (primary && exactRegisteredOwnerPaths.has(canonicalWorkspace)) {
      registeredTerritories.push(primary);
    }
    const ownerGrants = new Map<
      string,
      {
        grants: Set<string>;
        repoRoot: string;
        full: boolean;
        attached: boolean;
      }
    >();
    const addOwnerGrant = (
      owner: string,
      repoRoot: string,
      grant: string,
      opts: { full?: boolean; attached?: boolean } = {},
    ) => {
      if (owner === canonicalWorkspace) return;
      const current = ownerGrants.get(owner) ?? {
        grants: new Set<string>(),
        repoRoot,
        full: false,
        attached: false,
      };
      current.grants.add(grant);
      current.full ||= opts.full === true;
      current.attached ||= opts.attached === true;
      ownerGrants.set(owner, current);
    };
    // These are deny-only contributions. Do not add them to `additionalRoots`
    // or `additionalGitWorkspaceRoots`: registration in Zeros is not a write
    // grant from one workspace to another.
    for (const owner of exactRegisteredOwners) {
      addOwnerGrant(owner.path, owner.repoRoot, owner.path, { full: true });
    }
    for (const root of additionalRoots) {
      let owner = root;
      try {
        owner = (await gitWorkspaceOwner(root)) ?? root;
        owner = await fsp.realpath(owner);
      } catch {
        // A prospective/non-Git directory has no semantic owner yet. Its exact
        // lexical grant is still represented so a later registered transition
        // can invalidate a resumed execution rather than widening it.
        owner = root;
      }
      const registeredOwner = registered.owners.find(
        (candidate) => candidate.path === owner,
      );
      addOwnerGrant(owner, registeredOwner?.repoRoot ?? owner, root, {
        attached: true,
      });
      // A browsed parent can contain multiple managed workspaces. Every one is
      // a separate Design authority even though `git rev-parse` at the parent
      // cannot discover its nested repositories.
      for (const workspace of registeredWorkspaces) {
        if (pathInsideOrEqual(workspace.path, root)) {
          addOwnerGrant(workspace.path, workspace.repoRoot, root, {
            attached: true,
          });
        }
      }
      // Open project roots can also sit below a browsed parent. Managed roots
      // were omitted from the default exact deny union above, so re-add every
      // explicitly covered owner as a grant-scoped contribution before its
      // exact writable island is reopened in the selected kernel policy.
      for (const registeredOwner of registered.owners) {
        if (
          isProtectedManagedWorkspacePath(
            registeredOwner.path,
            protectedWorkspaceDirectories,
          ) &&
          pathsOverlap(registeredOwner.path, root)
        ) {
          addOwnerGrant(registeredOwner.path, registeredOwner.repoRoot, root, {
            attached: true,
          });
        }
      }
    }

    const additions: AgentFilesystemTerritory[] = [];
    const contextTerritories: AgentFilesystemTerritory[] = primary
      ? [primary]
      : [];
    const additionalGitWorkspaceRoots: string[] = [];
    const resolveTerritory =
      options.persistRecognition === false
        ? previewCodeAgentTerritory
        : resolveCodeAgentTerritory;
    try {
      for (const [owner, ownerGrant] of [...ownerGrants].sort(
        ([left], [right]) => left.localeCompare(right),
      )) {
        const grants = [...ownerGrant.grants].sort((left, right) =>
          left.localeCompare(right),
        );
        const ownerTerritory = await resolveTerritory({
          cwd: owner,
          workspaceRoot: owner,
          repoRoot: ownerGrant.repoRoot,
        });
        const contribution = ownerGrant.full
          ? ownerTerritory
          : territoryForGrants(ownerTerritory, grants);
        if (contribution) {
          additions.push(contribution);
          if (ownerGrant.attached) contextTerritories.push(contribution);
          if (exactRegisteredOwnerPaths.has(owner)) {
            registeredTerritories.push(contribution);
          }
          if (ownerGrant.attached && existsSync(path.join(owner, ".git"))) {
            additionalGitWorkspaceRoots.push(owner);
          }
        }
        contributions.set(owner, {
          grants: new Set(grants),
          full: ownerGrant.full,
          ...(contribution ? { territory: contribution } : {}),
        });
      }
    } catch (error) {
      throw new AgentFailureError({
        kind: "protocol-error",
        stage,
        message:
          `Code agent cannot start because a registered or attached directory's Design ` +
          `territory could not be resolved and protected: ${
            error instanceof Error ? error.message : String(error)
          }`,
        advice:
          "Fix the registered workspace's Design directory or remove the invalid linked directory, then retry.",
      });
    }

    return {
      territory: mergeCodeAgentTerritories(
        canonicalWorkspace,
        primary,
        additions,
      ),
      contextTerritories,
      registeredDesignAuthorityIdentity: codeAgentWriteAuthorityIdentity(
        mergeCodeAgentTerritories(
          canonicalWorkspace,
          undefined,
          registeredTerritories,
        ),
      ),
      additionalRoots,
      additionalGitWorkspaceRoots: additionalGitWorkspaceRoots.sort(
        (left, right) => left.localeCompare(right),
      ),
      contributions: [...contributions]
        .map(([owner, contribution]) => ({
          workspaceRoot: owner,
          grants: [...contribution.grants].sort((left, right) =>
            left.localeCompare(right),
          ),
          full: contribution.full,
          identity: agentTerritoryAuthorityIdentity(contribution.territory),
          contextIdentity: agentTerritoryIdentity(contribution.territory),
        }))
        .sort((left, right) =>
          left.workspaceRoot.localeCompare(right.workspaceRoot),
        ),
    };
  }

  private async assertAdditionalTerritorySetStillCurrent(
    expected: ResolvedTerritorySet,
    adapter: AgentAdapter,
    cwd: string,
    workspaceRoot: string | undefined,
    mainRepoRoot: string | undefined,
    env: Record<string, string> | undefined,
    stage: "newSession" | "loadSession" | "forkSession",
    actor: Extract<
      ExecutionBoundaryActor,
      "agent-code" | "design-agent"
    > = "agent-code",
  ): Promise<void> {
    // Native Code has no Design-derived filesystem authority to attest. A
    // concurrent Design edit must not delay, fail, or restart Code startup.
    if (this.isNativeCodeActor(actor)) return;
    // Re-read the primary owner too. Reusing the pre-admission object here
    // checked only secondary registered owners and missed a pointer/marker
    // change in the workspace whose process was about to start.
    const primary = await this.prepareCodeAgentTerritory(
      adapter,
      cwd,
      workspaceRoot,
      mainRepoRoot,
      stage,
      { persistRecognition: false, actor },
    );
    const current = await this.resolveTerritorySet(
      primary,
      cwd,
      workspaceRoot,
      env,
      stage,
      { persistRecognition: false, actor },
    );
    this.assertTerritorySetsEqual(expected, current, stage);
  }

  private assertTerritorySetsEqual(
    expected: ResolvedTerritorySet,
    current: ResolvedTerritorySet,
    stage: "newSession" | "loadSession" | "forkSession",
  ): void {
    const expectedIdentity = JSON.stringify({
      territory: agentTerritoryIdentity(expected.territory),
      registeredDesignAuthorityIdentity:
        expected.registeredDesignAuthorityIdentity,
      contributions: expected.contributions,
      additionalRoots: expected.additionalRoots,
      additionalGitWorkspaceRoots: expected.additionalGitWorkspaceRoots,
    });
    const currentIdentity = JSON.stringify({
      territory: agentTerritoryIdentity(current.territory),
      registeredDesignAuthorityIdentity:
        current.registeredDesignAuthorityIdentity,
      contributions: current.contributions,
      additionalRoots: current.additionalRoots,
      additionalGitWorkspaceRoots: current.additionalGitWorkspaceRoots,
    });
    if (expectedIdentity !== currentIdentity) {
      throw new AgentFailureError({
        kind: "protocol-error",
        stage,
        message:
          "A registered workspace's Design territory changed while the code boundary was being prepared.",
        advice: "Retry once the Design territory transition finishes.",
      });
    }
  }

  private reportNativeContextDiagnostics(
    adapter: AgentAdapter,
    territorySet: ResolvedTerritorySet,
  ): void {
    for (const diagnostic of territorySet.nativeContextDiagnostics ?? []) {
      this.events.onAgentStderr(
        adapter.agentId,
        `[zeros-design-context] ${diagnostic} Native Code remains available.`,
      );
    }
  }

  private async boundaryRequest(
    executionId: string,
    cwd: string,
    workspaceRoot: string | undefined,
    territory: AgentFilesystemTerritory | undefined,
    env: Record<string, string> | undefined,
    providerId: string | undefined,
    mcpServers: readonly McpServerRegistration[],
    resolvedAdditionalRoots?: readonly string[],
    additionalGitWorkspaceRoots: readonly string[] = [],
    includeSessionCapabilities = true,
    // Actor identity selects the execution posture: native local Code carries
    // no filesystem policy, while Design and qualified cloud requests compile
    // the strict inverse-authority map below.
    actor: ExecutionBoundaryActor = "agent-code",
    contextTerritories?: readonly AgentFilesystemTerritory[],
    trustedLocalPorts: readonly number[] = [],
  ): Promise<BoundaryRequest> {
    const nativeCode =
      actor === "agent-code" && this.executionBoundary.backend === "none";
    const canonicalWorkspace =
      territory?.workspaceRoot ??
      (nativeCode
        ? path.resolve(workspaceRoot ?? cwd)
        : await canonicalTerritoryWorkspaceRoot({ cwd, workspaceRoot }));
    const requestedAdditionalRoots = resolvedAdditionalRoots
      ? [...resolvedAdditionalRoots]
      : await canonicalAdditionalTerritoryRoots(
          this.parseInstructionCtx(env).additionalDirectories,
        );
    const additionalReadWriteRoots =
      actor === "design-agent" ? [] : requestedAdditionalRoots;
    const additionalReadOnlyRoots =
      actor === "design-agent" ? requestedAdditionalRoots : [];
    const registeredSnapshot = nativeCode
      ? null
      : registeredCodeTerritorySnapshot();
    const registeredCodeOwners =
      registeredSnapshot?.owners.map((owner) => owner.path) ?? [];
    // Contained actors pre-deny managed workspace collections. Native Code
    // intentionally carries no such request fields: its host process sees the
    // same filesystem as the user and normal coding tools.
    const protectedWorkspaceDirectories = nativeCode
      ? []
      : protectedManagedWorkspaceDirectories();
    const protectedWorkspaceWriteDirectories =
      actor !== "design-agent" && registeredSnapshot
        ? registeredSnapshot.owners
            .map((owner) => owner.path)
            .filter((owner) =>
              protectedWorkspaceDirectories.some(
                (directory) =>
                  owner !== directory && pathInsideOrEqual(owner, directory),
              ),
            )
            .filter((owner) =>
              additionalReadWriteRoots.some((grant) =>
                pathInsideOrEqual(owner, grant),
              ),
            )
            .sort((left, right) => left.localeCompare(right))
        : [];
    let effectiveTerritory = territory;
    if (actor === "design-agent") {
      const registeredTerritories: AgentFilesystemTerritory[] = [];
      for (const owner of registeredSnapshot!.owners) {
        if (
          effectiveTerritory &&
          path.resolve(effectiveTerritory.workspaceRoot) === owner.path
        ) {
          continue;
        }
        try {
          const ownerTerritory = await previewCodeAgentTerritory({
            cwd: owner.path,
            workspaceRoot: owner.path,
            repoRoot: owner.repoRoot,
          });
          if (ownerTerritory) registeredTerritories.push(ownerTerritory);
        } catch (error) {
          throw new Error(
            `Design actor cannot resolve registered owner ${owner.path}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      effectiveTerritory = mergeCodeAgentTerritories(
        canonicalWorkspace,
        effectiveTerritory,
        registeredTerritories,
      );
    }
    const protectedCodeDirectories =
      actor === "design-agent"
        ? [
            ...new Set([
              path.resolve(canonicalWorkspace),
              ...additionalReadWriteRoots.map((root) => path.resolve(root)),
              ...registeredCodeOwners,
            ]),
          ].sort((left, right) => left.localeCompare(right))
        : [];
    const gitIntegrationRoots =
      actor !== "design-agent" && !nativeCode
        ? [
            ...new Set([
              path.resolve(canonicalWorkspace),
              ...additionalGitWorkspaceRoots.map((root) => path.resolve(root)),
              ...registeredCodeOwners,
            ]),
          ].sort((left, right) => left.localeCompare(right))
        : [];
    const providerStateEnv = Object.fromEntries(
      [
        "HOME",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_DATA_HOME",
        "XDG_STATE_HOME",
        "CLAUDE_CONFIG_DIR",
        "CODEX_HOME",
      ].flatMap((name) => {
        const value = env?.[name]?.trim();
        return value ? [[name, value] as const] : [];
      }),
    );
    const containerWorkflowExpected = includeSessionCapabilities
      ? expectsContainerWorkflow(env)
      : false;
    return {
      executionId,
      actor,
      ...(providerId ? { providerId } : {}),
      ...(Object.keys(providerStateEnv).length > 0 ? { providerStateEnv } : {}),
      cwd: path.resolve(cwd),
      workspaceRoot: path.resolve(canonicalWorkspace),
      ...(!nativeCode && effectiveTerritory
        ? { territory: effectiveTerritory }
        : {}),
      ...(additionalReadWriteRoots.length > 0
        ? { additionalReadWriteRoots }
        : {}),
      ...(additionalReadOnlyRoots.length > 0
        ? { additionalReadOnlyRoots }
        : {}),
      ...(!nativeCode && contextTerritories
        ? {
            codeTerritoryOwners: codeTerritoryOwners(contextTerritories),
          }
        : {}),
      ...(protectedWorkspaceDirectories.length > 0
        ? { protectedWorkspaceDirectories }
        : {}),
      ...(protectedWorkspaceWriteDirectories.length > 0
        ? { protectedWorkspaceWriteDirectories }
        : {}),
      ...(protectedCodeDirectories.length > 0
        ? { protectedCodeDirectories }
        : {}),
      ...(gitIntegrationRoots.length > 0 ? { gitIntegrationRoots } : {}),
      allowedLocalPorts: includeSessionCapabilities
        ? this.scopedLocalServicePorts(mcpServers)
        : [],
      trustedLocalPorts: includeSessionCapabilities
        ? [
            ...new Set([
              ...(actor === "agent-code"
                ? this.trustedLocalServicePorts(mcpServers)
                : []),
              ...trustedLocalPorts,
            ]),
          ].sort((left, right) => left - right)
        : [],
      ...(containerWorkflowExpected ? { containerWorkflowExpected: true } : {}),
      ...(additionalGitWorkspaceRoots.length > 0
        ? { additionalGitWorkspaceRoots }
        : {}),
      backendHint: this.executionBoundary.backend,
    };
  }

  private async prepareExecutionBoundary(
    executionId: string,
    cwd: string,
    workspaceRoot: string | undefined,
    adapter: AgentAdapter,
    territory: AgentFilesystemTerritory | undefined,
    env: Record<string, string> | undefined,
    mcpServers: readonly McpServerRegistration[],
    stage: "newSession" | "loadSession" | "forkSession",
    resolvedAdditionalRoots?: readonly string[],
    additionalGitWorkspaceRoots: readonly string[] = [],
    options: {
      includeSessionCapabilities?: boolean;
      actor?: ExecutionBoundaryActor;
      /** Cancels at the next safe preparation checkpoint. */
      admissionSignal?: AbortSignal;
      /** Enables warm-boundary adoption/replenish for this admission. The
       * caller supplies the freshly resolved authority snapshot; adoption
       * requires the complete request (minus executionId) plus this snapshot
       * to hash identically to a pre-admitted spare. */
      warmSession?: {
        contributions: readonly BoundaryTerritoryContributionSnapshot[];
        registeredDesignAuthorityIdentity: string | null;
      };
      /** Authority metadata retained on the prepared object itself so an exact
       * teardown failure remains scopeable after live routing maps are gone. */
      authority?: {
        contributions: readonly BoundaryTerritoryContributionSnapshot[];
        registeredDesignAuthorityIdentity: string | null;
      };
      /** Primary and explicitly attached Git owners whose Design identity
       * participates in this admission; registered deny-only owners remain
       * separate because they are not user-authorized Code roots. */
      contextTerritories?: readonly AgentFilesystemTerritory[];
      /** Exact engine-owned loopback façades for this actor. */
      trustedLocalPorts?: readonly number[];
    } = {},
  ): Promise<PreparedBoundary> {
    try {
      const request = await this.boundaryRequest(
        executionId,
        cwd,
        workspaceRoot,
        territory,
        env,
        adapter.agentId,
        mcpServers,
        resolvedAdditionalRoots,
        additionalGitWorkspaceRoots,
        options.includeSessionCapabilities !== false,
        options.actor,
        options.contextTerritories,
        options.trustedLocalPorts,
      );
      // Fork boundaries are one-shots torn down in the same call; adopting a
      // spare for them would only drain the pool a real session could use.
      const warmSession =
        (stage === "newSession" || stage === "loadSession") &&
        warmSessionBoundariesEnabled()
          ? options.warmSession
          : undefined;
      const admissionStartedAt = Date.now();
      let prepared: PreparedBoundary | null = null;
      let adoptedWarmBoundary = false;
      if (options.admissionSignal?.aborted) throw new AdmissionCancelledError();
      if (warmSession) {
        const adopted = this.warmSessionBoundaries.adopt(
          request,
          warmSession.contributions,
        );
        if (adopted) {
          prepared = adopted.boundary;
          adoptedWarmBoundary = true;
          console.log(
            `[agents] ${adapter.agentId} adopted warm boundary ` +
              `${adopted.warmExecutionId} for ${executionId}`,
          );
        }
      }
      if (!prepared) {
        try {
          prepared = await this.executionBoundary.prepare(request, {
            // Session lifecycle cleanup consumes exact rejected-admission
            // proof; one-shot forks and pooled/task callers do not opt in.
            ...(stage !== "forkSession"
              ? { retainFailedPreparationProof: true }
              : {}),
            ...(options.admissionSignal
              ? { signal: options.admissionSignal }
              : {}),
            // Cloud's canary and provider use the same generation-private OCI
            // service. Finish the canary before the long-lived provider takes
            // its exclusive service lock. Local sessions can attest in the
            // background after establishing their immutable kernel policy.
            // Forks, utilities, Run/Setup, and warm spares also remain blocking.
            attestation:
              (stage === "newSession" || stage === "loadSession")
                ? "background"
                : "blocking",
          });
        } catch (error) {
          if (stage !== "forkSession") this.failedBoundaryPreparations.add(executionId);
          throw error;
        }
      }
      this.attachBoundaryAuthority(
        prepared,
        options.authority ?? options.warmSession,
      );
      this.boundaryAdmissionObservations.set(prepared, {
        elapsedMs: Date.now() - admissionStartedAt,
        warm: adoptedWarmBoundary,
      });
      if (warmSession) {
        // Replenishment is deferred until the session is fully live (see
        // replenishWarmSessionBoundary): pooling before the caller's post-
        // prepare territory recheck could pool a boundary the recheck is about
        // to prove stale.
        this.warmReplenishPlans.set(prepared, {
          request,
          contributions: warmSession.contributions,
          registeredDesignAuthorityIdentity:
            warmSession.registeredDesignAuthorityIdentity,
        });
      }
      try {
        if (options.admissionSignal?.aborted) throw new AdmissionCancelledError();
        if (stage !== "forkSession") {
          this.observeBoundaryPorts(executionId, adapter.agentId, prepared);
        }
        return prepared;
      } catch (error) {
        try {
          await this.retirePreparedBoundary(executionId, prepared);
        } catch (teardownError) {
          throw new AggregateError(
            [error, teardownError],
            "execution boundary setup failed and teardown could not be proven",
          );
        }
        throw error;
      }
    } catch (error) {
      throw this.boundaryAdmissionFailure(adapter.agentId, stage, error);
    }
  }

  /** Translate execution-boundary admission without mislabelling an ordinary
   * native lifecycle failure as Design containment. Authentication remains
   * actionable and provider-specific; contained actors retain the dedicated
   * fail-closed Design-protection result. */
  private boundaryAdmissionFailure(
    providerId: string,
    stage: "newSession" | "loadSession" | "forkSession",
    error: unknown,
  ): Error {
    if (error instanceof AdmissionCancelledError) {
      // The chat was closed during admission. Proven cleanup already ran, and
      // the provider's durable thread is untouched, so route this like losing
      // the conversation-bind race rather than a boundary defect.
      return new AgentFailureError({
        kind: "lifecycle-superseded",
        stage,
        agentId: providerId,
        message:
          "The conversation was closed before its execution boundary was ready.",
      });
    }
    const authenticationRequired = boundaryRequiresProviderAuthentication(
      providerId,
      error,
    );
    if (authenticationRequired) {
      this.markAuthFailed(providerId);
      return new AgentFailureError({
        kind: "auth-required",
        message:
          `${providerId} cannot start because its stored authentication ` +
          `was rejected while preparing the protected execution.`,
        stage,
        agentId: providerId,
        advice:
          "Sign in to Claude again, then retry this message. The stored OAuth session is no longer accepted by Claude.",
      });
    }
    if (this.executionBoundary.backend === "none") {
      return new AgentFailureError({
        kind: "protocol-error",
        message:
          "The native agent process supervisor could not be started. No agent process was left running.",
        stage: "prompt",
        agentId: providerId,
        advice:
          "Restart Zeros and retry. If this continues, reinstall or repair the packaged agent runtime.",
      });
    }
    return new AgentFailureError({
      kind: "design-protection-failed",
      message:
        "Design protection could not be established. The agent was stopped.",
      // A send may fail before the provider session exists, but it still owns
      // the local turn the user just submitted. Prompt-stage routing gives that
      // turn the single requested footer instead of a technical toast.
      stage: "prompt",
      agentId: providerId,
    });
  }

  /** Warm background boundaries shared by engine-owned provider probes, key
   * validation, and session listing. See
   * containment/utility-boundary-pool.ts for the reuse contract. Created lazily
   * so a gateway that never runs a one-shot never holds one. */
  private utilityBoundariesInstance: UtilityBoundaryPool | null = null;

  private get utilityBoundaries(): UtilityBoundaryPool {
    if (!this.utilityBoundariesInstance) {
      this.utilityBoundariesInstance = new UtilityBoundaryPool({
        prepare: (request) => this.executionBoundary.prepare(request),
        retire: (executionId, boundary) =>
          this.retirePreparedBoundary(executionId, boundary),
      });
    }
    return this.utilityBoundariesInstance;
  }

  /** Optional pre-admitted boundaries for diagnostics/benchmarking. Production
   * keeps this disabled: a speculative process domain and canary contended with
   * the first real turn for more time than cold kernel admission saved. See
   * containment/warm-session-boundary-pool.ts for the adoption contract. */
  private warmSessionBoundariesInstance: WarmSessionBoundaryPool | null = null;

  /** Observed cost of the boundary admission that produced each prepared
   * boundary (and whether a warm spare was adopted), so session-ready logs can
   * attribute start latency without widening the PreparedBoundary contract. */
  private readonly boundaryAdmissionObservations = new WeakMap<
    PreparedBoundary,
    { elapsedMs: number; warm: boolean }
  >();

  /** ` boundary=…ms(warm|cold)` for the session-ready log, or "" when this
   * boundary was not admitted through prepareExecutionBoundary. */
  private describeBoundaryAdmission(boundary: PreparedBoundary): string {
    const observed = this.boundaryAdmissionObservations.get(boundary);
    if (!observed) return "";
    return ` boundary=${observed.elapsedMs}ms(${observed.warm ? "warm" : "cold"})`;
  }

  /** Replenish inputs captured at admission, fired only once the owning
   * session is fully live and its background authority recheck has passed. */
  private readonly warmReplenishPlans = new WeakMap<
    PreparedBoundary,
    {
      request: BoundaryRequest;
      contributions: readonly BoundaryTerritoryContributionSnapshot[];
      registeredDesignAuthorityIdentity: string | null;
    }
  >();

  /** Fire-and-forget the background pre-admission for this session's shape.
   * The adapter may report live before post-install territory revalidation
   * finishes. Wait only in this background branch: a failed or superseded
   * authority proof must never seed the warm pool. */
  private replenishWarmSessionBoundary(
    prepared: PreparedBoundary,
    protectionAttestation: Promise<void>,
  ): void {
    const plan = this.warmReplenishPlans.get(prepared);
    if (!plan) return;
    this.warmReplenishPlans.delete(prepared);
    void protectionAttestation
      .then(() =>
        this.warmSessionBoundaries.replenish(
          plan.request,
          plan.contributions,
          plan.registeredDesignAuthorityIdentity,
        ),
      )
      .catch(() => undefined);
  }

  private get warmSessionBoundaries(): WarmSessionBoundaryPool {
    if (!this.warmSessionBoundariesInstance) {
      this.warmSessionBoundariesInstance = new WarmSessionBoundaryPool({
        prepare: (request) => this.executionBoundary.prepare(request),
        retire: (executionId, boundary) =>
          this.retirePreparedBoundary(executionId, boundary),
      });
    }
    return this.warmSessionBoundariesInstance;
  }

  private attachBoundaryAuthority(
    boundary: PreparedBoundary,
    authority:
      | {
          contributions: readonly BoundaryTerritoryContributionSnapshot[];
          registeredDesignAuthorityIdentity: string | null;
        }
      | undefined,
  ): void {
    if (!authority) return;
    const existingIdentity = boundary.registeredDesignAuthorityIdentity;
    if (existingIdentity === undefined) {
      Object.defineProperty(boundary, "registeredDesignAuthorityIdentity", {
        configurable: false,
        enumerable: false,
        writable: false,
        value: authority.registeredDesignAuthorityIdentity,
      });
    } else if (
      existingIdentity !== authority.registeredDesignAuthorityIdentity
    ) {
      throw new Error("prepared boundary registered authority is stale");
    }
    const existingContributions = boundary.territoryContributions;
    if (existingContributions === undefined) {
      Object.defineProperty(boundary, "territoryContributions", {
        configurable: false,
        enumerable: false,
        writable: false,
        value: authority.contributions,
      });
    } else if (
      JSON.stringify(existingContributions) !==
      JSON.stringify(authority.contributions)
    ) {
      throw new Error("prepared boundary territory authority is stale");
    }
  }

  /** Run an engine-owned background one-shot inside a reusable boundary.
   *
   * One-shots with the same lease purpose and identical admission authority
   * (executionId excluded) reuse a boundary. It returns to the pool on
   * success, so a burst of probes/titles pays ONE admission instead of one each.
   * A failure retires it rather than reusing it. Local services declared by the
   * request are leased once, at admission, exactly as the per-call path did.
   *
   * Admission failures are translated exactly as the per-session path translates
   * them (auth-required detection included), so a Claude OAuth session that has
   * gone stale still marks the provider's dot and still gets its advice. */
  private async withUtilityBoundary<T>(
    providerId: string,
    stage: "newSession" | "loadSession" | "forkSession",
    request: BoundaryRequest,
    registeredDesignAuthorityIdentity: string | null,
    territoryContributions: readonly BoundaryTerritoryContributionSnapshot[],
    operation: (context: {
      boundary: PreparedBoundary;
      executionId: string;
      reused: boolean;
    }) => Promise<T>,
    purpose?: UtilityLeasePurpose,
  ): Promise<T> {
    let lease;
    try {
      lease = await this.utilityBoundaries.acquire(
        request,
        territoryContributions,
        purpose,
      );
    } catch (error) {
      throw this.boundaryAdmissionFailure(providerId, stage, error);
    }
    let releaseStarted = false;
    try {
      const admittedIdentity = lease.boundary.registeredDesignAuthorityIdentity;
      if (admittedIdentity === undefined) {
        Object.defineProperty(
          lease.boundary,
          "registeredDesignAuthorityIdentity",
          {
            configurable: false,
            enumerable: false,
            writable: false,
            value: registeredDesignAuthorityIdentity,
          },
        );
      } else if (admittedIdentity !== registeredDesignAuthorityIdentity) {
        throw new Error(
          "pooled utility boundary has stale registered Design authority",
        );
      }
      const admittedContributions = lease.boundary.territoryContributions;
      if (admittedContributions === undefined) {
        Object.defineProperty(lease.boundary, "territoryContributions", {
          configurable: false,
          enumerable: false,
          writable: false,
          value: territoryContributions,
        });
      } else if (
        JSON.stringify(admittedContributions) !==
        JSON.stringify(territoryContributions)
      ) {
        throw new Error("pooled utility boundary has stale local territory");
      }
      const result = await operation({
        boundary: lease.boundary,
        executionId: lease.executionId,
        reused: lease.reused,
      });
      releaseStarted = true;
      await lease.release("ok");
      return result;
    } catch (error) {
      // Already releasing: this IS the release's own failure (an unprovable
      // teardown at dispose time). Surface it as-is.
      if (releaseStarted) throw error;
      // The operation failed. Retire the boundary rather than reuse it, keeping
      // the SAME shape the per-call path had: an unprovable teardown is reported
      // alongside the original failure, never instead of it.
      try {
        await lease.release("failed");
      } catch (teardownError) {
        throw new AggregateError(
          [error, teardownError],
          "provider one-shot failed and its boundary could not be proven stopped",
        );
      }
      throw error;
    }
  }

  /** Prove every pooled utility boundary stopped. A global Design-owner
   * transaction passes `reopen:false` and owns the later reopen, keeping title,
   * probe, validation, and listing admissions closed through the mutation. */
  /** True while this gateway holds the app-wide warm-boundary admission gate.
   * Queued global transitions each call retire({reopen:false}) but reopen only
   * once at the tail, so the hold must be a toggle, not a counter. */
  private globalWarmBoundaryHold = false;

  async retirePooledUtilityBoundaries(
    options: { reopen?: boolean } = {},
  ): Promise<void> {
    if (options.reopen === false && !this.globalWarmBoundaryHold) {
      this.globalWarmBoundaryHold = true;
      this.warmSessionBoundariesInstance?.suspendGlobal();
    }
    try {
      await this.warmSessionBoundariesInstance?.disposeAll();
      if (this.utilityBoundariesInstance) {
        await this.utilityBoundariesInstance.disposeAll();
      }
    } finally {
      if (options.reopen !== false) {
        this.utilityBoundariesInstance?.reopen();
      }
    }
  }

  /** Reopen utility admission after the outer engine transaction has
   * published the new registered-owner map. No-op when the pool was never
   * instantiated. */
  reopenPooledUtilityBoundaries(): void {
    if (this.globalWarmBoundaryHold) {
      this.globalWarmBoundaryHold = false;
      this.warmSessionBoundariesInstance?.resumeGlobal();
    }
    this.utilityBoundariesInstance?.reopen();
  }

  /** Close/reopen only the pooled utility authority that names one managed
   * workspace. Instantiating the empty pool here is intentional: a utility
   * admission that begins later in the same transition must observe the
   * synchronous suspension too. */
  suspendPooledUtilityWorkspaceTerritory(workspaceRoot: string): void {
    this.warmSessionBoundaries.suspendWorkspaceTerritory(workspaceRoot);
    this.utilityBoundaries.suspendWorkspaceTerritory(workspaceRoot);
  }

  async retirePooledUtilityWorkspaceTerritory(
    workspaceRoot: string,
  ): Promise<void> {
    await this.warmSessionBoundariesInstance?.disposeWorkspaceTerritory(
      workspaceRoot,
    );
    if (!this.utilityBoundariesInstance) return;
    await this.utilityBoundariesInstance.disposeWorkspaceTerritory(
      workspaceRoot,
    );
  }

  resumePooledUtilityWorkspaceTerritory(workspaceRoot: string): void {
    this.warmSessionBoundariesInstance?.resumeWorkspaceTerritory(workspaceRoot);
    this.utilityBoundariesInstance?.resumeWorkspaceTerritory(workspaceRoot);
  }

  /** Whether a prepared title/probe/validation/listing boundary still carries
   * code authority. Admissions still inside prepare() are absent here, but
   * their post-prepare territory recheck prevents provider bytes from crossing
   * an external owner change. */
  hasPooledUtilityCodeAuthority(): boolean {
    return (
      (this.utilityBoundariesInstance?.size() ?? 0) > 0 ||
      (this.warmSessionBoundariesInstance?.size() ?? 0) > 0
    );
  }

  pooledUtilityRegisteredDesignAuthorityChanged(
    identity: string | null,
  ): boolean {
    return (
      (this.utilityBoundariesInstance?.registeredDesignAuthorityChanged(
        identity,
      ) ??
        false) ||
      (this.warmSessionBoundariesInstance?.registeredDesignAuthorityChanged(
        identity,
      ) ??
        false)
    );
  }

  pooledUtilityWorkspaceTerritoryChanged(
    workspaceRoot: string,
    territory: AgentFilesystemTerritory | undefined,
  ): boolean {
    const normalizedWorkspace = path.resolve(workspaceRoot);
    for (const contributions of [
      ...(this.utilityBoundariesInstance?.territoryContributionSnapshots() ??
        []),
      ...(this.warmSessionBoundariesInstance?.territoryContributionSnapshots() ??
        []),
    ]) {
      if (!contributions) return true;
      const contribution = contributions.find(
        (candidate) =>
          path.resolve(candidate.workspaceRoot) === normalizedWorkspace,
      );
      if (!contribution) continue;
      const nextContribution = contribution.full
        ? territory
        : territoryForGrants(territory, contribution.grants);
      if (
        contribution.identity !==
        agentTerritoryAuthorityIdentity(nextContribution)
      ) {
        return true;
      }
    }
    return false;
  }

  /** Retain an unproven exact teardown and start retrying it. */
  private recordFailedBoundaryRetirement(
    executionId: string,
    boundary: PreparedBoundary,
    error: unknown,
  ): void {
    this.failedBoundaryRetirements.set(executionId, { boundary, error });
    this.scheduleBoundaryRetirementRecovery(executionId, 0);
  }

  /** A registered-owner mutation changes the app-wide deny union. An older
   * unproven boundary may therefore outlive the policy it was compiled from.
   * Block only that authority mutation; ordinary admissions remain independent. */
  assertRegisteredDesignAuthorityRetirementsProven(): void {
    if (this.failedBoundaryRetirements.size === 0) return;
    throw new Error(
      "A prior execution affected by this Design-authority change is not yet proven stopped.",
    );
  }

  /** Managed-owner transitions touch only boundaries whose writable authority
   * names that root. Missing legacy metadata is conservatively relevant to the
   * transition, but still never becomes an app-wide process-admission latch. */
  assertWorkspaceDesignAuthorityRetirementsProven(workspaceRoot: string): void {
    const normalizedWorkspace = path.resolve(workspaceRoot);
    for (const { boundary } of this.failedBoundaryRetirements.values()) {
      const contributions = boundary.territoryContributions;
      if (
        !contributions ||
        contributions.some(
          (contribution) =>
            path.resolve(contribution.workspaceRoot) === normalizedWorkspace,
        )
      ) {
        throw new Error(
          "A prior execution affected by this workspace's Design-authority change is not yet proven stopped.",
        );
      }
    }
  }

  private scheduleBoundaryRetirementRecovery(
    executionId: string,
    attempt: number,
  ): void {
    if (this.disposed) return;
    if (this.boundaryRetirementRecoveryTimers.has(executionId)) return;
    const delays = [5_000, 15_000, 60_000] as const;
    const delay = delays[attempt] ?? 300_000;
    const timer = setTimeout(() => {
      this.boundaryRetirementRecoveryTimers.delete(executionId);
      void this.attemptBoundaryRetirementRecovery(executionId, attempt).catch(
        (error: unknown) => {
          console.warn(
            `[agents] boundary retirement timer failed for ${executionId}: ` +
              (error instanceof Error ? error.message : String(error)),
          );
        },
      );
    }, delay);
    timer.unref?.();
    this.boundaryRetirementRecoveryTimers.set(executionId, timer);
  }

  private async attemptBoundaryRetirementRecovery(
    executionId: string,
    attempt: number,
  ): Promise<void> {
    if (this.disposed) return;
    const failed = this.failedBoundaryRetirements.get(executionId);
    if (!failed) return;
    const boundary = failed.boundary;
    try {
      await boundary.stopAndProve();
    } catch (error) {
      console.warn(
        `[agents] boundary retirement retry ${attempt + 1} for ${executionId} failed: ` +
          (error instanceof Error ? error.message : String(error)),
      );
      this.scheduleBoundaryRetirementRecovery(executionId, attempt + 1);
      return;
    }
    if (this.executionBoundaries.get(executionId) === boundary) {
      this.executionBoundaries.delete(executionId);
    }
    if (this.failedBoundaryRetirements.get(executionId) === failed) {
      this.failedBoundaryRetirements.delete(executionId);
    }
    this.executionBoundary.clearRetirementFailure?.(boundary.generation);
    await this.removeRetiredSessionDir(executionId);
    console.log(
      `[agents] boundary retirement for ${executionId} recovered on retry ${attempt + 1}`,
    );
  }

  private async retirePreparedBoundary(
    executionId: string,
    boundary: PreparedBoundary,
  ): Promise<void> {
    try {
      await boundary.stopAndProve();
    } catch (error) {
      this.executionBoundaries.set(executionId, boundary);
      this.recordFailedBoundaryRetirement(executionId, boundary, error);
      throw error;
    }
    if (this.executionBoundaries.get(executionId) === boundary) {
      this.executionBoundaries.delete(executionId);
    }
    if (
      this.failedBoundaryRetirements.get(executionId)?.boundary === boundary
    ) {
      this.failedBoundaryRetirements.delete(executionId);
    }
    await this.removeRetiredSessionDir(executionId);
  }

  private async retirePreparedBoundaryAfterFailure(
    executionId: string,
    boundary: PreparedBoundary,
    primaryError: unknown,
  ): Promise<never> {
    try {
      await this.retirePreparedBoundary(executionId, boundary);
    } catch (teardownError) {
      throw new AggregateError(
        [primaryError, teardownError],
        "execution admission failed and boundary teardown could not be proven",
      );
    }
    throw primaryError;
  }

  /** Convert authority-bearing listener state into the minimal owner-facing
   * diagnostic contract. The HMAC id is stable only for this generation and
   * cannot reveal or be replayed as the broker lease id. */
  private boundaryPortsSnapshot(
    executionId: string,
    boundary: PreparedBoundary,
  ): ExecutionBoundaryPortsSnapshot {
    const discovery = boundary.portDiscoveryStatus();
    return {
      version: EXECUTION_BOUNDARY_PORTS_VERSION,
      discovery: {
        state: discovery.state,
        ...(discovery.issue ? { issue: discovery.issue } : {}),
      },
      ports: boundary.activePorts().map((mapping) => ({
        id: this.boundaryPortId(executionId, boundary, mapping.leaseId),
        protocol: "tcp" as const,
        port: mapping.displayPort,
        purpose: mapping.purpose,
        source: mapping.source,
      })),
    };
  }

  private boundaryPortId(
    executionId: string,
    boundary: PreparedBoundary,
    leaseId: string,
  ): string {
    return createHmac("sha256", boundary.generation)
      .update(executionId)
      .update("\0")
      .update(leaseId)
      .digest("base64url")
      .slice(0, 32);
  }

  private sameOpaquePortId(left: string, right: string): boolean {
    if (!/^[A-Za-z0-9_-]{32}$/.test(left) || right.length !== left.length) {
      return false;
    }
    return timingSafeEqual(Buffer.from(left), Buffer.from(right));
  }

  /** Mint (or reuse) the dedicated authenticated preview façade for a live
   * mapping. This trusted-engine method never returns the real listener. */
  async openBoundaryPort(
    executionId: string,
    portId: string,
  ): Promise<import("./containment/preview-gateway").PreviewNavigation> {
    const boundary = this.executionBoundaries.get(executionId);
    if (!boundary) throw new Error("execution boundary is unavailable");
    const mapping = boundary
      .activePorts()
      .find((candidate) =>
        this.sameOpaquePortId(
          portId,
          this.boundaryPortId(executionId, boundary, candidate.leaseId),
        ),
      );
    if (!mapping) throw new Error("session preview is no longer active");
    if (mapping.host !== "127.0.0.1" && mapping.host !== "::1") {
      throw new Error("session preview target is not loopback");
    }
    const target: PreviewTarget = {
      targetHost: mapping.host,
      targetPort: mapping.port,
      displayPort: mapping.displayPort,
    };
    let previews = this.boundaryPreviews.get(executionId);
    if (!previews) {
      previews = new Map();
      this.boundaryPreviews.set(executionId, previews);
    }
    let gateway = previews.get(portId);
    if (!gateway) {
      gateway = this.previewGatewayFactory.open(target);
      previews.set(portId, gateway);
      void gateway.catch(() => {
        if (previews?.get(portId) === gateway) previews.delete(portId);
        if (previews?.size === 0) this.boundaryPreviews.delete(executionId);
      });
    }
    const opened = await gateway;
    // A listener can disappear while bind/start is awaiting. Never publish a
    // façade for a retired mapping or replacement execution.
    const stillActive =
      this.executionBoundaries.get(executionId) === boundary &&
      boundary
        .activePorts()
        .some((candidate) =>
          this.sameOpaquePortId(
            portId,
            this.boundaryPortId(executionId, boundary, candidate.leaseId),
          ),
        );
    if (!stillActive) {
      previews.delete(portId);
      if (previews.size === 0) this.boundaryPreviews.delete(executionId);
      await opened.close().catch(() => undefined);
      throw new Error("session preview is no longer active");
    }
    return opened.navigation();
  }

  private retireMissingBoundaryPreviews(
    executionId: string,
    activePortIds: ReadonlySet<string>,
  ): void {
    const previews = this.boundaryPreviews.get(executionId);
    if (!previews) return;
    for (const [portId, gateway] of previews) {
      if (activePortIds.has(portId)) continue;
      previews.delete(portId);
      void gateway.then((opened) => opened.close()).catch(() => undefined);
    }
    if (previews.size === 0) this.boundaryPreviews.delete(executionId);
  }

  private async closeBoundaryPreviews(executionId: string): Promise<void> {
    const previews = this.boundaryPreviews.get(executionId);
    this.boundaryPreviews.delete(executionId);
    if (!previews) return;
    const results = await Promise.allSettled(
      [...previews.values()].map(async (gateway) => (await gateway).close()),
    );
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        "failed to revoke preview capabilities",
      );
    }
  }

  private observeBoundaryPorts(
    executionId: string,
    agentId: string,
    boundary: PreparedBoundary,
  ): void {
    this.boundaryPortSubscriptions.get(executionId)?.();
    const unsubscribe = boundary.onPortsChanged(() => {
      const snapshot = this.boundaryPortsSnapshot(executionId, boundary);
      this.retireMissingBoundaryPreviews(
        executionId,
        new Set(snapshot.ports.map((port) => port.id)),
      );
      this.events.onBoundaryPortsChanged?.(agentId, executionId, snapshot);
    });
    this.boundaryPortSubscriptions.set(executionId, unsubscribe);
  }

  private stopObservingBoundaryPorts(executionId: string): void {
    this.boundaryPortSubscriptions.get(executionId)?.();
    this.boundaryPortSubscriptions.delete(executionId);
  }

  /** Observe the complete post-install proof without holding provider startup.
   * It combines the live behavioral canary with a fresh territory snapshot.
   * The boundary implementation revokes itself on canary rejection; the extra
   * idempotent stop below extends that guarantee to territory drift and to
   * injected/custom backends. */
  private observeBoundaryAttestation(
    executionId: string,
    adapter: AgentAdapter,
    boundary: PreparedBoundary,
    protectionAttestation: Promise<void> = boundary.attestation,
  ): void {
    const failureSignal = new Promise<never>((_resolve, reject) => {
      void protectionAttestation.then(
        () => {
          if (this.boundaryAttestations.get(executionId) === record) {
            this.boundaryAttestations.delete(executionId);
          }
        },
        async (attestationError: unknown) => {
          if (this.boundaryAttestations.get(executionId) !== record) return;
          let teardownError: unknown;
          try {
            await boundary.stopAndProve();
          } catch (error) {
            teardownError = error;
            this.recordFailedBoundaryRetirement(executionId, boundary, error);
          }
          if (this.boundaryAttestations.get(executionId) !== record) return;

          const cancelled = attestationError instanceof AdmissionCancelledError;
          const failure: AgentFailure = cancelled
            ? {
                kind: "lifecycle-superseded",
                stage: "prompt",
                agentId: adapter.agentId,
                message:
                  "The conversation was closed while its execution protection was being verified.",
              }
            : {
                kind: "design-protection-failed",
                stage: "prompt",
                agentId: adapter.agentId,
                message:
                  "The agent was stopped because Design protection could not be proven.",
              };
          record.failure = failure;
          if (!cancelled) {
            console.error(
              `[agents] ${adapter.agentId} Design protection failed for ${executionId}: ` +
                `${attestationError instanceof Error ? attestationError.message : String(attestationError)}` +
                (teardownError
                  ? `; teardown retry required: ${teardownError instanceof Error ? teardownError.message : String(teardownError)}`
                  : ""),
            );
            this.publishBoundaryAttestationFailure(executionId);
          }
          reject(new AgentFailureError(failure));

          // The kernel tree is already stopped. Release adapter-owned memory
          // and any preview façade independently; neither cleanup is allowed to
          // delay the exact failure signal or poison another execution.
          this.stopObservingBoundaryPorts(executionId);
          void this.closeBoundaryPreviews(executionId).catch((error) => {
            console.warn(
              `[agents] ${adapter.agentId} preview cleanup(${executionId}) failed after Design protection failure: ` +
                (error instanceof Error ? error.message : String(error)),
            );
          });
          if (this.executionToAgent.get(executionId) === adapter.agentId) {
            void adapter.disposeSession?.(executionId).catch((error) => {
              console.warn(
                `[agents] ${adapter.agentId} disposeSession(${executionId}) failed after Design protection failure: ` +
                  (error instanceof Error ? error.message : String(error)),
              );
            });
          }
        },
      );
    });
    const record = {
      boundary,
      completion: protectionAttestation,
      failure: null as AgentFailure | null,
      failureSignal,
    };
    this.boundaryAttestations.set(executionId, record);
    // A status event may be the only consumer when a provider answers before
    // the canary. Keep the rejection owned even when no RPC is currently
    // racing it.
    void failureSignal.catch(() => undefined);
  }

  private publishBoundaryAttestationFailure(executionId: string): boolean {
    const record = this.boundaryAttestations.get(executionId);
    if (record?.failure?.kind !== "design-protection-failed") return false;
    return this.updateBoundaryStatus(executionId, (current) => ({
      ...current,
      state: "unavailable",
      designProtection: {
        ...current.designProtection,
        enforced: false,
      },
      failure: "design-protection-failed",
      checkedAt: Date.now(),
    }));
  }

  /** Race only the failure edge. A successful attestation never waits on or
   * replaces the provider operation's result. */
  private raceBoundaryAttestation<T>(
    executionId: string,
    operation: Promise<T>,
    onLateSettlement?: () => Promise<void>,
  ): Promise<T> {
    const record = this.boundaryAttestations.get(executionId);
    if (!record) return operation;
    if (record.failure) {
      if (onLateSettlement) {
        void operation
          .then(onLateSettlement, onLateSettlement)
          .catch(() => undefined);
      }
      return Promise.reject(new AgentFailureError(record.failure));
    }
    let operationSettled = false;
    const trackedOperation = operation.then(
      (value) => {
        operationSettled = true;
        return value;
      },
      (error: unknown) => {
        operationSettled = true;
        throw error;
      },
    );
    const failureSignal = record.failureSignal.catch((error: unknown) => {
      if (!operationSettled && onLateSettlement) {
        void trackedOperation
          .then(onLateSettlement, onLateSettlement)
          .catch(() => undefined);
      }
      throw error;
    });
    return Promise.race([trackedOperation, failureSignal]);
  }

  private assertBoundaryAttestationHealthy(executionId: string): void {
    const failure = this.boundaryAttestations.get(executionId)?.failure;
    if (failure) throw new AgentFailureError(failure);
  }

  /** Publish a replacement snapshot for the exact live execution. The status
   * map is the race guard: provisional and retired executions cannot emit, and
   * callers can update only the redacted contract already admitted here. */
  private updateBoundaryStatus(
    executionId: string,
    update: (current: ExecutionBoundaryStatus) => ExecutionBoundaryStatus,
  ): boolean {
    const current = this.executionToBoundaryStatus.get(executionId);
    const agentId = this.executionToAgent.get(executionId);
    if (!current || !agentId) return false;
    const next = update(current);
    this.executionToBoundaryStatus.set(executionId, next);
    this.events.onBoundaryStatusChanged?.(agentId, executionId, next);
    return true;
  }

  /** Explain why a live execution is being retired before its capability and
   * process tree are revoked. This is diagnostic only; the synchronous status
   * update does not weaken or delay the fail-closed lifecycle transition. */
  markBoundaryDraining(
    executionId: string,
    transition: "territory-restart",
  ): boolean {
    const transitionedAt = Date.now();
    return this.updateBoundaryStatus(executionId, (current) => ({
      ...current,
      state: "draining",
      lifecycle: { lastTransition: transition, transitionedAt },
      checkedAt: transitionedAt,
    }));
  }

  /** Undo markBoundaryDraining for a session that SURVIVED a failed retire
   * (e.g. a streaming turn would not settle inside the territory transition's
   * bounded cancel). The session stays live and routable, so leaving it
   * `draining` would leave the renderer with stale lifecycle state and no repair
   * path — a drain that will never complete is a lie. Diagnostic only, exactly
   * like the mark it reverses. */
  markBoundaryDrainingCleared(executionId: string): boolean {
    const current = this.executionToBoundaryStatus.get(executionId);
    if (!current || current.state !== "draining") return false;
    return this.updateBoundaryStatus(executionId, (status) => {
      const { lifecycle: _lifecycle, ...rest } = status;
      return { ...rest, state: "ready", checkedAt: Date.now() };
    });
  }

  /** Called when a prompt succeeds — clears any prior auth-failed
   *  marker so the dot turns green again as soon as the user re-logs. */
  markAuthOk(agentId: string): void {
    this.runtimeAuthFailed.delete(agentId);
    this.lastConfirmedAuthentication.set(agentId, true);
    this.registryGeneration++;
    this.cachedAgents = null;
    this.cachedAgentsAt = null;
  }

  /** Should the runtime "auth-failed" marker still block this agent's
   *  probe result? It expires four ways:
   *    1. TTL (30 min) — long-app safety net.
   *    2. Credential file mtime > failure timestamp — user re-signed
   *       in via Terminal.app since we marked the agent failed. This is
   *       the critical case: without it, a single auth-required failure
   *       leaves Zeros stuck on "Sign in required" for 30 min even
   *       though the user just refreshed their token in another shell.
   *    3. Secret-store blob changed (secret-account probes, e.g. Cursor's
   *       API key) — the user re-pasted the key in Settings → Providers.
   *       Same rationale as #2: these agents have no credential-file mtime
   *       (latestAuthFileMtimeMs returns 0) AND auth-required disables the
   *       chat composer, so without this signal nothing could ever fire
   *       markAuthOk and the agent would stay amber for the full TTL after the
   *       key was fixed.
   *    4. markAuthOk on a successful prompt.
   */
  private async isAuthRuntimeInvalidated(
    agentId: string,
    probe: AuthProbe,
  ): Promise<boolean> {
    const entry = this.runtimeAuthFailed.get(agentId);
    if (entry === undefined) return false;
    if (
      Date.now() - entry.at > AgentGateway.AUTH_FAIL_TTL_MS ||
      entry.configFingerprint !== this.providerAuthConfigFingerprint(agentId)
    ) {
      this.runtimeAuthFailed.delete(agentId);
      return false;
    }
    if (entry.routeFiles) {
      if (entry.routeFiles.signal === claudeRouteFileSignal(entry.routeFiles.route)) return true;
      this.runtimeAuthFailed.delete(agentId);
      return false;
    }
    // Device entries follow their native CLI credentials. Only isolated roots
    // (and Cursor's privately projected credential) must ignore device probes.
    const profile = providerAccountProfile(agentId);
    if (
      !usesProviderApiKey(this.projectRoot, agentId) &&
      profile &&
      (profile.configDir || agentId === "cursor")
    )
      return true;
    const mtimeMs = await latestAuthFileMtimeMs(probe);
    if (mtimeMs > entry.at) {
      this.runtimeAuthFailed.delete(agentId);
      return false;
    }
    if (entry.secretFingerprint !== null) {
      const fp = await secretAccountFingerprint(probe);
      if (fp !== null && fp !== entry.secretFingerprint) {
        this.runtimeAuthFailed.delete(agentId);
        return false;
      }
    }
    return true;
  }

  /** Private credential/config change signal, never returned or logged. Saving
   * an unrelated provider or merely refreshing must not revive rejected auth. */
  private providerAuthConfigFingerprint(agentId: string): string {
    const configured = applyUserProviderConfig(this.projectRoot, agentId, {
      env: {},
    });
    const credential = acpCredentialSnapshot(agentId);
    if (findAgent(agentId)?.managedAcp) {
      return createHmac("sha256", this.providerAuthFingerprintNonce)
        .update(JSON.stringify([agentId, configured.cliBinary, credential?.method, credential?.accountId, credential?.revision, acpCredentialUnavailable(agentId)]))
        .digest("hex");
    }
    const variables =
      agentId === "claude"
        ? [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "CLAUDE_CODE_USE_BEDROCK",
            "AWS_REGION",
            "AWS_PROFILE",
            "CLAUDE_CODE_USE_VERTEX",
            "ANTHROPIC_VERTEX_PROJECT_ID",
            "CLOUD_ML_REGION",
          ]
        : agentId === "codex"
          ? ["OPENAI_API_KEY"]
          : agentId === "cursor" ? ["CURSOR_API_KEY"] : [];
    // Credentials key a signature of a private per-gateway challenge. Neither
    // the challenge nor these in-memory change signals are persisted or shared.
    return createHmac(
      "sha256",
      JSON.stringify([
        usesProviderApiKey(this.projectRoot, agentId),
        configured.cliBinary ?? null,
        usesProviderApiKey(this.projectRoot, agentId)
          ? null
          : [providerAccountProfile(agentId)?.id, providerAccountProfile(agentId)?.revision,
            providerAccountProfile(agentId)?.configDir],
        ...variables.map(
          (key) => configured.env?.[key] ?? process.env[key] ?? null,
        ),
      ]),
    )
      .update(this.providerAuthFingerprintNonce)
      .digest("hex");
  }

  /** Whether a live Local execution runs under an older provider connection. */
  private connectionAdoptionNeeded(agentId: string, sessionId: string): boolean {
    // Cloud executions keep the credential their admission minted.
    if (this.connectionAdoptions.has(sessionId)) return true;
    const adopted = this.executionAuthFingerprint.get(sessionId);
    return !!adopted && adopted !== this.providerAuthConfigFingerprint(agentId);
  }

  /** A Local execution follows the host's current provider connection.
   * Switching between an API key, a CLI login and saved accounts reaches the
   * next turn in place: the execution, its route and the provider conversation
   * stay live, so nothing needs a reconnect or restart. A turn that is already
   * running keeps the process it started with. Returns the connection the
   * execution now runs under. */
  private async adoptProviderConnection(
    agentId: string,
    sessionId: string,
    adapter: AgentAdapter,
    options: { retireUnsupported: boolean; desktopSignal?: AbortSignal },
  ): Promise<string | undefined> {
    if (!this.connectionAdoptionNeeded(agentId, sessionId))
      return this.executionAuthFingerprint.get(sessionId);
    // A concurrent read or prompt joins the restart already under way.
    for (let flight = this.connectionAdoptions.get(sessionId); flight;
      flight = this.connectionAdoptions.get(sessionId)) {
      await flight.catch(() => undefined);
      options.desktopSignal?.throwIfAborted();
    }
    const adopted = this.executionAuthFingerprint.get(sessionId);
    if (!adopted || adopted === this.providerAuthConfigFingerprint(agentId))
      return adopted;
    const updateCredentials =
      resolveAgentCapabilityPorts(adapter).runtimeConfiguration
        ?.updateCredentials;
    const keys = findAgent(agentId)?.managedAcp ? [] : PROVIDER_CONNECTION_ENV[agentId];
    if (!updateCredentials || !keys) {
      if (!options.retireUnsupported) return adopted;
      // Without an adoption path the old process must not keep its credential.
      await this.endSession(agentId, sessionId, { failClosed: true });
      throw new AgentFailureError({
        kind: "session-expired", stage: "prompt",
        message: "The provider connection changed. Reconnect this session before sending.",
      });
    }
    const flight = this.applyProviderConnection(
      agentId, sessionId, adopted, updateCredentials, keys, options.desktopSignal,
    );
    this.connectionAdoptions.set(sessionId, flight);
    try {
      return await flight;
    } finally {
      if (this.connectionAdoptions.get(sessionId) === flight)
        this.connectionAdoptions.delete(sessionId);
    }
  }

  private async applyProviderConnection(
    agentId: string,
    sessionId: string,
    previous: string,
    updateCredentials: NonNullable<
      NonNullable<AgentCapabilityPorts["runtimeConfiguration"]>["updateCredentials"]
    >,
    keys: readonly string[],
    desktopSignal?: AbortSignal,
  ): Promise<string> {
    let adopted = previous;
    // Record a completed update even across detach, but never follow it
    // with a new selection on behalf of the previous desktop.
    for (let attempt = 0; attempt < 3; attempt++) {
      desktopSignal?.throwIfAborted();
      const fingerprint = this.providerAuthConfigFingerprint(agentId);
      if (fingerprint === adopted) break;
      assertDesktopProviderAvailable(agentId);
      const connection = this.currentProviderConnection(agentId, sessionId, keys);
      try {
        await this.raceBoundaryAttestation(
          sessionId,
          Promise.resolve(
            updateCredentials({
              sessionId,
              keys: connection.keys,
              env: connection.env,
              ...(connection.cliBinary ? { cliBinary: connection.cliBinary } : {}),
              authenticationContext: fingerprint,
            }),
          ),
        );
      } catch (error) {
        // Each iteration can target another account. A late rejection belongs
        // to this attempted identity, never the selection at rejection time.
        if (!desktopSignal?.aborted &&
            (error as { failure?: { kind?: string } }).failure?.kind === "auth-required" &&
            this.executionToAgent.get(sessionId) === agentId &&
            fingerprint === this.providerAuthConfigFingerprint(agentId)) {
          this.markAuthFailed(agentId);
        }
        throw error;
      }
      // An execution retired meanwhile keeps no record; its prompt fails as
      // an ended session.
      if (this.executionToAgent.get(sessionId) !== agentId) return adopted;
      this.executionAuthFingerprint.set(sessionId, fingerprint);
      adopted = fingerprint;
    }
    return adopted;
  }

  /** The connection variables a fresh spawn of this execution would receive. */
  private currentProviderConnection(
    agentId: string,
    sessionId: string,
    keys: readonly string[],
  ): { env: Record<string, string>; keys: readonly string[]; cliBinary?: string } {
    const source = this.executionConnectionSources.get(sessionId);
    const spawn = normalizeProviderSpawn(
      applyUserProviderConfig(
        source?.cwd ?? this.executionToCwd.get(sessionId) ?? this.projectRoot,
        agentId,
        {
          env: source?.env ?? completeAgentSpawnEnv(undefined),
          cliBinary: source?.cliBinary,
        },
        source?.mainRepoRoot ?? this.executionToMainRepoRoot.get(sessionId),
      ),
    );
    const env =
      this.sanitizeProviderEnv(stripBrowserServiceCredentials(spawn.env)) ?? {};
    // A live switch to a company cloud replaces the same variables a fresh launch
    // would filter, including any that were removed from the projected env.
    const route = agentId === "claude" ? claudeRoute(env) : undefined;
    if (route) {
      const routeKey = route === "bedrock" ? isBedrockEnvKey : isVertexEnvKey;
      keys = [...new Set([
        ...keys,
        ...Object.keys(source?.env ?? {}).filter(routeKey),
        ...Object.keys(env).filter(routeKey),
      ])];
    }
    const connection: Record<string, string> = {};
    for (const key of keys) {
      const value = env[key];
      if (typeof value === "string") connection[key] = value;
    }
    return {
      env: connection,
      keys,
      ...(spawn.cliBinary ? { cliBinary: spawn.cliBinary } : {}),
    };
  }

  /** The Settings executable a Local prompt on this execution runs, or null.
   * Cloud executions have no Local connection source and never an override.
   * Starts the background `--version` probe; never throws. */
  providerBinaryOverridePath(agentId: string, sessionId: string): string | null {
    const source = this.executionConnectionSources.get(sessionId);
    // A Local renderer couriers the Settings path with every spawn; without
    // one this skips the settings read on every prompt.
    if ((agentId !== "claude" && agentId !== "codex") ||
        this.executionToAgent.get(sessionId) !== agentId || !source?.cliBinary?.trim()) return null;
    try {
      const binary = overrideBinaryPath(agentId, this.currentProviderConnection(agentId, sessionId, []).cliBinary);
      if (binary) void probeOverrideBinaryVersion(binary, { pathValue: source.env.PATH });
      return binary;
    } catch {
      return null;
    }
  }

  private readonly setupNotice: AgentGatewayOptions["setupNotice"];
  private readonly executionCommands = new Map<string, readonly { name: string }[]>();

  constructor(opts: AgentGatewayOptions) {
    this.setupNotice = opts.setupNotice;
    this.projectRoot = opts.projectRoot;
    this.events = {
      ...opts.events,
      onSessionUpdate: (agentId, notification) => {
        const { sessionId, executionId, update } = notification;
        if (this.setupNotice && update.sessionUpdate === "available_commands_update" &&
            (!executionId || executionId === sessionId) && this.sessionAgentId(sessionId) === agentId)
          this.executionCommands.set(sessionId, update.availableCommands);
        opts.events.onSessionUpdate(agentId, notification);
      },
    };
    this.executionBoundary =
      opts.executionBoundary ??
      new RoutingExecutionBoundary({
        host: new HostExecutionBoundary({ projectRoot: opts.projectRoot }),
      });
    this.previewGatewayFactory =
      opts.previewGatewayFactory ?? localPreviewGatewayFactory;
    this.sessionTools = new AgentSessionToolRegistry(opts.sessionToolFactory);
    this.personAnswersPermissions = opts.personAnswersPermissions === true;
    this.hostPolicy = opts.hostPolicy;
    if (!opts.hostPolicy) {
      this.localRuntimeIdle = opts.localRuntimeIdle;
      this.localRuntimeClocks = opts.localRuntimeClocks;
    }
    this.cursorHost = opts.cursorHost;
  }

  /** Replace the MCP server registry. The engine boot-loads this from the
   *  resolved (user-level) settings; the Customize → MCP surface re-invokes it
   *  on every edit. Because the deduped view is shared by reference with every
   *  adapter ctx (see `mcpServersView`), the NEXT session each agent starts
   *  uses the new registry — no app restart, and in-flight sessions are
   *  untouched. Idempotent + safe to call before any adapter exists (boot). */
  setMcpServers(servers: readonly McpServerRegistration[]): void {
    this.mcpServers.splice(0, this.mcpServers.length, ...servers);
    this.refreshMcpView();
  }

  /** The Zeros MCP gateway's localhost URL (set by the engine when the gateway
   *  is running), or null when it's down. When set, every session is injected
   *  one extra http server pointing at the gateway, which fronts the auth:"oauth"
   *  backends (they're held out of direct injection by resolveMcpServers). */
  private gatewayServer: McpGatewayEndpoint | null = null;
  /** Live Local agent process-group roots and the workspace each belongs to,
   *  for the trusted desktop's Resources census. PIDs only, never argv. */
  agentProcessRoots(): { pid: number; workspaceId: string | null; cwd: string | null }[] {
    const roots: { pid: number; workspaceId: string | null; cwd: string | null }[] = [];
    for (const [executionId, boundary] of this.executionBoundaries) {
      const lifecycle = hostOwnedLifecycleSnapshot(boundary);
      for (const group of lifecycle?.groups ?? []) {
        roots.push({
          pid: group.pid,
          workspaceId: this.executionToWorkspace.get(executionId) ?? null,
          cwd: this.executionToCwd.get(executionId) ?? null,
        });
      }
    }
    return roots;
  }

  private readonly gatewayCatalogs = new Map<string, () => string>();
  private mcpCallers?: McpGatewayCallers;
  private mcpApprovalBroker?: McpToolApprovals;
  private get mcpApprovals(): McpToolApprovals { return this.mcpApprovalBroker ??= new McpToolApprovals(this.events); }
  /** The question for work on another computer, in the chat whose agent wants it (local-orchestration/elsewhere.ts). */
  confirmHandover(caller: { agentId: string; executionId: string }, question: HandoverQuestion, signal: AbortSignal): Promise<"once" | "always" | null> {
    return this.mcpApprovals.confirm(caller, question, signal);
  }
  /** Whether agents may go on, in the chat where the person last wrote (local-orchestration/hand-ons.ts). */
  confirmGoOn(caller: { agentId: string; executionId: string }, title: string, signal: AbortSignal): Promise<boolean | null> {
    return this.mcpApprovals.goOn(caller, title, signal);
  }
  /** Each chat gets its own gateway capability, so a tool set to Ask is
   * asked in that chat (gateway/callers.ts). */
  setMcpCallers(callers: McpGatewayCallers): void {
    this.mcpCallers = callers;
    callers.setApprover((request) => this.mcpApprovals.request(request));
  }
  /** Swap the shared gateway capability in `env` for one bound to this
   * execution. Only an engine-owned gateway (a registered catalog) qualifies. */
  private bindMcpGatewayCaller(servers: readonly McpServerRegistration[], env: Record<string, string>, caller: McpGatewayCaller): void {
    if (!this.mcpCallers) return;
    const gateway = servers.find((server) => server.name === MCP_GATEWAY_SERVER_NAME);
    if (gateway?.transport !== "http" || gateway.headersFromEnv?.Authorization !== MCP_GATEWAY_CAPABILITY_ENV) return;
    if (!this.gatewayCatalogs.has(gateway.url) || !env[MCP_GATEWAY_CAPABILITY_ENV]) return;
    env[MCP_GATEWAY_CAPABILITY_ENV] = this.mcpCallers.mint(gateway.url, caller);
  }
  private scopedMcpGateway?: (root: string, backends: import("./mcp-registry").GatewayBackend[]) => Promise<McpGatewayEndpoint | null>;
  setScopedMcpGateway(resolve: NonNullable<AgentGateway["scopedMcpGateway"]>): void { this.scopedMcpGateway = resolve; }
  /** `delivery` is filled in with what the resolve did with This computer's names (D49). */
  private organizationMcpResolver?: (workspaceId: string, env: Record<string, string>, signal?: AbortSignal, local?: OrganizationMcpLocalServers,
    delivery?: OrganizationMcpDelivery) => Promise<McpServerRegistration[]>;
  setOrganizationMcpResolver(resolve: NonNullable<AgentGateway["organizationMcpResolver"]>): void { this.organizationMcpResolver = resolve; }
  /** The selected organization, for Local chats in workspaces this Mac owns. */
  private localChatMcpOrganization?: () => string | null;
  setLocalChatMcpOrganization(read: () => string | null): void { this.localChatMcpOrganization = read; }
  private mcpLauncher?: (servers: McpServerRegistration[], cwd: string, env: Record<string, string>, workspaceId?: string, signal?: AbortSignal) => Promise<{ servers: McpServerRegistration[]; unavailable: UnavailableMcpServer[] }>;
  setMcpLauncher(launch: NonNullable<AgentGateway["mcpLauncher"]>): void { this.mcpLauncher = launch; }
  /** Told, as each chat starts, which MCP servers it started with and which
   *  it could not start (Customize's "Couldn't start", Cust-MCP-States #4). */
  private mcpStartReporter?: (report: { started: readonly string[]; unavailable: readonly UnavailableMcpServer[] }) => void;
  setMcpStartReporter(report: NonNullable<AgentGateway["mcpStartReporter"]>): void { this.mcpStartReporter = report; }
  /** Task 9: per-server gateway routes, and whether this build routes servers through them. */
  private mcpServerRoutes?: McpServerRouter;
  private mcpGatewayAll: () => boolean = mcpGatewayAllEnabled;
  setMcpServerRoutes(routes: McpServerRouter, enabled: () => boolean = mcpGatewayAllEnabled): void {
    this.mcpServerRoutes = routes;
    this.mcpGatewayAll = enabled;
  }
  private mcpSecretResolver?: (servers: McpServerRegistration[], env: Record<string, string>) => void;
  setMcpSecretResolver(resolve: NonNullable<AgentGateway["mcpSecretResolver"]>): void { this.mcpSecretResolver = resolve; }
  registerGatewayCatalog(url: string, revision: () => string): void { this.gatewayCatalogs.set(url, revision); }
  /** The Zeros gateway at a chat's gateway address: its servers' rows and
   * Sign in in the chat's Tools list. */
  private mcpGatewayAt?: (url: string) => McpGatewayChatView | undefined;
  setMcpGatewayLookup(lookup: NonNullable<AgentGateway["mcpGatewayAt"]>): void { this.mcpGatewayAt = lookup; }
  private executionMcpGateway(executionId: string): McpGatewayChatView | undefined {
    const url = this.executionMcpDelivery.get(executionId)?.gatewayUrl;
    return url ? this.mcpGatewayAt?.(url) : undefined;
  }
  setGatewayServer(endpoint: McpGatewayEndpoint | null, revision?: () => string): void {
    this.gatewayServer = endpoint;
    const url = endpoint?.url;
    // Keep the source when new sessions omit an empty gateway: older sessions
    // still need to withdraw its former tools on their next send.
    if (url && revision) this.registerGatewayCatalog(url, revision);
  }

  private scopedLocalServicePorts(
    servers: readonly McpServerRegistration[] = this.mcpServers,
  ): number[] {
    return this.localPortsForUrls(
      servers.flatMap((server) =>
        server.transport !== "stdio" && server.name !== "zeros-gateway"
          ? [server.url]
          : [],
      ),
    );
  }

  private trustedLocalServicePorts(servers: readonly McpServerRegistration[]): number[] {
    return this.localPortsForUrls(servers.flatMap(server => server.transport === "http" && this.gatewayCatalogs.has(server.url) ? [server.url] : []));
  }

  private localPortsForUrls(urls: readonly string[]): number[] {
    const ports = new Set<number>();
    for (const raw of urls) {
      try {
        const parsed = new URL(raw);
        const host = parsed.hostname.toLowerCase();
        if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") {
          continue;
        }
        const port = parsed.port
          ? Number.parseInt(parsed.port, 10)
          : parsed.protocol === "https:"
            ? 443
            : parsed.protocol === "http:"
              ? 80
              : 0;
        if (Number.isInteger(port) && port >= 1 && port <= 65_535) {
          ports.add(port);
        }
      } catch {
        // Registry validation owns malformed URLs; they do not become a
        // capability merely because a session is being admitted.
      }
    }
    return [...ports].sort((a, b) => a - b);
  }
  /** Recompute the shared, deduped adapter-facing view IN PLACE (the reference
   *  is shared with live adapter ctxs, so we mutate rather than reassign). */
  private refreshMcpView(): void {
    const deduped = dedupeMcpServers(this.mcpServers);
    this.mcpServersView.splice(0, this.mcpServersView.length, ...deduped);
  }

  /** Resolve the per-session MCP registry — the user + managed set, plus the
   *  session repo's PERSONAL repo-local servers (the Customize tab's repo
   *  scope), plus the gateway endpoint when it's up. `mainRepoRoot` is the
   *  workspace's primary checkout (repo-local lives there, shared by every
   *  worktree); absent (a plain-folder chat) it falls back to cwd — the same
   *  layering mergeSpawnEnv uses. Re-resolving per spawn (rather than reusing
   *  the boot view) keeps a settings edit live for the NEXT session without a
   *  registry reload race. Async because the repo-local trust check shells
   *  `git check-ignore` (off the event loop — the old sync resolve blocked the
   *  whole engine per spawn). Registry read failures fall back to the global
   *  view. A server that cannot start (missing saved variable, folder or
   *  launch failure) is left out and recorded in `unavailable`; the chat
   *  starts with the rest. A Local workspace an organization owns gets these
   *  This computer servers too (D91), with the organization's and Myself. */
  private async resolveSessionMcp(
    agentId: string,
    cwd: string,
    mainRepoRoot?: string,
    env?: Record<string, string>,
    workspaceId?: string,
    signal?: AbortSignal,
    unavailable: UnavailableMcpServer[] = [],
    executionId?: string,
  ): Promise<McpServerRegistration[]> {
    // A remote host's sessions start with no MCP servers: none of this computer's, an organization's or a checkout's.
    if (this.hostPolicy) return [];
    const launch = async (servers: McpServerRegistration[]) => {
      if (!this.mcpLauncher) return servers;
      const launched = await this.mcpLauncher(servers, cwd, env ?? {}, workspaceId, signal);
      unavailable.push(...launched.unavailable);
      return launched.servers;
    };
    const workspace = workspaceId ? getWorkspaceById(workspaceId) : undefined;
    // A Local workspace this Mac owns takes the selected organization's Myself
    // and organization servers, as Customize lists them for that selection.
    const deviceOwned = !!workspace && !workspace.organizationId && workspace.placement !== "cloud";
    const selectedOrganization = deviceOwned && this.organizationMcpResolver ? this.localChatMcpOrganization?.() ?? null : null;
    if (workspace?.organizationId || selectedOrganization) {
      if (!this.organizationMcpResolver || workspace!.placement === "cloud") throw new Error("Organisation MCP configuration is unavailable in this runtime.");
      const local = await this.resolveLocalSessionMcp(agentId, mainRepoRoot ?? cwd, unavailable);
      // This computer servers are the person's own: as in the local registry,
      // where the more specific and personal entry is first and wins, one of
      // them, turned off or not, keeps its name and an organization or Myself
      // server of that name is left out. When the control plane says both run
      // applied (D2, D49), a running one is renamed "<name>-this-computer"
      // and both run; a turned-off one still keeps the other off. Its sign-in
      // servers share the workspace's one gateway; the engine refreshes them there.
      let delivered: McpServerRegistration[];
      const delivery: OrganizationMcpDelivery = {};
      try {
        delivered = await this.organizationMcpResolver(workspaceId!, env ?? {}, signal, organizationLocalServers(local), delivery);
      } catch (error) {
        if (signal?.aborted) throw error;
        // Offline, signed out or a control-plane failure (D41, D91): the chat
        // still starts with This computer's servers, through the checkout's
        // own gateway as in a Local workspace this Mac owns, and lists the
        // organization's and Myself servers as unavailable. The host's request
        // timeout bounds the wait. No earlier resolve is reused: a failure
        // can't tell offline from access removed, and their sign-in servers
        // need Zeros for every call.
        console.warn(
          `[agents] ${agentId} MCP: organization servers unavailable for ${workspaceId}; starting with This computer's:`,
          error instanceof Error ? error.message : String(error),
        );
        // A checkout with no GitHub origin has no repository to resolve Used in
        // for: a workspace this Mac owns quietly keeps This computer's servers.
        if (!(deviceOwned && error instanceof McpCheckoutNotOnGitHubError))
          unavailable.push(error instanceof McpHostRefusal && error.code === "github_access" ? ORGANIZATION_MCP_NO_GITHUB_ACCESS : ORGANIZATION_MCP_UNAVAILABLE);
        this.recordMcpOffHere(executionId, local.offHere);
        const endpoint = local.gatewayBackends.length > 0 && this.scopedMcpGateway
          ? await this.scopedMcpGateway(mainRepoRoot ?? cwd, local.gatewayBackends)
          : null;
        if (endpoint && !env) throw new Error("MCP gateway credential environment is unavailable.");
        const injected = endpoint ? [gatewayRegistration(endpoint, env!)] : [];
        const own = this.withSavedMcpValues(this.withoutReservedMcpNames(agentId, local.servers, injected), env, unavailable);
        return this.throughMcpGateway(agentId, executionId, await launch(await this.validateSessionMcp([...injected, ...own], cwd, unavailable)),
          local.directDisabledTools, env, cwd, mainRepoRoot ?? cwd, configuredNames(local.servers));
      }
      const gateway = delivered.filter((server) => server.name === MCP_GATEWAY_SERVER_NAME);
      const organization = delivered.filter((server) => server.name !== MCP_GATEWAY_SERVER_NAME);
      const renamed = delivery.renamed;
      if (executionId) {
        if (delivery.labels?.size) this.executionMcpLabels.set(executionId, delivery.labels);
        else this.executionMcpLabels.delete(executionId);
        this.executionMcpNoticeNames.set(executionId, { ...(delivery.renamed?.size ? { renamed: delivery.renamed } : {}), ...(delivery.ids?.size ? { ids: delivery.ids } : {}) });
      }
      this.recordMcpOffHere(executionId, [...(local.offHere ?? []), ...(delivery.offHere ?? [])]);
      const localServers = renamed?.size ? local.servers.map((server) => renamed.has(server.name) ? { ...server, name: renamed.get(server.name)! } : server) : local.servers;
      // Off rules follow the server they were set on, renamed with it.
      const localDisabledTools = renamed?.size && local.directDisabledTools
        ? Object.fromEntries(Object.entries(local.directDisabledTools).map(([name, off]) => [renamed.get(name) ?? name, off]))
        : local.directDisabledTools;
      const own = this.withSavedMcpValues(this.withoutReservedMcpNames(agentId, localServers, gateway), env, unavailable);
      // Both run keeps two servers at one address (D37, D49): only names are de-duplicated.
      const servers = dedupeMcpServers([...gateway, ...own, ...organization], { endpoints: !delivery.bothRun });
      return this.throughMcpGateway(agentId, executionId,
        await launch(await this.validateSessionMcp(servers, cwd, unavailable)),
        localDisabledTools, env, cwd, mainRepoRoot ?? cwd, configuredNames(local.servers, renamed));
    }
    try {
      const { servers, gatewayBackends, directDisabledTools, offHere } = await this.resolveLocalSessionMcp(agentId, mainRepoRoot ?? cwd, unavailable);
      this.recordMcpOffHere(executionId, offHere);
      const injected: McpServerRegistration[] = [];
      // The gateway endpoint fronting the auth:"oauth"/"header" backends.
      const gateway = this.scopedMcpGateway
        ? await this.scopedMcpGateway(mainRepoRoot ?? cwd, gatewayBackends)
        : this.gatewayServer;
      // A retained project listener can have an empty catalog. The legacy
      // setter itself controls whether its explicitly supplied URL is active.
      if (gateway && (!this.scopedMcpGateway || gatewayBackends.length > 0)) {
        if (!env) throw new Error("MCP gateway credential environment is unavailable.");
        injected.push(gatewayRegistration(gateway, env));
      }
      // Surface gateway backends that exist but have NO endpoint up yet.
      if (gatewayBackends.length > 0 && !gateway) {
        console.warn(
          `[agents] ${agentId} MCP: gateway-managed server(s) ` +
            `[${gatewayBackends.map((b) => b.name).join(", ")}] pending the MCP gateway (not yet available).`,
        );
      }
      const own = this.withSavedMcpValues(this.withoutReservedMcpNames(agentId, servers, injected), env, unavailable);
      return await this.throughMcpGateway(agentId, executionId, await launch(await this.validateSessionMcp([...injected, ...own], cwd, unavailable)),
        directDisabledTools, env, cwd, mainRepoRoot ?? cwd, configuredNames(servers));
    } catch (err) {
      if (err instanceof McpWorkingDirectoryError || this.scopedMcpGateway || this.mcpSecretResolver) throw err;
      console.warn(
        `[agents] ${agentId} MCP resolve failed for ${cwd}; using the global registry:`,
        err instanceof Error ? err.message : String(err),
      );
      unavailable.length = 0;
      return await this.validateSessionMcp(this.mcpServersView, cwd, unavailable);
    }
  }

  /** With mcpGatewayAll on, every server that would reach the agent directly
   *  gets its own gateway route instead, under the same name (so the tool
   *  names agents and saved rules know do not change). A remote server's route
   *  fronts its URL; a listen_url server's fronts the endpoint Zeros already
   *  launched; a command server's starts one process per chat when the agent
   *  connects, in the server's folder or else the chat's workspace (D17), and
   *  stops it with the chat. Routes apply Off rules and redaction; the original
   *  stays as `direct` for a provider that cannot take HTTP. Off, or without an
   *  execution to own the routes, servers go direct as before. A route failure
   *  keeps the direct servers. */
  private async throughMcpGateway(
    agentId: string,
    executionId: string | undefined,
    servers: McpServerRegistration[],
    disabledTools: Readonly<Record<string, string[]>> | undefined,
    env: Record<string, string> | undefined,
    cwd: string,
    repoRoot: string,
    /** This computer's servers among `servers`: the chat's name to the configured one. */
    local: ReadonlyMap<string, string>,
  ): Promise<McpServerRegistration[]> {
    const routes = this.mcpServerRoutes;
    if (executionId) this.executionLocalMcpRoutes.delete(executionId);
    if (!routes || !executionId || !env || !this.mcpGatewayAll()) return servers;
    const specs: { server: McpServerRegistration; spec: McpRouteSpec }[] = [];
    for (const server of servers) {
      if (server.name === MCP_GATEWAY_SERVER_NAME || (server.transport !== "stdio" && server.zerosRoute)) continue;
      // Not launched (no launcher in this runtime): only its own listener can serve it.
      if (server.transport === "stdio" && server.listenUrl) continue;
      let upstream: McpRouteUpstream;
      let redact: string[] = [];
      try {
        const materialized = materializeMcpServerRegistration(server, env);
        if (materialized.transport === "stdio") {
          redact = Object.keys(server.transport === "stdio" ? server.envFromEnv ?? {} : {}).flatMap((name) => materialized.env?.[name] ?? []);
          upstream = {
            transport: "stdio",
            command: materialized.command,
            args: materialized.args ?? [],
            cwd: materialized.cwd ?? cwd,
            env: mcpServerEnvironment(env, materialized.env),
            workspaceRoot: cwd,
            repoRoot,
          };
        } else upstream = upstreamOf(materialized);
      } catch {
        continue; // Its own start reports the problem, as without the gateway.
      }
      const off = disabledTools && Object.hasOwn(disabledTools, server.name) ? disabledTools[server.name] : undefined;
      specs.push({ server, spec: { name: server.name, upstream, ...(off?.length ? { disabledTools: off } : {}), ...(redact.length ? { redact } : {}) } });
    }
    if (specs.length === 0) return servers;
    let registrations: McpServerRegistration[];
    try {
      registrations = await routes.admit(executionId, specs.map(({ spec }) => spec), env);
    } catch (error) {
      console.warn(`[agents] ${agentId} MCP: gateway routes unavailable; connecting servers directly:`, error instanceof Error ? error.message : String(error));
      return servers;
    }
    const byName = new Map(specs.map(({ server }, index) => [server.name, { ...registrations[index]!, direct: server } as McpServerRegistration]));
    const routedLocal = new Map(specs.flatMap(({ spec }) => {
      const configured = local.get(spec.name);
      return configured === undefined ? [] : [[spec.name, configured] as const];
    }));
    if (routedLocal.size) this.executionLocalMcpRoutes.set(executionId, { root: repoRoot, names: routedLocal, removed: new Set() });
    return servers.map((server) => byName.get(server.name) ?? server);
  }

  /** After a settings change (D39): each running chat's routes stop serving
   *  the This computer servers its checkout no longer runs directly (removed,
   *  turned off, or now a sign-in server), and serve again the ones added
   *  back. With mcpGatewayAll off these servers are the agent's own
   *  connection, and stay until the chat ends. */
  async refreshLocalMcpRoutes(): Promise<void> {
    const routes = this.mcpServerRoutes;
    if (!routes || this.executionLocalMcpRoutes.size === 0) return;
    const configured = new Map<string, Promise<ReadonlySet<string> | null>>();
    const read = (root: string) => {
      let names = configured.get(root);
      // A registry that can't be read changes nothing.
      if (!names) configured.set(root, names = resolveMcpServersForRepo(root).then((registry) => new Set(registry.servers.map((server) => server.name)), () => null));
      return names;
    };
    await Promise.all([...this.executionLocalMcpRoutes].map(async ([executionId, entry]) => {
      const names = await read(entry.root);
      if (!names || this.executionLocalMcpRoutes.get(executionId) !== entry) return;
      const removed = new Set([...entry.names].flatMap(([route, name]) => names.has(name) ? [] : [route]));
      if (removed.size === entry.removed.size && [...removed].every((name) => entry.removed.has(name))) return;
      this.executionLocalMcpRoutes.set(executionId, { ...entry, removed });
      await routes.setRemovedServers(executionId, removed).catch((error: unknown) =>
        console.warn(`[agents] MCP: could not update ${executionId}'s routes:`, error instanceof Error ? error.message : String(error)));
    }));
  }

  /** Reserve the injected gateway name: drop any resolved server that would
   *  collide with "zeros-gateway" (a name clash would overwrite the gateway
   *  entry in the adapters' name-keyed MCP maps). */
  private withoutReservedMcpNames(agentId: string, servers: McpServerRegistration[], injected: readonly McpServerRegistration[]): McpServerRegistration[] {
    const reserved = new Set(injected.map((s) => s.name));
    return servers.filter((s) => {
      if (!reserved.has(s.name)) return true;
      console.warn(
        `[agents] ${agentId} MCP: server "${s.name}" uses a reserved gateway name — ignored.`,
      );
      return false;
    });
  }

  /** This computer's servers for one checkout: direct servers, and the
   *  sign-in servers a gateway fronts. */
  private async resolveLocalSessionMcp(
    agentId: string,
    root: string,
    unavailable: UnavailableMcpServer[],
  ): Promise<ResolvedMcpRegistry> {
    const registry = await resolveMcpServersForRepo(root);
    for (const w of registry.warnings) console.warn(`[agents] ${agentId} MCP: ${w}`);
    unavailable.push(...registry.unavailable);
    return registry;
  }

  /** Fill each direct server's saved values into `env`; one whose values are
   *  gone is left out and recorded. */
  private withSavedMcpValues(
    servers: McpServerRegistration[],
    env: Record<string, string> | undefined,
    unavailable: UnavailableMcpServer[],
  ): McpServerRegistration[] {
    const resolver = this.mcpSecretResolver;
    return env && resolver ? servers.filter((server) => {
      try {
        resolver([server], env);
        return true;
      } catch (error) {
        unavailable.push(unavailableMcpServer(server.name, error));
        return false;
      }
    }) : servers;
  }

  private recordMcpOffHere(executionId: string | undefined, names: readonly string[] | undefined): void {
    if (!executionId) return;
    if (names?.length) this.executionMcpOffHere.set(executionId, names);
    else this.executionMcpOffHere.delete(executionId);
  }

  private recordUnavailableMcp(agentId: string, executionId: string, unavailable: readonly UnavailableMcpServer[], started: readonly McpServerRegistration[],
    configured: readonly McpServerRegistration[] = started): void {
    this.executionMcpDelivery.set(executionId, executionMcpDelivery(configured, started));
    // A command server behind a gateway route starts when the agent connects:
    // its route reports that start, or why it couldn't (McpServerRoutes logs).
    const routedCommand = (server: McpServerRegistration) => server.transport !== "stdio" && server.zerosRoute === true &&
      server.direct?.transport === "stdio" && !server.direct.listenUrl;
    try { this.mcpStartReporter?.({ started: started.filter((server) => !routedCommand(server)).map((server) => server.name), unavailable }); }
    catch (error) { console.warn(`[agents] ${agentId} MCP: start report failed:`, error instanceof Error ? error.message : String(error)); }
    if (unavailable.length === 0) return;
    for (const server of unavailable)
      console.warn(`[agents] ${agentId} MCP: started ${executionId} without "${server.name}": ${server.detail}`);
    this.executionUnavailableMcp.set(executionId, unavailable);
  }

  private async validateSessionMcp(servers: readonly McpServerRegistration[], cwd: string, unavailable: UnavailableMcpServer[]): Promise<McpServerRegistration[]> {
    const validated = await Promise.all(servers.map(async (server) => {
      if (server.transport !== "stdio" || !server.cwd) return server;
      try {
        return { ...server, cwd: await validateMcpWorkingDirectory(server.cwd, cwd) };
      } catch (error) {
        unavailable.push(unavailableMcpServer(server.name, error));
        return null;
      }
    }));
    return validated.filter((server) => server !== null);
  }

  /** Resolve only browser capabilities the selected provider exposes natively:
   * Claude's official Agent SDK/Chrome flag when "Use Claude Code with Chrome"
   * is on. The in-app Zeros browser reaches every provider, Codex included, as
   * `zeros_browser` tools through the session tool factory instead. A settings
   * failure degrades only this capability. */
  private async resolveBrowserUse(
    agentId: string,
    cwd: string,
    mainRepoRoot?: string,
  ): Promise<AgentBrowserUse | undefined> {
    if (agentId !== "claude") return undefined;
    try {
      // Claude's Chrome integration is provider-owned and needs no Zeros
      // browser lease, so it also works for chats bound directly to a folder.
      return claudeChromeEnabledForWorkspace(cwd, mainRepoRoot)
        ? { kind: "claude-agent-sdk" }
        : undefined;
    } catch (error) {
      this.events.onAgentStderr(
        agentId,
        `[zeros-browser] capability unavailable: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
  }

  // ── Engine-facing gateway API ───────────────────────────

  async listAgents(): Promise<EnrichedRegistryAgent[]> {
    // Concurrent calls share the same in-flight promise so we never
    // fan out N×(call count) subprocesses on render-loop churn.
    if (this.listAgentsInFlight) {
      if (this.listAgentsInFlightGeneration === this.registryGeneration)
        return this.listAgentsInFlight;
      // A credential changed while these probes were running. Serialize the
      // replacement sweep, but never adopt the obsolete auth result.
      await this.listAgentsInFlight.catch(() => undefined);
      return this.listAgents();
    }
    // Short freshness cache. Without this, back-to-back calls (e.g. a
    // settings panel that re-fetches on every focus + a chat-mount
    // effect on the same tick) re-spawn every probe — one install
    // probe + one auth probe + one version probe per agent per call. The 5-second
    // window keeps the cost bounded while still letting force-refresh
    // (via refreshRegistry) cut through. Tuned for renderer-churn
    // bursts, not for catching the moment the user installs a CLI —
    // that path uses refreshRegistry explicitly.
    if (
      this.cachedAgents &&
      this.cachedAgentsAt !== null &&
      Date.now() - this.cachedAgentsAt < LIST_AGENTS_FRESHNESS_MS
    ) {
      return this.cachedAgents;
    }
    const generation = this.registryGeneration;
    this.listAgentsInFlightGeneration = generation;
    const flight = this.listAgentsImpl()
      .then((result) => {
        if (generation === this.registryGeneration) {
          const claude = result.find((agent) => agent.id === "claude");
          this.claudeCloud = claude?.bedrockRegion ? { route: "bedrock", region: claude.bedrockRegion }
            : claude?.vertexRegion ? { route: "vertex", region: claude.vertexRegion } : undefined;
          this.programVersions = new Map(result.map((agent) => [agent.id, agent.installedVersion ?? null]));
          this.cachedAgents = result;
          this.cachedAgentsAt = Date.now();
        }
        return result;
      })
      .finally(() => {
        if (this.listAgentsInFlight === flight) this.listAgentsInFlight = null;
      });
    this.listAgentsInFlight = flight;
    return flight;
  }

  private async listAgentsImpl(): Promise<EnrichedRegistryAgent[]> {
    const claudeEnv = applyUserProviderConfig(this.projectRoot, "claude", {}).env;
    let claudeCloud = claudeCloudFor(claudeRoute(claudeEnv), claudeEnv);
    const apiKeySources = new Map<
      string,
      NonNullable<EnrichedRegistryAgent["apiKeySource"]>
    >();
    const runtimeOverrides = this.resolveRuntimeOverrides();
    const selectedBinaries = AGENT_MANIFEST.filter(agent => !agent.managedAcp).map(
      (agent) => runtimeOverrides.get(agent.id) ?? agent.cliBinary,
    );
    // Install-probe + auth-probe fan out in parallel. Version probe
    // is scoped to *installed* binaries only (running `--version` on
    // an ENOENT is slow ENOENT + noise in logs), so it waits for the
    // install probe first. probeCliVersion has its own 5min cache so
    // repeated listAgents calls are cheap.
    const [installed, authentication] = await Promise.all([
      probeCliInstalled(selectedBinaries),
      (async () => {
        const authenticated = new Set<string>();
        const unavailable = new Map<string, string>();
        await Promise.all(
          AGENT_MANIFEST.map(async (m) => {
            // Runtime invalidation wins. If the agent's CLI itself
            // told us "not logged in" recently, trust that over the
            // file/keychain probe (which can show stale positives) —
            // unless the credential file has been touched since the
            // failure, in which case the user has re-signed in via
            // Terminal.app and the probe result is fresh again.
            const invalidated = await this.isAuthRuntimeInvalidated(
              m.id,
              m.authProbe,
            );
            if (invalidated) {
              this.lastConfirmedAuthentication.set(m.id, false);
            }
            try {
              if (m.managedAcp) {
                if (acpCredentialUnavailable(m.id)) {
                  this.lastConfirmedAuthentication.delete(m.id);
                  unavailable.set(m.id, "Re-enter the saved connection for " + m.name + ".");
                  return;
                }
                const ready = !invalidated && (m.managedAcp.credentialOptional ||
                  (m.managedAcp.credentialReady?.(acpCredentialSnapshot(m.id)) ?? await evaluateAuthProbe(m.authProbe, this.providerProbeRunner(m.id))));
                this.lastConfirmedAuthentication.set(m.id, Boolean(ready));
                if (ready) authenticated.add(m.id);
                return;
              }
              const keyVar =
                m.id === "claude"
                  ? "ANTHROPIC_API_KEY"
                  : m.id === "codex"
                    ? "OPENAI_API_KEY"
                    : "CURSOR_API_KEY";
              const apiKeyMode = usesProviderApiKey(this.projectRoot, m.id);
              const profile = !apiKeyMode
                ? providerAccountProfile(m.id)
                : null;
              const usesKey = m.id === "cursor" || apiKeyMode;
              let effectiveKey: string | undefined;
              if (!profile && usesKey) {
                const configuredKey = applyUserProviderConfig(
                  this.projectRoot,
                  m.id,
                  { env: {} },
                ).env?.[keyVar];
                effectiveKey = configuredKey ?? process.env[keyVar];
                // Resolve presence from the same selection as the auth probe.
                // Cursor subscription credentials also use CURSOR_API_KEY,
                // but must never appear as a saved/pasted API connection.
                if (
                  m.id !== "cursor" ||
                  providerAuthMode(this.projectRoot, m.id) !== "subscription"
                ) {
                  apiKeySources.set(
                    m.id,
                    !effectiveKey ? "none" : configuredKey ? "saved" : "environment",
                  );
                }
              }
              let confirmed = false;
              if (m.id === "claude" && (claudeCloud || this.claudeCloud || (!invalidated && !profile && !usesKey))) {
                const status = await this.probeClaudeAuth(m.cliBinary);
                if (status.apiProvider) {
                  claudeCloud = claudeCloudFor(status.apiProvider, claudeEnv);
                }
                const useNativeAuth = claudeCloud !== undefined || (!profile && !usesKey);
                confirmed = !invalidated && (useNativeAuth
                  // A route from managed or project settings may bring its own sign-in.
                  ? status.authenticated && !(claudeRoute(claudeEnv) === "vertex" &&
                    vertexSignInMissing(readClaudeUserSettings(claudeEnv?.CLAUDE_CONFIG_DIR)))
                  : profile ? profile.state === "connected" : Boolean(effectiveKey));
              } else if (!invalidated) {
                confirmed = profile ? profile.state === "connected" :
                  usesKey ? Boolean(effectiveKey) :
                  await evaluateAuthProbe(m.authProbe, this.providerProbeRunner(m.id));
              }
              this.lastConfirmedAuthentication.set(m.id, confirmed);
              if (confirmed) {
                authenticated.add(m.id);
              }
            } catch {
              const retained = this.lastConfirmedAuthentication.get(m.id);
              if (retained === true) authenticated.add(m.id);
              else if (retained === undefined) {
                unavailable.set(
                  m.id,
                  "Authentication could not be checked right now.",
                );
              }
            }
          }),
        );
        return { authenticated, unavailable };
      })(),
    ]);
    const { authenticated, unavailable: authenticationUnavailable } =
      authentication;

    const versionInfo = new Map<string, AgentVersionInfo>();
    const versionProbe = Promise.all(
      AGENT_MANIFEST.map(async (m) => {
        // Claude + Codex run a CLI BUNDLED with the app (the Agent SDK's pinned
        // claude-code; the @openai/codex dep) — NOT the user's global `<cli>`,
        // which only matters for sign-in via Terminal. Report the BUNDLED
        // version so the picker + Providers page reflect what actually runs
        // (e.g. 2.1.170), not a possibly-stale global install (e.g. 2.1.169).
        // Falls through to the PATH probe if the bundle can't be read.
        if (m.managedAcp) return;
        const selectedBinary = runtimeOverrides.get(m.id) ?? m.cliBinary;
        const bundled = runtimeOverrides.has(m.id)
          ? null
          : bundledRuntimeVersion(m.id);
        if (bundled) {
          versionInfo.set(m.id, {
            installedVersion: bundled,
            versionCompatible: true,
          });
          return;
        }
        if (!installed.has(selectedBinary)) return;
        try {
          const { version, compatible } = await probeCliCompatibility(
            {
              binary: selectedBinary,
              minVersion: m.minCliVersion,
              maxVersion: m.maxCliVersion,
            },
            this.providerProbeRunner(m.id),
          );
          versionInfo.set(m.id, {
            installedVersion: version ?? undefined,
            versionCompatible: compatible ?? undefined,
          });
        } catch {
          /* timeout / parse error → leave entry absent */
        }
      }),
    );

    // Account details run in parallel with the version probe (both only need
    // the auth result above). Behind a long TTL (see fetchAccountInfo) so the
    // hot listAgents path rarely re-spawns a child.
    const [, accountByAgentId] = await Promise.all([
      versionProbe,
      this.fetchAccountInfo(authenticated),
    ]);

    return toBridgeAgents(
      installed,
      authenticated,
      versionInfo,
      accountByAgentId,
      runtimeOverrides,
      AGENT_MANIFEST,
      authenticationUnavailable,
    ).map((agent) => {
      if (agent.id === "claude" && claudeCloud) return { ...agent,
        ...(claudeCloud.route === "bedrock" ? { bedrockRegion: claudeCloud.region } : { vertexRegion: claudeCloud.region }) };
      const apiKeySource = apiKeySources.get(agent.id);
      return apiKeySource ? { ...agent, apiKeySource } : agent;
    });
  }

  private claudeCloud: ClaudeCloud | undefined;
  private programVersions: ReadonlyMap<string, string | null> = new Map();

  /** The program version the last agent list reported, or null while unknown. */
  agentProgramVersion(agentId: string): string | null {
    return this.programVersions.get(agentId) ?? null;
  }

  private async probeClaudeAuth(binary: string) {
    let apiProvider: string | undefined;
    const runner = this.providerProbeRunner("claude");
    const authenticated = await evaluateAuthProbe(
      { kind: "command", binary, args: ["auth", "status", "--json"] },
      {
        ...runner,
        run: async (...args) => {
          const result = await runner.run(...args);
          try {
            const provider = JSON.parse(result.stdout)?.apiProvider;
            if (typeof provider === "string") apiProvider = provider;
          } catch { /* The exit code remains the auth verdict. */ }
          return result;
        },
      },
    );
    return { authenticated, apiProvider };
  }

  private providerProbeRunner(providerId: string): ProbeCommandRunner {
    const configuredBinary = applyUserProviderConfig(
      this.projectRoot,
      providerId,
      {},
    ).cliBinary;
    return {
      cacheKey: `${this.executionBoundary.backend}:${providerId}:${configuredBinary ?? "default"}`,
      run: (binary, args, options) =>
        this.runProviderProbeCommand(providerId, binary, args, options),
    };
  }

  /** One unpredictable-but-remembered neutral probe root per provider. Created
   * on first use and reused for the life of the engine process, so
   * the probe's BoundaryRequest is stable (poolable) without publishing a
   * guessable path. Concurrent first probes for the same provider share one
   * creation rather than racing two roots into existence. */
  private readonly providerProbeRoots = new Map<string, Promise<string>>();

  private providerProbeRoot(safeProvider: string): Promise<string> {
    const existing = this.providerProbeRoots.get(safeProvider);
    if (existing) return existing.then(root => {
      if (this.executionBoundary.backend === "none") assertPrivateDirectory(root);
      return root;
    }).catch((error: unknown) => {
      // Gone or changed: this check fails, and the next one starts in a new folder.
      this.providerProbeRoots.delete(safeProvider);
      throw error;
    });
    // A provider reads settings from the folder it starts in, so it starts in one of Zeros' own.
    const prefix = `zeros-provider-probe-${safeProvider}-`;
    const created = Promise.resolve()
      .then(() => this.executionBoundary.backend === "none"
        ? createPrivateDirectory(prefix) : fsp.mkdtemp(path.join(tmpdir(), prefix)))
      .catch((error: unknown) => {
        this.providerProbeRoots.delete(safeProvider);
        throw error;
      });
    this.providerProbeRoots.set(safeProvider, created);
    return created;
  }

  /** A provider's auth/version command is still provider code even though it
   * is short-lived. Give it a neutral writable root and normal host state,
   * never the active checkout or engine authority. */
  private async runProviderProbeCommand(
    providerId: string,
    binary: string,
    args: string[],
    options: { timeoutMs: number },
  ): Promise<{ exitCode: number | null; stdout: string }> {
    const refresh = pendingLoginShellRefresh();
    if (refresh) await refresh;
    const safeProvider = providerId.replace(/[^a-z0-9_-]/gi, "-");
    // A neutral root that is STABLE per (engine process, provider) rather than
    // fresh per probe. Consecutive probes must produce the identical
    // BoundaryRequest for the utility pool to reuse one warm boundary instead of
    // admitting — and proving torn down — one each, and the request carries this
    // path as both cwd and workspaceRoot.
    //
    // Still created with `mkdtemp`, deliberately: a predictable /tmp path could
    // be pre-created by another local user, and the probe would then treat an
    // attacker-owned directory as its writable root. Minting once and REMEMBERING
    // it keeps mkdtemp's unpredictability and gets stability from the cache.
    const probeRoot = await this.providerProbeRoot(safeProvider);
    for (const entry of await fsp.readdir(probeRoot)) {
      await fsp
        .rm(path.join(probeRoot, entry), { recursive: true, force: true })
        .catch(() => undefined);
    }
    try {
      const ambientEnv = completeAgentSpawnEnv(undefined);
      const configured = applyUserProviderConfig(this.projectRoot, providerId, {
        env: ambientEnv,
      });
      const env = configured.env ?? ambientEnv;
      const manifestBinary = findAgent(providerId)?.cliBinary;
      let requestedBinary =
        configured.cliBinary && binary === manifestBinary
          ? configured.cliBinary
          : binary;
      if (binary === manifestBinary) {
        // Probe the same selected runtime that executes local chats. A global
        // CLI can be absent, outdated or use a different credential format.
        if (providerId === "claude")
          requestedBinary = resolveClaudeCli({ override: configured.cliBinary }).path ?? "";
        else if (providerId === "codex")
          requestedBinary = (await resolveCodexBinary({ override: configured.cliBinary })).path;
      }
      const executable = resolveProviderExecutable(requestedBinary, env);
      if (!executable) {
        throw new Error("provider command probe executable is unavailable");
      }
      // Desktop-native provider probes are ordinary host processes in a
      // disposable neutral directory. They do not need Design recognition,
      // reservations, or registered-owner authority. Qualified cloud retains
      // the strict territory resolver used by its contained Code actor.
      const primaryTerritory =
        this.executionBoundary.backend === "none"
          ? undefined
          : await resolveCodeAgentTerritory({
              cwd: probeRoot,
              workspaceRoot: probeRoot,
              repoRoot: probeRoot,
            });
      const territorySet = await this.resolveTerritorySet(
        primaryTerritory,
        probeRoot,
        probeRoot,
        env,
        "newSession",
      );
      // Probes run in one remembered neutral root per provider, so their exact
      // boundary request remains poolable without any private-HOME projection.
      const request = await this.boundaryRequest(
        `probe-${safeProvider}-${randomUUID()}`,
        probeRoot,
        probeRoot,
        territorySet.territory,
        env,
        providerId,
        [],
        territorySet.additionalRoots,
        territorySet.additionalGitWorkspaceRoots,
        false,
        undefined,
        territorySet.contextTerritories,
      );
      return await this.withUtilityBoundary(
        providerId,
        "newSession",
        request,
        territorySet.registeredDesignAuthorityIdentity,
        territorySet.contributions,
        async ({ boundary }) => {
          const currentPrimary = await previewCodeAgentTerritory({
            cwd: probeRoot,
            workspaceRoot: probeRoot,
            repoRoot: probeRoot,
          });
          const currentTerritorySet = await this.resolveTerritorySet(
            currentPrimary,
            probeRoot,
            probeRoot,
            env,
            "newSession",
            { persistRecognition: false },
          );
          this.assertTerritorySetsEqual(
            territorySet,
            currentTerritorySet,
            "newSession",
          );
          const child = await boundary.spawn({
            command: executable,
            args,
            cwd: probeRoot,
            env,
            stdio: "pipe",
          });
          child.stdin?.end();
          const MAX_PROBE_OUTPUT_BYTES = 64 * 1024;
          let stdout = "";
          let stdoutBytes = 0;
          child.stdout?.on("data", (chunk: Buffer | string) => {
            if (stdoutBytes >= MAX_PROBE_OUTPUT_BYTES) return;
            const text = Buffer.isBuffer(chunk)
              ? chunk.toString("utf8")
              : chunk;
            const remaining = MAX_PROBE_OUTPUT_BYTES - stdoutBytes;
            const accepted = Buffer.from(text, "utf8").subarray(0, remaining);
            stdout += accepted.toString("utf8");
            stdoutBytes += accepted.byteLength;
          });
          // Drain diagnostics without retaining or logging provider/account data.
          child.stderr?.resume();
          const closed = child.child
            ? child.child.exitCode !== null || child.child.signalCode !== null
              ? Promise.resolve()
              : new Promise<void>((resolve) =>
                  child.child?.once("close", resolve),
                )
            : Promise.resolve();
          let timer: NodeJS.Timeout | undefined;
          try {
            const exit = await Promise.race([
              child.wait(),
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                  () => reject(new Error("provider command probe timed out")),
                  options.timeoutMs,
                );
              }),
            ]);
            await closed;
            return { exitCode: exit.code, stdout };
          } finally {
            if (timer) clearTimeout(timer);
            // The pooled boundary outlives this probe, so its child must not:
            // prove THIS process domain empty now rather than leaving a stray
            // provider child alive under a boundary the next probe will reuse.
            await child.stopAndProve();
          }
        },
      );
    } finally {
      // The directory itself stays (a pooled boundary's policy names it); only
      // this probe's leftovers go. The next probe empties it again on entry.
      for (const entry of await fsp
        .readdir(probeRoot)
        .catch(() => [] as string[])) {
        await fsp
          .rm(path.join(probeRoot, entry), { recursive: true, force: true })
          .catch(() => undefined);
      }
    }
  }

  /** Per-agent persisted `executable_path` from the user settings layer, keyed by
   *  agent id. Feeds each manifest entry's `runtimeUnavailable` probe.
   *
   *  WHY THIS EXISTS: the missing-runtime message tells the user to set Settings →
   *  Agents → Executable path. Without this the probe never read that
   *  value, so setting it changed nothing — `installed`/`authenticated` stayed
   *  false, `isRunnableAgent()` returned false, and every send was refused with
   *  "Not installed". The advice and the code disagreed, leaving no way out.
   *
   *  `providers` is a USER-only settings key, so the cwd only selects which repo's
   *  layers are consulted for OTHER keys — the engine's own projectRoot is the right
   *  anchor. Best-effort: a settings read failure degrades to "no override" and must
   *  never break listAgents. */
  private resolveRuntimeOverrides(): Map<string, string> {
    const out = new Map<string, string>();
    for (const m of AGENT_MANIFEST) {
      if (!m.runtimeUnavailable && !m.managedAcp) continue;
      try {
        const { cliBinary } = applyUserProviderConfig(
          this.projectRoot,
          m.id,
          {},
        );
        const trimmed = cliBinary?.trim();
        if (trimmed) out.set(m.id, trimmed);
      } catch {
        /* unreadable settings — treat as no override */
      }
    }
    return out;
  }

  /** Account details (provider / plan / org / email) for each authenticated
   *  agent whose adapter already has a live runtime. Registry discovery is a
   *  hot, best-effort UI path: it must never spawn provider code, clone a
   *  provider HOME, rotate OAuth, or mutate the authoritative auth result.
   *  Successful details are cached; null is deliberately not cached so the
   *  next registry read after a real session starts can enrich the panel. */
  private async fetchAccountInfo(
    authenticated: Set<string>,
  ): Promise<Map<string, AccountDetails>> {
    const out = new Map<string, AccountDetails>();
    const now = Date.now();
    await Promise.all(
      AGENT_MANIFEST.map(async (m) => {
        if (!authenticated.has(m.id)) return;
        const cached = this.accountInfoCache.get(m.id);
        if (cached && now - cached.at < ACCOUNT_INFO_TTL_MS) {
          if (cached.value) out.set(m.id, cached.value);
          return;
        }
        let value: AccountDetails | null = null;
        try {
          const adapter = await this.adapterFor(m.id);
          const getAccountInfo =
            resolveAgentCapabilityPorts(adapter).account?.getAccountInfo;
          if (getAccountInfo) {
            value = (await getAccountInfo({ liveOnly: true })) ?? null;
          }
        } catch {
          // Decorative account metadata is not an authentication oracle.
          // Admission/prompt failures carry the provider's authoritative
          // auth-required signal and update runtimeAuthFailed themselves.
        }
        if (value) {
          this.accountInfoCache.set(m.id, { at: now, value });
          out.set(m.id, value);
        } else {
          this.accountInfoCache.delete(m.id);
        }
      }),
    );
    return out;
  }

  /** The registry is local/manifest-backed, so `refresh` re-probes PATH.
   *  Invalidates the listAgents freshness cache so the next call
   *  actually re-runs probes. */
  async refreshRegistry(): Promise<EnrichedRegistryAgent[]> {
    this.registryGeneration++;
    this.cachedAgents = null;
    this.cachedAgentsAt = null;
    // Refresh is only a read. A credential-presence probe must not erase an
    // actual provider rejection. Credential changes and successful prompts
    // retire their own failure markers in isAuthRuntimeInvalidated/markAuthOk.
    // Bust the `<cli> --version` probe cache (5-min TTL) so a just-updated
    // global CLI (cursor) shows its new version immediately on
    // a user-triggered Refresh instead of waiting out the TTL.
    clearVersionCache();
    // Drop cached account details so a user-triggered Refresh can reuse a
    // currently live runtime. Refresh never creates provider work by itself.
    this.accountInfoCache.clear();
    return this.listAgents();
  }

  /** Confirmed public capabilities only. Reconnect snapshots must never boot
   * an adapter or probe provider authentication to reconstruct UI metadata. */
  agentInitializeSnapshot(agentId: string): InitializeResponse | null {
    if (this.agentInitializeIdentities.get(agentId) !== this.providerAuthConfigFingerprint(agentId)) return null;
    return this.agentInitializes.get(agentId) ?? null;
  }

  /** The Local adapter's current metadata. An adapter republishes its catalog
   * (a model the account refused, newly discovered models) by replacing its
   * own initialize object, which the cached first read above never sees.
   * Account-level only: no execution's session catalog is read or published. */
  async currentAgentInitialize(agentId: string): Promise<InitializeResponse | null> {
    const adapter = this.adapters.get(agentId);
    if (!adapter) return this.agentInitializeSnapshot(agentId);
    const identity = this.providerAuthConfigFingerprint(agentId);
    const init = advertiseAgentCapabilities(adapter, await adapter.initialize());
    if (identity !== this.providerAuthConfigFingerprint(agentId) || this.disposed) return null;
    if (this.agentInitializeIdentities.get(agentId) === identity) this.agentInitializes.set(agentId, init);
    return init;
  }

  async initializeAgent(agentId: string, executionId?: string): Promise<InitializeResponse> {
    const refresh = pendingLoginShellRefresh();
    if (refresh) await refresh;
    if (executionId !== undefined) {
      const adapter = this.adapters.get(agentId);
      if (adapter?.initializeSession) {
        return advertiseAgentCapabilities(adapter, await adapter.initializeSession(executionId));
      }
    }
    const identity = this.providerAuthConfigFingerprint(agentId);
    if (this.agentInitializeIdentities.get(agentId) !== identity) {
      this.agentInitializeIdentities.set(agentId, identity);
      this.agentInitializes.delete(agentId);
      this.agentInitializeFlights.delete(agentId);
    }
    const existing = this.agentInitializeFlights.get(agentId);
    if (existing) return existing.result;

    const initialize = (async () => {
      const adapter = await this.adapterFor(agentId);
      if (identity !== this.providerAuthConfigFingerprint(agentId))
        return this.initializeAgent(agentId);
      const cached = this.agentInitializes.get(agentId);
      // Adapter initialization is a cheap metadata read. Refreshable catalogs
      // retain their last snapshot and perform bounded background discovery
      // only through an existing admitted runtime.
      if (cached && !shouldRepollInitialize(cached)) return cached;
      const init = advertiseAgentCapabilities(
        adapter,
        await adapter.initialize(),
      );
      if (identity !== this.providerAuthConfigFingerprint(agentId))
        return this.initializeAgent(agentId);
      if (!this.disposed) this.agentInitializes.set(agentId, init);
      return init;
    })();
    const flight = { result: initialize };
    this.agentInitializeFlights.set(agentId, flight);
    try {
      return await initialize;
    } finally {
      if (this.agentInitializeFlights.get(agentId) === flight) {
        this.agentInitializeFlights.delete(agentId);
      }
    }
  }

  async ensureAgent(
    agentId: string,
    _opts: { env?: Record<string, string> } = {},
  ): Promise<InitializeResponse> {
    // PTY adapters spawn per-session, so env is applied at newSession
    // time; ensureAgent just means "the adapter is initialized."
    return this.initializeAgent(agentId);
  }

  /** Run provider-owned one-shot bytes under the same execution-boundary
   * contract as a session, then prove the boundary retired before returning.
   * These calls do not need MCP, local-service, or container capabilities, but
   * they may load arbitrary provider SDK code and therefore must never use an
   * engine-global host. */
  private async runProviderOneShot<T>(opts: {
    agentId: string;
    executionPrefix: string;
    leasePurpose?: UtilityLeasePurpose;
    cwd?: string;
    env?: Record<string, string>;
    operation: (context: {
      adapter: AgentAdapter;
      cwd: string;
      env: Record<string, string>;
      cliBinary?: string;
      territory?: AgentFilesystemTerritory;
      executionBoundary: PreparedBoundary;
    }) => Promise<T>;
  }): Promise<T> {
    const refresh = pendingLoginShellRefresh();
    if (refresh) await refresh;
    const desktop = desktopProviderSignal();
    assertDesktopProviderAvailable(opts.agentId);
    const adapter = await this.adapterFor(opts.agentId);
    desktop.throwIfAborted();
    const cwd = resolveAgentCwd(
      opts.cwd ?? this.projectRoot,
      "newSession",
      undefined,
    );
    // A host's one-shots read no settings layers or user provider configuration either.
    const merged = mergeSpawnEnv(cwd, completeAgentSpawnEnv(opts.env), undefined, !this.hostPolicy);
    const spawn = normalizeProviderSpawn(this.hostPolicy ? { env: merged } :
      applyUserProviderConfig(cwd, opts.agentId, { env: merged }),
    );
    const env = spawn.env ?? completeAgentSpawnEnv(opts.env);
    const territory = await this.prepareCodeAgentTerritory(
      adapter,
      cwd,
      cwd,
      undefined,
      "newSession",
      { cliBinary: spawn.cliBinary },
    );
    const territorySet = await this.resolveTerritorySet(
      territory,
      cwd,
      cwd,
      env,
      "newSession",
    );
    // Pooled, not per-call (§5.1 "reusable utility boundary"): key validation
    // and session listing are engine-owned, background, and identical from one
    // call to the next, so they share one warm boundary instead of each paying
    // another canary and proven teardown. The pool keys on this exact request,
    // serializes leases, and retires on failure.
    const request = await this.boundaryRequest(
      // Replaced by the pool with the pooled boundary's own id; only the shape
      // of the rest of this request decides whether a warm one may be reused.
      `${opts.executionPrefix}-${opts.agentId}-${randomUUID()}`,
      cwd,
      cwd,
      territorySet.territory,
      env,
      adapter.agentId,
      [],
      territorySet.additionalRoots,
      territorySet.additionalGitWorkspaceRoots,
      false,
      undefined,
      territorySet.contextTerritories,
    );
    return this.withUtilityBoundary(
      adapter.agentId,
      "newSession",
      request,
      territorySet.registeredDesignAuthorityIdentity,
      territorySet.contributions,
      async ({ boundary }) => {
        await this.assertAdditionalTerritorySetStillCurrent(
          territorySet,
          adapter,
          cwd,
          cwd,
          undefined,
          env,
          "newSession",
        );
        desktop.throwIfAborted();
        assertDesktopProviderAvailable(opts.agentId);
        const result = await opts.operation({
          adapter,
          cwd,
          env,
          cliBinary: spawn.cliBinary,
          territory: territorySet.territory,
          executionBoundary: boundary,
        });
        desktop.throwIfAborted();
        return result;
      },
      opts.leasePurpose,
    );
  }

  private readonly acpModelInventory = new AcpModelInventory();

  async acpSettingsOperation(agentId: string, action: "inspect" | "refresh" | "models" | "prepare",
    owner: string, workspaceCwd?: string, force = false) {
    const provider = findAgent(agentId)?.managedAcp;
    if (!provider) throw new Error("Unknown Local ACP provider");
    const override = applyUserProviderConfig(workspaceCwd ?? this.projectRoot, agentId, {}).cliBinary;
    if (action === "prepare" && override) return {};
    const passive = await inspectAcpRuntime(provider, override);
    if (action === "inspect" || (action === "prepare" && passive.executable)) return passive;
    const cwd = workspaceCwd ?? await this.providerProbeRoot("acp-inventory-" + agentId);
    if (action === "refresh" || action === "prepare") {
      if (action === "refresh" && !passive.executable && !override) return {};
      return this.runProviderOneShot({ agentId, executionPrefix: "acp-runtime", cwd,
        operation: context => resolveAcpRuntime(provider, context.cliBinary, context) });
    }
    const identity = this.providerAuthConfigFingerprint(agentId);
    const file = override ? await fsp.stat(override).catch(() => null) : null;
    const key = JSON.stringify([owner, cwd, agentId, identity, override, provider.runtime.version, file?.ino, file?.mtimeMs, file?.size]);
    const models = await this.acpModelInventory.read(key, force, () => this.runProviderOneShot({
      agentId, executionPrefix: "acp-models", cwd,
      operation: async ({ adapter, ...launch }) => {
        if (!adapter.discoverProviderModels) throw new Error("This provider has no model inventory");
        return adapter.discoverProviderModels({ ...launch, authenticationContext: identity });
      },
    }));
    if (identity !== this.providerAuthConfigFingerprint(agentId)) throw new Error("The agent connection changed. Refresh the model list.");
    return { models, selectedModelIds: provider.selectedModelIds?.({ cwd, cliBinary: override, authenticationContext: identity }) };
  }

  /** Save-time provider-key validation (AGENT_VALIDATE_KEY). Delegates to
   *  the adapter's optional validateApiKey; agents without one (Claude /
   *  Codex CLI-auth paths) return ok=null so the renderer saves normally. */
  async validateProviderKey(
    agentId: string,
    apiKey: string,
  ): Promise<{ ok: boolean | null; error?: string }> {
    try {
      // Most providers use native CLI login and expose no candidate-key
      // validator. Preserve their cheap compatibility no-op without preparing
      // an otherwise unused provider boundary.
      const adapter = await this.adapterFor(agentId);
      if (!resolveAgentCapabilityPorts(adapter).account?.validateApiKey) {
        return { ok: null };
      }
      const result = await this.runProviderOneShot({
        agentId,
        executionPrefix: "validate-key",
        env: { CURSOR_API_KEY: apiKey },
        operation: async ({
          adapter: containedAdapter,
          cwd,
          env,
          executionBoundary,
        }) => {
          const validateApiKey =
            resolveAgentCapabilityPorts(containedAdapter).account
              ?.validateApiKey;
          if (!validateApiKey) return { ok: null };
          return validateApiKey(apiKey, {
            cwd,
            env,
            executionBoundary,
          });
        },
      });
      if (!result.error) return result;
      const withoutCandidate = apiKey
        ? result.error.split(apiKey).join("[redacted]")
        : result.error;
      return {
        ...result,
        error: redactSensitive(withoutCandidate).slice(0, 1_000),
      };
    } catch {
      return { ok: null };
    }
  }

  async authenticate(_agentId: string, _methodId: string): Promise<void> {
    // Authentication for native CLIs happens in the provider panel's embedded
    // engine-owned PTY (registry.loginCommand). AGENT_AUTHENTICATE remains a
    // compatibility handshake; accept it without starting a second login path.
    return;
  }

  async newSession(
    agentId: string,
    opts: NewAgentSessionOptions = {},
  ): Promise<NewSessionResponse> {
    return this.startNewSession(agentId, opts);
  }

  private startProviderWithPathRecovery<T>(
    agentId: string,
    stage: "newSession" | "loadSession" | "forkSession",
    launch: {
      cwd: string;
      env: Record<string, string>;
      cliBinary?: string;
      executionBoundary: PreparedBoundary;
      originalPath: string | undefined;
      assertCurrent: () => void;
      /** A host session's PATH filter, applied to a refreshed PATH too. */
      pathFilter?: (probed: string) => string;
    },
    start: (boundary: PreparedBoundary) => Promise<T>,
  ): Promise<T> {
    if (!this.isNativeCodeActor("agent-code")) {
      launch.assertCurrent();
      assertDesktopProviderAvailable(agentId);
      return start(launch.executionBoundary);
    }
    const recovery = new LocalLaunchPathRecovery(
      launch.env, launch.cwd, stage, launch.assertCurrent, launch.originalPath, launch.pathFilter,
    );
    const observedBoundary = recovery.observeBoundary(launch.executionBoundary);
    return recovery.run(async () => {
      // Claude defers its process until the first prompt; resolve its runtime
      // before admission succeeds so recovery never has to resend that prompt.
      if (agentId === "claude") {
        const selected = resolveClaudeCli({ override: launch.cliBinary, pathValue: launch.env.PATH });
        if (!selected.path || !resolveProviderExecutable(selected.path, launch.env))
          throw missingExecutableError("claude");
      } else if (agentId === "codex") {
        const selected = await resolveCodexBinary({ override: launch.cliBinary, pathValue: launch.env.PATH });
        if (!resolveProviderExecutable(selected.path, launch.env))
          throw missingExecutableError(selected.path);
      } else if (agentId === "cursor") {
        if (!resolveCursorHostExecutable(launch.env)) throw missingExecutableError("node");
      }
      launch.assertCurrent();
      assertDesktopProviderAvailable(agentId);
      return start(observedBoundary);
    });
  }

  /**
   * One start's session environment and provider spawn. Local: the login
   * shell, direnv, settings layers, user provider configuration and the push
   * environment. A host policy keeps the login-shell PATH, filtered, and
   * skips the rest (see AgentHostPolicy).
   */
  private async sessionSpawn(
    agentId: string,
    cwd: string,
    opts: NewAgentSessionOptions,
    managedWorkspace: ReturnType<typeof getWorkspaceById> | null,
  ) {
    opts.admissionSignal?.throwIfAborted();
    const mainRepoRoot = managedWorkspace?.repoRoot;
    const host = this.hostPolicy;
    const merged = await withTargetBranchEnv(
      withWorktreeEnv(
        mergeSpawnEnv(cwd, await this.completeSessionSpawnEnv(cwd, opts.env, managedWorkspace), mainRepoRoot, !host),
        cwd,
      ),
      opts.workspaceId,
    );
    opts.admissionSignal?.throwIfAborted();
    const spawn = normalizeProviderSpawn(host ? { env: merged, cliBinary: opts.cliBinary } :
      applyUserProviderConfig(
        cwd,
        agentId,
        { env: merged, cliBinary: opts.cliBinary },
        mainRepoRoot,
      ),
    );
    spawn.env = stripBrowserServiceCredentials(spawn.env);
    if (!host && this.isNativeCodeActor("agent-code") && spawn.env)
      spawn.env = await workspacePushEnvironment(cwd, spawn.env, managedWorkspace);
    return { merged, spawn };
  }

  /** Folders a host session's PATH may not reach into: its checkout, its repository and the host's private roots. */
  private hostPathFilter(cwd: string, workspace?: { path?: string; repoRoot?: string } | null) {
    const host = this.hostPolicy;
    if (!host) return undefined;
    const excluded = [cwd, ...(workspace?.path ? [workspace.path] : []), ...(workspace?.repoRoot ? [workspace.repoRoot] : [])];
    return (probed: string) => {
      const front = host.pathFront?.(), own = hostSessionPath(probed, [...excluded, ...host.privateRoots()]);
      return front ? [front, ...own.split(path.delimiter).filter(entry => entry && entry !== front)].join(path.delimiter) : own;
    };
  }

  private async completeSessionSpawnEnv(
    cwd: string,
    overrides?: Record<string, string>,
    workspace?: ReturnType<typeof getWorkspaceById> | null,
  ): Promise<Record<string, string>> {
    const env = completeAgentSpawnEnv(overrides);
    if (!this.isNativeCodeActor("agent-code")) return env;
    const hostPath = this.hostPathFilter(cwd, workspace);
    if (hostPath) {
      // Even a caller's PATH is filtered; no .envrc is loaded.
      env.PATH = hostPath(overrides?.PATH ?? sanitizeProbedPath(await getLoginShellPath()));
      return env;
    }
    if (overrides?.PATH === undefined)
      env.PATH = sanitizeProbedPath(await getLoginShellPath());
    // Load the workspace .envrc as a terminal there would; caller values were chosen explicitly and win.
    const direnv = await loadDirenv(cwd, env);
    if (direnv.kind === "blocked")
      console.warn(`[agents] ${cwd}: .envrc is blocked by direnv; its values were not loaded`);
    if (direnv.kind !== "loaded") return env;
    // Re-apply the gateway's own guards; completeAgentSpawnEnv would restore names the .envrc unset.
    return withoutAgentGitCredentialBroker(
      preserveAmbientConfigRoots(
        applyDirenvChanges(env, direnv.changes, new Set(Object.keys(overrides ?? {}))),
      ),
    );
  }

  /** Retire scoped product authority while the native Code process stays live. */
  revokeSessionTools(workspaceId?: string): Promise<void> {
    return this.sessionTools.revoke(workspaceId);
  }

  suspendSessionTools(workspaceId?: string): () => void {
    return this.sessionTools.suspend(workspaceId);
  }

  private async startNewSession(
    agentId: string,
    opts: NewAgentSessionOptions,
  ): Promise<NewSessionResponse> {
    const refresh = pendingLoginShellRefresh();
    if (refresh) await refresh;
    opts.admissionSignal?.throwIfAborted();
    this.assertSelectedAccountConnected(agentId);
    const sessionStartedAt = Date.now();
    const authFingerprint = this.providerAuthConfigFingerprint(agentId);
    const actor = "agent-code";
    const adapter = await this.adapterFor(agentId);
    // The prior silent fallback
    // `opts.cwd ?? this.projectRoot` was a critical footgun. When a
    // caller passed `cwd: undefined` (e.g. renderer/shell/conversation/chat-view's
    // `cwd: chat.folder || undefined` collapsing an empty-string
    // chat.folder to undefined), the agent silently spawned in the
    // engine's projectRoot — the user's currently-open Zeros project
    // — instead of the chat's intended folder. So a chat labelled
    // "my-app" in the UI ended up exploring the Zeros source tree
    // because cwd resolution silently fell through to engine root.
    //
    // The fix: refuse to spawn without an explicit cwd. The caller's
    // chat MUST have a folder bound. The error surfaces as a real
    // failure the user can act on instead of an invisible misfire.
    const cwd = resolveAgentCwd(opts.cwd, "newSession", opts.workspaceId);
    // Overlay the repo/user TOML `env` table + `env_files` for this
    // cwd, UNDER the caller's env (per-session knobs + keychain secrets win),
    // then stamp ZEROS_WORKTREE_PATH so the agent's process/scripts know their
    // worktree. Provider config (executable_path, gateway base_url) is USER-only
    // (no per-repo layer): the renderer couriers it in opts.env / opts.cliBinary,
    // and applyUserProviderConfig fills any gap from the resolved user
    // settings.toml — the authoritative fallback for headless/relay/cron spawns
    // that have no renderer or localStorage. The couriered value always wins.
    //
    // workspace-local layering: a worktree agent inherits the repo's MAIN-checkout
    // repo-local (the machine-wide override the Settings UI edits) PLUS its OWN
    // worktree workspace-local. mainRepoRoot is the workspace's primary checkout;
    // absent (a plain-folder chat) → repo-local resolves from cwd, no
    // workspace-local — the prior behavior.
    const managedWorkspace = opts.workspaceId
      ? getWorkspaceById(opts.workspaceId)
      : null;
    const mainRepoRoot = managedWorkspace?.repoRoot;
    const canonicalWorkspaceRoot = managedWorkspace?.path;
    const { merged, spawn } = await this.sessionSpawn(agentId, cwd, opts, managedWorkspace);
    opts.admissionSignal?.throwIfAborted();
    const primaryTerritory = await this.prepareCodeAgentTerritory(
      adapter,
      cwd,
      canonicalWorkspaceRoot,
      mainRepoRoot,
      "newSession",
      {
        cliBinary: spawn.cliBinary,
        actor,
      },
    );
    // The actor router owns the complete provider lifecycle before any wrapper,
    // MCP server, hook, plugin, or `/add-dir` child starts. Local sessions use
    // native host execution; qualified cloud workers retain their own policy.
    opts.admissionSignal?.throwIfAborted();
    const sessionEnv = spawn.env;
    const territorySet = await this.resolveTerritorySet(
      primaryTerritory,
      cwd,
      canonicalWorkspaceRoot,
      sessionEnv,
      "newSession",
      { actor },
    );
    opts.admissionSignal?.throwIfAborted();
    this.reportNativeContextDiagnostics(adapter, territorySet);
    const territory = territorySet.territory;
    const providerEnv = this.sanitizeProviderEnv(sessionEnv) ?? {};
    const originalPath = this.isNativeCodeActor("agent-code")
      ? cachedLoginShellPath() ?? providerEnv.PATH : providerEnv.PATH;
    // Native-instruction adapters (Codex and Claude) take the first-turn orientation on
    // their protocol's own channel at thread creation; everyone else gets it
    // prepended in-band on the first prompt (withSystemInstruction).
    const instructionCtx = {
      ...this.parseInstructionCtx(
        providerEnv,
        territory?.designDirectory,
        territory?.protectedDesignDirectories,
      ),
      agentRole: "code" as const,
    };
    if (this.isNativeCodeActor("agent-code")) {
      instructionCtx.driveGuide = await driveFolders()?.opening(opts.workspaceId, cwd);
    }
    const systemInstruction = this.nativeInstructionFor(
      adapter,
      cwd,
      instructionCtx,
    );
    const executionId = randomUUID();
    const executionOwner = {
      agentId,
      workspaceId: opts.workspaceId,
      cwd,
    };
    this.executionOwnership.set(executionId, executionOwner);
    const unavailableMcp: UnavailableMcpServer[] = [];
    let configuredMcp: readonly McpServerRegistration[] = [];
    const { mcpServers, preparedBoundary, protectionAttestation } =
      await this.withProvisionalTerritory(
        executionId,
        territorySet.contributions,
        async () => {
          let mcpServers = await this.resolveSessionMcp(agentId, cwd, mainRepoRoot, providerEnv, opts.workspaceId, opts.admissionSignal, unavailableMcp, executionId);
          opts.admissionSignal?.throwIfAborted();
          configuredMcp = mcpServers;
          this.bindMcpGatewayCaller(mcpServers, providerEnv, { agentId, executionId });
          if (actor === "agent-code") {
            mcpServers = await this.sessionTools.admit(
              {
                agentId,
                executionId,
                cwd,
                workspaceId: opts.workspaceId,
                conversationId: opts.conversationId,
                signal: opts.admissionSignal,
              },
              mcpServers,
              providerEnv,
            );
          }
          opts.admissionSignal?.throwIfAborted();
          const preparedBoundary = await this.prepareExecutionBoundary(
            executionId,
            cwd,
            canonicalWorkspaceRoot,
            adapter,
            territory,
            providerEnv,
            mcpServers,
            "newSession",
            territorySet.additionalRoots,
            territorySet.additionalGitWorkspaceRoots,
            {
              ...(opts.admissionSignal
                ? { admissionSignal: opts.admissionSignal }
                : {}),
              ...(actor === "agent-code"
                ? {
                    warmSession: {
                      contributions: territorySet.contributions,
                      registeredDesignAuthorityIdentity:
                        territorySet.registeredDesignAuthorityIdentity,
                    },
                  }
                : {}),
              actor,
              contextTerritories: territorySet.contextTerritories,
            },
          );
          // The actor boundary is already admitted. Re-read the authority
          // immediately, but do not hold provider startup on this second full
          // filesystem scan. Any drift joins the exact execution's attestation
          // failure path and stops that run before the failure is published.
          const territoryRevalidation = Promise.resolve().then(() =>
            this.assertAdditionalTerritorySetStillCurrent(
              territorySet,
              adapter,
              cwd,
              canonicalWorkspaceRoot,
              mainRepoRoot,
              sessionEnv,
              "newSession",
              actor,
            ),
          );
          const protectionAttestation = Promise.all([
            preparedBoundary.attestation,
            territoryRevalidation,
          ]).then(() => undefined);
          this.executionBoundaries.set(executionId, preparedBoundary);
          this.observeBoundaryAttestation(
            executionId,
            adapter,
            preparedBoundary,
            protectionAttestation,
          );
          this.executionToCwd.set(executionId, cwd);
          this.executionToTerritoryContributions.set(
            executionId,
            territorySet.contributions,
          );
          return { mcpServers, preparedBoundary, protectionAttestation };
        },
        actor,
      );
    const boundary = preparedBoundary.status;
    const browserUse =
      await this.resolveBrowserUse(agentId, cwd, mainRepoRoot);
    // Keep the provider, user MCP registry, hooks and plugins in the same
    // session. Product tools have separately revocable engine authority.
    try {
      opts.admissionSignal?.throwIfAborted();
      opts.onExecutionCreated?.(executionId);
      opts.admissionSignal?.throwIfAborted();
    } catch (error) {
      await this.disposeRejectedExecutions(adapter, [executionId]);
      throw error;
    }
    let session: NewSessionResponse;
    const providerStartedAt = Date.now();
    try {
      const startup = this.startProviderWithPathRecovery(agentId, "newSession", {
        cwd, env: providerEnv, cliBinary: spawn.cliBinary,
        executionBoundary: preparedBoundary, originalPath, pathFilter: this.hostPathFilter(cwd, managedWorkspace),
        assertCurrent: () => {
          opts.admissionSignal?.throwIfAborted();
          this.adapterStartupFlights.get(executionId)?.controller.signal.throwIfAborted();
          if (this.executionBoundaries.get(executionId) !== preparedBoundary)
            throw new Error("Agent startup was cancelled.");
        },
      }, (executionBoundary) => adapter.newSession({
        authenticationContext: authFingerprint,
        executionId,
        cwd,
        env: providerEnv,
        cliBinary: spawn.cliBinary,
        mcpServers,
        ...(browserUse ? { browserUse } : {}),
        ...(deliveredDesignSkillPackage() ? { designSkill: true } : {}),
        ...(systemInstruction ? { systemInstruction } : {}),
        ...(territory && actor === "agent-code" ? { territory } : {}),
        executionBoundary,
      }));
      const startupSignal = this.trackAdapterStartup(
        executionId,
        startup,
        opts.admissionSignal,
      );
      ({ session } = await this.raceBoundaryAttestation(
        executionId,
        awaitAdapterStartup({
          agentId,
          stage: "newSession",
          operation: startup,
          signal: startupSignal,
          onLateSettlement: () =>
            this.disposeRejectedExecutions(adapter, [executionId], executionOwner),
        }),
        () => this.disposeRejectedExecutions(adapter, [executionId]),
      ));
      if (startupSignal.aborted) throw startupCancelled(agentId, "newSession");
    } catch (err) {
      await this.disposeRejectedExecutions(adapter, [executionId]);
      throw err;
    }
    if (
      session.executionId !== executionId ||
      session.sessionId !== executionId
    ) {
      await this.disposeRejectedExecutions(adapter, [executionId]);
      throw new AgentFailureError({
        kind: "protocol-error",
        stage: "newSession",
        message: `Agent ${agentId} replaced the Zeros execution identity during startup.`,
      });
    }
    if (
      session.providerBinding &&
      session.providerBinding.providerId !== agentId
    ) {
      await this.disposeRejectedExecutions(adapter, [executionId]);
      throw new AgentFailureError({
        kind: "protocol-error",
        stage: "newSession",
        message: `Agent ${agentId} returned another provider's binding.`,
      });
    }
    console.log(
      `[agents] ${agentId} newSession: executionId=${session.executionId} cwd=${cwd}` +
        (opts.workspaceId ? ` workspaceId=${opts.workspaceId}` : "") +
        ` actor=${actor}` +
        (systemInstruction ? " sysInstr=native" : "") +
        ` ready=${Date.now() - sessionStartedAt}ms` +
        this.describeBoundaryAdmission(preparedBoundary) +
        ` provider=${Date.now() - providerStartedAt}ms`,
    );
    // Optional benchmark mode only: pre-admit the next spare of this shape.
    this.replenishWarmSessionBoundary(preparedBoundary, protectionAttestation);
    this.executionToAgent.set(session.executionId, agentId);
    this.recordUnavailableMcp(agentId, session.executionId, unavailableMcp, mcpServers, configuredMcp);
    this.executionAuthFingerprint.set(session.executionId, authFingerprint);
    this.executionConnectionSources.set(session.executionId, {
      cwd,
      ...(mainRepoRoot ? { mainRepoRoot } : {}),
      env: merged,
      ...(opts.cliBinary ? { cliBinary: opts.cliBinary } : {}),
    });
    this.executionToActor.set(session.executionId, actor);
    this.settleAdapterStartup(session.executionId);
    this.executionToCwd.set(session.executionId, cwd);
    if (mainRepoRoot) {
      this.executionToMainRepoRoot.set(session.executionId, mainRepoRoot);
    }
    this.executionToInstructionCtx.set(session.executionId, instructionCtx);
    this.executionToContextTerritories.set(
      session.executionId,
      new Map(
        territorySet.contextTerritories.map((context) => [
          path.resolve(context.workspaceRoot),
          context,
        ]),
      ),
    );
    this.executionToDesignDirectory.set(
      session.executionId,
      territory?.designDirectory ?? null,
    );
    this.executionToTerritoryIdentity.set(
      session.executionId,
      territory ? agentTerritoryIdentity(territory) : null,
    );
    this.executionToBoundaryStatus.set(session.executionId, boundary);
    this.publishBoundaryAttestationFailure(session.executionId);
    this.sessionsTerritoryNoticePending.delete(session.executionId);
    if (systemInstruction) {
      // Delivered natively at thread creation — the first prompt must NOT
      // also prepend the in-band block.
      this.sessionsInstructed.add(session.executionId);
    }
    // Otherwise: NEW session → left un-instructed so the first prompt injects
    // the preamble.
    if (opts.workspaceId) {
      this.executionToWorkspace.set(session.executionId, opts.workspaceId);
    }
    return {
      ...session,
      boundary,
      boundaryPorts: this.boundaryPortsSnapshot(executionId, preparedBoundary),
    };
  }

  async loadSession(
    agentId: string,
    bindingOrLegacyId: ProviderBinding | string,
    opts: NewAgentSessionOptions = {},
  ): Promise<LoadSessionResponse> {
    return this.startLoadSession(agentId, bindingOrLegacyId, opts);
  }

  private async startLoadSession(
    agentId: string,
    bindingOrLegacyId: ProviderBinding | string,
    opts: NewAgentSessionOptions,
  ): Promise<LoadSessionResponse> {
    const refresh = pendingLoginShellRefresh();
    if (refresh) await refresh;
    opts.admissionSignal?.throwIfAborted();
    this.assertSelectedAccountConnected(agentId);
    const sessionStartedAt = Date.now();
    const authFingerprint = this.providerAuthConfigFingerprint(agentId);
    const providerBinding =
      typeof bindingOrLegacyId === "string"
        ? legacyProviderBinding(agentId, bindingOrLegacyId)
        : coerceProviderBinding(bindingOrLegacyId);
    if (!providerBinding || providerBinding.providerId !== agentId) {
      throw new AgentFailureError({
        kind: "protocol-error",
        stage: "loadSession",
        message:
          "The persisted provider binding does not belong to this agent.",
      });
    }
    // Validate ownership before constructing an adapter or touching provider
    // credentials/storage. A foreign binding must fail at the Zeros boundary.
    const adapter = await this.adapterFor(agentId);
    const executionId = randomUUID();
    const cwd = resolveAgentCwd(opts.cwd, "loadSession", opts.workspaceId);
    // Apply the same settings-env overlay + user-provider fallback as newSession,
    // so a resumed session gets the repo `env` table, `env_files`,
    // ZEROS_WORKTREE_PATH, and the user `[providers]` base_url/executable_path
    // fallback (couriered values win). The workspace-local layering applies here
    // too (see newSession).
    const managedWorkspace = opts.workspaceId
      ? getWorkspaceById(opts.workspaceId)
      : null;
    const mainRepoRoot = managedWorkspace?.repoRoot;
    const canonicalWorkspaceRoot = managedWorkspace?.path;
    const { merged, spawn } = await this.sessionSpawn(agentId, cwd, opts, managedWorkspace);
    opts.admissionSignal?.throwIfAborted();
    const primaryTerritory = await this.prepareCodeAgentTerritory(
      adapter,
      cwd,
      canonicalWorkspaceRoot,
      mainRepoRoot,
      "loadSession",
      {
        cliBinary: spawn.cliBinary,
      },
    );
    opts.admissionSignal?.throwIfAborted();
    const sessionEnv = spawn.env;
    const territorySet = await this.resolveTerritorySet(
      primaryTerritory,
      cwd,
      canonicalWorkspaceRoot,
      sessionEnv,
      "loadSession",
    );
    opts.admissionSignal?.throwIfAborted();
    this.reportNativeContextDiagnostics(adapter, territorySet);
    const territory = territorySet.territory;
    const providerEnv = this.sanitizeProviderEnv(sessionEnv) ?? {};
    const originalPath = this.isNativeCodeActor("agent-code")
      ? cachedLoginShellPath() ?? providerEnv.PATH : providerEnv.PATH;
    const instructionCtx = this.parseInstructionCtx(
      providerEnv,
      territory?.designDirectory,
      territory?.protectedDesignDirectories,
    );
    if (this.isNativeCodeActor("agent-code")) {
      instructionCtx.driveGuide = await driveFolders()?.opening(opts.workspaceId, cwd);
    }
    const systemInstruction = this.nativeInstructionFor(
      adapter,
      cwd,
      instructionCtx,
    );
    const executionOwner = {
      agentId,
      workspaceId: opts.workspaceId,
      cwd,
    };
    this.executionOwnership.set(executionId, executionOwner);
    const unavailableMcp: UnavailableMcpServer[] = [];
    let configuredMcp: readonly McpServerRegistration[] = [];
    const { mcpServers, preparedBoundary, protectionAttestation } =
      await this.withProvisionalTerritory(
        executionId,
        territorySet.contributions,
        async () => {
          const configuredMcpServers = await this.resolveSessionMcp(
            agentId,
            cwd,
            mainRepoRoot,
            providerEnv,
            opts.workspaceId,
            opts.admissionSignal,
            unavailableMcp,
            executionId,
          );
          opts.admissionSignal?.throwIfAborted();
          configuredMcp = configuredMcpServers;
          this.bindMcpGatewayCaller(configuredMcpServers, providerEnv, { agentId, executionId });
          const mcpServers = await this.sessionTools.admit(
            {
              agentId,
              executionId,
              cwd,
              workspaceId: opts.workspaceId,
              conversationId: opts.conversationId,
              signal: opts.admissionSignal,
            },
            configuredMcpServers,
            providerEnv,
          );
          opts.admissionSignal?.throwIfAborted();
          const preparedBoundary = await this.prepareExecutionBoundary(
            executionId,
            cwd,
            canonicalWorkspaceRoot,
            adapter,
            territory,
            providerEnv,
            mcpServers,
            "loadSession",
            territorySet.additionalRoots,
            territorySet.additionalGitWorkspaceRoots,
            {
              ...(opts.admissionSignal
                ? { admissionSignal: opts.admissionSignal }
                : {}),
              warmSession: {
                contributions: territorySet.contributions,
                registeredDesignAuthorityIdentity:
                  territorySet.registeredDesignAuthorityIdentity,
              },
              contextTerritories: territorySet.contextTerritories,
            },
          );
          const territoryRevalidation = Promise.resolve().then(() =>
            this.assertAdditionalTerritorySetStillCurrent(
              territorySet,
              adapter,
              cwd,
              canonicalWorkspaceRoot,
              mainRepoRoot,
              sessionEnv,
              "loadSession",
            ),
          );
          const protectionAttestation = Promise.all([
            preparedBoundary.attestation,
            territoryRevalidation,
          ]).then(() => undefined);
          this.executionBoundaries.set(executionId, preparedBoundary);
          this.observeBoundaryAttestation(
            executionId,
            adapter,
            preparedBoundary,
            protectionAttestation,
          );
          this.executionToCwd.set(executionId, cwd);
          this.executionToTerritoryContributions.set(
            executionId,
            territorySet.contributions,
          );
          return { mcpServers, preparedBoundary, protectionAttestation };
        },
      );
    const boundary = preparedBoundary.status;
    const browserUse = await this.resolveBrowserUse(agentId, cwd, mainRepoRoot);
    try {
      opts.admissionSignal?.throwIfAborted();
      opts.onExecutionCreated?.(executionId);
      opts.admissionSignal?.throwIfAborted();
    } catch (error) {
      await this.disposeRejectedExecutions(adapter, [executionId]);
      throw error;
    }
    let response: LoadSessionResponse;
    const providerStartedAt = Date.now();
    try {
      const loadOptions = {
        ...(findAgent(agentId)?.managedAcp ? {
          hasLocalTranscript: !!opts.conversationId && maxChatMessageOrd(opts.conversationId) > 0,
        } : {}),
        authenticationContext: authFingerprint,
        executionId,
        providerBinding,
        // Compatibility for adapters/tests that have not yet adopted bindings.
        sessionId: providerBinding.legacySessionId ?? providerBinding.resumeId,
        cwd,
        env: providerEnv,
        cliBinary: spawn.cliBinary,
        mcpServers,
        ...(browserUse ? { browserUse } : {}),
        ...(deliveredDesignSkillPackage() ? { designSkill: true } : {}),
        ...(systemInstruction ? { systemInstruction } : {}),
        ...(territory ? { territory } : {}),
        executionBoundary: preparedBoundary,
      };
      const startup = this.startProviderWithPathRecovery(agentId, "loadSession", {
        cwd, env: providerEnv, cliBinary: spawn.cliBinary,
        executionBoundary: preparedBoundary, originalPath, pathFilter: this.hostPathFilter(cwd, managedWorkspace),
        assertCurrent: () => {
          opts.admissionSignal?.throwIfAborted();
          this.adapterStartupFlights.get(executionId)?.controller.signal.throwIfAborted();
          if (this.executionBoundaries.get(executionId) !== preparedBoundary)
            throw new Error("Agent startup was cancelled.");
        },
      }, (executionBoundary) => adapter.loadSession({ ...loadOptions, executionBoundary }));
      const startupSignal = this.trackAdapterStartup(
        executionId,
        startup,
        opts.admissionSignal,
        "loadSession",
      );
      response = await this.raceBoundaryAttestation(
        executionId,
        awaitAdapterStartup({
          agentId,
          stage: "loadSession",
          operation: startup,
          signal: startupSignal,
          onLateSettlement: () =>
            this.disposeRejectedExecutions(adapter, [executionId], executionOwner),
        }),
        () => this.disposeRejectedExecutions(adapter, [executionId]),
      );
      if (startupSignal.aborted) throw startupCancelled(agentId, "loadSession");
    } catch (err) {
      // Adapters may allocate a subprocess/session directory before discovering
      // that the provider locator is invalid. A rejected load must not strand
      // that provisional execution after its engine route is torn down.
      await this.disposeRejectedExecutions(adapter, [executionId]);
      throw err;
    }
    if (response.executionId && response.executionId !== executionId) {
      await this.disposeRejectedExecutions(adapter, [executionId]);
      throw new AgentFailureError({
        kind: "protocol-error",
        stage: "loadSession",
        message: `Agent ${agentId} replaced the Zeros execution identity during resume.`,
      });
    }
    if (
      response.providerBinding &&
      response.providerBinding.providerId !== agentId
    ) {
      await this.disposeRejectedExecutions(adapter, [executionId]);
      throw new AgentFailureError({
        kind: "protocol-error",
        stage: "loadSession",
        message: `Agent ${agentId} returned another provider's binding.`,
      });
    }
    console.log(
      `[agents] ${agentId} loadSession: executionId=${executionId} cwd=${cwd}` +
        (opts.workspaceId ? ` workspaceId=${opts.workspaceId}` : "") +
        (systemInstruction ? " sysInstr=native" : "") +
        ` ready=${Date.now() - sessionStartedAt}ms` +
        this.describeBoundaryAdmission(preparedBoundary) +
        ` provider=${Date.now() - providerStartedAt}ms`,
    );
    // Optional benchmark mode only: pre-admit the next spare of this shape.
    // Resume and new-session requests hash identically, so one spare serves
    // either path.
    this.replenishWarmSessionBoundary(preparedBoundary, protectionAttestation);
    this.executionToAgent.set(executionId, agentId);
    this.recordUnavailableMcp(agentId, executionId, unavailableMcp, mcpServers, configuredMcp);
    this.executionAuthFingerprint.set(executionId, authFingerprint);
    this.executionConnectionSources.set(executionId, {
      cwd,
      ...(mainRepoRoot ? { mainRepoRoot } : {}),
      env: merged,
      ...(opts.cliBinary ? { cliBinary: opts.cliBinary } : {}),
    });
    this.executionToActor.set(executionId, "agent-code");
    this.settleAdapterStartup(executionId);
    this.executionToCwd.set(executionId, cwd);
    if (mainRepoRoot) {
      this.executionToMainRepoRoot.set(executionId, mainRepoRoot);
    }
    this.executionToInstructionCtx.set(executionId, instructionCtx);
    this.executionToContextTerritories.set(
      executionId,
      new Map(
        territorySet.contextTerritories.map((context) => [
          path.resolve(context.workspaceRoot),
          context,
        ]),
      ),
    );
    this.executionToDesignDirectory.set(
      executionId,
      territory?.designDirectory ?? null,
    );
    this.executionToTerritoryIdentity.set(
      executionId,
      territory ? agentTerritoryIdentity(territory) : null,
    );
    this.executionToBoundaryStatus.set(executionId, boundary);
    this.publishBoundaryAttestationFailure(executionId);
    if (systemInstruction) {
      // NATIVE channel: the adapter attached the orientation on thread/resume
      // — and its degraded resume-→-fresh-thread fallback attaches it on the
      // fresh thread/start too — so BOTH resume shapes are covered. Never
      // re-inject in-band. (The cwd hint re-arm below still applies on a
      // fresh thread for non-self-aware agents.)
      this.sessionsInstructed.add(executionId);
      if (response.resumedFresh) this.sessionsCwdHinted.delete(executionId);
    } else if (response.resumedFresh) {
      // DEGRADED RESUME → the adapter couldn't resume and started a FRESH
      // thread/agent (Codex stale rollout, Cursor "agent not found", Claude
      // with no persisted session id). That transcript is empty, so the
      // preamble would be lost forever; re-arm the one-shot (delete, don't
      // add) so the next prompt() re-injects the workspace orientation + cwd
      // hint. A newly admitted admin execution also needs its fixed context
      // when resuming a conversation that predates the workspace marker.
      this.sessionsInstructed.delete(executionId);
      this.sessionsCwdHinted.delete(executionId);
      this.sessionsTerritoryNoticePending.delete(executionId);
    } else {
      // TRUE RESUME → the first-turn <system_instruction> already rides in
      // the resumed transcript; pre-mark instructed so prompt() never
      // re-sends it.
      this.sessionsInstructed.add(executionId);
      if (territory) this.sessionsTerritoryNoticePending.add(executionId);
    }
    if (opts.workspaceId) {
      this.executionToWorkspace.set(executionId, opts.workspaceId);
    }
    return {
      ...response,
      executionId,
      providerBinding: response.providerBinding ?? (providerBinding),
      boundary,
      boundaryPorts: this.boundaryPortsSnapshot(executionId, preparedBoundary),
    };
  }

  /** Ask an adapter to fork an opaque durable provider reference. Zeros owns
   * the source/destination conversations and persistence around this call; the
   * gateway only applies the ordinary spawn/config boundary and validates that
   * the adapter returned a distinct native binding for the selected provider. */
  async forkProviderBinding(
    agentId: string,
    binding: ProviderBinding,
    opts: NewAgentSessionOptions & { sourceConversationId?: string },
  ): Promise<ProviderBinding> {
    return this.startForkProviderBinding(agentId, binding, opts);
  }

  private async startForkProviderBinding(
    agentId: string,
    binding: ProviderBinding,
    opts: NewAgentSessionOptions & { sourceConversationId?: string },
  ): Promise<ProviderBinding> {
    const refresh = pendingLoginShellRefresh();
    if (refresh) await refresh;
    opts.admissionSignal?.throwIfAborted();
    assertDesktopProviderAvailable(agentId);
    const providerBinding = coerceProviderBinding(binding);
    if (!providerBinding || providerBinding.providerId !== agentId) {
      throw new AgentFailureError({
        kind: "protocol-error",
        stage: "forkSession",
        message: "The source provider binding does not belong to this agent.",
      });
    }
    const adapter = await this.adapterFor(agentId);
    const forkProviderBinding =
      resolveAgentCapabilityPorts(adapter).conversation?.forkProviderBinding;
    if (!forkProviderBinding) {
      throw new AgentFailureError({
        kind: "protocol-error",
        stage: "forkSession",
        message: `Agent ${agentId} does not support native conversation fork.`,
      });
    }
    const cwd = resolveAgentCwd(opts.cwd, "forkSession", opts.workspaceId);
    const managedWorkspace = opts.workspaceId
      ? getWorkspaceById(opts.workspaceId)
      : null;
    const mainRepoRoot = managedWorkspace?.repoRoot;
    const canonicalWorkspaceRoot = managedWorkspace?.path;
    const { spawn } = await this.sessionSpawn(agentId, cwd, opts, managedWorkspace);
    const primaryTerritory = await this.prepareCodeAgentTerritory(
      adapter,
      cwd,
      canonicalWorkspaceRoot,
      mainRepoRoot,
      "forkSession",
      {
        cliBinary: spawn.cliBinary,
      },
    );
    const sessionEnv = spawn.env;
    const territorySet = await this.resolveTerritorySet(
      primaryTerritory,
      cwd,
      canonicalWorkspaceRoot,
      sessionEnv,
      "forkSession",
    );
    this.reportNativeContextDiagnostics(adapter, territorySet);
    const territory = territorySet.territory;
    const providerEnv = this.sanitizeProviderEnv(sessionEnv) ?? {};
    const originalPath = this.isNativeCodeActor("agent-code")
      ? cachedLoginShellPath() ?? providerEnv.PATH : providerEnv.PATH;
    const instructionCtx = this.parseInstructionCtx(
      providerEnv,
      territory?.designDirectory,
      territory?.protectedDesignDirectories,
    );
    if (this.isNativeCodeActor("agent-code")) {
      instructionCtx.driveGuide = await driveFolders()?.opening(opts.workspaceId, cwd);
    }
    const systemInstruction = this.nativeInstructionFor(
      adapter,
      cwd,
      instructionCtx,
    );
    const forkExecutionId = `fork-${randomUUID()}`;
    const perform = () => this.withProvisionalTerritory(
      forkExecutionId,
      territorySet.contributions,
      async () => {
        const mcpServers = await this.resolveSessionMcp(
          agentId,
          cwd,
          mainRepoRoot,
          providerEnv,
          opts.workspaceId,
          opts.admissionSignal,
          undefined,
          forkExecutionId,
        );
        this.bindMcpGatewayCaller(mcpServers, providerEnv, { agentId, executionId: forkExecutionId });
        const preparedBoundary = await this.prepareExecutionBoundary(
          forkExecutionId,
          cwd,
          canonicalWorkspaceRoot,
          adapter,
          territory,
          providerEnv,
          mcpServers,
          "forkSession",
          territorySet.additionalRoots,
          territorySet.additionalGitWorkspaceRoots,
          {
            ...(opts.admissionSignal
              ? { admissionSignal: opts.admissionSignal }
              : {}),
            authority: {
              contributions: territorySet.contributions,
              registeredDesignAuthorityIdentity:
                territorySet.registeredDesignAuthorityIdentity,
            },
            contextTerritories: territorySet.contextTerritories,
          },
        );
        try {
          await this.assertAdditionalTerritorySetStillCurrent(
            territorySet,
            adapter,
            cwd,
            canonicalWorkspaceRoot,
            mainRepoRoot,
            sessionEnv,
            "forkSession",
          );
        } catch (error) {
          await this.retirePreparedBoundaryAfterFailure(
            forkExecutionId,
            preparedBoundary,
            error,
          );
        }
        let result: { providerBinding: ProviderBinding };
        let retired = false;
        try {
          result = await awaitAdapterStartup({
            agentId,
            stage: "forkSession",
            signal: opts.admissionSignal,
            operation: this.startProviderWithPathRecovery(agentId, "forkSession", {
              cwd, env: providerEnv, cliBinary: spawn.cliBinary,
              executionBoundary: preparedBoundary, originalPath, pathFilter: this.hostPathFilter(cwd, managedWorkspace),
              assertCurrent: () => {
                opts.admissionSignal?.throwIfAborted();
                if (retired) throw new Error("Agent startup was cancelled.");
              },
            }, (executionBoundary) => forkProviderBinding({
              providerBinding,
              cwd,
              env: providerEnv,
              cliBinary: spawn.cliBinary,
              mcpServers,
              ...(systemInstruction ? { systemInstruction } : {}),
              ...(territory ? { territory } : {}),
              executionBoundary,
            })),
            onLateSettlement: () =>
              this.retirePreparedBoundary(forkExecutionId, preparedBoundary),
          });
        } finally {
          retired = true;
          await this.retirePreparedBoundary(forkExecutionId, preparedBoundary);
          this.executionLocalMcpRoutes.delete(forkExecutionId);
          await this.mcpServerRoutes?.release(forkExecutionId).catch(() => {});
        }
        const forkedBinding = coerceProviderBinding(result.providerBinding);
        if (
          !forkedBinding ||
          forkedBinding.kind !== "native" ||
          forkedBinding.providerId !== agentId ||
          forkedBinding.resumeId === providerBinding.resumeId
        ) {
          throw new AgentFailureError({
            kind: "protocol-error",
            stage: "forkSession",
            message: `Agent ${agentId} returned an invalid provider fork binding.`,
          });
        }
        return forkedBinding;
      },
    );
    return perform();
  }

  /** Tear down a single session's resources when its chat tab is closed.
   *  Clears the gateway's routing maps and asks the owning adapter to
   *  release the session's subprocess / server child / SDK agent. The shared
   *  session dir remains held by its process-domain descriptor until the
   *  gateway proves the kernel boundary stopped, then is removed here. Without
   *  this, every started session leaked an
   *  on-disk session dir (+ a per-session Codex server child) until app
   *  quit. Best-effort by default so closing a tab can't surface an error.
   *  Lifecycle callers use failClosed: archive/delete must abort when the
   *  adapter cannot confirm that its session resource was disposed. */
  private async disposeRejectedExecutions(
    adapter: AgentAdapter,
    executionIds: Array<string | undefined>,
    lateStartupOwner?: { agentId: string; workspaceId?: string; cwd: string },
  ): Promise<void> {
    for (const executionId of new Set(
      executionIds.filter(Boolean) as string[],
    )) {
      try {
        if (lateStartupOwner) {
          // Startup may allocate after the first adapter disposal while its
          // boundary proof is still pending. That shared retirement cannot
          // cover the new allocation: follow it with another disposal pass.
          const priorRetirement = this.sessionRetirements.get(executionId);
          if (priorRetirement) await priorRetirement.catch(() => undefined);
          // The prior pass may have removed live routing and ownership. Keep
          // the exact admission owner if this new disposal needs a retry.
          if (!this.executionOwnership.has(executionId)) {
            this.executionOwnership.set(executionId, lateStartupOwner);
          }
        }
        // Ordinary concurrent closes continue to share exact-session proof.
        await this.endSession(adapter.agentId, executionId, { failClosed: true });
      } catch (err) {
        console.warn(
          `[agents] ${adapter.agentId} failed to dispose rejected execution ` +
            `${executionId}: ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }
  }

  async endSession(
    agentId: string,
    sessionId: string,
    opts: { failClosed?: boolean } = {},
  ): Promise<void> {
    let retirement = this.sessionRetirements.get(sessionId);
    if (!retirement) {
      const resolvedAgentId = this.sessionAgentId(sessionId) ?? agentId;
      this.retainExecutionOwnership(sessionId, resolvedAgentId);
      retirement = this.retireSession(resolvedAgentId, sessionId);
      this.sessionRetirements.set(sessionId, retirement);
      const current = retirement;
      void retirement.finally(() => {
        if (this.sessionRetirements.get(sessionId) === current) {
          this.sessionRetirements.delete(sessionId);
        }
      }).catch(() => undefined);
    }
    if (opts.failClosed) await retirement;
    else await retirement.catch(() => undefined);
  }

  private async retireSession(
    resolvedAgentId: string,
    sessionId: string,
  ): Promise<void> {
    const boundary = this.executionBoundaries.get(sessionId);
    const protectionCompletion =
      this.boundaryAttestations.get(sessionId)?.completion;
    this.adapterStartupFlights.get(sessionId)?.controller.abort();
    this.settleAdapterStartup(sessionId);
    this.boundaryAttestations.delete(sessionId);
    this.stopObservingBoundaryPorts(sessionId);
    // Publish the terminal state BEFORE the map deletes below make publishing
    // impossible. Without this, a retire that followed markBoundaryDraining
    // (territory restart) left `draining` as the LAST status the renderer
    // would ever receive for this execution. `revoked` is the honest terminal
    // value; the lifecycle annotation goes with it.
    this.updateBoundaryStatus(sessionId, (current) => {
      const { lifecycle: _lifecycle, ...rest } = current;
      return { ...rest, state: "revoked", checkedAt: Date.now() };
    });
    this.executionToAgent.delete(sessionId);
    this.executionCommands.delete(sessionId);
    this.executionAuthFingerprint.delete(sessionId);
    this.executionConnectionSources.delete(sessionId);
    this.executionToActor.delete(sessionId);
    this.executionToWorkspace.delete(sessionId);
    this.executionToCwd.delete(sessionId);
    this.executionToMainRepoRoot.delete(sessionId);
    this.executionUnavailableMcp.delete(sessionId);
    this.executionMcpLabels.delete(sessionId);
    this.executionMcpNoticeNames.delete(sessionId);
    this.executionMcpOffHere.delete(sessionId);
    this.executionLocalMcpRoutes.delete(sessionId);
    this.executionMcpDelivery.delete(sessionId);
    this.mcpCallers?.revoke(sessionId);
    this.mcpApprovalBroker?.cancelExecution(sessionId);
    this.sessionsCwdHinted.delete(sessionId);
    this.sessionsInstructed.delete(sessionId);
    this.sessionsTerritoryNoticePending.delete(sessionId);
    this.executionToInstructionCtx.delete(sessionId);
    this.executionToDesignDirectory.delete(sessionId);
    this.executionToTerritoryIdentity.delete(sessionId);
    this.executionToTerritoryContributions.delete(sessionId);
    this.executionToContextTerritories.delete(sessionId);
    this.provisionalTerritoryContributions.delete(sessionId);
    this.executionToBoundaryStatus.delete(sessionId);
    const adapter = this.adapters.get(resolvedAgentId);
    let failure: unknown;
    try {
      await this.sessionTools.stop(sessionId);
    } catch (err) {
      failure = err;
    }
    // The chat's MCP gateway routes (and, for command servers, their
    // processes) end with it.
    await this.mcpServerRoutes?.release(sessionId).catch((err: unknown) => { failure ??= err; });
    try {
      // Revoke boundary-owned integration and port capabilities before asking
      // provider code to unwind.
      await this.closeBoundaryPreviews(sessionId);
    } catch (err) {
      failure = err;
    }
    try {
      await boundary?.revoke();
    } catch (err) {
      failure ??= err;
      console.warn(
        `[agents] ${resolvedAgentId} boundary revoke(${sessionId}) failed: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    try {
      await adapter?.disposeSession?.(sessionId);
    } catch (err) {
      failure ??= err;
      console.warn(
        `[agents] ${resolvedAgentId} disposeSession(${sessionId}) failed: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    let boundaryStopped = false;
    try {
      if (boundary) {
        await boundary.stopAndProve();
      } else if (this.failedBoundaryPreparations.has(sessionId)) {
        if (!this.executionBoundary.proveFailedPreparationStopped) {
          throw new Error("Exact rejected preparation cleanup proof is unavailable.");
        }
        await this.executionBoundary.proveFailedPreparationStopped(sessionId);
      }
      boundaryStopped = true;
    } catch (err) {
      failure ??= err;
      if (boundary) {
        this.recordFailedBoundaryRetirement(sessionId, boundary, err);
      }
      console.warn(
        `[agents] ${resolvedAgentId} boundary teardown(${sessionId}) failed: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    if (boundaryStopped) {
      this.failedBoundaryPreparations.delete(sessionId);
      this.executionBoundaries.delete(sessionId);
      this.failedBoundaryRetirements.delete(sessionId);
      await this.removeRetiredSessionDir(sessionId);
    }
    // A close never needs the proof result after the kernel tree is stopped,
    // but it must not leave a filesystem revalidation running against a
    // workspace the caller may archive or delete immediately afterward.
    await protectionCompletion?.catch(() => undefined);
    if (failure) throw failure;
    this.executionOwnership.delete(sessionId);
  }

  async listSessions(
    agentId: string,
    opts: { cwd?: string; cursor?: string | null } = {},
  ): Promise<ListSessionsResponse> {
    return this.runProviderOneShot({
      agentId,
      executionPrefix: "list-sessions",
      cwd: opts.cwd,
      operation: ({ adapter, env, executionBoundary }) =>
        adapter.listSessions({
          cwd: opts.cwd,
          cursor: opts.cursor,
          env,
          executionBoundary,
        }),
    });
  }

  /** Prepend a one-shot working-directory note for agents that don't tell
   *  their own model the cwd (any provider without the `selfReportsCwd` trait).
   *  Today every active agent self-reports, so this is dormant insurance for a
   *  future backend:
   *   - claude injects `<env> Working directory: …` via the `claude_code`
   *     system-prompt preset (claude-sdk/adapter.ts).
   *   - codex injects `<cwd>` from the `thread/start.cwd` it's handed.
   *   - cursor surfaces the workspace root through the local SDK's
   *     `agent.v1.RequestContextEnv` block, populated from the `local: { cwd }`
   *     we hand it (cursor-sdk/adapter.ts buildLocalOpts), not the proto's
   *     `workspace_root_path` field, which the local executor never sets.
   *  Without it such a model guesses a path on its first write, hits the wrong
   *  (often read-only) location, and only recovers after running `pwd`. First prompt per session only — the agent server keeps it
   *  in history. No-op when the agent self-reports, the session was already
   *  hinted, or no cwd is on file. */
  private withCwdHint(
    sessionId: string,
    resolvedAgentId: string,
    prompt: ContentBlock[],
  ): ContentBlock[] {
    if (agentProviderHas(resolvedAgentId, "selfReportsCwd")) return prompt;
    if (this.sessionsCwdHinted.has(sessionId)) return prompt;
    const cwd = this.executionToCwd.get(sessionId);
    if (!cwd) return prompt;
    this.sessionsCwdHinted.add(sessionId);
    const hint: ContentBlock = {
      type: "text",
      text:
        `<environment>\n` +
        `Your working directory is: ${cwd}\n` +
        `Use this absolute path (or paths under it) for all file operations ` +
        `unless explicitly told otherwise. Do NOT write to the filesystem root.\n` +
        `</environment>`,
    };
    return [hint, ...prompt];
  }

  /** Parse the inputs the first-turn system instruction needs, from the spawn
   *  env. `additionalDirectories` ride in ZEROS_ADDITIONAL_DIRS (renderer
   *  /add-dir, a JSON array). ZEROS_TARGET_BRANCH / ZEROS_PROMPTS_GENERAL are
   *  optional — once the Actions settings UI + spawn-env feed them they flow
   *  through here automatically; until then the preamble + /add-dir awareness
   *  still ship. Callers stash the result in executionToInstructionCtx. */
  private parseInstructionCtx(
    env: Record<string, string> | undefined,
    designDirectory?: string,
    designDirectories?: readonly string[],
  ): {
    additionalDirectories: string[];
    targetBranch?: string;
    customInstructions?: string;
    designDirectory?: string;
    designDirectories?: string[];
    driveGuide?: string;
    agentRole?: "code" | "design";
  } {
    const e = env ?? {};
    let dirs: string[] = [];
    const raw = e.ZEROS_ADDITIONAL_DIRS?.trim();
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          dirs = parsed.filter(
            (d): d is string => typeof d === "string" && d.trim() !== "",
          );
        }
      } catch {
        /* tolerate a malformed value — no extra dirs */
      }
    }
    return {
      additionalDirectories: dirs,
      targetBranch: e.ZEROS_TARGET_BRANCH?.trim() || undefined,
      customInstructions: e.ZEROS_PROMPTS_GENERAL || undefined,
      ...(designDirectory ? { designDirectory } : {}),
      ...(designDirectories && designDirectories.length > 0
        ? { designDirectories: [...designDirectories] }
        : {}),
    };
  }

  /** Strip the retired committed-projection courier before any provider sees
   * the environment. Code providers read the live Design root directly from
   * the native worktree; Design admission receives its mounts from ZSR. */
  private sanitizeProviderEnv(
    env: Record<string, string> | undefined,
  ): Record<string, string> | undefined {
    // This capability is minted by the engine, never accepted from renderer,
    // settings, ambient, or resumed provider environment. Clear a couriered
    // value even when no projection is needed so it cannot turn an arbitrary
    // host directory into a provider discovery/read-only grant.
    const providerBase = env ? { ...env } : undefined;
    if (providerBase) delete providerBase.ZEROS_ISOLATION_CONTEXT_DIRS;
    return providerBase;
  }

  /** The first-turn instruction body for a NATIVE-channel adapter (see
   *  AgentAdapter.nativeSystemInstruction), or undefined for everyone else —
   *  those get the in-band <system_instruction> via withSystemInstruction(). */
  private nativeInstructionFor(
    adapter: AgentAdapter,
    cwd: string,
    ctx: ReturnType<AgentGateway["parseInstructionCtx"]>,
  ): string | undefined {
    if (!adapter.nativeSystemInstruction) return undefined;
    const body = buildFirstTurnInstructionBody({
      workspaceDir: cwd,
      targetBranch: ctx.targetBranch ?? null,
      additionalDirectories: ctx.additionalDirectories,
      customInstructions: ctx.customInstructions ?? null,
      designDirectory: ctx.designDirectory ?? null,
      designDirectories: ctx.designDirectories,
      driveGuide: ctx.driveGuide,
      agentRole: ctx.agentRole ?? "code",
    });
    return body || undefined;
  }

  /** Prepend the one-shot first-turn <system_instruction> (workspace preamble +
   *  /add-dir awareness + repo `[prompts] general`) — the orientation an agent
   *  needs before its first tool call — for every agent WITHOUT a native
   *  instruction channel. Adapters
   *  declaring `nativeSystemInstruction` (Codex and Claude) get the same body on their
   *  protocol's instruction field at session create/resume instead, and are
   *  pre-marked instructed there. First prompt per NEW session only; a resumed
   *  session is pre-marked (the block already rides in its history). The text
   *  itself lives in @zeros/protocol/system-instructions (one editable home). */
  private withSystemInstruction(
    sessionId: string,
    prompt: ContentBlock[],
  ): ContentBlock[] {
    if (this.sessionsInstructed.has(sessionId)) {
      if (!this.sessionsTerritoryNoticePending.delete(sessionId)) return prompt;
      const ctx = this.executionToInstructionCtx.get(sessionId);
      const isolationBlock = wrapSystemInstruction(
        ctx?.agentRole === "design"
          ? buildDesignAgentNotice(ctx.designDirectory ?? null)
          : buildCodeAgentDesignTerritoryNotice(
              effectiveCodeAgentDesignDirectories(
                ctx?.designDirectories,
                ctx?.designDirectory,
              ),
            ),
      );
      return isolationBlock
        ? [{ type: "text", text: isolationBlock }, ...prompt]
        : prompt;
    }
    this.sessionsInstructed.add(sessionId);
    this.sessionsTerritoryNoticePending.delete(sessionId);
    const cwd = this.executionToCwd.get(sessionId);
    if (!cwd) return prompt;
    const ctx = this.executionToInstructionCtx.get(sessionId);
    const body = buildFirstTurnInstructionBody({
      workspaceDir: cwd,
      targetBranch: ctx?.targetBranch ?? null,
      additionalDirectories: ctx?.additionalDirectories ?? [],
      customInstructions: ctx?.customInstructions ?? null,
      designDirectory: ctx?.designDirectory ?? null,
      designDirectories: ctx?.designDirectories,
      driveGuide: ctx?.driveGuide,
      agentRole: ctx?.agentRole ?? "code",
    });
    const block = wrapSystemInstruction(body);
    if (!block) return prompt;
    return [{ type: "text", text: block }, ...prompt];
  }

  /** Track an in-flight adapter startup so prompt-shaped traffic for its
   *  executionId waits for registration instead of racing it.
   *
   *  The flight deliberately outlives the adapter's own promise: the gateway
   *  registers this execution's route AFTER that promise resolves, and a
   *  prompt released in between finds no route — indistinguishable from an id
   *  left over from a previous engine. Every abandonment path runs through
   *  disposeRejectedExecutions, and a rejected startup settles itself, so no
   *  outcome can strand a waiter. */
  private trackAdapterStartup(
    executionId: string,
    operation: Promise<unknown>,
    admissionSignal?: AbortSignal,
    stage: "newSession" | "loadSession" = "newSession",
  ): AbortSignal {
    let settle!: () => void;
    const promise = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const controller = new AbortController();
    const flight = { promise, settle, controller, stage };
    this.adapterStartupFlights.set(executionId, flight);
    void operation.catch(() => this.settleAdapterStartup(executionId, flight));
    return admissionSignal
      ? AbortSignal.any([admissionSignal, controller.signal])
      : controller.signal;
  }

  /** Release anything waiting on this execution's startup. */
  private settleAdapterStartup(
    executionId: string,
    expected?: { readonly promise: Promise<void>; readonly settle: () => void },
  ): void {
    const flight = this.adapterStartupFlights.get(executionId);
    if (!flight || (expected && flight !== expected)) return;
    this.adapterStartupFlights.delete(executionId);
    flight.settle();
  }

  /** Wait for this execution's adapter startup to settle, if one is running.
   *  After the wait the session is either registered (the prompt proceeds) or
   *  its startup failed (the prompt fails on the adapter's real state). */
  private async awaitAdapterStartupSettled(sessionId: string): Promise<void> {
    const flight = this.adapterStartupFlights.get(sessionId);
    if (flight) await flight.promise;
  }

  /** The local gate every session start and prompt applies: a selected
   * account that is signed out or expired cannot run (an API key can). */
  selectedAccountConnected(agentId: string): boolean {
    if (desktopProviderDetached(agentId)) return false;
    const profile = usesProviderApiKey(this.projectRoot, agentId) ? null : providerAccountProfile(agentId);
    return !profile || profile.state === "connected";
  }

  private assertSelectedAccountConnected(agentId: string): void {
    if (!this.selectedAccountConnected(agentId)) {
      throw new AgentFailureError({ kind: "auth-required", stage: "prompt", message: "Sign in to this account in Settings before continuing." });
    }
  }

  private browserEnabled(agentId: string, sessionId: string): boolean {
    const cwd = this.executionToCwd.get(sessionId);
    if (!cwd) return false;
    try {
      return claudeChromeEnabledForWorkspace(cwd, this.executionToMainRepoRoot.get(sessionId));
    } catch (error) {
      // A transient settings read fails the external browser capability closed.
      this.events.onAgentStderr(agentId, `[zeros-browser] capability unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private localBackgroundPromptAdmission(agentId: string, sessionId: string, modeId?: string): "reuse" | "restart" | undefined {
    if (this.executionToAgent.get(sessionId) !== agentId) return;
    const adapter = this.adapterForSession(sessionId, agentId, { requireLiveRoute: true });
    const ports = resolveAgentCapabilityPorts(adapter);
    return ports.backgroundWork?.promptAdmission?.({
      sessionId,
      browserEnabled: !!ports.browser?.updateUse && this.browserEnabled(agentId, sessionId),
      ...(modeId ? { modeId } : {}),
    });
  }

  /** Whether the next message would end what runs in the background if the session were in this mode. Nothing changes. */
  modeWouldEndBackground(agentId: string, sessionId: string, modeId: string): boolean {
    return this.localBackgroundPromptAdmission(agentId, sessionId, modeId) === "restart";
  }

  eachStep(agentId: string, sessionId: string) {
    if (this.executionToAgent.get(sessionId) !== agentId) return;
    return resolveAgentCapabilityPorts(this.adapterForSession(sessionId, agentId)).eachStep;
  }

  admitLocalPrompt(agentId: string, sessionId: string): LocalPromptReservation | { kind: "deferred" | "unrestricted" } {
    const admission = this.localBackgroundPromptAdmission(agentId, sessionId);
    if (!admission) return { kind: "unrestricted" };
    if (admission === "restart" || this.connectionAdoptionNeeded(agentId, sessionId)) return { kind: "deferred" };
    let resolve!: () => void;
    const settled = new Promise<void>(done => { resolve = done; });
    const reservation: LocalPromptReservation = {
      kind: "reserved", settled,
      release: () => {
        if (this.localPromptReservations.get(sessionId) === reservation) this.localPromptReservations.delete(sessionId);
        resolve();
      },
    };
    this.localPromptReservations.set(sessionId, reservation);
    return reservation;
  }

  blocksLocalCapabilityRefresh(agentId: string, sessionId: string): boolean {
    if (this.executionToAgent.get(sessionId) !== agentId) return false;
    return this.localPromptReservations.has(sessionId) || !!this.localBackgroundPromptAdmission(agentId, sessionId);
  }

  async prompt(
    agentId: string,
    sessionId: string,
    prompt: ContentBlock[],
    turnId?: string,
    onNativePromptStage?: (stage: NativePromptStage) => void,
    onNativeOutput?: (kind: NativePromptOutputKind, receivedAtMs?: number) => void,
    reservation?: LocalPromptReservation,
    // The desktop owns preparation only. A dispatched turn belongs to the execution.
    desktopSignal?: AbortSignal,
  ): Promise<PromptResponse> {
    if (desktopSignal?.aborted) {
      reservation?.release();
      return { stopReason: "cancelled" };
    }
    const cancellation = new AbortController();
    const prompts = this.promptCancellations.get(sessionId) ?? new Set<AbortController>();
    this.promptCancellations.set(sessionId, prompts);
    prompts.add(cancellation);
    try {
      this.sessionTools.beginPrompt(sessionId);
      return await this.promptAfterBegin(
        agentId, sessionId, prompt, cancellation.signal, turnId, onNativePromptStage,
        onNativeOutput, reservation, desktopSignal,
      );
    } finally {
      reservation?.release();
      prompts.delete(cancellation);
      if (!prompts.size && this.promptCancellations.get(sessionId) === prompts)
        this.promptCancellations.delete(sessionId);
      // Every exit, including validation failures and Stop, hands surfaces the
      // turn borrowed (the in-app browser, a computer or simulator) back to the user.
      await this.sessionTools.endPrompt(sessionId);
    }
  }

  private async promptAfterBegin(
    agentId: string,
    sessionId: string,
    prompt: ContentBlock[],
    signal: AbortSignal,
    turnId?: string,
    onNativePromptStage?: (stage: NativePromptStage) => void,
    onNativeOutput?: (kind: NativePromptOutputKind, receivedAtMs?: number) => void,
    reservation?: LocalPromptReservation,
    desktopSignal?: AbortSignal,
  ): Promise<PromptResponse> {
    await this.awaitAdapterStartupSettled(sessionId);
    const boundary = this.executionBoundaries.get(sessionId);
    if (signal.aborted || desktopSignal?.aborted) return { stopReason: "cancelled" };
    this.assertSelectedAccountConnected(agentId);
    this.assertBoundaryAttestationHealthy(sessionId);
    const adapter = this.adapterForSession(sessionId, agentId, {
      requireLiveRoute: true,
    });
    let authFingerprint = this.executionAuthFingerprint.get(sessionId);
    if (!reservation && this.connectionAdoptionNeeded(agentId, sessionId)) {
      try {
        authFingerprint = await this.adoptProviderConnection(
          agentId, sessionId, adapter, { retireUnsupported: true, desktopSignal },
        );
      } catch (error) {
        if (signal.aborted || desktopSignal?.aborted) return { stopReason: "cancelled" };
        throw error;
      }
    }
    if (signal.aborted || desktopSignal?.aborted) return { stopReason: "cancelled" };
    let productInstruction: string | undefined;
    try {
      const updateBrowserUse = resolveAgentCapabilityPorts(adapter).browser?.updateUse;
      if (!reservation && updateBrowserUse && this.executionToCwd.has(sessionId)) {
        const enabled = this.browserEnabled(agentId, sessionId);
        await this.raceBoundaryAttestation(
          sessionId,
          Promise.resolve(
            updateBrowserUse({
              sessionId,
              ...(enabled ? { browserUse: { kind: "claude-agent-sdk" as const } } : {}),
            }),
          ),
        );
        if (desktopSignal?.aborted) return { stopReason: "cancelled" };
      }
      prompt = expandVisualize(prompt);
      productInstruction = await this.sessionTools.preparePrompt(sessionId);
    } catch (error) {
      if (desktopSignal?.aborted) return { stopReason: "cancelled" };
      throw error;
    }
    if (signal.aborted || desktopSignal?.aborted) return { stopReason: "cancelled" };
    assertDesktopProviderAvailable(agentId);
    const setup = turnId && !isNativeCommand(prompt, agentId, this.executionCommands.get(sessionId)) && this.setupNotice?.(sessionId, turnId);
    const prefix: ContentBlock[] = [];
    if (productInstruction) prefix.push({ type: "text", text: productInstruction });
    if (setup) prefix.push({ type: "text", text: setup });
    const outgoing = this.withSystemInstruction(
      sessionId,
      this.withCwdHint(sessionId, adapter.agentId, prefix.length ? [...prefix, ...prompt] : prompt),
    );
    let nativeObservationActive = true;
    const observeNativeStage = (onNativePromptStage || reservation) ? (stage: NativePromptStage) => {
      if (!nativeObservationActive || this.executionBoundaries.get(sessionId) !== boundary ||
          this.executionToAgent.get(sessionId) !== agentId ||
          !["native_write", "native_acceptance_ack", "sdk_run_created"].includes(stage)) return;
      if (stage === "native_write" || stage === "native_acceptance_ack") reservation?.release();
      try { void Promise.resolve(onNativePromptStage?.(stage)).catch(() => {}); } catch { /* observation is inert */ }
    } : undefined;
    const observeNativeOutput = onNativeOutput ? (kind: NativePromptOutputKind, receivedAtMs?: number) => {
      if (!nativeObservationActive || this.executionBoundaries.get(sessionId) !== boundary ||
          this.executionToAgent.get(sessionId) !== agentId || !["text", "tool"].includes(kind)) return;
      try { void Promise.resolve(receivedAtMs === undefined ? onNativeOutput(kind) : onNativeOutput(kind, receivedAtMs)).catch(() => {}); } catch { /* observation is inert */ }
    } : undefined;
    try {
      const { response } = await this.raceBoundaryAttestation(
        sessionId,
        adapter.prompt({
          sessionId,
          ...(turnId ? { turnId } : {}),
          prompt: outgoing,
          ...(adapter.acceptsGatewayPrefixLength && outgoing.length > prompt.length
            ? { gatewayPrefixLength: outgoing.length - prompt.length } : {}),
          ...(observeNativeStage ? { onNativePromptStage: observeNativeStage } : {}),
          ...(observeNativeOutput ? { onNativeOutput: observeNativeOutput } : {}),
        }),
      );
      // A completed provider response confirms usable credentials. A Stop can
      // settle before dispatch and provides no new authentication evidence.
      if (
        response.stopReason !== "cancelled" &&
        (!authFingerprint || authFingerprint === this.providerAuthConfigFingerprint(agentId))
      ) this.markAuthOk(adapter.agentId);
      return response;
    } catch (err) {
      // Mark the agent auth-failed ONLY on an explicit `auth-required`
      // failure. The adapters already promote every real sign-in signal
      // to `auth-required` at the source — a stderr auth-hint match
      // (in the per-agent adapter) or an in-stream "you're not signed in"
      // chunk both throw `auth-required`, which still grays the dot here.
      //
      // The previous heuristic ALSO grayed the dot for any prompt-stage
      // `protocol-error`. That was wrong: a prompt-stage protocol-error
      // is the catch-all bucket for non-auth failures too — a double-send
      // ("a prompt is already in flight"), an unknown/stale session, a
      // watchdog kill on a slow first turn ("produced no output"), a
      // streaming schema-version mismatch, or a deleted cwd. Every one of
      // those falsely flipped the agent to amber "Sign in required" across
      // every agent (the single biggest multiplier behind the
      // cross-agent false-auth pills). Inferring auth from a generic
      // protocol-error is exactly the kind of guessing that should live in
      // the adapter (which has the stderr/stream context), not the gateway.
      const failure = (
        err as {
          failure?: { kind?: string; stage?: string };
        }
      ).failure;
      if (failure?.kind === "auth-required" && (!authFingerprint || authFingerprint === this.providerAuthConfigFingerprint(agentId))) {
        this.markAuthFailed(adapter.agentId);
      }
      throw err;
    } finally {
      nativeObservationActive = false;
    }
  }

  async cancel(agentId: string, sessionId: string, intent?: { foregroundPrompt: boolean }): Promise<void> {
    for (const prompt of this.promptCancellations.get(sessionId) ?? []) prompt.abort();
    this.sessionTools.cancel(sessionId);
    this.mcpApprovalBroker?.cancelExecution(sessionId);
    const adapter = this.adapterForSession(sessionId, agentId);
    await adapter.cancel({ sessionId, ...intent });
  }

  async stopBackgroundTask(
    agentId: string,
    sessionId: string,
    taskId: string,
  ): Promise<void> {
    const adapter = this.adapterForSession(sessionId, agentId);
    const stopTask =
      resolveAgentCapabilityPorts(adapter).backgroundWork?.stopTask;
    if (!stopTask) {
      throw new AgentFailureError({
        kind: "protocol-error",
        message: `agent ${adapter.agentId} does not support stopping background tasks`,
        stage: "stopBackgroundTask",
        agentId: adapter.agentId,
      });
    }
    await stopTask({ sessionId, taskId });
  }

  async readBackgroundTaskOutput(
    agentId: string,
    sessionId: string,
    taskId: string,
  ): Promise<import("@zeros/protocol/messages").BackgroundTaskOutput> {
    const adapter = this.adapterForSession(sessionId, agentId);
    const readTaskOutput =
      resolveAgentCapabilityPorts(adapter).backgroundWork?.readTaskOutput;
    if (!readTaskOutput) {
      throw new AgentFailureError({
        kind: "protocol-error",
        message: `agent ${adapter.agentId} does not show background task output`,
        stage: "readBackgroundTaskOutput",
        agentId: adapter.agentId,
      });
    }
    return readTaskOutput({ sessionId, taskId });
  }

  /** Inject a user message into the running turn (mid-turn steering). No
   *  system-instruction / cwd-hint wrapping: those are first-turn one-shots
   *  and a steer is by definition never the first turn — leaving them
   *  unconsumed keeps them for the next real prompt. */
  async steer(
    agentId: string,
    sessionId: string,
    prompt: ContentBlock[],
    isCurrent?: () => boolean,
    sendNow = false,
  ): Promise<import("@zeros/protocol/messages").SteerOutcome | void> {
    await this.awaitAdapterStartupSettled(sessionId);
    // Admission may outlive Stop or the accepting turn. The engine owns this
    // identity; do not let a delayed dispatch target whichever turn is now live.
    if (isCurrent && !isCurrent()) return "queued";
    const adapter = this.adapterForSession(sessionId, agentId, {
      requireLiveRoute: true,
    });
    const steer = resolveAgentCapabilityPorts(adapter).turnControl?.steer;
    if (!steer) {
      throw new Error(`agent ${adapter.agentId} does not support steering`);
    }
    prompt = expandVisualize(prompt);
    let instruction: string | undefined;
    try {
      instruction = await this.sessionTools.preparePrompt(sessionId);
    } catch {
      // Preparation failed or was cancelled before native dispatch. Delivery
      // is known not to have happened, so preserve editable queue ownership.
      return "queued";
    }
    if (isCurrent && !isCurrent()) return "queued";
    return steer({
      sessionId, prompt: instruction ? [{ type: "text", text: instruction }, ...prompt] : prompt,
      ...(instruction && adapter.acceptsGatewayPrefixLength ? { gatewayPrefixLength: 1 } : {}),
      ...(sendNow ? { sendNow } : {}),
    });
  }

  async setMode(
    agentId: string,
    sessionId: string,
    modeId: string,
  ): Promise<void> {
    const reservation = this.localPromptReservations.get(sessionId);
    if (reservation) await reservation.settled;
    const adapter = this.adapterForSession(sessionId, agentId);
    const setMode = resolveAgentCapabilityPorts(adapter).turnControl?.setMode;
    if (!setMode) {
      throw new Error(`agent ${adapter.agentId} does not support set-mode`);
    }
    await setMode({ sessionId, modeId });
  }

  /** Run a real context compaction on a live session through Codex
   *  `thread/compact/start`. Progress streams back as the agent's own
   *  contextCompaction item (the two-state transcript row); this call just
   *  triggers it. */
  async compactContext(agentId: string, sessionId: string): Promise<void> {
    const adapter = this.adapterForSession(sessionId, agentId);
    const compactContext =
      resolveAgentCapabilityPorts(adapter).turnControl?.compactContext;
    if (!compactContext) {
      throw new Error(`agent ${adapter.agentId} does not support compaction`);
    }
    await compactContext({ sessionId });
  }

  /** Change a live session's model (no rebuild). No-op for adapters that
   *  don't support live model selection — the choice still applies when the
   *  session is next (re)created from env. */
  async setModel(
    agentId: string,
    sessionId: string,
    model: string,
  ): Promise<void> {
    const reservation = this.localPromptReservations.get(sessionId);
    if (reservation) await reservation.settled;
    const adapter = this.adapterForSession(sessionId, agentId);
    const setModel =
      resolveAgentCapabilityPorts(adapter).runtimeConfiguration?.setModel;
    if (!setModel) return;
    await setModel({ sessionId, model });
  }

  async setConfigOption(agentId: string, sessionId: string, configId: string, value: string | boolean, revision?: number) {
    const adapter = this.adapterForSession(sessionId, agentId);
    const apply = resolveAgentCapabilityPorts(adapter).runtimeConfiguration?.setConfigOption;
    if (!apply) throw new Error("This agent does not support session options.");
    return apply({ sessionId, configId, value, revision });
  }

  /** Apply a mid-session config change (effort / fast / ultracode /
   *  additionalDirectories / allow-deny / maxTurns), carried as the full
   *  composer env map, to a live session (no rebuild). No-op for adapters
   *  that don't support live config changes — the choice still applies when
   *  the session is next (re)created from env. */
  async updateConfig(
    agentId: string,
    sessionId: string,
    env: Record<string, string>,
  ): Promise<void> {
    const reservation = this.localPromptReservations.get(sessionId);
    if (reservation) await reservation.settled;
    const adapter = this.adapterForSession(sessionId, agentId);
    const updateConfig =
      resolveAgentCapabilityPorts(adapter).runtimeConfiguration?.updateConfig;
    if (!updateConfig) return;
    const protectedEnv = { ...env };
    delete protectedEnv.ZEROS_ISOLATION_CONTEXT_DIRS;
    await updateConfig({ sessionId, env: protectedEnv });
  }

  async readMemorySettings(agentId: string) {
    return this.runProviderOneShot({
      agentId,
      executionPrefix: "memory-read",
      operation: ({ adapter, cwd, env, cliBinary, executionBoundary }) => {
        const memory = resolveAgentCapabilityPorts(adapter).memory;
        if (!memory) {
          throw new Error(
            `agent ${adapter.agentId} does not support memory settings`,
          );
        }
        return memory.readSettings({
          cwd,
          env,
          cliBinary,
          executionBoundary,
        });
      },
    });
  }

  async readConfigurationProvenance(agentId: string, cwd?: string) {
    return this.runProviderOneShot({
      agentId,
      cwd,
      executionPrefix: "configuration-provenance",
      operation: ({
        adapter,
        cwd: resolvedCwd,
        env,
        cliBinary,
        territory,
        executionBoundary,
      }) => {
        const configuration =
          resolveAgentCapabilityPorts(adapter).configuration;
        if (!configuration) {
          throw new Error(
            `agent ${adapter.agentId} does not support configuration provenance`,
          );
        }
        return configuration.readProvenance({
          cwd: resolvedCwd,
          env,
          cliBinary,
          territory,
          executionBoundary,
        });
      },
    });
  }

  async readExtensionInventory(
    agentId: string,
    category: import("@zeros/protocol/agent-extensions").ExtensionCategory,
    cwd?: string,
  ) {
    return this.runProviderOneShot({
      agentId,
      cwd:
        cwd ?? (await this.providerProbeRoot(`extension-inventory-${agentId}`)),
      executionPrefix: "extension-inventory",
      operation: ({
        adapter,
        cwd: resolvedCwd,
        env,
        cliBinary,
        executionBoundary,
      }) => {
        const extensions = resolveAgentCapabilityPorts(adapter).extensions;
        return extensions
          ? extensions.list({
              category,
              scope: cwd ? "repo" : "user",
              cwd: resolvedCwd,
              env,
              cliBinary,
              executionBoundary,
            })
          : Promise.resolve(null);
      },
    });
  }

  private readonly providerDevice = new ProviderDeviceSession();
  manageCodexProviders(command: CodexProviderCommand): Promise<ProviderResult> {
    return this.providerDevice.run(command, (request, handoff) => this.runProviderOneShot({
      agentId: "codex", executionPrefix: "model-providers",
      // The initiating process stays alive until the user finishes the device flow.
      leasePurpose: request.op === "deviceStart" ? "device-sign-in" : "shared",
      operation: async ({ adapter, cwd, env, cliBinary, executionBoundary }) => {
        const manage = resolveAgentCapabilityPorts(adapter).configuration?.manageProviders;
        if (!manage) throw new Error("Codex provider settings are unavailable.");
        return manage({ cwd, env, cliBinary, executionBoundary }, request, handoff);
      },
    }));
  }

  async readProviderQuota(agentId: string): Promise<AgentProviderQuota | null> {
    return this.runProviderOneShot({
      agentId,
      executionPrefix: "provider-quota",
      operation: async ({
        adapter,
        cwd,
        env,
        cliBinary,
        executionBoundary,
      }) => {
        const readQuota =
          resolveAgentCapabilityPorts(adapter).account?.readQuota;
        if (!readQuota) return null;
        return await readQuota({ cwd, env, cliBinary, executionBoundary });
      },
    });
  }

  async updateMemorySettings(
    agentId: string,
    settings: Parameters<
      NonNullable<AgentCapabilityPorts["memory"]>["updateSettings"]
    >[0]["settings"],
  ) {
    return this.runProviderOneShot({
      agentId,
      executionPrefix: "memory-update",
      operation: ({ adapter, cwd, env, cliBinary, executionBoundary }) => {
        const memory = resolveAgentCapabilityPorts(adapter).memory;
        if (!memory) {
          throw new Error(
            `agent ${adapter.agentId} does not support memory settings`,
          );
        }
        return memory.updateSettings({
          cwd,
          env,
          cliBinary,
          executionBoundary,
          settings,
        });
      },
    });
  }

  async resetMemory(agentId: string): Promise<void> {
    await this.runProviderOneShot({
      agentId,
      executionPrefix: "memory-reset",
      operation: async ({
        adapter,
        cwd,
        env,
        cliBinary,
        executionBoundary,
      }) => {
        const memory = resolveAgentCapabilityPorts(adapter).memory;
        if (!memory) {
          throw new Error(
            `agent ${adapter.agentId} does not support memory reset`,
          );
        }
        await memory.reset({ cwd, env, cliBinary, executionBoundary });
      },
    });
  }

  /** Tool connections can be account-scoped, so a read follows a changed
   * Local connection too. Null when nothing needs adopting, so an unchanged
   * read reaches the provider synchronously. A read never retires an
   * execution, and a failed adoption surfaces on the next send instead. */
  private sessionToolsAdoption(
    agentId: string,
    sessionId: string,
    cwd: string,
  ): Promise<unknown> | null {
    if (this.localPromptReservations.has(sessionId)) return null;
    if (!this.connectionAdoptionNeeded(agentId, sessionId)) return null;
    const { adapter, port } = this.sessionToolsPort(agentId, sessionId, cwd);
    if (!port) return null;
    const background = resolveAgentCapabilityPorts(adapter).backgroundWork;
    if (background?.promptAdmission?.({ sessionId, browserEnabled: false })) return null;
    return this.adoptProviderConnection(agentId, sessionId, adapter, {
      retireUnsupported: false,
    }).catch(() => undefined);
  }

  /** Only an already-admitted execution can report tools or begin provider
   * OAuth. Neither operation may create a probe session or select another cwd. */
  private sessionToolsPort(agentId: string, sessionId: string, cwd: string) {
    if (
      this.executionToAgent.get(sessionId) !== agentId ||
      path.resolve(this.executionToCwd.get(sessionId) ?? "/") !==
        path.resolve(cwd)
    )
      throw new Error(
        "This chat session is no longer available in this workspace.",
      );
    const adapter = this.adapterForSession(sessionId, agentId, {
      requireLiveRoute: true,
    });
    return { adapter, port: resolveAgentCapabilityPorts(adapter).sessionTools };
  }

  /** How this execution's chat notices name a server it reached by gateway
   * key (B9): the label its Tools list shows, a renamed This computer
   * server's saved name, and a Zeros server's id. */
  mcpNoticeNames(executionId: string): McpNoticeNames | undefined {
    const labels = this.executionMcpLabels.get(executionId);
    const { renamed, ids } = this.executionMcpNoticeNames.get(executionId) ?? {};
    if (!labels?.size && !renamed?.size && !ids?.size) return undefined;
    const byKey = <T>(names: Iterable<[string, T]> | undefined, serverKey: string) => {
      for (const [name, value] of names ?? []) if (mcpGatewayServerKey(name) === serverKey) return { name, value };
      return undefined;
    };
    return (serverKey) => {
      const label = byKey(labels, serverKey)?.value;
      const localName = byKey([...(renamed ?? [])].map(([saved, running]) => [running, saved] as [string, string]), serverKey)?.value;
      const serverId = byKey(ids, serverKey)?.value;
      return label || localName || serverId
        ? { ...(label ? { label } : {}), ...(localName ? { localName } : {}), ...(serverId ? { serverId } : {}) } : undefined;
    };
  }

  async readSessionTools(
    agentId: string,
    sessionId: string,
    cwd: string,
  ): Promise<SessionToolsSnapshot> {
    const adoption = this.sessionToolsAdoption(agentId, sessionId, cwd);
    if (adoption) await adoption;
    const { adapter, port } = this.sessionToolsPort(agentId, sessionId, cwd);
    const unavailable = this.executionUnavailableMcp.get(sessionId);
    const delivery = this.executionMcpDelivery.get(sessionId);
    const gateway = this.executionMcpGateway(sessionId);
    if (!port) {
      const { groups: _groups, ...delivered } = deliveredMcpInventory(delivery, gateway, this.agentProductName(agentId));
      return withUnavailableMcp(delivered, unavailable);
    }
    let snapshot: SessionToolsSnapshot;
    try {
      const result = await port.list({ sessionId });
      if (this.sessionToolsPort(agentId, sessionId, cwd).adapter !== adapter)
        throw new Error("Session changed");
      snapshot = sessionToolsSnapshotSchema.parse(result);
    } catch {
      throw new Error(
        "Could not read this chat's tool connections. Refresh to retry.",
      );
    }
    return withUnavailableMcp(withZerosMcp(snapshot, delivery, gateway), unavailable);
  }

  /** The agent's product name for the Tools list's own words. */
  private agentProductName(agentId: string): string {
    return isAgentProviderId(agentId) ? AGENT_PROVIDERS[agentId].productName : "This agent";
  }

  async readSessionToolInventory(
    agentId: string,
    sessionId: string,
    cwd: string,
  ): Promise<SessionToolsInventorySnapshot> {
    const adoption = this.sessionToolsAdoption(agentId, sessionId, cwd);
    if (adoption) await adoption;
    const { adapter, port } = this.sessionToolsPort(agentId, sessionId, cwd);
    const offHere = this.executionMcpOffHere.get(sessionId) ?? [];
    const delivery = this.executionMcpDelivery.get(sessionId);
    const gateway = this.executionMcpGateway(sessionId);
    let snapshot: SessionToolsInventorySnapshot;
    if (!port) {
      // An agent that reports no tools of its own (OpenCode, Antigravity)
      // lists the servers Zeros gave it.
      snapshot = deliveredMcpInventory(delivery, gateway, this.agentProductName(agentId));
    } else if (!port.inventory) {
      const result = await this.readSessionTools(agentId, sessionId, cwd);
      return withExcludedMcpServers(withMcpLabels({ ...result, groups: sessionToolGroups(result) }, this.executionMcpLabels.get(sessionId)),
        offHere, mcpOffHereId);
    } else {
      try {
        const result = await port.inventory({ sessionId });
        if (this.sessionToolsPort(agentId, sessionId, cwd).adapter !== adapter)
          throw new Error("Session changed");
        snapshot = withZerosMcp(sessionToolsInventorySnapshotSchema.parse(result), delivery, gateway);
      } catch {
        throw new Error(
          "Could not read this chat’s tool inventory. Refresh to retry.",
        );
      }
    }
    // Labels go on last: a labeled server that could not start is listed by
    // its own name, so no other server takes its label by spelling. Servers
    // Used in leaves out are listed after those that run, by their own names.
    return withExcludedMcpServers(withMcpLabels(
      withUnavailableMcp(withListedMcp(snapshot, this.sessionTools.listedMcpServers(sessionId)), this.executionUnavailableMcp.get(sessionId)),
      this.executionMcpLabels.get(sessionId),
    ), offHere, mcpOffHereId);
  }

  async authenticateSessionTool(
    agentId: string,
    sessionId: string,
    cwd: string,
    toolId: string,
  ) {
    const adoption = this.sessionToolsAdoption(agentId, sessionId, cwd);
    if (adoption) await adoption;
    const { adapter, port } = this.sessionToolsPort(agentId, sessionId, cwd);
    // A server the Zeros gateway fronts signs in through Zeros, whatever the agent.
    const gateway = this.executionMcpGateway(sessionId);
    const fronted = gatewayRowServer(gateway, toolId);
    if (gateway && fronted !== null) {
      try {
        return await gateway.signInFromChat(fronted);
      } catch {
        throw new Error("Could not start sign-in. Refresh the tool list and retry.");
      }
    }
    if (!port?.authenticate)
      throw new Error(
        "This provider does not support tool authentication here.",
      );
    try {
      const result = await port.authenticate({ sessionId, toolId });
      if (this.sessionToolsPort(agentId, sessionId, cwd).adapter !== adapter)
        throw new Error("Session changed");
      return result;
    } catch {
      throw new Error(
        "Could not start tool authentication. Refresh the tool list and retry.",
      );
    }
  }

  async getGoal(agentId: string, sessionId: string) {
    const adapter = this.adapterForSession(sessionId, agentId);
    const goal = resolveAgentCapabilityPorts(adapter).goal;
    if (!goal)
      throw new Error(`agent ${adapter.agentId} does not support goals`);
    return goal.get({ sessionId });
  }

  async setGoal(
    agentId: string,
    sessionId: string,
    update: Parameters<
      NonNullable<AgentCapabilityPorts["goal"]>["set"]
    >[0]["update"],
    origin?: "user",
  ) {
    const adapter = this.adapterForSession(sessionId, agentId);
    const goal = resolveAgentCapabilityPorts(adapter).goal;
    if (!goal)
      throw new Error(`agent ${adapter.agentId} does not support goals`);
    return goal.set({ sessionId, update, ...(origin ? { origin } : {}) });
  }

  async clearGoal(agentId: string, sessionId: string, origin?: "user"): Promise<void> {
    const adapter = this.adapterForSession(sessionId, agentId);
    const goal = resolveAgentCapabilityPorts(adapter).goal;
    if (!goal)
      throw new Error(`agent ${adapter.agentId} does not support goals`);
    await goal.clear({ sessionId, ...(origin ? { origin } : {}) });
  }

  async retryDeniedAction(
    agentId: string,
    sessionId: string,
    retryId: string,
  ): Promise<void> {
    const adapter = this.adapterForSession(sessionId, agentId);
    const retry =
      resolveAgentCapabilityPorts(adapter).safety?.retryDeniedAction;
    if (!retry) {
      throw new Error(
        `agent ${adapter.agentId} does not support denied-action retry`,
      );
    }
    await retry({ sessionId, retryId });
  }

  answerPermission(
    permissionId: string,
    response: RequestPermissionResponse,
  ): boolean {
    // Permission IDs are uuids; at most one adapter will have it
    // pending. Fan out rather than tracking a permissionId→agent map
    // — simpler and avoids a second source of truth.
    if (this.mcpApprovalBroker?.respond(permissionId, response)) return true;
    let handled = false;
    for (const adapter of this.adapters.values()) {
      const delivered = resolveAgentCapabilityPorts(adapter).interaction?.respondToPermission?.({
        permissionId,
        response,
      });
      if (delivered === true) handled = true;
    }
    return handled;
  }

  answerQuestion(
    questionId: string,
    response: QuestionResponse,
    nativeRequestId?: string,
  ): boolean {
    // Twin of answerPermission — questionIds are uuids; fan out to whichever
    // adapter has it parked. Adapters without a blocking question channel
    // (Cursor) omit respondToQuestion → skipped. `nativeRequestId` is the
    // vendor-id fallback for answers whose questionId went stale (replay /
    // session rebuild).
    let handled = false;
    for (const adapter of this.adapters.values()) {
      if (
        resolveAgentCapabilityPorts(adapter).interaction?.respondToQuestion?.({
          questionId,
          response,
          nativeRequestId,
        })
      ) {
        handled = true;
      }
    }
    // A user's answer that NO adapter could deliver is the "answered but the
    // agent kept loading" bug — make it findable in the engine log even when
    // the per-adapter stderr lines are missed.
    if (!handled) {
      console.warn(
        `[agents] answerQuestion: no adapter had ${questionId} pending (native ${nativeRequestId ?? "-"}) — answer dropped`,
      );
    }
    return handled;
  }

  async dispose(): Promise<void> {
    this.providerDevice.dispose();
    disposeOverrideVersionProbes();
    this.disposed = true;
    // Prevent a canary killed by intentional shutdown from publishing a late
    // Design-protection failure into a renderer whose execution is closing.
    const protectionCompletions = [...this.boundaryAttestations.values()].map(
      (record) => record.completion,
    );
    this.boundaryAttestations.clear();
    for (const timer of this.boundaryRetirementRecoveryTimers.values()) {
      clearTimeout(timer);
    }
    this.boundaryRetirementRecoveryTimers.clear();
    const boundaryEntries = [...this.executionBoundaries.entries()];
    const boundaries = boundaryEntries.map(([, boundary]) => boundary);
    const failures: unknown[] = [];
    const settle = async (operations: Array<() => unknown>) => {
      const results = await Promise.allSettled(
        operations.map((operation) => Promise.resolve().then(operation)),
      );
      for (const result of results) {
        if (result.status === "rejected") failures.push(result.reason);
      }
    };
    await settle([() => this.sessionTools.dispose()]);
    for (const executionId of this.boundaryPortSubscriptions.keys()) {
      this.stopObservingBoundaryPorts(executionId);
    }
    // Pooled one-shot boundaries are not in `executionBoundaries` (nothing owns
    // them by execution id), so shutdown has to prove them stopped explicitly.
    // Their neutral probe roots are removed AFTER, since a pooled boundary names
    // one as its workspace root until it is retired.
    await settle([
      async () => { await this.warmSessionBoundariesInstance?.dispose(); },
    ]);
    await settle([() => this.retirePooledUtilityBoundaries()]);
    const probeRoots = [...this.providerProbeRoots.values()];
    this.providerProbeRoots.clear();
    await settle(
      probeRoots.map(
        (pending) => () =>
          pending
            .then((root) => fsp.rm(root, { recursive: true, force: true }))
            .catch(() => undefined),
      ),
    );
    await settle(
      [...this.boundaryPreviews.keys()].map(
        (executionId) => () => this.closeBoundaryPreviews(executionId),
      ),
    );
    await settle(boundaries.map((boundary) => () => boundary.revoke()));
    await settle(
      Array.from(this.adapters.values()).map(
        (adapter) => () => adapter.dispose(),
      ),
    );
    const stopResults = await Promise.allSettled(
      boundaryEntries.map(([, boundary]) => boundary.stopAndProve()),
    );
    for (let index = 0; index < stopResults.length; index += 1) {
      const result = stopResults[index]!;
      if (result.status === "rejected") {
        failures.push(result.reason);
      } else {
        await this.removeRetiredSessionDir(boundaryEntries[index]![0]);
      }
    }
    await Promise.allSettled(protectionCompletions);
    this.executionBoundaries.clear();
    this.failedBoundaryRetirements.clear();
    this.adapters.clear();
    this.executionToAgent.clear();
    this.executionCommands.clear();
    this.executionAuthFingerprint.clear();
    this.executionConnectionSources.clear();
    this.executionToActor.clear();
    this.executionToWorkspace.clear();
    this.executionToCwd.clear();
    this.executionOwnership.clear();
    this.sessionRetirements.clear();
    this.failedBoundaryPreparations.clear();
    this.executionToMainRepoRoot.clear();
    this.executionToInstructionCtx.clear();
    this.executionToDesignDirectory.clear();
    this.executionToTerritoryIdentity.clear();
    this.executionToTerritoryContributions.clear();
    this.executionToContextTerritories.clear();
    this.provisionalTerritoryContributions.clear();
    this.provisionalExecutionActors.clear();
    this.executionToBoundaryStatus.clear();
    this.sessionsTerritoryNoticePending.clear();
    this.sessionsCwdHinted.clear();
    this.sessionsInstructed.clear();
    this.agentInitializes.clear();
    this.agentInitializeIdentities.clear();
    this.agentInitializeFlights.clear();
    this.runtimeAuthFailed.clear();
    this.lastConfirmedAuthentication.clear();
    this.registryGeneration++;
    this.cachedAgents = null;
    this.cachedAgentsAt = null;
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        "failed to dispose agent execution boundaries",
      );
    }
  }

  private async removeRetiredSessionDir(executionId: string): Promise<void> {
    try {
      await removeSessionDir(executionId);
    } catch (error) {
      console.warn(
        `[agents] session-dir cleanup(${executionId}) failed after boundary retirement: ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  // ── Internals ─────────────────────────────────────────

  private async adapterFor(agentId: string): Promise<AgentAdapter> {
    const cached = this.adapters.get(agentId);
    if (cached) return cached;

    const entry = findAgent(agentId);
    if (!entry) throw new Error(`unknown agent id: ${agentId}`);

    // Session dir must exist before adapters write per-session config into
    // it (idempotent).
    await fsp.mkdir(sessionsRoot(), { recursive: true });
    // Another chat may have opened meanwhile. A second adapter would replace the one that has its session.
    const meanwhile = this.adapters.get(agentId);
    if (meanwhile) return meanwhile;

    const ctx: AgentAdapterContext = {
      projectRoot: this.projectRoot,
      authenticationContext: () => this.providerAuthConfigFingerprint(agentId),
      // Hand the shared, deduplicated registry view (mutated in place by
      // setMcpServers). Adapters read ctx.mcpServers lazily per session, so a
      // settings edit reaches each agent's next session live. Dedup (collapse
      // duplicate names/endpoints) happens in refreshMcpView; native agent
      // configuration remains owned by each adapter's discovery path.
      mcpServers: this.mcpServersView,
      mcpCatalogRevision: (server) =>
        server.name === "zeros-gateway" &&
        server.transport === "http" &&
        this.gatewayCatalogs.has(server.url)
          ? this.gatewayCatalogs.get(server.url)?.()
          : undefined,
      sessionDirRoot: sessionsRoot(),
      emit: this.events,
      ...(this.personAnswersPermissions ? { personAnswersPermissions: true } : {}),
      ...(this.hostPolicy ? { onHost: true as const } : {
        watchToolApprovals: (id: string, listener: (waiting: boolean) => void) => this.mcpApprovals.watch(id, listener),
      }),
      ...(this.hostPolicy?.sandboxDenied ? { hostSandboxDenied: this.hostPolicy.sandboxDenied.bind(this.hostPolicy) } : {}),
      ...(this.hostPolicy?.sandboxShown ? { hostSandboxShown: this.hostPolicy.sandboxShown.bind(this.hostPolicy) } : {}),
      ...(this.hostPolicy?.ownRules ? { hostOwnRules: this.hostPolicy.ownRules.bind(this.hostPolicy) } : {}),
      ...(this.localRuntimeIdle && (agentId === "codex" || agentId === "cursor") ? {
        localRuntimeClocks: this.localRuntimeClocks,
        localRuntimeIdle: (id: string, resumeId: string) =>
          this.executionToAgent.get(id) === agentId && !this.promptCancellations.has(id) &&
          !this.localPromptReservations.has(id) && !this.connectionAdoptions.has(id) &&
          !this.adapterStartupFlights.has(id) && !!this.localRuntimeIdle?.(id, resumeId),
      } : {}),
      ...(this.cursorHost ? { cursorHost: this.cursorHost } : {}),
    };
    const adapter = entry.createAdapter(ctx);
    this.adapters.set(agentId, adapter);
    console.log(
      `[agents] adapter created: ${agentId} (live=[${Array.from(this.adapters.keys()).join(",")}])`,
    );
    return adapter;
  }

  /** Resolve the adapter responsible for a session id. The session→agent
   *  map wins over a caller-supplied agentId when both are present: the map
   *  is written at newSession/loadSession from the agentId that actually
   *  spawned the adapter, whereas a renderer-supplied agentId can be stale
   *  (e.g. after a close/reopen). The `?? agentId` fallback still covers the
   *  pre-session window before the map has an entry. Mirrors endSession so
   *  prompt/cancel/setMode and teardown all resolve a session identically. */
  private adapterForSession(
    sessionId: string,
    agentId?: string,
    opts: { requireLiveRoute?: boolean } = {},
  ): AgentAdapter {
    const routedId = this.executionToAgent.get(sessionId);
    if (!routedId && opts.requireLiveRoute) {
      // Every live session registers a route in newSession/loadSession, so a
      // missing route means this execution belongs to a previous engine
      // process — the caller's agentId only says which adapter it WOULD have
      // used. Without this the id falls through to a freshly created adapter
      // that has never registered it; Claude and Codex quietly rebuild, but
      // Cursor refuses with a hard "no live session (load it first)" and the
      // user's message is lost. session-expired is recoverable, so the
      // renderer re-establishes the session and resends instead.
      console.warn(
        `[agents] prompt for an execution this engine never admitted: ` +
          `sessionId=${sessionId} agentId=${agentId ?? "(unset)"} ` +
          `routes=${this.executionToAgent.size}`,
      );
      throw new AgentFailureError({
        kind: "session-expired",
        message: `session ${sessionId} belongs to a previous engine`,
        stage: "prompt",
        agentId: agentId ?? "claude",
      });
    }
    const resolvedId = routedId ?? agentId;
    if (!resolvedId) {
      // No route AND no caller agentId — the renderer is holding a
      // sessionId we have no record of (almost always: the engine
      // restarted and this is a stale id from the previous process).
      // session-expired (recoverable) so the renderer re-establishes
      // instead of surfacing a hard "Agent error" toast.
      throw new AgentFailureError({
        kind: "session-expired",
        message: `unknown session: ${sessionId}`,
        stage: "prompt",
        agentId: agentId ?? "claude",
      });
    }
    const adapter = this.adapters.get(resolvedId);
    if (!adapter) {
      // Diagnostic: which adapters DO we have, and what's the routing
      // table look like? Without this the "adapter not live" error
      // gives the user a black-box failure with no recovery path.
      console.warn(
        `[agents] adapterForSession miss: agentId=${resolvedId} sessionId=${sessionId} ` +
          `live=[${Array.from(this.adapters.keys()).join(",")}] ` +
          `routes=${this.executionToAgent.size}`,
      );
      // The adapter map is ONLY cleared by gateway.dispose() — i.e. the
      // engine process restarted (HMR respawn / watchdog / crash) and the
      // renderer is still pointed at a sessionId from the previous engine.
      // This is exactly the user's "send a 2nd message → claude: Agent
      // error — adapter not live" report. Classify it as session-expired
      // (recoverable) rather than a bare Error (which the renderer
      // classified as a NON-recoverable protocol-error and toasted). The
      // renderer's sendPrompt recovery then rebuilds the session and
      // retries the prompt transparently. See isRecoverable() in
      // apps/desktop/src/renderer/platform/bridge/failure.ts.
      throw new AgentFailureError({
        kind: "session-expired",
        message: `adapter not live: ${resolvedId}`,
        stage: "prompt",
        agentId: resolvedId,
      });
    }
    return adapter;
  }
}

/** The upstream a route fronts for a remote server (headers already materialized). */
function upstreamOf(server: McpServerRegistration): McpRouteUpstream {
  if (server.transport === "stdio") throw new Error("A command server has no remote endpoint.");
  return { transport: server.transport, url: server.url, ...(server.headers ? { headers: server.headers } : {}) };
}

/** This computer's servers by the name a chat knows them by (a both-run
 * rename, D49) to the name they're configured with. */
function configuredNames(servers: readonly McpServerRegistration[], renamed?: ReadonlyMap<string, string>): Map<string, string> {
  return new Map(servers.map((server) => [renamed?.get(server.name) ?? server.name, server.name]));
}
