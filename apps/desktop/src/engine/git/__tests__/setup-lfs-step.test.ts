// A repository that tracks files with Git LFS gets its real files fetched by
// the Setup run, through the user's own git-lfs and Git configuration.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { closeGitCredentialBrokerForTesting } from "../credential-broker";
import { runGitRead } from "../git-exec";
import { resolveSetupCommand } from "../setup-hooks";
import { hasGitLfs, lfsRepository, lfsServer, picture } from "./lfs-server";

describe("Setup command for Git LFS repositories", () => {
  let repoRoot: string;
  beforeEach(async () => { repoRoot = await mkdtemp(path.join(tmpdir(), "zeros-setup-lfs-")); });
  afterEach(async () => { await rm(repoRoot, { recursive: true, force: true }); });

  it("runs git lfs pull before the repository's own setup command", async () => {
    await writeFile(path.join(repoRoot, ".gitattributes"), "*.psd filter=lfs diff=lfs merge=lfs -text\n");
    const command = await resolveSetupCommand({ repoRoot, inlineCommand: "pnpm install" });
    expect(command).toMatch(/git lfs pull/);
    expect(command!.indexOf("git lfs pull")).toBeLessThan(command!.indexOf("pnpm install"));
    expect(command).toMatch(/isn't installed/);
  });

  it("runs the LFS step alone when no setup command is configured", async () => {
    await writeFile(path.join(repoRoot, ".gitattributes"), "assets/** filter=lfs -text\n");
    expect(await resolveSetupCommand({ repoRoot })).toMatch(/git lfs pull/);
  });

  it("leaves repositories without LFS unchanged", async () => {
    await writeFile(path.join(repoRoot, ".gitattributes"), "*.md text eol=lf\n");
    expect(await resolveSetupCommand({ repoRoot, inlineCommand: "pnpm install" })).toBe("pnpm install");
    expect(await resolveSetupCommand({ repoRoot })).toBeNull();
  });

  it("ignores a .gitattributes that is not a regular file", async () => {
    const elsewhere = path.join(repoRoot, "elsewhere");
    await writeFile(elsewhere, "*.bin filter=lfs\n");
    await symlink(elsewhere, path.join(repoRoot, ".gitattributes"));
    expect(await resolveSetupCommand({ repoRoot })).toBeNull();
  });

  it.skipIf(!hasGitLfs)("finds a rule in a folder below, and leaves nothing that looks changed", async () => {
    const server = await lfsServer(), at = await lfsRepository(server.url, { "art/.gitattributes": "*.png filter=lfs diff=lfs merge=lfs -text\n" });
    try {
      const own = picture();
      await at.publish({ "art/own.png": own });
      await at.git(at.home, "lfs", "install", "--skip-repo");
      await at.git(at.ours, "-c", "filter.lfs.process=", "-c", "filter.lfs.smudge=", "-c", "filter.lfs.required=false", "pull", "-q");
      const command = await resolveSetupCommand({ repoRoot: at.ours });
      expect(command).toMatch(/git lfs pull/);
      await promisify(execFile)("sh", ["-c", command!], { cwd: at.ours, env: at.env });
      expect((await readFile(path.join(at.ours, "art", "own.png"))).equals(own)).toBe(true);
      expect((await runGitRead(at.ours, ["status", "--porcelain"])).stdout).toBe("");
    } finally {
      await closeGitCredentialBrokerForTesting();
      await server.close();
      await at.remove();
    }
  }, 30_000);
});
