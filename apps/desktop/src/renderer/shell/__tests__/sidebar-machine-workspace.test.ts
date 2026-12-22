import { expect, it } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { machineRows } from "../sidebar-machine-workspace";

const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const machine = { hostId: id, pairing: "first", name: "Studio", connected: true };
const key = remoteWorkspaceKey({ hostId: id, workspaceId: other });
const row = { key, pairing: "first", projectId: "project", label: "boston", updatedAt: 42 };
const source = { accountId: "me", organizationId: null, rows: [row], onOpen: () => {} };

it("matches the qualified host and current pairing even with duplicate names", () => {
  const sameName = { ...machine, hostId: other, pairing: "second" };
  expect(machineRows(source, [sameName, machine], "me", null)).toEqual([{ ...row, machine }]);
  expect(machineRows(source, [{ ...machine, connected: false }], "me", null)[0]?.machine.connected).toBe(false);
  expect(machineRows(source, [sameName], "me", null)).toEqual([]);
  expect(machineRows(source, [{ ...machine, pairing: "new" }], "me", null)).toEqual([]);
  expect(machineRows(source, [machine], "another", null)).toEqual([]);
  expect(machineRows(source, [machine], "me", "org")).toEqual([]);
  expect(machineRows(source, [], "me", null)).toEqual([]);
});

it("refuses ambiguous, folder and malformed workspace identities", () => {
  const rows = [key, key, key + "/file", key + "/..", "/tmp/boston", "remote:invalid", "cloud://a/b"].map(key => ({ ...row, key }));
  expect(machineRows({ ...source, rows }, [machine], "me", null)).toEqual([]);
});
