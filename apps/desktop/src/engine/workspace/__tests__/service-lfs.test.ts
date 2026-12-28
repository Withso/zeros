// After an operation that writes files, the pictures that Git LFS keeps elsewhere arrive as themselves.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeState, createWorkspace, setStateRootForTesting } from "../../git";
import { closeGitCredentialBrokerForTesting } from "../../git/credential-broker";
import { cloneRepo } from "../../git/init-clone";
import { lfsFilesSettled } from "../../git/lfs-files";
import { hasGitLfs, lfsRepository, lfsServer, picture, sleep } from "../../git/__tests__/lfs-server";
import { WorkspaceService } from "../service";

describe.skipIf(!hasGitLfs)("Git LFS after an operation", () => {
  let server: Awaited<ReturnType<typeof lfsServer>>, at: Awaited<ReturnType<typeof lfsRepository>>, service: WorkspaceService, workspaceId: string, checkout: string;
  beforeEach(async () => {
    server = await lfsServer();
    at = await lfsRepository(server.url);
    vi.stubEnv("HOME", at.home);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(at.home, "xdg"));
    setStateRootForTesting(path.join(at.folder, "state"));
    const created = await createWorkspace({ repoRoot: at.ours, runRepoScripts: false });
    ({ workspaceId, path: checkout } = created);
    at.also.push(created.branch);
    service = new WorkspaceService(at.ours);
  });
  afterEach(async () => {
    await lfsFilesSettled(checkout);
    await closeGitCredentialBrokerForTesting();
    closeState(); setStateRootForTesting(null); vi.unstubAllEnvs(); await server.close(); await at.remove();
  });
  const file = (name: string) => readFile(path.join(checkout, name));
  const arrived = (name: string, content: Buffer) => vi.waitFor(async () => expect((await file(name)).equals(content)).toBe(true), { timeout: 8_000, interval: 50 });
  const listed = () => at.git(checkout, "-c", "core.fsmonitor=false", "status", "--porcelain");

  it("brings the pictures of a pull, and leaves nothing to commit", async () => {
    const first = picture(), second = picture();
    await at.publish({ "first.png": first });
    await service.handle("git.pull", { workspaceId, strategy: "rebase" });
    await arrived("first.png", first);
    await at.publish({ "second.png": second, "readme.md": "two\n" });
    // Refused when anything looks changed.
    await vi.waitFor(async () => expect(await listed()).toBe(""), { timeout: 5_000 });
    await service.handle("git.pull", { workspaceId, strategy: "rebase" });
    await arrived("second.png", second);
    expect((await file("first.png")).equals(first)).toBe(true);
  }, 30_000);

  it("brings a picture back after Discard", async () => {
    const own = picture();
    await at.publish({ "own.png": own });
    await service.handle("git.pull", { workspaceId, strategy: "rebase" });
    await arrived("own.png", own);
    await sleep(1_100);
    await writeFile(path.join(checkout, "own.png"), "edited\n");
    await service.handle("git.discard", { workspaceId, paths: ["own.png"] });
    await arrived("own.png", own);
  }, 30_000);

  it("downloads nothing for a paired device or another computer", async () => {
    await at.publish({ "own.png": picture() });
    server.at.batches = 0;
    await service.handle("git.pull", { workspaceId, strategy: "rebase" }, { remote: true });
    await lfsFilesSettled(checkout);
    expect((await file("own.png")).toString()).toContain("git-lfs");
    expect(server.at.batches).toBe(0);
  }, 30_000);

  it("answers the tab of a picture that couldn't be fetched, and fetches it on another try", async () => {
    const own = picture(), ask = (retry: boolean, file = "own.png") => service.handle("file.lfsState", { workspaceId, path: file, retry });
    await at.publish({ "own.png": own });
    server.at.down = 404;
    await service.handle("git.pull", { workspaceId, strategy: "rebase" });
    await lfsFilesSettled(checkout);
    expect(await ask(false)).toEqual({ state: "failed" });
    server.at.down = 0;
    expect(await ask(false)).toEqual({ state: "failed" });
    expect(await ask(true)).toEqual({ state: "ready" });
    expect((await file("own.png")).equals(own)).toBe(true);
    expect(await ask(false, "../own.png")).toEqual({ state: "ready" });
    await expect(service.handle("file.lfsState", { workspaceId, path: "own.png" }, { remote: true })).rejects.toThrow();
  }, 30_000);

  /** A workspace with one real picture that is committed, and the commit before it. */
  const withPicture = async () => {
    const own = picture(), start = await at.git(checkout, "rev-parse", "HEAD");
    await at.publish({ "own.png": own });
    await service.handle("git.pull", { workspaceId, strategy: "rebase" });
    await arrived("own.png", own);
    await lfsFilesSettled(checkout);
    return { own, start, head: await at.git(checkout, "rev-parse", "HEAD") };
  };
  const edit = () => writeFile(path.join(checkout, "own.png"), "edited\n");

  it.each([
    ["git.restore", async () => { await edit(); return { paths: ["own.png"], source: "HEAD" }; }],
    ["git.reset", async () => { await edit(); return { mode: "hard", confirm: true }; }],
    ["git.stashSave", async () => { await edit(); return {}; }],
    ["git.checkoutBranch", async ({ head }: { head: string; start: string }) => {
      await at.git(checkout, "branch", "with", head);
      await at.git(checkout, "rm", "-q", "own.png");
      await at.git(checkout, "commit", "-q", "-m", "without");
      return { branchName: "with" };
    }],
    ["git.revert", async () => {
      await at.git(checkout, "rm", "-q", "own.png");
      await at.git(checkout, "commit", "-q", "-m", "without");
      return { sha: await at.git(checkout, "rev-parse", "HEAD") };
    }],
    ["git.abort", async ({ head }: { head: string; start: string }) => {
      await writeFile(path.join(checkout, "readme.md"), "ours\n");
      await at.git(checkout, "commit", "-q", "-am", "ours");
      await at.git(checkout, "switch", "-q", "-c", "side", head);
      await at.git(checkout, "rm", "-q", "own.png");
      await writeFile(path.join(checkout, "readme.md"), "theirs\n");
      await at.git(checkout, "commit", "-q", "-am", "theirs");
      await at.git(checkout, "switch", "-q", "-");
      await at.git(checkout, "merge", "-q", "side").catch(() => {});
      return {};
    }],
  ] as const)("brings a picture back after %s", async (op, prepare) => {
    const made = await withPicture();
    const params = await prepare(made);
    await service.handle(op, { workspaceId, ...params });
    await arrived("own.png", made.own);
    await lfsFilesSettled(checkout);
    expect(await listed()).toBe("");
  }, 30_000);

  it("brings pictures back when an archived workspace is restored, and when a repository is cloned", async () => {
    const { own } = await withPicture();
    await service.handle("workspace.archive", { workspaceId, stashUncommitted: true });
    const restored = await service.handle("workspace.restore", { workspaceId }) as { path: string };
    await lfsFilesSettled(restored.path);
    expect((await readFile(path.join(restored.path, "own.png"))).equals(own)).toBe(true);
    const url = "https://example.test/pictures.git";
    await at.git(at.folder, "config", "--file", path.join(at.home, ".gitconfig"), `url.${path.join(at.folder, "remote.git")}.insteadOf`, url);
    const cloned = await cloneRepo({ url, parentFolder: path.join(at.folder, "clones") });
    await lfsFilesSettled(cloned.repoRoot);
    expect((await readFile(path.join(cloned.repoRoot, "own.png"))).equals(own)).toBe(true);
  }, 30_000);
});
