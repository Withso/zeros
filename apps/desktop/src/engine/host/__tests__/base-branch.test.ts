import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { gitServer } from "./git-http-fixture";

const served = vi.hoisted(() => ({ port: 0 }));
vi.mock("../publish-branch", async load => {
  const real = await load<typeof import("../publish-branch")>();
  return { ...real, fetchBranch: (_github: unknown, ...rest: [string, never, () => boolean, number]) => real.fetchBranch({ kind: "loopback", port: served.port }, ...rest) };
});
import { baseStart, fetchBase } from "../base-branch";

const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();

/** A repository that was cloned some time ago: `main` and `next` moved on GitHub since. */
async function cloned() {
  const at = realpathSync(mkdtempSync(join(tmpdir(), "base-branch-")));
  onTestFinished(() => { rmSync(at, { recursive: true, force: true }); });
  vi.stubEnv("ZEROS_DATA_DIR", join(at, "data"));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const published = join(at, "served", "published.git"), work = join(at, "work"), root = join(at, "repo");
  mkdirSync(work);
  git("init", "-q", "-b", "main", work);
  const commit = (checkout: string, name: string) => {
    writeFileSync(join(checkout, name), name);
    git("-C", checkout, "add", name);
    git("-C", checkout, "commit", "-q", "-m", name);
    return git("-C", checkout, "rev-parse", "HEAD");
  };
  const old = commit(work, "one");
  git("-C", work, "branch", "next");
  git("clone", "-q", "--bare", work, published);
  git("clone", "-q", published, root);
  const today = { main: commit(work, "two"), next: "" };
  git("-C", work, "switch", "-q", "next");
  today.next = commit(work, "three");
  git("-C", work, "push", "-q", published, "main", "next", "next:only-there");
  git("-C", root, "remote", "set-url", "origin", "https://github.com/Withso/web.git");
  const server = await gitServer(join(at, "served"));
  onTestFinished(() => server.close());
  served.port = Number(new URL(server.url).port);
  const known = (name: string) => git("-C", root, "for-each-ref", "--format=%(objectname)", "refs/remotes/origin/" + name);
  const fetch = (base?: string, name = "web") => fetchBase(root, base, { kind: "github", owner: "withso", name, token: Buffer.from("t") }, () => true, Date.now() + 30_000);
  const starts = async (base: string) => git("-C", root, "rev-parse", await baseStart(root, base) + "^{commit}");
  return { root, server, old, today, known, fetch, starts, commit };
}

it.skipIf(process.platform === "win32")("fetches the branch that a new workspace would begin from, and no other", async () => {
  const f = await cloned();
  await f.fetch();
  expect([f.known("main"), f.known("next"), f.known("only-there")]).toEqual([f.today.main, f.old, ""]);
  for (const base of ["next", "origin/next", "refs/remotes/origin/next", "refs/heads/next"]) {
    git("-C", f.root, "update-ref", "refs/remotes/origin/next", f.old);
    await f.fetch(base);
    expect(f.known("next"), base).toBe(f.today.next);
  }
  // One that this computer never heard of.
  await f.fetch("only-there");
  expect(await f.starts("only-there")).toBe(f.today.next);
  await f.fetch("nowhere");
  expect(f.known("nowhere")).toBe("");
  // Another repository's `main` isn't this one's.
  f.server.requests.length = 0;
  await f.fetch("main", "other");
  expect(f.server.requests).toEqual([]);
}, 30_000);

it.skipIf(process.platform === "win32")("begins at what GitHub has of a named branch, and at the branch here once it has commits of its own", async () => {
  const f = await cloned();
  git("-C", f.root, "tag", "main", f.old);
  await f.fetch("main");
  for (const base of ["main", "origin/main", "refs/heads/main", "refs/remotes/origin/main"]) expect(await f.starts(base), base).toBe(f.today.main);
  const own = f.commit(f.root, "own");
  for (const base of ["main", "refs/heads/main"]) expect(await f.starts(base), base).toBe(own);
  for (const base of ["origin/main", "refs/remotes/origin/main"]) expect(await f.starts(base), base).toBe(f.today.main);
  // What names no branch stays as it is.
  for (const base of ["refs/tags/main", f.old]) expect(await f.starts(base), base).toBe(f.old);
}, 30_000);
