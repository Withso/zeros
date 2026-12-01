import { expect, it, vi } from "vitest";
import { recordCloudFileEdit } from "../cloud-file-edit-activity";
import { pingCloudV2WorkspaceActivity } from "../../platform/cloud-v2";

vi.mock("../../platform/cloud-v2", () => ({ pingCloudV2WorkspaceActivity: vi.fn(async () => {}) }));
const catalog = vi.hoisted(() => ({ owner: 1, generation: 1 }));
vi.mock("../cloud-workspace-catalog", () => ({
  cloudWorkspaceOwnerGeneration: () => catalog.owner,
  cloudWorkspaceDocument: () => ({ status: "ready", capabilities: { canWrite: true }, generation: { number: catalog.generation } }),
}));

it("counts edits separately in each Cloud workspace, including after switching from Local", () => {
  const org = "11111111-1111-4111-8111-111111111111";
  const first = "22222222-2222-4222-8222-222222222222", next = "33333333-3333-4333-8333-333333333333";
  vi.useFakeTimers();
  try {
    recordCloudFileEdit("/local/personal"); recordCloudFileEdit("/local/organization");
    expect(pingCloudV2WorkspaceActivity).not.toHaveBeenCalled();
    const edit = (id: string) => recordCloudFileEdit(`cloud://${org}/${id}/repo`);
    edit(first); edit(first); edit(next);
    expect(vi.mocked(pingCloudV2WorkspaceActivity).mock.calls.map(([target, kind]) => [target.workspaceId, kind]))
      .toEqual([[first, "file-edit"], [next, "file-edit"]]);
    vi.advanceTimersByTime(45_000); edit(first);
    vi.advanceTimersByTime(15_000);
    expect(pingCloudV2WorkspaceActivity).toHaveBeenCalledTimes(3);
    expect(pingCloudV2WorkspaceActivity).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: first }), "file-edit", 15_000);
  } finally { vi.useRealTimers(); }
});

it.each(["owner", "generation"] as const)("records the first edit after a change of %s immediately", field => {
  const folder = `cloud://11111111-1111-4111-8111-111111111111/${crypto.randomUUID()}/repo`;
  vi.useFakeTimers();
  vi.mocked(pingCloudV2WorkspaceActivity).mockClear();
  try {
    recordCloudFileEdit(folder);
    recordCloudFileEdit(folder);
    catalog[field]++;
    recordCloudFileEdit(folder);
    expect(pingCloudV2WorkspaceActivity).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000);
    expect(pingCloudV2WorkspaceActivity).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});
