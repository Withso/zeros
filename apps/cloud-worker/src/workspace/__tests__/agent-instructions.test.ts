import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { config } from "../../__tests__/worker-fixtures";
import { workspaceAgentInstructions } from "../agent-instructions";
import { WorkspaceScope } from "../scope";
import { WorkspaceService } from "../service";
import { repositoryFixture } from "./repository-fixture";

const services: WorkspaceService[] = [];
const noPr = async () => ({ prNumber: null, prState: null, prUrl: null });
afterEach(async () => { for (const service of services.splice(0)) await service.dispose(); });

it("reads the target branch and General preferences as Local does", async () => {
  const { scope, state, git, root } = await repositoryFixture();
  const service = await WorkspaceService.open(scope, state, { watch: false, lookupPr: noPr }); services.push(service);
  // No remote-tracking ref: the plain base, as Local falls back.
  expect(await service.agentInstructionContext()).toEqual({ targetBranch: "main" });
  await git("update-ref", "refs/remotes/origin/main", "HEAD");
  await mkdir(join(root, ".zeros"));
  await writeFile(join(root, ".zeros/settings.toml"), '[prompts]\ngeneral = "Always answer in French."\n');
  expect(await service.agentInstructionContext()).toEqual({ targetBranch: "origin/main", generalPreferences: "Always answer in French." });
  // settings.local.toml wins; version 2 stops reading the legacy file.
  await writeFile(join(root, ".zeros/settings.local.toml"), 'settings_version = 2\n[scripts]\nrun = "pnpm dev"\n');
  expect(await service.agentInstructionContext()).toEqual({ targetBranch: "origin/main" });
  await writeFile(join(root, ".zeros/settings.local.toml"), '[prompts]\ngeneral = "Use British spelling."\n');
  expect(await service.agentInstructionContext()).toMatchObject({ generalPreferences: "Use British spelling." });
  await service.configure({ ...scope.workspace, baseBranch: "release" });
  expect(await service.agentInstructionContext()).toMatchObject({ targetBranch: "release" });
  expect(await service.runScripts()).toEqual({ run: undefined, run_actions: undefined });
});

it("builds Local's first-turn instructions for one repository", async () => {
  const scope = new WorkspaceScope({ ...config.workspace, checkoutPath: "/home/user/acme/app" });
  const text = await workspaceAgentInstructions(scope, async () => ({ targetBranch: "origin/develop", generalPreferences: "Always answer in French." }));
  expect(text).toContain("Your work should take place in the /home/user/acme/app directory");
  expect(text).toContain("The target branch for this workspace is origin/develop.");
  expect(text).toContain(".context/<task>/");
  expect(text).toContain("embed it with Markdown image syntax");
  expect(text).toContain("ask the user to confirm before changing anything");
  expect(text.endsWith("Always answer in French.")).toBe(true);
});

it("names the project folder and each repository in a workspace of several", async () => {
  const scope = new WorkspaceScope({ ...config.workspace, root: "/home/user/acme", checkoutPath: "/home/user/acme/web", repository: "acme/web",
    repositories: [{ repository: "acme/web", checkoutPath: "/home/user/acme/web", branch: "w", baseBranch: "main" },
      { repository: "acme/api", checkoutPath: "/home/user/acme/api", branch: "a", baseBranch: "develop" }] });
  const text = await workspaceAgentInstructions(scope, entry => entry.repository === "acme/web"
    ? Promise.resolve({ targetBranch: "origin/main", generalPreferences: "Use pnpm." }) : Promise.reject(new Error("unavailable")));
  expect(text).toContain("Your work should take place in the /home/user/acme directory");
  expect(text).toContain("`web/` targets origin/main, `api/` targets develop");
  expect(text).toContain("General preferences for `web/`:\nUse pnpm.");
  expect(text).not.toContain("The target branch for this workspace is");
});
