import { describe, expect, it } from "vitest";
import { createWorkspace } from "../worktree";
import { adoptExistingWorktree, createWorkspaceFromBranch } from "../cross-tool";
import { localWorkspaceCreationError } from "../local-workspace-policy";

describe("local workspace creation ownership", () => {
  it("rejects organization creates before accessing a local repository", async () => {
    await expect(createWorkspace({ repoRoot: "/unopened-repository", organizationId: "org_test" }))
      .rejects.toMatchObject({ code: "VALIDATION_FAILED", message: expect.stringMatching(/organization.*cloud/i) });
  });

  it("cannot label a local checkout as a provisioned cloud workspace", async () => {
    await expect(createWorkspace({ repoRoot: "/unopened-repository", organizationId: "org_test", placement: "cloud" }))
      .rejects.toMatchObject({ code: "VALIDATION_FAILED", message: expect.stringMatching(/organization.*cloud/i) });
  });

  it("rejects branch creation and adoption for organization ownership", async () => {
    for (const create of [
      () => createWorkspaceFromBranch({ repoRoot: "/unopened-repository", branchName: "main", organizationId: "org_test" }),
      () => adoptExistingWorktree({ repoRoot: "/unopened-repository", worktreePath: "/unopened-worktree", branchName: "main", organizationId: "org_test" }),
    ]) await expect(create()).rejects.toMatchObject({ code: "VALIDATION_FAILED", message: expect.stringMatching(/organization.*cloud/i) });
  });
});

describe("the organization-owned Local refusal", () => {
  it("names the rule without a Personal entry to select", () => {
    const error = localWorkspaceCreationError({ organizationId: "org-a", placement: "local" });
    expect(error?.message).toBe("Organization workspaces must be created in the cloud. Local workspaces belong to this computer, not to an organization.");
    expect(localWorkspaceCreationError({ organizationId: null, placement: "local" })).toBeNull();
  });
});
