import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { exchangeBranch, publishBinding } from "../../../src/engine/host/publish-branch";
import { startGitFixture } from "./git-http-fixture";

async function fixture() {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), "publish-"));
  const { port, calls, bare, git, close, reads, refuseReadsFor, dropPushReply } = await startGitFixture(parent);
  onTestFinished(async () => { await close(); rmSync(parent, { recursive: true, force: true }); });
  const root = join(parent, "work");
  mkdirSync(root);
  git("init", "-b", "main", root);
  const commit = () => {
    writeFileSync(join(root, "sample.txt"), randomUUID());
    git("-C", root, "add", "sample.txt");
    git("-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "edit");
    return git("-C", root, "rev-parse", "HEAD");
  };
  const scope = { repositoryId: "app", controllerId: randomUUID(), hostId: randomUUID(), profileId: randomUUID(),
    workspaceId: randomUUID(), bindingGeneration: 1, grantEpoch: 1 };
  const binding = publishBinding.parse({ scope, target: { kind: "loopback", port } });
  const ref = "refs/heads/zeros/" + scope.workspaceId;
  const tip = () => git("--git-dir", bare, "rev-parse", ref);
  const push = (expectedHead: string, expectedRemote: string | null) => exchangeBranch(binding, scope, root, root, {
    operation: "git.push", params: { project: "test/published", expectedHead, expectedRemote },
  }, () => true, () => {});
  return { ref, bare, git, root, scope, binding, calls, commit, tip, push, reads, refuseReadsFor, dropPushReply };
}

it.skipIf(process.platform !== "linux")("accepts fast forwards, reports a protected branch and never runs checkout hooks or URL rewrites", async () => {
  const { bare, git, root, commit, tip, push, scope } = await fixture();
  const first = commit();
  git("-C", root, "config", "url.https://invalid.invalid/.insteadOf", "http://127.0.0.1:");
  writeFileSync(join(root, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  expect(await push(first, null)).toMatchObject({ state: "published" });
  const tracking = () => git("-C", root, "rev-parse", "refs/remotes/zeros/" + scope.workspaceId);
  expect(tracking()).toBe(first);
  const next = commit();
  expect(await push(next, first)).toMatchObject({ state: "published" });
  expect(tip()).toBe(next);
  expect(tracking()).toBe(next);
  const blocked = commit();
  writeFileSync(join(bare, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  expect(await push(blocked, next)).toEqual({ state: "rejected", branch: expect.stringMatching(/^zeros\//), project: "test/published" });
  expect(tip()).toBe(next);
  expect(tracking()).toBe(next);
});

it.skipIf(process.platform !== "linux")("requires the exact owner scope and live authority through dispatch", async () => {
  const { calls, scope, binding, root, commit } = await fixture();
  const expectedHead = commit();
  const fetch = { operation: "git.fetch", params: {} } as const;
  for (const field of Object.keys(scope)) {
    expect(await exchangeBranch(binding, { ...scope, [field]: randomUUID() }, root, root, fetch, () => true, () => {})).toBeNull();
  }
  const push = { operation: "git.push", params: { expectedHead, expectedRemote: null, project: "test/published" } } as const;
  expect(await exchangeBranch(binding, scope, root, root, { ...push,
    params: { ...push.params, project: "different/project" } }, () => true, () => {})).toBeNull();
  expect(calls).toHaveLength(0);
  await expect(exchangeBranch(binding, scope, root, root, push, () => calls.length === 0, () => {})).rejects.toThrow();
  expect(calls).toEqual(["/published.git/info/refs"]);
});

it("accepts a confirmed .github repository for bare transport", async () => {
  const { scope } = await fixture();
  expect(publishBinding.safeParse({ scope, target: { kind: "github", owner: "owner", name: ".github", token: Buffer.alloc(32) } }).success).toBe(true);
});

it.skipIf(process.platform !== "linux")("retries a new token's refused ls-remote for ten seconds and never replays a push", async () => {
  await Promise.all([3_000, Infinity].map(async refusedFor => {
    const f = await fixture();
    const expectedHead = f.commit();
    f.refuseReadsFor(refusedFor);
    const change = { operation: "git.push", params: { project: "test/published", expectedHead, expectedRemote: null } } as const;
    const fresh = { ...f.scope, enrolled: true };
    const pushed = () => f.calls.filter(path => path.endsWith("/git-receive-pack")).length;
    if (refusedFor === Infinity) {
      await expect(exchangeBranch(f.binding, fresh, f.root, f.root, change, () => true, () => {})).rejects.toMatchObject({ reason: "github-denied", step: "connect" });
      expect(f.reads.at(-1)! - f.reads[0]!).toBeGreaterThanOrEqual(9_000);
      expect(f.reads.length).toBeLessThanOrEqual(11);
      expect(pushed()).toBe(0);
    } else {
      f.dropPushReply();
      // Not "nothing sent": the push arrived, as the host's caller then says.
      await expect(exchangeBranch(f.binding, fresh, f.root, f.root, change, () => true, () => {})).rejects.toMatchObject({ step: "push", nothingSent: false });
      expect(f.reads.at(-1)! - f.reads[0]!).toBeGreaterThanOrEqual(3_000);
      expect(f.tip()).toBe(expectedHead);
      expect(pushed()).toBe(1);
    }
  }));
}, 30_000);

it.skipIf(process.platform !== "linux")("keeps a launch-time target single-shot and rechecks access before retrying a fresh token", async () => {
  for (const enrolled of [false, true]) {
    const f = await fixture();
    f.refuseReadsFor(Infinity);
    const change = { operation: "git.fetch", params: {} } as const;
    let rechecked = false;
    const allowed = () => {
      if (enrolled && f.reads.length) { rechecked = true; return false; }
      return true;
    };
    await expect(exchangeBranch(f.binding, { ...f.scope, enrolled }, f.root, f.root, change, allowed, () => {})).rejects.toThrow();
    expect(f.reads).toHaveLength(1);
    expect(rechecked).toBe(enrolled);
  }
});
