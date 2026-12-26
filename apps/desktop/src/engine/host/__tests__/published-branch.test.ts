import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { remoteGithubSigned } from "@zeros/protocol/remote-github";
import { startGitFixture } from "../../../../electron/remote-hosts/__tests__/git-http-fixture";
import { operation } from "../../transport/__tests__/remote-host-fixtures";
import { setWorkspacePushTarget } from "../../git/push-target";
import { getWorkspaceById } from "../../git/state";
import { publishBinding } from "../publish-branch";
import { continuedBranch, publishedBranch } from "../published-branch";
import { checkout } from "./host-checkout-fixture";
import { git, peopleOnOneHost } from "./people-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const PROJECT = "Withso/web";

it("gives a branch its own name on a person's own computer, wherever the repository's address is written", async () => {
  const c = await checkout({ publishing: false }), own = getWorkspaceById(c.nativeWorkspaceId)!.branch, other = "zeros/" + c.workspaceId;
  const named = (project: string | null = PROJECT) => publishedBranch(c.path, c.workspaceId, project);
  // Nothing here leads to that repository, so nothing here could keep what it has.
  expect((await named()).name).toBe(other);
  for (const [how, address] of [["add", "git@github.com:somebody/web.git"], ["set-url", "https://gitlab.com/withso/web.git"]] as const) {
    c.git(c.repo, "remote", how, "origin", address);
    expect((await named()).name, address).toBe(other);
  }
  c.git(c.repo, "remote", "add", "up.stream", "https://github.com/withso/web");
  expect(await named()).toEqual({ name: own, tracking: "refs/remotes/up.stream/" + own, follows: { branch: own, remote: "up.stream" } });
  for (const address of ["git@github.com:withso/Web.git", "ssh://git@github.com/withso/web", "https://github.com/WithSo/web.git"]) {
    c.git(c.repo, "remote", "set-url", "origin", address);
    expect(await named()).toEqual({ name: own, tracking: "refs/remotes/origin/" + own, follows: { branch: own, remote: "origin" } });
  }
  expect(await named(null)).toEqual({ name: other, tracking: "refs/remotes/" + other });
  // A tag of the same name changes nothing.
  c.git(c.repo, "tag", own);
  expect((await named()).name).toBe(own);
  // Both lead there: the one that this branch follows comes first.
  c.git(c.repo, "config", `branch.${own}.remote`, "up.stream");
  expect((await named()).follows).toEqual({ branch: own, remote: "up.stream" });
  // Git follows `main` when a branch starts there. A push never goes there for that.
  c.git(c.repo, "config", `branch.${own}.remote`, "origin");
  c.git(c.repo, "config", `branch.${own}.merge`, "refs/heads/main");
  expect((await named()).name).toBe(own);
  expect(await continuedBranch(c.path)).toBeNull();
  await setWorkspacePushTarget(c.repo, own, { remote: "origin", branch: "somebodys/work" });
  expect(await named()).toMatchObject({ name: "somebodys/work", tracking: "refs/remotes/origin/somebodys/work" });
  expect(await continuedBranch(c.path)).toBe("somebodys/work");
  // A branch of that name in somebody's fork isn't the one here.
  await setWorkspacePushTarget(c.repo, own, { remote: "origin", branch: "main", fork: "somebody/web" });
  expect([(await named()).name, await continuedBranch(c.path)]).toEqual([other, null]);
});

it("keeps the name under which a workspace is on GitHub already", async () => {
  const c = await checkout({ publishing: false });
  c.git(c.repo, "remote", "add", "origin", "https://github.com/withso/web.git");
  c.publish({ "new.txt": "new\n" });
  expect((await publishedBranch(c.path, c.workspaceId, PROJECT)).name).toBe("zeros/" + c.workspaceId);
});

async function published() {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), "pb-")), server = await startGitFixture(parent);
  onTestFinished(async () => { await server.close(); rmSync(parent, { recursive: true, force: true }); });
  const c = await checkout({ publishing: false }), branch = getWorkspaceById(c.nativeWorkspaceId)!.branch, project = "test/published";
  c.git(c.repo, "remote", "add", "origin", "https://github.com/withso/web.git");
  const publishing = publishBinding.parse({ scope: { ...c.scope, repositoryId: "web" }, target: { kind: "loopback", port: server.port } });
  const change = (operation: string, params: object, publishes: string | null = PROJECT, continues?: string | null, native = c.nativeWorkspaceId) =>
    c.port.changeCheckout(native, "web", { operation, params } as never, () => true, { ...c.scope, publishing, publishes, continues, enrolled: true }) as Promise<Record<string, unknown> | null>;
  const there = () => server.git("--git-dir", server.bare, "for-each-ref", "--format=%(refname:strip=2)").split("\n").filter(Boolean);
  return { c, server, branch, project, change, there };
}

it.skipIf(process.platform !== "linux")("pushes, fetches and merges under the branch's own name, and lets Git follow it", async () => {
  const { c, server, branch, project, change, there } = await published();
  const first = c.commitIn(c.path, { "a.txt": "a\n" }, "first");
  expect(await change("git.push", { project, branch, expectedHead: first, expectedRemote: null })).toEqual({ project, branch, sha: first, state: "published" });
  expect(there()).toEqual([branch]);
  expect(c.git(c.path, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/" + branch);
  expect(c.git(c.path, "status", "-sb").split("\n")[0]).toBe(`## ${branch}...origin/${branch}`);
  // Somebody pushed there from elsewhere.
  const elsewhere = join(c.folder, "elsewhere");
  c.git(c.folder, "clone", "-q", "-b", branch, server.bare, elsewhere);
  const next = c.commitIn(elsewhere, { "b.txt": "b\n" }, "next");
  c.git(elsewhere, "push", "-q");
  const own = c.commitIn(c.path, { "c.txt": "c\n" }, "own");
  expect(await change("git.push", { project, branch, expectedHead: own, expectedRemote: first })).toMatchObject({ state: "conflict", sha: next });
  expect(await change("git.fetch", { project, branch })).toEqual({ project, branch, sha: next, state: "fetched" });
  expect(await change("git.merge", { mode: "merge", branch, expectedHead: own, expectedTarget: next })).toMatchObject({ state: "merged" });
  expect(c.git(c.path, "log", "-1", "--format=%B")).toBe(`Merge remote-tracking branch 'origin/${branch}'`);
});

it.skipIf(process.platform !== "linux")("begins a workspace at a branch of GitHub's and pushes to that one, only after Zeros was asked about it", async () => {
  const { c, server, project, change, there } = await published();
  const elsewhere = join(c.folder, "elsewhere");
  c.git(c.repo, "push", "-q", server.bare, "main");
  c.git(c.folder, "clone", "-q", "-b", "main", server.bare, elsewhere);
  c.git(elsewhere, "switch", "-q", "-c", "ada/fix");
  const theirs = c.commitIn(elsewhere, { "fix.txt": "fix\n" }, "fix");
  c.git(elsewhere, "push", "-q", "origin", "ada/fix");
  c.git(c.repo, "fetch", "-q", server.bare, "ada/fix:refs/remotes/origin/ada/fix");
  const workspaceId = randomUUID(), native = c.port.allocateNativeWorkspaceId("fix");
  await c.port.createWorkspace({ operationId: randomUUID(), workspaceId, nativeWorkspaceId: native, repositoryId: "web", uniqueBranch: true,
    continues: { branch: "ada/fix", target: "main", pullRequest: 12, project: "withso/web", remote: "origin" } });
  const made = getWorkspaceById(native)!;
  expect(made).toMatchObject({ baseBranch: "main", status: "in-review", prNumber: 12, prUrl: "https://github.com/withso/web/pull/12" });
  expect([c.git(made.path, "rev-parse", "HEAD"), made.branch === "ada/fix"]).toEqual([theirs, false]);
  expect(await c.port.publishedBranch(native, "web", workspaceId, PROJECT)).toBe("ada/fix");
  expect(await c.port.continuedBranch(native, "web")).toBe("ada/fix");

  const mine = c.commitIn(made.path, { "mine.txt": "mine\n" }, "mine"), push = { project, branch: "ada/fix", expectedHead: mine, expectedRemote: theirs };
  // Zeros was asked about another one, or about none.
  for (const asked of [null, undefined, "main"]) expect(await change("git.push", push, PROJECT, asked, native)).toBeNull();
  expect(await change("git.push", { ...push, branch: "main" }, PROJECT, "ada/fix", native)).toBeNull();
  expect(server.git("--git-dir", server.bare, "rev-parse", "ada/fix")).toBe(theirs);
  expect(await change("git.push", push, PROJECT, "ada/fix", native)).toEqual({ project, branch: "ada/fix", sha: mine, state: "published" });
  expect([server.git("--git-dir", server.bare, "rev-parse", "ada/fix"), there()]).toEqual([mine, ["ada/fix", "main"]]);
  // It goes on with none any more.
  c.git(c.repo, "config", "--unset", `branch.${made.branch}.zerosPushBranch`);
  expect(await change("git.push", { ...push, branch: undefined, expectedHead: c.commitIn(made.path, { "b.txt": "b\n" }, "b"), expectedRemote: null }, PROJECT, "ada/fix", native)).toBeNull();
  expect(there()).toEqual(["ada/fix", "main"]);
}, 30_000);

it.skipIf(process.platform !== "linux")("sends nothing under another name than the one the app saw, and keeps the earlier one for an earlier app", async () => {
  const { c, server, branch, project, change, there } = await published(), head = c.commitIn(c.path, { "a.txt": "a\n" }, "first");
  const push = { project, expectedHead: head, expectedRemote: null };
  // The branch was renamed since, or this isn't a person's own computer.
  expect(await change("git.push", { ...push, branch: "main" })).toBeNull();
  expect(await change("git.push", { ...push, branch }, null)).toBeNull();
  expect([server.calls, there()]).toEqual([[], []]);
  expect(await change("git.push", push)).toMatchObject({ state: "published", branch: "zeros/" + c.workspaceId });
  expect(there()).toEqual(["zeros/" + c.workspaceId]);
  expect(await change("git.push", { ...push, branch, expectedRemote: head })).toBeNull();
});

for (const [where, personal] of [["a person's own", true], ["an organization's", false]] as const)
  it(`says on ${where} computer which name a branch has on GitHub`, async () => {
    const w = await peopleOnOneHost(["arun"], clean => cleanups.push(clean), personal), id = await w.workspace("arun");
    // Another computer of theirs calls its first one `w-1` as well, and both meet on GitHub.
    expect(git(w.checkout(id), "branch", "--show-current")).toMatch(personal ? /^zeros\/w-1-[0-9a-f]{6}$/ : /^zeros\/w-1$/);
    const target = () => w.must<{ base: string; published?: string }>(w.read("arun", "git.target", id, { published: true }));
    git(w.repo, "remote", "set-url", "origin", "git@github.com:withso/web.git");
    // Nobody named the repository yet.
    expect((await target()).published).toBe("zeros/" + id);
    w.services.repositories.confirmGithub("web", "withso/web");
    expect(await target()).toEqual({ base: "main", published: personal ? git(w.checkout(id), "branch", "--show-current") : "zeros/" + id });
    expect(await w.must(w.read("arun", "git.target", id, {}))).toEqual({ base: "main" });
  }, 60_000);

it("says how far a workspace and GitHub are apart, as Git there knows it", async () => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "zhg-")));
  vi.stubEnv("HOME", home);
  cleanups.push(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
  const w = await peopleOnOneHost(["arun"], clean => cleanups.push(clean), true), id = await w.workspace("arun"), at = w.checkout(id);
  git(w.repo, "remote", "set-url", "origin", "git@github.com:withso/web.git");
  w.services.repositories.confirmGithub("web", "withso/web");
  const target = () => w.must<{ tracking: unknown; agentsPush: boolean }>(w.read("arun", "git.target", id, { published: true, tracking: true }));
  const commit = (message: string) => git(at, "commit", "-q", "--allow-empty", "-m", message);
  expect(await target()).toMatchObject({ tracking: null, agentsPush: false });
  // What a push leaves, an agent's own as well.
  git(at, "update-ref", "refs/remotes/origin/" + git(at, "branch", "--show-current"), "HEAD");
  expect(await target()).toMatchObject({ tracking: { ahead: 0, behind: 0 } });
  commit("one"); commit("two");
  expect(await target()).toMatchObject({ tracking: { ahead: 2, behind: 0 } });
  git(at, "update-ref", "refs/remotes/origin/" + git(at, "branch", "--show-current"), "HEAD");
  git(at, "reset", "-q", "--hard", "HEAD~1");
  expect(await target()).toMatchObject({ tracking: { ahead: 0, behind: 1 }, agentsPush: false });
  if (process.platform === "win32") return;
  // From here on `git push` in a chat there works with GitHub. On Windows a chat there has its own login only.
  const arun = w.principals.arun, payload = JSON.stringify({ format: 1, hostId: arun.hostId, profileId: arun.profileId, project: "withso/web", at: Date.now() });
  const standing = { payload, deviceKey: w.people.arun.key.publicKey, signature: w.people.arun.key.sign(remoteGithubSigned("standing", payload)) };
  w.plane.githubUse(() => ({ state: "token", token: "ghu_a_test", expiresInMs: 500_000 }));
  const sent = operation(arun, "hostGithub.allow", { kind: "host", hostId: arun.hostId }, { standing });
  await w.must(w.services.adapter.operate(arun, sent.request, sent.params));
  await vi.waitFor(async () => expect(await target()).toMatchObject({ agentsPush: true }), { timeout: 5_000, interval: 20 });
}, 60_000);
