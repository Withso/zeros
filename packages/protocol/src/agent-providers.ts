import { z } from "zod";

/** What a built-in agent provider supports. Each surface asks for the trait it
 * needs instead of keeping its own list of provider ids. */
export interface AgentProviderTraits {
  /** Short name for menus, pills and pickers. */
  readonly name: string;
  /** Full product name for Settings tabs and trusted control chrome. */
  readonly productName: string;
  /** Runs in cloud workspaces: cloud wire schemas, cloud logins and the cloud
   * create menu. */
  readonly cloud: boolean;
  /** Drives the Zeros-owned browser, computer and simulator tools. */
  readonly agentControl: boolean;
  /** Applies model, effort, Fast and add-dir changes to a running session. */
  readonly liveConfig: boolean;
  /** Has native skills, plugins and apps directories that Zeros discovers. */
  readonly nativeExtensions: boolean;
  /** Tells its model the session cwd itself, so Zeros adds no cwd hint. */
  readonly selfReportsCwd: boolean;
}

/** The built-in agent providers, in product display order. Every surface that
 * asks for a trait follows this table. The control plane deploys without this
 * package, so a cloud provider is also added to its mirror
 * (apps/control-plane/src/cloud/agent-providers.ts), which a parity test
 * checks. */
export const AGENT_PROVIDERS = {
  claude: {
    name: "Claude",
    productName: "Claude Code",
    cloud: true,
    agentControl: true,
    liveConfig: true,
    nativeExtensions: true,
    selfReportsCwd: true,
  },
  codex: {
    name: "Codex",
    productName: "Codex",
    cloud: true,
    agentControl: true,
    liveConfig: true,
    nativeExtensions: true,
    selfReportsCwd: true,
  },
  cursor: {
    name: "Cursor",
    productName: "Cursor",
    cloud: true,
    agentControl: true,
    liveConfig: true,
    nativeExtensions: true,
    selfReportsCwd: true,
  },
  opencode: {
    name: "OpenCode",
    productName: "OpenCode",
    cloud: false,
    agentControl: false,
    liveConfig: true,
    nativeExtensions: false,
    selfReportsCwd: true,
  },
  antigravity: {
    name: "Antigravity",
    productName: "Antigravity",
    cloud: false,
    agentControl: false,
    liveConfig: false,
    nativeExtensions: false,
    selfReportsCwd: true,
  },
} as const satisfies Record<string, AgentProviderTraits>;

export type AgentProviderId = keyof typeof AGENT_PROVIDERS;
export type AgentProviderTrait = {
  [K in keyof AgentProviderTraits]: AgentProviderTraits[K] extends boolean ? K : never;
}[keyof AgentProviderTraits];
/** The providers whose `trait` is true. */
export type AgentProviderWith<T extends AgentProviderTrait> = {
  [K in AgentProviderId]: (typeof AGENT_PROVIDERS)[K][T] extends true ? K : never;
}[AgentProviderId];
type ProviderTuple<T extends string> = readonly [T, ...T[]];

export const AGENT_PROVIDER_IDS = Object.keys(AGENT_PROVIDERS) as unknown as ProviderTuple<AgentProviderId>;

/** Providers with `trait`, in display order. */
export function agentProvidersWith<T extends AgentProviderTrait>(trait: T): ProviderTuple<AgentProviderWith<T>> {
  return AGENT_PROVIDER_IDS.filter((id) => AGENT_PROVIDERS[id][trait]) as unknown as ProviderTuple<AgentProviderWith<T>>;
}

export function isAgentProviderId(value: unknown): value is AgentProviderId {
  return typeof value === "string" && Object.hasOwn(AGENT_PROVIDERS, value);
}

export function agentProviderHas<T extends AgentProviderTrait>(value: unknown, trait: T): value is AgentProviderWith<T> {
  return isAgentProviderId(value) && AGENT_PROVIDERS[value][trait];
}

export type CloudAgentProviderId = AgentProviderWith<"cloud">;
export const CLOUD_AGENT_PROVIDER_IDS = agentProvidersWith("cloud");
export const CloudAgentProviderSchema = z.enum(CLOUD_AGENT_PROVIDER_IDS);

/** A strict object with one optional `value` per cloud provider. Keys are
 * sorted so parsed output matches the control plane's mirror byte for byte. */
export function cloudAgentProviderRecord<S extends z.ZodType>(value: S) {
  const shape = Object.fromEntries([...CLOUD_AGENT_PROVIDER_IDS].sort().map((id) => [id, value.optional()]));
  return z.object(shape as { [K in CloudAgentProviderId]: z.ZodOptional<S> }).strict();
}
