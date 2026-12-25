import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished } from "vitest";
import { startGitFixture } from "../../../../electron/remote-hosts/__tests__/git-http-fixture";
import { setWorkspacePushTarget } from "../../git/push-target";
import { getWorkspaceById } from "../../git/state";
import { publishBinding } from "../publish-branch";
import { publishedBranch } from "../published-branch";
import { checkout } from "./host-checkout-fixture";
import { git, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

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
  await setWorkspacePushTarget(c.repo, own, { remote: "origin", branch: "somebodys/work" });
  expect(await named()).toMatchObject({ name: "somebodys/work", tracking: "refs/remotes/origin/somebodys/work" });
  // A branch of that name in somebody's fork isn't the one here.
  await setWorkspacePushTarget(c.repo, own, { remote: "origin", branch: "main", fork: "somebody/web" });
  expect((await named()).name).toBe(other);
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
  const change = (operation: string, params: object, publishes: string | null = PROJECT) =>
    c.port.changeCheckout(c.nativeWorkspaceId, "web", { operation, params } as never, () => true, { ...c.scope, publishing, publishes, enrolled: true }) as Promise<Record<string, unknown> | null>;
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
  itDirectHost(`says on ${where} computer which name a branch has on GitHub`, async () => {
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
