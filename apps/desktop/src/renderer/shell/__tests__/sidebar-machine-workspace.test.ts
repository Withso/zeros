import { expect, it } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { remoteWorkspaceRow } from "../../platform/bridge/remote-panel-requests";
import { machineGroups, machineRows } from "../sidebar-machine-workspace";

const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const machine = { hostId: id, pairing: "first", name: "Studio", connected: true };
const key = remoteWorkspaceKey({ hostId: id, workspaceId: other });
const row = { key, pairing: "first", label: "boston", branch: "zeros/fix-login", updatedAt: 42, mayShare: false, github: "Acme/Web" as string | null, repository: { key: `${id}:web`, name: "web" } };
const source = { accountId: "me", organizationId: null, rows: [row], onOpen: () => {} };
const projects = [{ id: "other", originUrl: "https://github.com/acme/web-old.git" }, { id: "project", originUrl: "git@github.com:acme/web.git" }, { id: "second", originUrl: "https://github.com/acme/web" }];

it("matches the qualified host and current pairing even with duplicate names", () => {
  const sameName = { ...machine, hostId: other, pairing: "second" };
  expect(machineRows(source, [sameName, machine], "me", null, projects)).toEqual([{ ...row, machine, projectId: "project",
    workspace: expect.objectContaining({ id: key, path: key, placement: "remote", title: "boston", branch: "zeros/fix-login", lastActiveAt: 42 }) }]);
  expect(machineRows(source, [{ ...machine, connected: false }], "me", null, projects)[0]?.machine.connected).toBe(false);
  expect(machineRows(source, [sameName], "me", null, projects)).toEqual([]);
  expect(machineRows(source, [{ ...machine, pairing: "new" }], "me", null, projects)).toEqual([]);
  expect(machineRows(source, [machine], "another", null, projects)).toEqual([]);
  expect(machineRows(source, [machine], "me", "org", projects)).toEqual([]);
  expect(machineRows(source, [], "me", null, projects)).toEqual([]);
});

it("takes the status its computer says, and none that this app doesn't know", () => {
  const at = (status?: string) => machineRows({ ...source, rows: [{ ...row, status }] }, [machine], "me", null, projects)[0]!.workspace.status;
  expect(["in-review", "paused", undefined].map(at)).toEqual(["in-review", "in-progress", "in-progress"]);
});

it("carries since when a workspace there is archived", () => {
  expect([undefined, 70].map(archivedAt => machineRows({ ...source, rows: [{ ...row, archivedAt }] }, [machine], "me", null, projects)[0]!.workspace.archivedAt)).toEqual([null, 70]);
});

it("refuses ambiguous, folder and malformed workspace identities", () => {
  const rows = [key, key, key + "/file", key + "/..", "/tmp/boston", "remote:invalid", "cloud://a/b"].map(key => ({ ...row, key }));
  expect(machineRows({ ...source, rows }, [machine], "me", null, projects)).toEqual([]);
});

it("places a row by the GitHub repository the computer's owner named, and by nothing else", () => {
  const placed = (github: string | null, among: { id: string; originUrl: string | null }[] = projects) =>
    machineRows({ ...source, rows: [{ ...row, github }] }, [machine], "me", null, among)[0]!.projectId;
  expect(placed("acme/web-old")).toBe("other");
  expect(placed(null)).toBeNull();
  expect(placed("acme/elsewhere")).toBeNull();
  // A folder or a project of the same name says nothing, nor does another forge.
  expect(placed("acme/web", [{ id: "web", originUrl: null }, { id: "lab", originUrl: "https://gitlab.com/acme/web" }])).toBeNull();
});

it("groups the rest by computer and repository, so two of one name stay apart", () => {
  const at = (workspace: string, repository: string) => ({ ...row, key: workspace, machine, projectId: null, repository: { key: repository, name: "web" }, workspace: remoteWorkspaceRow({ hostId: id, workspaceId: other }, { title: null, branch: "" }) });
  expect(machineGroups([at("1", "a:web"), at("2", "b:web"), at("3", "a:web")]).map(group => [group.label, group.rows.map(entry => entry.key)])).toEqual([["web", ["1", "3"]], ["web", ["2"]]]);
});
