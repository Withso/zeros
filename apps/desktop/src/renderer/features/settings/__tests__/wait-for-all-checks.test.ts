import { describe, expect, it, vi } from "vitest";

const git = vi.hoisted(() => ({ ghPrChecks: vi.fn(), ghPrGet: vi.fn() }));
vi.mock("../../../platform/git", () => git);
import { allChecksHoldReason, requireEveryCheck } from "../wait-for-all-checks";

describe("allChecksHoldReason", () => {
  it("names failed checks first, then running ones", () => {
    expect(allChecksHoldReason({ total: 3, failed: 1, pending: 1, checks: [] }))
      .toBe("1 check failed. Wait for every check is on in Settings › Git & PR.");
    expect(allChecksHoldReason({ total: 3, failed: 0, pending: 2, checks: [] }))
      .toBe("2 checks still running. Wait for every check is on in Settings › Git & PR.");
  });

  it("counts a check waiting for approval as still running", () => {
    expect(allChecksHoldReason({
      total: 1, failed: 0, pending: 0,
      checks: [{ name: "deploy", status: "waiting", conclusion: null, detailsUrl: null, startedAt: null, completedAt: null }],
    })).toBe("1 check still running. Wait for every check is on in Settings › Git & PR.");
  });

  it("lets Merge through once every check passed", () => {
    expect(allChecksHoldReason({ total: 2, failed: 0, pending: 0, checks: [] })).toBeNull();
  });

  it("needs GitHub's own verdict when the token can't read every check", () => {
    const partial = { total: 2, failed: 0, pending: 0, checks: [], partial: { refused: [], unseen: [] } };
    for (const verdict of ["clean", "has_hooks"]) expect(allChecksHoldReason(partial, verdict)).toBeNull();
    for (const verdict of ["unstable", "blocked", "unknown", undefined])
      expect(allChecksHoldReason(partial, verdict))
        .toBe("GitHub hasn't confirmed that every check passed. Wait for every check is on in Settings › Git & PR.");
    expect(allChecksHoldReason({ ...partial, failed: 1 }, "clean")).toContain("1 check failed.");
  });
});

describe("requireEveryCheck", () => {
  const target = { workspaceId: "workspace", prNumber: 7 };
  const passed = { total: 1, failed: 0, pending: 0, checks: [] };

  it("reads the pull request only when the check list is partial, and hands it to the merge", async () => {
    git.ghPrChecks.mockResolvedValue(passed);
    await expect(requireEveryCheck(target)).resolves.toBeUndefined();
    expect(git.ghPrGet).not.toHaveBeenCalled();
    const pr = { mergeableState: "clean", headSha: "a".repeat(40) };
    git.ghPrChecks.mockResolvedValue({ ...passed, partial: { refused: [], unseen: [] } });
    git.ghPrGet.mockResolvedValue(pr);
    await expect(requireEveryCheck(target)).resolves.toBe(pr);
    git.ghPrGet.mockResolvedValue({ ...pr, mergeableState: "unstable" });
    await expect(requireEveryCheck(target)).rejects.toThrow("GitHub hasn't confirmed that every check passed.");
  });
});
