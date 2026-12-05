import { beforeEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ invoke: vi.fn(), electron: true }));
vi.mock("../runtime", () => ({ isElectron: () => native.electron, nativeInvoke: native.invoke }));

import { CLOUD_SOURCE_UNAVAILABLE, readCloudSourceBranches, readCloudSourcePrs } from "../cloud-source-direct";

const organizationId = "11111111-1111-4111-8111-111111111111";
beforeEach(() => { native.invoke.mockReset(); native.electron = true; });

it("asks main for one organization's repository and returns its rows", async () => {
  native.invoke.mockResolvedValueOnce([{ name: "main", isDefault: true }]).mockResolvedValueOnce([]);
  await expect(readCloudSourceBranches(organizationId, "example/project")).resolves.toEqual([{ name: "main", isDefault: true }]);
  await expect(readCloudSourcePrs(organizationId, "example/project")).resolves.toEqual([]);
  expect(native.invoke.mock.calls).toEqual([
    ["cloud_source_read", { organizationId, repository: "example/project", kind: "branches" }],
    ["cloud_source_read", { organizationId, repository: "example/project", kind: "prs" }],
  ]);
});

it("says how to list sources when this Mac cannot read them as the cloud connection's account", async () => {
  native.invoke.mockResolvedValueOnce({ declined: true });
  await expect(readCloudSourceBranches(organizationId, "example/project")).rejects.toThrow(CLOUD_SOURCE_UNAVAILABLE);
  native.electron = false;
  await expect(readCloudSourcePrs(organizationId, "example/project")).rejects.toThrow(CLOUD_SOURCE_UNAVAILABLE);
  expect(native.invoke).toHaveBeenCalledTimes(1);
});
