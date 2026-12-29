import { lstatSync } from "node:fs";
import { basename } from "node:path";
import { AgentGateway } from "../agents/gateway";
import { HostExecutionBoundary } from "../agents/containment/host-boundary";
import { RoutingExecutionBoundary } from "../agents/containment/routing-boundary";
import type { CursorHostFiles } from "../agents/adapters/cursor-sdk/host/host-client";
import { publishTools } from "./publish-tool";
import type { HostSessionEvents, HostSessionGateway, HostSessionTripwire } from "./agent-sessions";
import { HostCredentialTripwire } from "./credential-sources";
import { hostProfileLayout } from "./profile";
import { hostSandboxDenied } from "./sandbox-paths";
import { hostGateways } from "./session-gateways";
import { sessionShellFiles } from "./session-marks";
import { hostCursorFiles, installedCursorFiles, missingHostCursorFile } from "./host-cursor-files";

import { sessionKind, WORKLOAD_OOM_SCORE, workloadGroup } from "./linux-groups";
import { hostSupervisorScript } from "./supervisor-path";
export { hostSupervisorScript, HOST_SUPERVISOR_FILE } from "./supervisor-path";

/** A host package that lacks a file it was built with doesn't start; the message names what the owner can do. */
export class HostPackageIncompleteError extends Error {}

/** A host that can't run a session's provider under its supervisor doesn't start. */
export class HostSupervisorMissingError extends HostPackageIncompleteError {
  constructor() {
    super("This host package has no agent process supervisor, so it can't run agents. Install the host package again.");
    this.name = "HostSupervisorMissingError";
  }
}

/** A host package built with Cursor that lacks one of its files doesn't start. */
export class HostCursorFilesMissingError extends HostPackageIncompleteError {
  constructor(file: string) {
    super(`This host package is missing ${basename(file)}, so it can't run Cursor. Install the host package again.`);
    this.name = "HostCursorFilesMissingError";
  }
}

export type HostGatewayFactory = (input: {
  /** The host profile: the gateway's root for the host account's own provider configuration. */
  profileRoot: string;
  /** Folders whose executables a session's PATH never includes: the profile and every repository. */
  privateRoots: () => readonly string[];
  /** A folder of the host's own programs that comes first on every session's PATH. */
  pathFront?: () => string | null;
  events: HostSessionEvents;
}) => HostSessionGateway;

/**
 * The Local agent gateway as a host runs it: provider-native execution as
 * the host account, under the host policy (filtered PATH, no MCP servers or
 * Zeros settings layers, provider sandboxes that hide the host's secrets),
 * with every permission prompt answered by a person. A session of somebody
 * with the account's own shell, in a mode without the provider's sandbox,
 * keeps the rest of that policy.
 * Provider output on stderr stays on the host.
 */
export function hostAgentGateway({ profileRoot, privateRoots, pathFront, events }: Parameters<HostGatewayFactory>[0], supervisorScript: string, cursorHost?: CursorHostFiles, open = false): AgentGateway {
  return new AgentGateway({
    projectRoot: profileRoot,
    events: { ...events, onAgentStderr: () => {} },
    personAnswersPermissions: true,
    hostPolicy: { privateRoots, pathFront, ...(!open && { sandboxDenied: () => hostSandboxDenied(profileRoot), sandboxShown: () => sessionShellFiles(hostProfileLayout(profileRoot).runtimeDir) }), ownRules: id => events.ownRules(id) },
    // Only what the host itself answers. The gateway gives a host's sessions no other server.
    sessionToolFactory: publishTools(native => events.publishing(native), (id, ask, signal) => events.onPublishRequest(id, ask, signal),
      { offered: () => events.handing(), call: (id, name, raw, signal) => events.onHandingTool(id, name, raw, signal) }),
    // Named here, not found beside whatever file the gateway was bundled into.
    executionBoundary: new RoutingExecutionBoundary({ host: new HostExecutionBoundary({ projectRoot: profileRoot, supervisorScript, linuxOomScoreAdj: WORKLOAD_OOM_SCORE, linuxGroup: request => workloadGroup(sessionKind(request)) }) }),
    // Cursor's session host, its SDK and helpers, named the same way.
    cursorHost: entry => entry && entry !== cursorHost?.sdkEntry ? installedCursorFiles(entry) : cursorHost,
  });
}

export const hostSessionGatewayWith = (supervisorScript: string, cursorHost?: CursorHostFiles): HostGatewayFactory =>
  input => hostGateways(open => hostAgentGateway(input, supervisorScript, cursorHost, open));

/** The gateway with this host's own supervisor and Cursor files. */
export const hostSessionGateway: HostGatewayFactory = input => hostSessionGatewayWith(hostSupervisorScript(), hostCursorFiles())(input);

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
 * supervisor and with its Cursor files, and a tripwire that already reads the
 * provider logins and environment. Refused at start when the supervisor, or
 * a Cursor file the package was built with, isn't a file there.
 */
export function hostSessions(
  tripwire: HostCredentialTripwire = new HostCredentialTripwire(), supervisor = hostSupervisorScript(), cursor = hostCursorFiles(),
): HostSessionsOptions & { tripwire: HostCredentialTripwire } {
  if (!lstatSync(supervisor, { throwIfNoEntry: false })?.isFile()) throw new HostSupervisorMissingError();
  const missing = missingHostCursorFile(cursor);
  if (missing) throw new HostCursorFilesMissingError(missing);
  return { gateway: hostSessionGatewayWith(supervisor, cursor), tripwire };
}
