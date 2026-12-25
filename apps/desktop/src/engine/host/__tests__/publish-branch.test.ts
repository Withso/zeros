import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { exchangeBranch, fetchBranch, gitEnding, TransferStopped } from "../publish-branch";
import { gitServer } from "./git-http-fixture";

/** What reached the disk and what got its name, in order. */
const disk = vi.hoisted(() => ({ order: [] as string[] }));
vi.mock("node:fs/promises", async original => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const file = await real.open(...args), sync = file.sync.bind(file);
      return Object.assign(file, { sync: async () => { await sync(); disk.order.push("flushed " + basename(String(args[0]))); } });
    },
    rename: async (from: string, to: string) => { disk.order.push(`named ${basename(from)} ${extname(to)}`); await real.rename(from, to); },
  };
});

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

/** A repository whose origin/main is one commit behind what is on GitHub, after a history that weighs something. */
async function behind() {
  const f = await pushable(), { at, git, published, server } = f, repo = join(at, "clone"), work = join(at, "work"), noise = randomBytes(200_000);
  git("clone", "-q", published, work);
  git("-C", work, "switch", "-q", "-c", "main");
  const commit = (name: string, bytes: Buffer | string) => {
    writeFileSync(join(work, name), bytes);
    git("-C", work, "add", name);
    git("-C", work, "commit", "-q", "-m", name);
    git("-C", work, "push", "-q", "origin", "main", "--tags");
    return git("-C", work, "rev-parse", "HEAD");
  };
  commit("noise.bin", noise);
  const known = commit("known.txt", "known");
  git("-C", published, "symbolic-ref", "HEAD", "refs/heads/main");
  git("clone", "-q", "--no-local", published, repo);
  git("-C", work, "tag", "v1");
  const latest = commit("new.txt", "new");
  const target = { kind: "loopback" as const, port: Number(new URL(server.url).port) }, branch = { name: "main", tracking: "refs/remotes/origin/main" };
  const refs = (root = repo) => git("-C", root, "for-each-ref", "--format=%(refname) %(if)%(symref)%(then)%(symref)%(else)%(objectname)%(end)"), size = (root = repo) =>
    readdirSync(join(root, ".git", "objects", "pack")).reduce((sum, name) => sum + statSync(join(root, ".git", "objects", "pack", name)).size, 0);
  const all = (root = repo) => (readdirSync(join(root, ".git"), { recursive: true }) as string[]).sort();
  const fetch = (until = Date.now() + 30_000, authorized = () => true, root = repo) => fetchBranch(target, root, branch, authorized, until);
  server.requests.length = 0;
  return { ...f, repo, work, commit, known, latest, refs, size, all, fetch, noise: noise.length };
}

it.skipIf(process.platform === "win32")("fetches the one branch, moves only what is known of it, and doesn't load the history again", async () => {
  const f = await behind(), before = f.refs(), size = f.size(), files = ["HEAD", "index", "config"].map(name => readFileSync(join(f.repo, ".git", name)));
  expect(before).toContain("refs/remotes/origin/main " + f.known);
  expect(size).toBeGreaterThan(f.noise);
  disk.order.length = 0;
  await expect(f.fetch()).resolves.toMatchObject({ state: "fetched", sha: f.latest });
  // Each is on the disk before it has its name, and the index comes last.
  const parts = disk.order.filter(each => each.startsWith("flushed ")).map(each => each.slice("flushed ".length));
  expect(disk.order).toEqual([".pack", ".rev", ".idx"].flatMap((kind, at) => [`flushed ${parts[at]}`, `named ${parts[at]} ${kind}`]));
  expect(f.refs()).toBe(before.replace("refs/remotes/origin/main " + f.known, "refs/remotes/origin/main " + f.latest));
  expect(f.size() - size).toBeLessThan(f.noise / 10);
  expect(["HEAD", "index", "config"].map(name => readFileSync(join(f.repo, ".git", name)))).toEqual(files);
  expect(f.git("-C", f.repo, "status", "--porcelain")).toBe("");
  // Up to date, it only asks.
  f.server.requests.length = 0;
  await expect(f.fetch()).resolves.toMatchObject({ state: "fetched", sha: f.latest });
  expect(f.server.requests).toEqual(["GET /published.git/info/refs", "POST /published.git/git-upload-pack"]);
}, 30_000);

it.skipIf(process.platform === "win32")("still fetches into a clone that hasn't its whole history", async () => {
  const f = await behind(), text = Array.from({ length: 2_000 }, () => randomUUID()).join("\n");
  // GitHub would leave out what every whole clone at that commit has: the first commit, and the file that only a line changes in.
  const first = f.commit("long.txt", text), known = f.commit("next.txt", "next");
  f.git("-C", f.work, "switch", "-q", "-c", "side", first);
  writeFileSync(join(f.work, "long.txt"), text + "\nchanged");
  f.git("-C", f.work, "commit", "-q", "-a", "-m", "side");
  f.git("-C", f.work, "switch", "-q", "main");
  f.git("-C", f.work, "merge", "-q", "--no-edit", "side");
  f.git("-C", f.work, "push", "-q", "origin", "main");
  const latest = f.git("-C", f.work, "rev-parse", "HEAD");
  for (const [name, ...how] of [["shallow", "--depth=1"], ["partial", "--filter=blob:none", "--no-checkout"]] as const) {
    const root = join(f.at, name);
    f.git("-C", f.published, "config", "uploadpack.allowFilter", "true");
    f.git("-C", f.published, "update-ref", "refs/heads/main", known);
    f.git("clone", "-q", ...how, "file://" + f.published, root);
    f.git("-C", f.published, "update-ref", "refs/heads/main", latest);
    await expect(f.fetch(undefined, undefined, root), name).resolves.toMatchObject({ state: "fetched", sha: latest });
    expect(f.refs(root), name).toContain("refs/remotes/origin/main " + latest);
    expect(f.git("-C", root, "show", latest + ":long.txt"), name).toBe(text + "\nchanged");
  }
}, 30_000);

it.skipIf(process.platform === "win32")("ends with its helpers when its time is over, and leaves the repository as it was", async () => {
  const f = await behind(), before = [f.refs(), f.all()], waiting = f.server.hold();
  await expect(f.fetch(Date.now() + 1_500)).rejects.toMatchObject({ reason: "github-unreachable", step: "connect", detail: "timeout" });
  await waiting.held;
  waiting.release();
  // GitHub begins to send, and then nothing more comes. The list of its branches is far shorter than this.
  f.commit("large.bin", randomBytes(1_000_000));
  f.server.stall(200_000);
  await expect(f.fetch(Date.now() + 2_500)).rejects.toMatchObject({ reason: "github-unreachable", step: "fetch", detail: "timeout" });
  await expect(f.fetch(Date.now())).rejects.toMatchObject({ reason: "github-unreachable", detail: "timeout" });
  expect([f.refs(), f.all()]).toEqual(before);
  expect(readdirSync(join(f.at, "data", "private"))).toEqual([]);
  expect(execFileSync("ps", ["-eo", "args"], { encoding: "utf8" })).not.toContain(f.server.url);
  // Nothing is in the way of the next one.
  f.server.stall(Infinity);
  await expect(f.fetch()).resolves.toMatchObject({ state: "fetched" });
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
  const ssh = "\nfatal: Could not read from remote repository.";
  for (const refused of ["git@github.com: Permission denied (publickey)." + ssh, "ERROR: Repository not found." + ssh, "fatal: unable to get password from user"]) expect(ended(refused), refused).toEqual(["github-denied", undefined]);
  for (const unknown of ["No ED25519 host key is known for git.example.test and you have requested strict checking.\nHost key verification failed." + ssh, "@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @"])
    expect(ended(unknown), unknown).toEqual(["git-stopped", "unknown host"]);
  expect(ended("ssh: connect to host github.com port 22: Connection refused" + ssh)).toEqual(["github-unreachable", "refused"]);
  expect(ended("ssh: Could not resolve hostname github.com: Name or service not known" + ssh)).toEqual(["github-unreachable", "no host"]);
  expect(ended("Connection closed by 140.82.121.4 port 22" + ssh)).toEqual(["github-unreachable", "broken off"]);
  expect(ended("fatal: remote helper 'https' aborted session")).toEqual(["git-stopped", "exit 128"]);
  expect(ended("fatal: something new")).toEqual(["git-stopped", "exit 128"]);
  const own = new TransferStopped("access-changed", "push"), other = new Error("x");
  expect([gitEnding(own, "connect"), gitEnding(other, "connect")]).toEqual([own, other]);
});
