import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { exchangeBranch } from "../publish-branch";
import { gitServer } from "./git-http-fixture";

async function pushable() {
  const at = realpathSync(mkdtempSync(join(tmpdir(), "publish-branch-")));
  onTestFinished(() => rmSync(at, { recursive: true, force: true }));
  vi.stubEnv("ZEROS_DATA_DIR", join(at, "data"));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
  const published = join(at, "served", "published.git"), repo = join(at, "repo"), info = join(repo, ".git", "objects", "info");
  git("init", "-q", "--bare", published);
  git("-C", published, "config", "http.receivepack", "true");
  git("init", "-q", repo);
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "one");
  mkdirSync(info, { recursive: true });
  const server = await gitServer(join(at, "served"));
  onTestFinished(() => server.close());
  const id = randomUUID(), head = git("-C", repo, "rev-parse", "HEAD");
  const scope = { hostId: id, profileId: id, controllerId: id, grantEpoch: 1, repositoryId: "web", workspaceId: id, bindingGeneration: 1 };
  /** `authorized`: asked at the start of every look the push takes, before and after each of its Git commands. */
  const push = (authorized = () => true) => exchangeBranch({ scope, target: { kind: "loopback", port: Number(new URL(server.url).port) } }, scope, repo, repo,
    { operation: "git.push", params: { project: "test/published", expectedHead: head, expectedRemote: null } }, authorized, () => {});
  return { at, repo, info, head, server, push, branches: () => git("-C", published, "for-each-ref") };
}

it.skipIf(process.platform === "win32")("pushes from a repository in which Claude's sandbox left its empty files", async () => {
  const { repo, info, head, push } = await pushable();
  for (const name of [join(info, "alternates"), join(repo, ".git", "config.worktree")]) writeFileSync(name, "");
  for (const name of [join(info, ".claude-sandbox-noreplace"), join(repo, ".git", "lfs")]) mkdirSync(name);
  await expect(push()).resolves.toMatchObject({ state: "published", sha: head });
}, 30_000);

it.skipIf(process.platform === "win32")("pushes nothing from a repository that borrows objects", async () => {
  const { at, info, server, push } = await pushable(), alternates = join(info, "alternates"), empty = join(at, "empty");
  writeFileSync(empty, "");
  for (const borrow of [() => writeFileSync(alternates, "/elsewhere/objects\n"), () => writeFileSync(alternates, "\n"), () => symlinkSync(empty, alternates), () => mkdirSync(alternates)]) {
    borrow();
    await expect(push()).rejects.toThrow("Git transfer unavailable");
    rmSync(alternates, { recursive: true });
  }
  expect(server.requests).toEqual([]);
}, 30_000);

it.skipIf(process.platform === "win32")("stops when the empty file gets a path in the middle of a push", async () => {
  const { info, push, branches } = await pushable(), alternates = join(info, "alternates");
  writeFileSync(alternates, "");
  let looks = 0;
  await expect(push(() => { if (++looks === 4) writeFileSync(alternates, "/elsewhere/objects\n"); return true; })).rejects.toThrow("Git transfer unavailable");
  expect([looks, branches()]).toEqual([4, ""]);
}, 30_000);
