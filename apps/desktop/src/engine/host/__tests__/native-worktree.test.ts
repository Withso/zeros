import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, readFileSync, unlinkSync, symlinkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { fenceWorkspaceDesignDirectoryIfPresent } from "../../git/design-mode";
import { gitIndexFingerprint } from "../../git/index-fingerprint";
import { getWorkspaceById } from "../../git/state";
import { RealHostEnginePort } from "../engine-port";
import { HostRepositories } from "../repositories";
import { openHostProfile } from "../start";
import { HostTerminals } from "../terminals";
import { windowsWorkspaceShell } from "../windows-workspace-shell";
import { createPrivateWindowsProfile } from "../windows-profile";

vi.mock("../../git/design-mode", { spy: true });
vi.mock("../../git/index-fingerprint", { spy: true });

it("revalidates a private host checkout through creation, a fixture edit and diff", async () => {
  const helper = process.platform === "win32" ? process.env.ZEROS_TEST_WINDOWS_PTY : undefined;
  const folder = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), "hw-")));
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
  const terminals = helper ? new HostTerminals(windowsWorkspaceShell(helper, code => console.error(code))) : undefined;
  const port = new RealHostEnginePort(repositories, event => {
    if ("providerRequestId" in event) requests.set(event.kind, event.providerRequestId);
  }, Date.now, undefined, terminals);
  const nativeWorkspaceId = port.allocateNativeWorkspaceId("native");
  const reservation = { operationId: randomUUID(), workspaceId: randomUUID(), nativeWorkspaceId, repositoryId, reservedAt: Date.now() };
  await port.createWorkspace(reservation);
  expect(fenceWorkspaceDesignDirectoryIfPresent).not.toHaveBeenCalled();
  expect(await port.workspaceCreation(reservation)).toBe("complete");
  if (terminals) {
    const scope = { controllerId: randomUUID(), workspaceId: reservation.workspaceId, grantEpoch: 1, bindingGeneration: 1 };
    try {
      const t = await port.terminal(nativeWorkspaceId, repositoryId, scope, { operation: "PTY_CREATE", params: { cols: 80, rows: 25 } }, () => true);
      if (!t || !("terminalId" in t) || !t.terminalId) throw new Error("Missing terminal");
      const terminalId = t.terminalId;
      await port.terminal(nativeWorkspaceId, repositoryId, scope, { operation: "PTY_WRITE", params: { terminalId, data: "type README.md\r" } }, () => true);
      await expect.poll(() => terminals.list(scope, { terminalId }).output, { timeout: 5000 }).toContain("fixture");
    } finally { await port.stopTurns(); }
    expect(await port.workspaceCreation(reservation)).toBe("complete");
  }
  const checkout = getWorkspaceById(nativeWorkspaceId)!.path;
  const stashes = (offset = 0) => port.readCheckout(nativeWorkspaceId, repositoryId, {
    operation: "git.stashList", params: { offset, limit: 1 },
  });
  expect(await stashes()).toEqual({ stashes: [], truncated: false });
  for (const subject of ["first", "second • [metadata]" + "⭐".repeat(1030)]) {
    writeFileSync(join(checkout, "README.md"), subject);
    git("-C", checkout, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "stash", "push", "-m", subject);
  }
  expect(await stashes()).toEqual({ stashes: [], truncated: false });
  for (const sha of execFileSync("git", ["stash", "list", "--format=%H"], { cwd: repo, encoding: "utf8" }).trim().split("\n"))
    repositories.refs.record(reservation, "stash", sha);
  const stash = (index: number, text: string) => {
    const ref = "stash@{" + index + "}";
    const sha = execFileSync("git", ["rev-parse", ref], { cwd: repo, encoding: "utf8" }).trim();
    return { index, ref, sha, date: expect.any(Number), message: expect.stringContaining(text) };
  };
  expect(await stashes()).toEqual({ stashes: [{ ...stash(0, "second • [metadata]"), messageTruncated: true }], truncated: true });
  expect(await stashes(1)).toEqual({ stashes: [stash(1, "first")], truncated: false });
  expect(await stashes(2)).toEqual({ stashes: [], truncated: false });
  const transient = join(checkout, "transient");
  writeFileSync(transient, "staged only");
  git("-C", checkout, "add", "transient");
  unlinkSync(transient);
  expect(await port.readCheckout(nativeWorkspaceId, repositoryId, { operation: "git.changeCounts", params: {} }))
    .toEqual({ all: 0, uncommitted: 0, staged: 1, unstaged: 1 });
  git("-C", checkout, "restore", "--staged", "transient");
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
  const filename = join(checkout, "README.md");
  const create = (name: string, allowed = () => true) => port.changeCheckout(nativeWorkspaceId, repositoryId, {
    operation: "checkout.create", params: { path: name, text: "contents" },
  }, allowed);
  let authorizations = 0;
  expect(await create("stale.txt", () => ++authorizations === 1)).toBeNull();
  expect(existsSync(join(checkout, "stale.txt"))).toBe(false);
  writeFileSync(join(checkout, ".gitignore"), "ignored-file\n");
  expect(await create("ignored-file")).toBeNull();
  expect(existsSync(join(checkout, "ignored-file"))).toBe(false);
  unlinkSync(join(checkout, ".gitignore"));
  if (process.platform !== "win32") {
    symlinkSync(folder, join(checkout, "linked"));
    expect(await create("linked/elsewhere")).toBeNull();
    expect(existsSync(join(folder, "elsewhere"))).toBe(false);
    unlinkSync(join(checkout, "linked"));
  }
  const read = () => port.readCheckout(nativeWorkspaceId, repositoryId, { operation: "checkout.read", params: { path: "README.md" } });
  const file = await read();
  if (!file || !("digest" in file) || typeof file.digest !== "string" || typeof file.text !== "string") throw new Error("missing file");
  const expectedDigest = file.digest;
  const write = (allowed: () => boolean) => port.changeCheckout(nativeWorkspaceId, repositoryId, {
    operation: "checkout.write", params: { path: "README.md", text: "new", expectedDigest },
  }, allowed);
  let checks = 0;
  expect(await write(() => ++checks === 1)).toBeNull();
  expect(readFileSync(filename, "utf8")).toBe(file.text);
  checks = 0;
  await expect(port.changeCheckout(nativeWorkspaceId, repositoryId, {
    operation: "git.stage", params: { paths: ["README.md"] },
  }, () => ++checks === 1)).rejects.toThrow();
  expect(checks).toBe(2);
  expect(await port.readCheckout(nativeWorkspaceId, repositoryId, { operation: "git.status", params: {} }))
    .toMatchObject({ files: [{ path: "README.md", index: " ", worktree: "M" }] });

  const status = () => port.readCheckout(nativeWorkspaceId, repositoryId, { operation: "git.status", params: {} });
  vi.mocked(gitIndexFingerprint).mockResolvedValueOnce("a".repeat(64));
  await expect(status()).rejects.toThrow("Changed index");
  unlinkSync(filename);
  const paths = ["README.md"];
  expect(await port.changeCheckout(nativeWorkspaceId, repositoryId, { operation: "git.stage", params: { paths } }, authorize))
    .toEqual({ paths });
  expect(await status()).toMatchObject({ files: [{ path: paths[0], index: "D", worktree: " " }] });
  expect(await port.changeCheckout(nativeWorkspaceId, repositoryId, { operation: "git.unstage", params: { paths } }, authorize))
    .toEqual({ paths });
  expect(await status()).toMatchObject({ files: [{ path: paths[0], index: " ", worktree: "D" }] });
  writeFileSync(filename, file.text);
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "unrelated");
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  for (const operation of ["git.show", "git.blame"] as const) {
    await expect(port.readCheckout(nativeWorkspaceId, repositoryId, {
      operation, params: { path: "README.md", sha },
    })).rejects.toThrow();
  }
  const outside = join(folder, "outside");
  writeFileSync(outside, file.text);
  for (const link of (process.platform === "win32" ? [linkSync] : [linkSync, symlinkSync])) {
    unlinkSync(filename);
    link(outside, filename);
    await expect(read()).rejects.toThrow("Unavailable file");
    expect(await write(authorize)).toBeNull();
    expect(readFileSync(outside, "utf8")).toBe(file.text);
  }
  unlinkSync(filename);
  for (const bytes of [Buffer.from([0xff]), Buffer.from([0]), Buffer.alloc(96 * 1024 + 1, 65)]) {
    writeFileSync(filename, bytes);
    await expect(read()).rejects.toThrow();
  }
}, 120_000);
