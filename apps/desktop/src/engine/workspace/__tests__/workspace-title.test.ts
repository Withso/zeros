import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { closeState, createWorkspace, setStateRootForTesting } from "../../git";
import { WorkspaceService } from "../service";

describe("Local workspace title", () => {
  it("persists Unicode display titles without moving the checked-out branch", async () => {
    const root = mkdtempSync(join(tmpdir(), "zeros-title-"));
    const repo = join(root, "repo");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", [
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
      "commit", "--allow-empty", "-qm", "Initial",
    ], { cwd: repo });
    setStateRootForTesting(join(root, "state"));
    try {
      const { workspaceId, path } = await createWorkspace({ repoRoot: repo, repoSlug: "title-fixture" });
      const service = new WorkspaceService(repo);
      const branch = () => execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: path, encoding: "utf8" }).trim();
      const before = branch();
      for (const title of ["로그인", "ログイン", "登录", "вход", "می\u200Cروم", "👩\u200D💻"]) {
        await service.handle("workspace.rename", { workspaceId, title });
        expect(await service.handle("workspace.get", { workspaceId })).toMatchObject({ title, branch: before });
      }
      for (const title of ["log\nin", "login\u200B", "login\u0000", "\uFEFFlogin"]) {
        await expect(service.handle("workspace.rename", { workspaceId, title })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      }
      expect(await service.handle("workspace.get", { workspaceId })).toMatchObject({ title: "👩\u200D💻", branch: before });
      expect(branch()).toBe(before);
    } finally {
      closeState();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
