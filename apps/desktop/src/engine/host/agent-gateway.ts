import { AgentGateway } from "../agents/gateway";
import type { HostSessionEvents, HostSessionGateway } from "./agent-sessions";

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
 * Zeros settings layers), with every permission prompt answered by a person.
 * Provider output on stderr and process exits stay on the host.
 */
export const hostSessionGateway: HostGatewayFactory = ({ profileRoot, privateRoots, events }) => new AgentGateway({
  projectRoot: profileRoot,
  events: { ...events, onAgentStderr: () => {}, onAgentExit: () => {} },
  personAnswersPermissions: true,
  hostPolicy: { privateRoots },
});
