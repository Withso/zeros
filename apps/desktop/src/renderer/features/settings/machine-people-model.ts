import type { RemoteCapability } from "@zeros/protocol/remote-host";
import type { RemoteMachineDetail } from "@zeros/protocol/remote-machines";
import { remotePersonLevel, type RemotePersonLevel } from "@zeros/protocol/remote-person-level";
import { ControlPlaneError } from "../team/control-plane";

export type MachinePerson = RemoteMachineDetail["people"][number];
type Terms = Pick<MachinePerson, "trusted" | "fullTerminal" | "projects">;
type Project = Terms["projects"][number];

export const LEVELS: Record<RemotePersonLevel, string> = { limited: "Limited", isolated: "Isolated", trusted: "Trusted", full: "Full" };
/** What each level adds to the one before. */
export const LEVEL_ADDS: Record<RemotePersonLevel, string> = { limited: "Files and Git", isolated: "Plus a closed-off terminal", trusted: "Plus agents and a limited terminal", full: "Any command there" };
export type Level = RemotePersonLevel;
export const levelOf = (person: Terms): Level => remotePersonLevel(person).level;
export const levelLabel = (person: Terms): string => LEVELS[levelOf(person)] + (remotePersonLevel(person).partly ? " in some projects" : "");

const FILES_AND_GIT: readonly RemoteCapability[] = ["read", "edit", "create-workspace", "commit-local", "push-publish"];
const AGENTS_AND_TERMINALS: readonly RemoteCapability[] = ["run-agent", "terminal"];
const MORE: Record<Level, readonly RemoteCapability[]> = { limited: [], isolated: ["terminal"], trusted: AGENTS_AND_TERMINALS, full: AGENTS_AND_TERMINALS };

/** An agent needs Edit too, so whoever may only read a project keeps exactly that. */
const atLevel = (project: Project, level: Level): Project => {
  const kept = project.capabilities.filter(name => !AGENTS_AND_TERMINALS.includes(name));
  return { ...project, capabilities: kept.includes("read") && kept.includes("edit") ? [...kept, ...MORE[level]] : kept };
};
/** `says`: what the computer answered. Null: it is from before there were spaces. Undefined: not yet. */
export function isolatedReason(connected: boolean, says: string | null | undefined): string | null {
  if (!connected) return "Connect to this computer first.";
  if (says === undefined) return "";
  if (says === null) return "Update Zeros on this computer first.";
  if (says === "ready") return null;
  return says === "not-linux" ? "Isolated needs a Linux computer." : "This computer isn’t ready for Isolated. Run zeros host doctor on it to see what’s missing.";
}

export const termsOf = ({ trusted, fullTerminal, projects }: Terms): Terms => ({ trusted, fullTerminal, projects });
export const withLevel = (person: Terms, level: Level): Terms => ({
  trusted: level === "trusted" || level === "full", fullTerminal: level === "full",
  // Terminal and Run agent alone leave nothing a limited person could use.
  projects: person.projects.map(project => atLevel(project, level)).filter(project => project.capabilities.length > 0),
});
/** Projects kept keep what an administrator chose there. */
export const withProjects = (person: Terms, projectIds: readonly string[]): Terms => ({
  ...termsOf(person),
  projects: projectIds.map(projectId => person.projects.find(project => project.projectId === projectId) ??
    atLevel({ projectId, capabilities: [...FILES_AND_GIT], otherWorkspaces: true, workspaceLimit: null }, levelOf(person))),
});
export const NOBODY: Terms = { trusted: false, fullTerminal: false, projects: [] };

const HOUR = 3_600_000;
const DURATIONS = [[HOUR / 4, "15 minutes"], [HOUR, "1 hour"], [8 * HOUR, "8 hours"], [24 * HOUR, "24 hours"], [72 * HOUR, "3 days"], [168 * HOUR, "7 days"]] as const;
const durationLabel = (ms: number) => ms % HOUR === 0 ? `${ms / HOUR} hours` : `${Math.round(ms / 60_000)} minutes`;
/** The choices, and the one in force when it was set by command to something else. */
export const offlineChoices = (now: number | null): { ms: number; label: string }[] => {
  const choices: { ms: number; label: string }[] = DURATIONS.map(([ms, label]) => ({ ms, label }));
  return now === null || choices.some(({ ms }) => ms === now) ? choices : [...choices, { ms: now, label: durationLabel(now) }].sort((a, b) => a.ms - b.ms);
};

export const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map(word => [...word][0]!.toUpperCase()).join("") || "?";

/** Who a list can't tell apart by name alone. */
export function sameNames(people: readonly { accountId: string; name: string | null }[]): ReadonlySet<string> {
  const byName = new Map<string, string[]>();
  for (const { accountId, name } of people) {
    const key = personName(name).normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").toLowerCase();
    byName.set(key, [...byName.get(key) ?? [], accountId]);
  }
  return new Set([...byName.values()].filter(ids => ids.length > 1).flat());
}
export const personName = (name: string | null) => name?.trim() || "Member";

export const CHANGED = "Who can use this computer changed. Check it, then try again.";
/** Never a server's own words for something this page has not said how to put right. */
export function machineFailure(error: unknown): string {
  if (error instanceof ControlPlaneError) {
    if (error.code === "machine_changed" || error.code === "machine_trust_off" || error.status === 404) return CHANGED;
    if (error.code === "machine_last_administrator" || error.code === "machine_limit" || error.code === "machine_directory_full") return error.message;
  }
  return "Couldn't save that. Try again.";
}
