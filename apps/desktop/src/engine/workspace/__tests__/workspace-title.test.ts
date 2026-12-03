import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { closeState, createWorkspace, setStateRootForTesting } from "../../git";
import { getWorkspaceById, insertWorkspace, updateWorkspace } from "../../git/state";
import { coerceChatRow, upsertChat } from "../../db/chats";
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
      for (const title of [
        "로그인", "ログイン", "登录", "вход", "می\u200Cروم", "👩\u200D💻",
        "लॉगिन सुधार", "লগইন ঠিক", "உள்நுழைவு", "లాగిన్", "ಲಾಗಿನ್", "ലോഗിൻ", "લૉગિન", "ਲੌਗਇਨ", "ଲଗଇନ",
        "അവന്\u200D", "উদ্\u200Cযাপন", "क्\u200Dषमा",
      ]) {
        await service.handle("workspace.rename", { workspaceId, title });
        expect(await service.handle("workspace.get", { workspaceId })).toMatchObject({ title, branch: before });
      }
      for (const title of ["log\nin", "login\u200B", "login\u0000", "\uFEFFlogin", " \u200C\u200D\uFE0F ", " ", "\u3164\u115F\u1160\uFFA0\u2800"]) {
        await expect(service.handle("workspace.rename", { workspaceId, title })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      }
      const longTamil = "கோ".repeat(100);
      await expect(service.handle("workspace.rename", { workspaceId, title: `  ${longTamil.normalize("NFD")}  ` }))
        .resolves.toMatchObject({ title: longTamil });
      await expect(service.handle("workspace.rename", { workspaceId, title: longTamil + "க" }))
        .rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      upsertChat(coerceChatRow({ id: "later-chat", title: "Named after the workspace", folder: path, workspaceId })!);
      expect(await service.handle("workspace.get", { workspaceId })).toMatchObject({ title: longTamil, branch: before });
      expect(branch()).toBe(before);

      const params = { workspaceId, title: "Must not be stored" };
      await expect(service.handle("workspace.rename", params, { remote: true })).rejects.toMatchObject({ code: "REMOTE_RESTRICTED" });
      insertWorkspace({ ...getWorkspaceById(workspaceId)!, id: "cloud-fixture", canonicalId: undefined,
        repoSlug: "cloud-fixture", branch: "cloud-fixture", path: "cloud://fixture",
        placement: "cloud", organizationId: "cloud-fixture-org" });
      await expect(service.handle("workspace.rename", { ...params, workspaceId: "cloud-fixture" }))
        .rejects.toMatchObject({ code: "WORKSPACE_NOT_FOUND" });
      updateWorkspace(workspaceId, { archivedAt: Date.now() });
      await expect(service.handle("workspace.rename", params)).rejects.toMatchObject({ code: "WORKSPACE_NOT_FOUND" });
    } finally {
      closeState();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
