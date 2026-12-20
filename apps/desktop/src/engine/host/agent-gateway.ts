import { lstatSync } from "node:fs";
import { join } from "node:path";
import { AgentGateway } from "../agents/gateway";
import { HostExecutionBoundary } from "../agents/containment/host-boundary";
import { RoutingExecutionBoundary } from "../agents/containment/routing-boundary";
import type { HostSessionEvents, HostSessionGateway, HostSessionTripwire } from "./agent-sessions";
import { HostCredentialTripwire } from "./credential-sources";
import { hostSandboxDenied } from "./sandbox-paths";

declare const __ZEROS_HOST_PACKAGE__: boolean;

/** The file every provider process of a host's sessions starts under, which owns and ends it. */
export const HOST_SUPERVISOR_FILE = "host-process-supervisor.mjs";

/**
 * The agent process supervisor: in a host package, the signed file beside
 * the engine, which the package's launcher verifies with the rest; in a
 * checkout, its source.
 */
export function hostSupervisorScript(): string {
  return typeof __ZEROS_HOST_PACKAGE__ !== "undefined" && __ZEROS_HOST_PACKAGE__
    ? join(__dirname, HOST_SUPERVISOR_FILE)
    : join(__dirname, "..", "agents", "containment", HOST_SUPERVISOR_FILE);
}

/** A host that can't run a session's provider under its supervisor doesn't start. */
export class HostSupervisorMissingError extends Error {
  constructor() {
    super("This host package has no agent process supervisor, so it can't run agents. Install the host package again.");
    this.name = "HostSupervisorMissingError";
  }
}

export type HostGatewayFactory = (input: {
  /** The host profile: the gateway's root for the host account's own provider configuration. */
  profileRoot: string;
  /** Folders whose executables a session's PATH never includes: the profile and every repository. */
  privateRoots: () => readonly string[];
  events: HostSessionEvents;
}) => HostSessionGateway;

/**
 * The Local agent gateway as a host runs it: provider-native execution as
 * the host account, under the host policy (filtered PATH, no MCP servers or
 * Zeros settings layers, provider sandboxes that hide the host's secrets),
 * with every permission prompt answered by a person.
 * Provider output on stderr and process exits stay on the host.
 */
export function hostSessionGatewayWith(supervisorScript: string): HostGatewayFactory {
  return ({ profileRoot, privateRoots, events }) => new AgentGateway({
    projectRoot: profileRoot,
    events: { ...events, onAgentStderr: () => {}, onAgentExit: () => {} },
    personAnswersPermissions: true,
    hostPolicy: { privateRoots, sandboxDenied: () => hostSandboxDenied(profileRoot) },
    // Named here, not found beside whatever file the gateway was bundled into.
    executionBoundary: new RoutingExecutionBoundary({ host: new HostExecutionBoundary({ projectRoot: profileRoot, supervisorScript }) }),
  });
}

/** The gateway with this host's own supervisor. */
export const hostSessionGateway: HostGatewayFactory = input => hostSessionGatewayWith(hostSupervisorScript())(input);

/**
 * What a host composes its providers' sessions from: the gateway, and the
 * credential tripwire its launch path has already given the host's own keys.
 */
export interface HostSessionsOptions {
  gateway: HostGatewayFactory;
  tripwire: HostSessionTripwire;
}

/**
 * The sessions a launch path composes: the Local gateway under the host's
 * supervisor, and a tripwire that already reads the provider logins and
 * environment. Refused at start when the supervisor isn't a file there.
 */
export function hostSessions(
  tripwire: HostCredentialTripwire = new HostCredentialTripwire(), supervisor = hostSupervisorScript(),
): HostSessionsOptions & { tripwire: HostCredentialTripwire } {
  if (!lstatSync(supervisor, { throwIfNoEntry: false })?.isFile()) throw new HostSupervisorMissingError();
  return { gateway: hostSessionGatewayWith(supervisor), tripwire };
}
