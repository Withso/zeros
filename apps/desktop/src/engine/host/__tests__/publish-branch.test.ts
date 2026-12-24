import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { exchangeBranch, gitEnding, TransferStopped } from "../publish-branch";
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
  return { at, repo, info, head, server, push, git, published, branches: () => git("-C", published, "for-each-ref") };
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
    await expect(push()).rejects.toMatchObject({ reason: "git-folder-refused", step: "check", message: "Git transfer unavailable" });
    rmSync(alternates, { recursive: true });
  }
  expect(server.requests).toEqual([]);
}, 30_000);

it.skipIf(process.platform === "win32")("stops when the empty file gets a path in the middle of a push", async () => {
  const { info, push, branches } = await pushable(), alternates = join(info, "alternates");
  writeFileSync(alternates, "");
  let looks = 0;
  await expect(push(() => { if (++looks === 4) writeFileSync(alternates, "/elsewhere/objects\n"); return true; })).rejects.toMatchObject({ reason: "git-folder-refused", step: "connect" });
  expect([looks, branches()]).toEqual([4, ""]);
}, 30_000);

it.skipIf(process.platform === "win32")("says which step stopped and why, and that nothing arrived when GitHub refuses the push itself", async () => {
  const { push, server, git, published, branches } = await pushable();
  await expect(push(() => false)).rejects.toMatchObject({ reason: "access-changed", step: "check" });
  git("-C", published, "config", "http.receivepack", "false");
  await expect(push()).rejects.toMatchObject({ reason: "publish-refused", step: "push", detail: "http 403", nothingSent: true });
  expect(branches()).toBe("");
  await server.close();
  await expect(push()).rejects.toMatchObject({ reason: "github-unreachable", step: "connect", detail: "refused", nothingSent: false });
}, 30_000);

it("tells Git's endings apart in closed words, and a certificate is never the connection's fault", () => {
  const ended = (stderr: string, more: object = { code: 128 }, step: "check" | "connect" = "connect") => {
    const stopped = gitEnding({ stderr, ...more }, step);
    expect(stopped).toBeInstanceOf(TransferStopped);
    const { reason, detail } = stopped as TransferStopped;
    return [reason, detail];
  };
  const access = "fatal: unable to access 'https://github.com/owner/web.git/': ";
  expect(ended(access + "Could not resolve host: github.com")).toEqual(["github-unreachable", "no host"]);
  expect(ended(access + "Failed to connect to github.com port 443 after 3 ms: Couldn't connect to server")).toEqual(["github-unreachable", "refused"]);
  expect(ended("error: RPC failed; curl 52 Empty reply from server")).toEqual(["github-unreachable", "broken off"]);
  expect(ended(access + "The requested URL returned error: 503")).toEqual(["github-unreachable", "http 503"]);
  expect(ended("", { killed: true, code: null, signal: "SIGTERM" })).toEqual(["github-unreachable", "timeout"]);
  expect(ended("", { killed: true, code: null, signal: "SIGTERM" }, "check")).toEqual(["git-stopped", "timeout"]);
  expect(ended("remote: Permission to owner/web.git denied.\n" + access + "The requested URL returned error: 403")).toEqual(["github-denied", "http 403"]);
  for (const certificate of ["error adding trust anchors from file: /etc/ssl/certs/ca-certificates.crt", "server certificate verification failed. CAfile: none CRLfile: none",
    "SSL certificate problem: unable to get local issuer certificate"])
    expect(ended(access + certificate), certificate).toEqual(["git-stopped", "certificate"]);
  expect(ended("fatal: remote helper 'https' aborted session")).toEqual(["git-stopped", "exit 128"]);
  expect(ended("fatal: something new")).toEqual(["git-stopped", "exit 128"]);
  const own = new TransferStopped("access-changed", "push"), other = new Error("x");
  expect([gitEnding(own, "connect"), gitEnding(other, "connect")]).toEqual([own, other]);
});
