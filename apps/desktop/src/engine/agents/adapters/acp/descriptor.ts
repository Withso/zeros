import type { AdvertisedModel, SessionUpdate } from "@zeros/protocol/agent-events";
import type { AgentAccountCapabilityPort, AgentAdapter } from "../../types";
import type { AuthProbe } from "../../registry";

export interface AcpRuntimeTarget {
  archiveUrl: string;
  /** sha512-<base64>, including npm dist.integrity. */
  integrity: string;
  executablePath: string;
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
}

export interface AcpExtensionContext {
  sessionId: string;
  emit(update: SessionUpdate): void;
  bindChild(childSessionId: string, parentToolId: string): void;
}

export interface AcpProviderDescriptor {
  id: string;
  name: string;
  description: string;
  docsUrl: string;
  runtime: AcpRuntimeManifest;
  processModel: "per-chat";
  followUp: "queue" | "steer";
  authProbe: AuthProbe;
  loginCommand: { binary: string; args: string[] };
  account?: AgentAccountCapabilityPort;
  launch(context: AcpLaunchContext): AcpLaunch | Promise<AcpLaunch>;
  discoverModels?(context: AcpLaunchContext): Promise<AdvertisedModel[]>;
  permissionPolicy?(modeId: string | undefined): "ask" | "bypass";
  clientMetadata?: Record<string, unknown>;
  notifications?: Readonly<Record<string, (params: unknown, context: AcpExtensionContext) => void>>;
  onSessionUpdate?(update: Record<string, unknown>, context: AcpExtensionContext): void;
}
