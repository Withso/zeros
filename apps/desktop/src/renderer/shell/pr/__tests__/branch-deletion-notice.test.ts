import { beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast }));

import { noticeBranchDeletion } from "../branch-deletion-notice";

describe("the note after a merge that deletes its branch", () => {
  beforeEach(() => toast.info.mockClear());

  it("says quietly when GitHub refused, naming the branch and the reason", () => {
    noticeBranchDeletion({ sha: "c".repeat(40), branchDeletion: { status: "failed", branch: "topic", reason: "No access." } });
    expect(toast.info).toHaveBeenCalledWith("Couldn't delete topic", { description: "No access." });
  });

  it("says nothing for a deleted branch, one left on purpose, or a merge that did not ask", () => {
    noticeBranchDeletion({ sha: "c".repeat(40), branchDeletion: { status: "deleted", branch: "topic" } });
    noticeBranchDeletion({ sha: "c".repeat(40), branchDeletion: { status: "skipped", branch: "topic", reason: "protected" } });
    noticeBranchDeletion({ sha: "c".repeat(40) });
    expect(toast.info).not.toHaveBeenCalled();
  });
});
