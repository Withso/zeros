import { expect, it } from "vitest";
import { ControlPlaneError } from "../../team/control-plane";
import { CHANGED, initials, levelOf, machineFailure, NOBODY, offlineChoices, sameNames, withLevel, withProjects } from "../machine-people-model";

const project = (capabilities: string[], projectId = "web") => ({ projectId, capabilities, otherWorkspaces: false, workspaceLimit: 3 }) as (typeof NOBODY)["projects"][number];

it("gives agents and terminals with trust, takes them with it, and leaves a reader a reader", () => {
  const limited = { ...NOBODY, projects: [project(["read", "edit", "commit-local"]), project(["read"], "docs")] };
  const trusted = withLevel(limited, "trusted");
  expect(trusted).toEqual({ trusted: true, fullTerminal: false, projects: [project(["read", "edit", "commit-local", "run-agent", "terminal"]), project(["read"], "docs")] });
  expect(withLevel(trusted, "full")).toEqual({ ...trusted, fullTerminal: true });
  expect(withLevel(withLevel(trusted, "full"), "limited")).toEqual(limited);
  expect([limited, trusted, withLevel(trusted, "full")].map(levelOf)).toEqual(["limited", "trusted", "full"]);
  const isolated = withLevel(trusted, "isolated");
  expect(isolated).toEqual({ trusted: false, fullTerminal: false, projects: [project(["read", "edit", "commit-local", "terminal"]), project(["read"], "docs")] });
  expect([levelOf(isolated), withLevel(isolated, "limited"), withLevel(isolated, "trusted")]).toEqual(["isolated", limited, trusted]);
  expect(withProjects(isolated, ["web", "new"]).projects.map(row => row.capabilities.includes("terminal") && !row.capabilities.includes("run-agent"))).toEqual([true, true]);
});

it("starts a new project with files and Git, and keeps what was chosen for the others", () => {
  const kept = project(["read"], "docs");
  expect(withProjects({ ...NOBODY, projects: [kept, project(["read"], "gone")] }, ["docs", "web"]).projects).toEqual([kept,
    { projectId: "web", capabilities: ["read", "edit", "create-workspace", "commit-local", "push-publish"], otherWorkspaces: true, workspaceLimit: null }]);
  expect(withProjects({ ...NOBODY, trusted: true }, ["web"]).projects[0]!.capabilities).toEqual(expect.arrayContaining(["run-agent", "terminal"]));
});

it("offers six times, and shows one set by command", () => {
  expect(offlineChoices(86_400_000).map(choice => choice.label)).toEqual(["15 minutes", "1 hour", "8 hours", "24 hours", "3 days", "7 days"]);
  expect(offlineChoices(5_400_000).map(choice => choice.label)).toContain("90 minutes");
});

it("finds people a list can't tell apart, the nameless included", () => {
  const people = [["1", "Alex"], ["2", "alex "], ["3", null], ["4", "Member"], ["5", "Priya"], ["6", "Sam Lee"], ["7", "Sam\u200b  Lee"]].map(([accountId, name]) => ({ accountId: accountId!, name: name! }));
  expect([...sameNames(people)].sort()).toEqual(["1", "2", "3", "4", "6", "7"]);
  expect([initials("Priya Nair"), initials("  "), initials("arun")]).toEqual(["PN", "?", "A"]);
});

it("says what changed, and nothing of an answer it doesn't know", () => {
  const refused = (status: number, code: string, message = "secret detail") => machineFailure(new ControlPlaneError(status, code, message));
  expect([refused(409, "machine_changed"), refused(409, "machine_trust_off"), refused(404, "not_found")]).toEqual([CHANGED, CHANGED, CHANGED]);
  expect(refused(409, "machine_last_administrator", "Add another first.")).toBe("Add another first.");
  expect([refused(500, "internal"), machineFailure(new TypeError("fetch failed"))]).toEqual(["Couldn't save that. Try again.", "Couldn't save that. Try again."]);
});
