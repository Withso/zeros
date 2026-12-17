import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { fenceWorkspaceDesignDirectoryIfPresent } from "../../git/design-mode";
import { RealHostEnginePort } from "../engine-port";
import { HostRepositories } from "../repositories";
import { openHostProfile } from "../start";
import { createPrivateWindowsProfile } from "../windows-profile";

vi.mock("../../git/design-mode", { spy: true });

it("revalidates a private host checkout through creation, a fixture edit and diff", async () => {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), "hw-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const root = join(folder, "host");
  if (process.platform === "win32") createPrivateWindowsProfile(root);
  const repo = join(folder, "web");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: repo, stdio: "ignore",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: folder, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  git("init", "-b", "main");
  writeFileSync(join(repo, "README.md"), "fixture\n");
  git("add", "README.md");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
  const host = openHostProfile({ root });
  onTestFinished(() => host.release());
  const repositories = new HostRepositories(host.hostDb, { profileRoot: root, desktopRoots: host.desktopRoots });
  const repositoryId = "web";
  repositories.approve(repositoryId, repo);
  const requests = new Map<string, string>();
  const port = new RealHostEnginePort(repositories, event => {
    if ("providerRequestId" in event) requests.set(event.kind, event.providerRequestId);
  });
  const nativeWorkspaceId = port.allocateNativeWorkspaceId("native");
  const reservation = { operationId: randomUUID(), workspaceId: randomUUID(), nativeWorkspaceId, repositoryId, reservedAt: Date.now() };
  await port.createWorkspace(reservation);
  expect(fenceWorkspaceDesignDirectoryIfPresent).not.toHaveBeenCalled();
  expect(await port.workspaceCreation(reservation)).toBe("complete");
  const chatId = randomUUID();
  await port.upsertChatIfOwnedOrAbsent(nativeWorkspaceId, { chatId });
  const authorize = () => true;
  await port.startTurn({ nativeWorkspaceId, chatId, turnId: randomUUID(), prompt: "edit", authorize });
  await port.answer({ providerRequestId: requests.get("permission")!, kind: "permission", response: { decision: "allow" } });
  expect(await port.writeFixtureFile({
    nativeWorkspaceId, repositoryId, providerRequestId: requests.get("edit")!, authorize,
  })).toBe("written");
  expect(await port.diff(nativeWorkspaceId, repositoryId, { maxFiles: 5, maxBytes: 8192 })).toMatchObject({
    files: [{ path: "README.md" }],
  });
}, 60_000);
