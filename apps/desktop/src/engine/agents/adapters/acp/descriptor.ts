import type { AcpCredentialSnapshot } from "@zeros/protocol/provider-auth";
import type {
  AdvertisedModel,
  AvailableCommand,
  BackgroundTasksUpdate,
  ContentBlock,
  ErrorNoticeUpdate,
  SessionUpdate,
} from "@zeros/protocol/agent-events";
import type {
  AgentAccountCapabilityPort,
  AgentAdapter,
  AgentAdapterContext,
} from "../../types";
import type { AuthProbe } from "../../registry";
import type { McpSchemaDialect } from "../../gateway/capability";

export interface AcpRuntimeTarget {
  archiveUrl: string;
  /** sha512-<base64>, including npm dist.integrity. */
  integrity: string;
  executablePath: string;
  macosTeamId?: string;
}

export interface AcpRuntimeManifest {
  version: string;
  minimumVersion: string;
  targets: Readonly<Record<string, AcpRuntimeTarget>>;
  versionArgs?: readonly string[];
  parseVersion?(stdout: string): string | undefined;
}

export type AcpLaunchContext = Parameters<AgentAdapter["newSession"]>[0];

export interface AcpLaunch {
  args: string[];
  cwd: string;
  env: Record<string, string>;
  guard?: AcpSessionGuard;
}

/** Set by a provider for a session whose limits Zeros has to hold itself, such as one a person on another device answers for. */
export interface AcpSessionGuard {
  /** Proves on this connection that the provider's own limits hold, before the chat's session opens. */
  check(request: (method: string, params: Record<string, unknown>) => Promise<unknown>): Promise<void>;
  /** What needs no person. May name the tool as the host knows it. */
  decide(toolCall: Record<string, unknown>, mcpServers: readonly string[], modeId?: string): "allow" | "ask";
  /** What to say when this tool ran in a mode that asks, without a question before it. Then the turn is stopped. */
  unasked?(tool: string, modeId: string | undefined, input?: unknown): string | undefined;
}

export interface AcpExtensionContext {
  /** Local execution route and confirmed native root session respectively. */
  sessionId: string;
  nativeSessionId: string;
  /** Version reported by this connection's initialize handshake. */
  runtimeVersion?: string;
  /** The MCP servers this session gave the agent, by name. */
  mcpServers?: readonly string[];
  emit(update: SessionUpdate): void;
  forwardChildUpdate(
    childSessionId: string,
    update: Record<string, unknown>,
  ): void;
  finishChild(childSessionId: string): void;
  bindChild(childSessionId: string, parentToolId: string): void;
}

export interface AcpBackgroundCommands {
  readonly hasWork: boolean;
  observe(id: string, update: Record<string, unknown>): void;
  stop(taskId: string): Promise<void>;
  stopAll(): Promise<void>;
  output(taskId: string): Promise<import("@zeros/protocol/messages").BackgroundTaskOutput>;
  close(): Promise<void>;
}

export interface AcpProviderDescriptor {
  id: string;
  name: string;
  description: string;
  docsUrl: string;
  runtime: AcpRuntimeManifest;
  processModel: "per-chat";
  followUp: "queue" | "steer";
  /** Regex engine the runtime compiles MCP tool schema patterns with. */
  mcpSchemaDialect?: McpSchemaDialect;
  authProbe: AuthProbe;
  loginCommand: { binary: string; args: string[] };
  account?: AgentAccountCapabilityPort;
  /** Local process-owned commands, observed only after history replay. */
  backgroundCommands?(options: {
    pid: number;
    env: Record<string, string>;
    changed(update: BackgroundTasksUpdate): void;
  }): AcpBackgroundCommands;
  /** Why this provider can't use a checkout it would read from unsafely, for a person to read. Asked before each process start and each turn. */
  checkoutRefusal?(cwd: string, env?: Readonly<Record<string, string>>): Promise<string | undefined>;
  launch(
    context: AcpLaunchContext,
    credential?: AcpCredentialSnapshot | null,
  ): AcpLaunch | Promise<AcpLaunch>;
  authenticateMethod?(
    projectedEnv: Readonly<Record<string, string>>,
  ): string | undefined;
  selectedModelIds?(launch: AcpLaunchContext): string[] | undefined;
  /** Session option that holds each model's reasoning levels. Discovery
   *  switches the probe session through every model to read them, since the
   *  agent only lists levels for its current model. */
  effortConfigId?: string;
  discoverModels?(
    context: AcpLaunchContext,
    adapter: AgentAdapterContext,
  ): Promise<AdvertisedModel[]>;
  /** Final environment for this process only, after workspace and shell configuration. */
  projectEnvironment?(
    env: Readonly<Record<string, string>>,
    credential: AcpCredentialSnapshot | null,
  ): Record<string, string>;
  credentialOptional?: boolean;
  credentialReady?(
    credential: AcpCredentialSnapshot | null,
  ): boolean | undefined;
  outputTokens?: "excludes-thought" | "includes-thought";
  /** A provider hint becomes navigable only after this process confirmed its binding. */
  permissionChild?(toolCall: Record<string, unknown>): string | undefined;
  clientMetadata?: Record<string, unknown>;
  notifications?: Readonly<
    Record<string, (params: unknown, context: AcpExtensionContext) => void>
  >;
  onSessionUpdate?(
    update: Record<string, unknown>,
    context: AcpExtensionContext,
  ): void | false;
  /** Snapshot a receipt from the exact native prompt before sending it. */
  emptyPromptNotice?(input: {
    runtimeVersion?: string;
    availableCommands: readonly AvailableCommand[];
    prompt: readonly ContentBlock[];
    turnId: string;
  }): ErrorNoticeUpdate | undefined;
}
