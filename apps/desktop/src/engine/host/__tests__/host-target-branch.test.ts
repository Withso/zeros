import { afterEach, expect, it } from "vitest";
import { gitHost } from "./host-git-fixture";
import { git, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

it("says what a workspace merges into, and changes only that", async () => {
  const { c, run } = await gitHost();
  const target = () => c.port.readCheckout(c.nativeWorkspaceId, "web", { operation: "git.target", params: {} });
  const branches = () => c.git(c.path, "for-each-ref", "--format=%(objectname) %(refname)");
  c.git(c.path, "update-ref", "refs/remotes/origin/release/2", c.base);
  const before = branches(), { base } = await target() as { base: string };
  expect(base).toBeTruthy();
  expect(await run("git.setTarget", { base: "release/2", expectedBase: base })).toMatchObject({ ok: true, result: { base: "release/2" } });
  expect(await target()).toEqual({ base: "release/2" });
  // Somebody else changed it meanwhile, or that branch isn't there: nothing changes, and no other branch takes its place.
  expect((await run("git.setTarget", { base, expectedBase: "other" })).ok).toBe(false);
  expect(await run("git.setTarget", { base: "release/3", expectedBase: "release/2" })).toMatchObject({ ok: false, error: { code: "branch-missing", message: "That branch isn't here." } });
  expect((await run("git.setTarget", { base: "--force", expectedBase: "release/2" })).ok).toBe(false);
  expect(await target()).toEqual({ base: "release/2" });
  expect(branches()).toBe(before);
});

itDirectHost("doesn't say whether another person's own branch exists", async () => {
  const w = await peopleOnOneHost(["arun", "priya"], clean => cleanups.push(clean));
  const arun = await w.workspace("arun"), priya = await w.workspace("priya");
  git(w.checkout(priya), "branch", "hers");
  const { base } = await w.must<{ base: string }>(w.read("arun", "git.target", arun, {}));
  const ask = (name: string) => w.operate("arun", "git.setTarget", arun, { base: name, expectedBase: base });
  expect(await ask("hers")).toEqual(await ask("nowhere"));
  expect(await ask("hers")).toMatchObject({ ok: false, error: { code: "branch-missing" } });
}, 60_000);
