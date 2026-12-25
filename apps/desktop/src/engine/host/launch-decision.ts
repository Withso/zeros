import type { RemoteAuthorityRefusal, RemoteWorkspaceAccess } from "@zeros/protocol/remote-authority";
import type { RemoteDirectory } from "@zeros/protocol/remote-directory";
import type { RemoteCapability } from "@zeros/protocol/remote-host";

/** Everything that starts a program on the host for a paired device. `mcp`: a server a workspace names, which runs without asking. */
export const HOST_LAUNCHES = ["agent", "mcp", "terminal", "setup", "run"] as const;
export type HostLaunch = (typeof HOST_LAUNCHES)[number];

/**
 * Whom this host's separated programs may serve. `trusted`: a shell runs, but nothing limits what it takes or proved
 * that it keeps people's work apart. `anyone`: this computer keeps closed spaces too.
 */
export type TerminalIsolation = "none" | "trusted" | "anyone";

export interface LaunchFacts {
  /** What the grant and the directory both allow this device in this repository now. */
  capabilities: readonly RemoteCapability[];
  /** Null: a host nobody enrolled, which knows devices and no people. */
  machine: RemoteDirectory["machine"]["kind"] | null;
  /** The directory's word on the device's person. Null on an enrolled host: it names nobody with this device. */
  person: Pick<RemoteDirectory["members"][number], "trusted" | "fullTerminal"> | null;
  /** The host's own administrator accepted a full terminal for this device (`host_device_consents`). */
  fullTerminalAccepted: boolean;
  isolatedTerminal: TerminalIsolation;
  /** The workspace is this person's own. */
  owns: boolean;
  /** Somebody isolated has run something in this workspace, in a space. What it left there never runs outside one. */
  isolatedRan?: boolean;
  /** {@link untrustedCanEdit}, read with the rest: sharing a workspace can end what runs in it. */
  untrustedCanEdit: boolean;
}

/**
 * `full`: the host account's own shell or provider, as on the machine itself.
 * `isolated`: only this workspace's checkout, without network.
 * `space`: a closed space, with a home of its own, limits and one way out.
 */
export type LaunchDecision =
  | { ok: true; shell: "full" | "isolated" | "space" }
  | { ok: false; reason: "capability-not-granted" | "full-terminal-required" | Extract<RemoteAuthorityRefusal, "not-a-member" | "isolation-unavailable"> };

const NEEDS: Record<HostLaunch, readonly RemoteCapability[]> = {
  agent: ["read", "edit", "terminal", "run-agent"],
  mcp: ["read", "edit", "terminal", "run-agent"],
  terminal: ["read", "edit", "terminal"],
  setup: ["read", "edit", "terminal"],
  run: ["read", "edit", "terminal"],
};
const refuse = (reason: Extract<LaunchDecision, { ok: false }>["reason"]): LaunchDecision => ({ ok: false, reason });

/**
 * The one place that decides whether, and in which shell, a program starts for
 * a device. Asked again while it runs: it ends when the answer changes.
 *
 * Whoever can edit a workspace can leave a program there for the next person
 * to start. An agent reads none of the checkout's own settings and asks before
 * it runs a command, so a trusted person keeps theirs. A full shell, a script
 * and an MCP server ask nothing, so nobody gets those where someone who is not
 * trusted can edit.
 *
 * Someone isolated is not trusted and has Terminal. They get a space only in a
 * workspace of their own: in another's it would show them what the app keeps
 * from them there, such as an ignored file with its owner's keys. Once anything
 * ran in it, that workspace stays closed for everybody, whoever is trusted later.
 */
export function decideLaunch(launch: HostLaunch, facts: LaunchFacts): LaunchDecision {
  const needed: readonly RemoteCapability[] = facts.machine === null && (launch === "agent" || launch === "mcp")
    ? ["read", "run-agent"] : NEEDS[launch];
  if (!needed?.every(name => facts.capabilities.includes(name))) return refuse("capability-not-granted");
  if (facts.machine !== null && !facts.person) return refuse("not-a-member");
  const organization = facts.machine === "organization";
  const trusted = !organization || facts.person?.trusted === true;
  const planted = organization && facts.untrustedCanEdit;

  const closed = organization && (!trusted || facts.isolatedRan === true);

  if (launch === "agent") return !closed ? { ok: true, shell: "full" } : refuse("isolation-unavailable");
  if (launch === "mcp") return !closed && !planted ? { ok: true, shell: "full" } : refuse("isolation-unavailable");

  if (closed) return facts.isolatedTerminal === "anyone" && facts.owns ? { ok: true, shell: "space" } : refuse("isolation-unavailable");
  const accepted = facts.fullTerminalAccepted && (!organization || facts.person?.fullTerminal === true);
  if (!planted && accepted) return { ok: true, shell: "full" };
  if (launch === "terminal") return facts.isolatedTerminal !== "none" ? { ok: true, shell: "isolated" } : refuse("isolation-unavailable");
  return refuse(!planted ? "full-terminal-required" : "isolation-unavailable");
}

/**
 * Whether an agent may act here without asking: for whoever gets the host
 * account's own shell for a script, which asks nothing either.
 */
export function mayActFreely(facts: LaunchFacts): boolean {
  const run = decideLaunch("run", facts);
  return decideLaunch("agent", facts).ok && run.ok && run.shell === "full";
}

/** Whose a workspace is and who else sees it, as the host records it. */
export interface WorkspaceSharing {
  projectId: string | null;
  owner: string;
  visibility: NonNullable<RemoteWorkspaceAccess["sharing"]>["visibility"];
  sharedWith: readonly string[];
}

/**
 * Whether anyone the machine's administrator doesn't trust can change files in
 * this workspace. It counts everyone the directory lets in, whether or not a
 * device of theirs is paired yet. Null: the host has no record of whose it is.
 */
export function untrustedCanEdit(directory: { machine: Pick<RemoteDirectory["machine"], "kind">; members: RemoteDirectory["members"] },
  workspace: WorkspaceSharing | null): boolean {
  if (directory.machine.kind === "personal") return false;
  return !workspace || directory.members.some(person => !person.trusted && canEdit(person, workspace));
}

/** Someone who would see a workspace of this project if it were theirs or shared with them. */
export const mayReceive = (members: RemoteDirectory["members"], accountId: string, projectId: string): boolean =>
  members.some(member => member.accountId === accountId && member.projects.some(project =>
    project.projectId === projectId && project.otherWorkspaces && project.capabilities.includes("read")));

export const canEdit = (person: RemoteDirectory["members"][number], workspace: WorkspaceSharing): boolean =>
  person.projects.some(project => project.projectId === workspace.projectId && project.capabilities.includes("edit") &&
    (person.accountId === workspace.owner || (project.otherWorkspaces && sharedWith(workspace, person.accountId))));

export const sharedWith = (workspace: WorkspaceSharing, accountId: string): boolean =>
  workspace.visibility === "project" || (workspace.visibility === "shared" && workspace.sharedWith.includes(accountId));
