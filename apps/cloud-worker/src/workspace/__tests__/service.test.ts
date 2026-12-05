import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { canArchiveMergedCheckouts, WorkspaceService, hasWorkspaceState, workspaceStateNames } from "../service";
import { repositoryFixture } from "./repository-fixture";
import { DEFERRED_GIT_OPS } from "../git";
import { commandRunner } from "../commands";
import { WorkspaceScope } from "../scope";

const services: WorkspaceService[] = [];
const noPr = async () => ({ prNumber: null, prState: null, prUrl: null });
afterEach(async () => { for (const service of services.splice(0)) await service.dispose(); });

it("keeps optional startup diagnostics out of workspace readiness and later configuration", async () => {
  const { scope, state } = await repositoryFixture();
  const onStartupTiming = vi.fn(() => { throw new Error("diagnostics unavailable"); });
  const service = await WorkspaceService.open(scope, state, { watch: false, lookupPr: noPr, onStartupTiming });
  services.push(service);
  expect(onStartupTiming).toHaveBeenCalledTimes(5);
  expect(await service.handle("workspace.get", {})).toMatchObject({ baseBranch: "main" });
  await service.configure({ ...scope.workspace, baseBranch: "release" });
  expect(onStartupTiming).toHaveBeenCalledTimes(5);
  expect(await service.handle("workspace.get", {})).toMatchObject({ baseBranch: "release" });
});

it("knows a disk its workspace has run on from one a snapshot or rebuild left, and never guesses a first boot", async () => {
  const { scope, state } = await repositoryFixture();
  expect(await hasWorkspaceState(state)).toBe(false);
  services.push(await WorkspaceService.open(scope, state, { watch: false, lookupPr: noPr }));
  expect(await hasWorkspaceState(state)).toBe(true);
  // State that can't be read, or isn't this workspace's, is not a first boot: opening refuses it anyway.
  await writeFile(join(state, "workspace.json"), "{not json");
  expect(await hasWorkspaceState(state)).toBe(true);
  expect(await hasWorkspaceState(join(state, "workspace.json"))).toBe(true);
});

it("names a resume only when the saved state is this workspace's own", async () => {
  const { scope, state } = await repositoryFixture();
  expect(await workspaceStateNames(state, scope.workspace.id)).toBe(false);
  services.push(await WorkspaceService.open(scope, state, { watch: false, lookupPr: noPr }));
  expect(await workspaceStateNames(state, scope.workspace.id)).toBe(true);
  expect(await workspaceStateNames(state, "00000000-0000-4000-8000-000000000000")).toBe(false);
  await writeFile(join(state, "workspace.json"), "{not json");
  expect(await workspaceStateNames(state, scope.workspace.id)).toBe(false);
});

it("returns one native workspace row with live HEAD and cached branch PR metadata", async () => {
  const { scope, state, git, root } = await repositoryFixture(); const calls: string[] = [], frames: BridgeMessage[] = [];
  const service = await WorkspaceService.open(scope, state, { watch: false, publish: frame => { frames.push(frame); }, lookupPr: async branch => {
    calls.push(branch); return { prNumber: 12, prState: "ready", prUrl: "https://github.com/fixture/repo/pull/12" };
  } }); services.push(service);
  const expected = { id: scope.workspace.id, path: root, repoRoot: root, repoSlug: "fixture/repo", branch: "workspace/fixture", baseBranch: "main", status: "in-progress", kind: "code", placement: "cloud", organizationId: scope.workspace.organizationId, prNumber: 12, prState: "ready", prUrl: "https://github.com/fixture/repo/pull/12", archivedAt: null, stashRef: null, agentId: null, lastActiveAt: null };
  expect(await service.handle("workspace.list", {})).toMatchObject({ workspaces: [expected] });
  expect(await service.handle("workspace.get", { workspaceId: scope.workspace.id })).toMatchObject(expected);
  expect(calls).toEqual(["workspace/fixture"]);
  expect(await service.handle("workspace.list", { archived: true })).toEqual({ workspaces: [] });
  await git("switch", "-c", "workspace/other"); await service.poll();
  expect(frames).toContainEqual(expect.objectContaining({ type: "DB_CHANGED", kinds: ["workspaces"], workspaceIds: [scope.workspace.id], gitRefsChanged: true }));
  expect(await service.handle("workspace.get", {})).toMatchObject({ branch: "workspace/other" });
  expect(calls).toEqual(["workspace/fixture", "workspace/other"]);
  await expect(service.handle("workspace.get", { workspaceId: "foreign" })).rejects.toMatchObject({ code: "WORKSPACE_NOT_FOUND" });
});

it("serves reads during the initial report and joins that owned work on flush and disposal", async () => {
  const { scope, state } = await repositoryFixture();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn(async () => { await held; });
  const service = await WorkspaceService.open(scope, state, { watch: false, reportGithubCheckout: send });
  services.push(service);
  let flushing: Promise<void> | undefined, closing: Promise<void> | undefined;
  try {
    await expect.poll(() => send.mock.calls.length).toBe(1);
    expect(await service.handle("workspace.get", {})).toMatchObject({ branch: "workspace/fixture" });
    let flushed = false, closed = false;
    flushing = service.flush().then(() => { flushed = true; });
    closing = service.dispose().then(() => { closed = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(flushed).toBe(false); expect(closed).toBe(false);
    release(); await Promise.all([flushing, closing]);
    expect(flushed).toBe(true); expect(closed).toBe(true);
    await service.poll(true);
    expect(send).toHaveBeenCalledOnce();
  } finally { release(); await Promise.allSettled([flushing, closing]); }
});

it("keeps cloud discovery on an unqualified branch when gh resolves a transferred repository", async () => {
  const { scope, state, root, git } = await repositoryFixture();
  await git("remote", "add", "origin", "https://github.com/fixture/repo.git");
  const run = commandRunner(root), lookups: string[][] = [];
  const service = await WorkspaceService.open(scope, state, {
    watch: false,
    run: async (program, args, options) => {
      if (program !== "gh") return run(program, args, options);
      lookups.push(args);
      return { code: 0, stdout: JSON.stringify({ number: 12, state: "OPEN", isDraft: false, url: "https://github.com/new-owner/repo/pull/12" }) };
    },
  });
  services.push(service);

  expect(await service.handle("workspace.get", {})).toMatchObject({
    placement: "cloud", branch: "workspace/fixture", prNumber: 12, prState: "ready", prUrl: "https://github.com/new-owner/repo/pull/12",
  });
  expect(lookups).toEqual([["pr", "view", "workspace/fixture", "--repo", "fixture/repo", "--json", "number,state,url,isDraft"]]);
  expect(await git("remote", "get-url", "origin")).toBe("https://github.com/fixture/repo.git");
  await expect(service.handle("gh.prSync", {})).rejects.toMatchObject({ code: "CLOUD_V2_UNSUPPORTED" });
});

it("persists target metadata across restart and identical replacement config", async () => {
  const { scope, state } = await repositoryFixture();
  const first = await WorkspaceService.open(scope, state, { watch: false, lookupPr: noPr }); services.push(first);
  await first.handle("git.changeTarget", { newTarget: "release" });
  await first.configure(scope.workspace); await first.dispose();
  const second = await WorkspaceService.open(scope, state, { watch: false, lookupPr: noPr }); services.push(second);
  expect(await second.handle("workspace.get", {})).toMatchObject({ baseBranch: "release" });
  await second.configure({ ...scope.workspace, baseBranch: "develop" });
  expect(await second.handle("workspace.get", {})).toMatchObject({ baseBranch: "develop" });
});

it("never puts a previous branch's slow PR response on the new branch", async () => {
  const { scope, state, git } = await repositoryFixture();
  let resolve!: (value: { prNumber: number; prState: "ready"; prUrl: string }) => void;
  const pending = new Promise<{ prNumber: number; prState: "ready"; prUrl: string }>(done => { resolve = done; });
  let requested = false;
  const service = await WorkspaceService.open(scope, state, { watch: false, lookupPr: branch => {
    if (branch === "workspace/fixture") { requested = true; return pending; }
    return Promise.resolve({ prNumber: null, prState: null, prUrl: null });
  } }); services.push(service);
  const row = service.handle("workspace.get", {});
  await expect.poll(() => requested).toBe(true);
  await git("switch", "-c", "workspace/new");
  resolve({ prNumber: 12, prState: "ready", prUrl: "https://github.com/fixture/repo/pull/12" });
  expect(await row).toMatchObject({ branch: "workspace/new", prNumber: null });
});

it("notifies clients after native nested file edits and branch switches", async () => {
  const { scope, state, root, git } = await repositoryFixture(); const frames: BridgeMessage[] = [];
  const service = await WorkspaceService.open(scope, state, { lookupPr: noPr, publish: frame => { frames.push(frame); } }); services.push(service);
  await service.handle("file.write", { path: "src/nested.txt", content: "first\n" });
  await service.flush(); frames.length = 0;
  await writeFile(join(root, "src/nested.txt"), "second\n");
  await expect.poll(() => frames.some(frame => frame.type === "DB_CHANGED")).toBe(true);
  await git("switch", "main");
  await expect.poll(async () => (await service.handle("workspace.get", {}) as { branch: string }).branch).toBe("main");
});

it("explicitly reports the remaining Git operation gaps", async () => {
  const { scope, state } = await repositoryFixture(); const service = await WorkspaceService.open(scope, state, { watch: false }); services.push(service);
  for (const op of DEFERRED_GIT_OPS) await expect(service.handle(op, {})).rejects.toMatchObject({ code: "CLOUD_V2_UNSUPPORTED" });
});

it("reports terminal branch changes and target metadata without running gh in the worker", async () => {
  const { scope, state, git, root } = await repositoryFixture();
  const send = vi.fn(async () => {}), run = commandRunner(root), gh = vi.fn();
  const service = await WorkspaceService.open(scope, state, { watch: false, reportGithubCheckout: send,
    run: (program, args, options) => { if (program === "gh") gh(); return run(program, args, options); } });
  services.push(service);
  await service.flush();
  expect(send).toHaveBeenLastCalledWith({ sequence: 1, branch: "workspace/fixture", baseBranch: "main", headSha: await git("rev-parse", "HEAD") });
  await service.handle("workspace.get", {}); expect(gh).not.toHaveBeenCalled();
  await git("switch", "-c", "topic/new"); await service.poll();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ sequence: 2, branch: "topic/new" }));
  await service.handle("git.changeTarget", { newTarget: "release" }); await service.poll();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ sequence: 3, baseBranch: "release" }));
  await git("checkout", "--detach"); await service.poll();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ sequence: 4, branch: null }));
});

it("publishes the captured commit to the verified destination and confirms it before PR creation", async () => {
  const { scope, state, git, root } = await repositoryFixture();
  await git("remote", "add", "origin", "https://github.com/fixture/repo.git");
  const run = commandRunner(root, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  const pushes: string[][] = [], report = vi.fn(async () => {});
  const headSha = await git("rev-parse", "HEAD");
  const service = await WorkspaceService.open(scope, state, { watch: false, reportGithubCheckout: report,
    run: async (program, args, options) => {
      if (args[0] === "push") { pushes.push(args); return { code: 0, stdout: "" }; }
      if (args[0] === "ls-remote") {
        expect(args).toEqual(["ls-remote", "--", expect.stringMatching(/^https:\/\/github\.com\/(fixture|another)\/repo\.git$/), "HEAD", "refs/heads/*"]);
        return { code: 0, stdout: `${headSha}\tHEAD\n` };
      }
      return run(program, args, options);
    } }); services.push(service);
  const params = { branch: "workspace/fixture", baseBranch: "main" };
  await expect(service.handle("workspace.prepareGithub", { ...params, branch: "old" })).rejects.toMatchObject({ code: "GIT_STATE_CHANGED" });
  expect(pushes).toHaveLength(0);
  await expect(service.handle("workspace.prepareGithub", params)).resolves.toEqual({ ...params, headSha });
  expect(pushes).toEqual([["push", "--porcelain", "--", "https://github.com/fixture/repo.git", `${headSha}:refs/heads/workspace/fixture`]]);
  expect(await git("rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/workspace/fixture");
  await git("remote", "set-url", "--push", "origin", "https://github.com/another/repo.git");
  await expect(service.handle("workspace.prepareGithub", params)).rejects.toMatchObject({ code: "GITHUB_REMOTE_CHANGED" });
  expect(pushes).toHaveLength(1);
});

it("uses a configuration-confirmed transfer for publishing while retaining the checkout identity", async () => {
  const fixture = await repositoryFixture();
  const { state, git } = fixture;
  const root = await realpath(fixture.root);
  const scope = new WorkspaceScope({ ...fixture.scope.workspace, checkoutPath: root });
  await git("remote", "add", "origin", "https://github.com/fixture/repo.git");
  const run = commandRunner(root, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  const pushes: string[][] = [], destination = "https://github.com/destination/renamed.git";
  const headSha = await git("rev-parse", "HEAD");
  const service = await WorkspaceService.open(scope, state, { watch: false, reportGithubCheckout: async () => {}, run: async (program, args, options) => {
    if (args[0] === "push") { pushes.push(args); return { code: 0, stdout: "" }; }
    if (args[0] === "ls-remote") {
      expect(args).toEqual(["ls-remote", "--", destination, "HEAD", "refs/heads/*"]);
      return { code: 0, stdout: `${headSha}\tHEAD\n` };
    }
    return run(program, args, options);
  } }); services.push(service);
  await service.configure({ ...scope.workspace, github: { repositoryId: "42", repository: "destination/renamed", previousRepositories: ["fixture/repo"] } });
  expect(await git("config", "--local", "--get", "remote.origin.url")).toBe(destination);
  await expect(service.handle("workspace.prepareGithub", { branch: "workspace/fixture", baseBranch: "main" })).resolves.toMatchObject({ headSha });
  expect(pushes).toEqual([["push", "--porcelain", "--", destination, `${headSha}:refs/heads/workspace/fixture`]]);
  expect(service.scope.root).toBe(root);
  expect(service.scope.workspace.repository).toBe("fixture/repo");
});

it("auto-archives even an exact merged head only when all checkouts are clean and published", async () => {
  const checkouts = await Promise.all([repositoryFixture(), repositoryFixture()]);
  const [primary, secondary] = await Promise.all(checkouts.map(async fixture => {
    const service = await WorkspaceService.open(fixture.scope, fixture.state, { watch: false, lookupPr: noPr });
    services.push(service);
    await service.configure({ ...fixture.scope.workspace, behavior: { archive_on_merge: true } });
    return service;
  }));
  const status = async () => Promise.all([primary!.archiveStatus(), secondary!.archiveStatus()]);
  const [first] = await status(), merged = { head: first!.head, branch: first!.branch };
  expect(canArchiveMergedCheckouts(await status(), merged)).toBe(false);
  await checkouts[1]!.git("update-ref", "refs/remotes/origin/feature", "HEAD");
  expect(canArchiveMergedCheckouts(await status(), merged)).toBe(false);
  await checkouts[0]!.git("update-ref", "refs/remotes/origin/feature", "HEAD");
  expect(canArchiveMergedCheckouts(await status(), merged)).toBe(true);
  await writeFile(join(checkouts[1]!.root, "changes.txt"), "keep");
  expect(canArchiveMergedCheckouts(await status(), merged)).toBe(false);
});

it("can check an unborn checkout for manual archive without deleting a branch", async () => {
  const { scope, state, git } = await repositoryFixture();
  await git("switch", "--orphan", "unborn");
  const service = await WorkspaceService.open(scope, state, { watch: false, lookupPr: noPr });
  services.push(service);
  await service.configure({ ...scope.workspace, behavior: { delete_branch_on_archive: true } });
  expect(await service.archiveStatus()).toMatchObject({ head: "", branch: "unborn", deletesBranch: false });
  await service.archiveBranch();
  expect(await git("symbolic-ref", "--short", "HEAD")).toBe("unborn");
});

it.each(["created", "updated", "rejected"] as const)(
  "keeps destination proof separate from archive ownership after an ordinary push (%s)", async outcome => {
    const { directory, root, state, scope: fixtureScope, git } = await repositoryFixture();
    const scope = new WorkspaceScope({ ...fixtureScope.workspace, checkoutPath: await realpath(root),
      github: { repository: "fixture/repo", repositoryId: "42", previousRepositories: [] },
      behavior: { delete_branch_on_archive: true } });
    const branch = scope.workspace.branch, ref = `refs/heads/${branch}`;
    const pushUrl = "https://github.com/fixture/repo.git", remote = join(directory, "push.git");
    await git("init", "--bare", "--initial-branch=main", remote);
    await git("remote", "add", "origin", join(directory, "fetch.git"));
    await git("remote", "set-url", "--push", "origin", remote);
    await git("push", "--", remote, "main");
    const original = await git("rev-parse", "HEAD");
    if (outcome !== "created") await git("push", "--", remote, `HEAD:${ref}`);
    await git("commit", "--allow-empty", "-m", "new workspace commit");
    const head = await git("rev-parse", "HEAD");
    if (outcome === "rejected") await writeFile(join(remote, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    const command = commandRunner(scope.root, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
    const run = vi.fn<typeof command>(async (program, args, options) => {
      if (program === "gh") return { code: 0, stdout: args.includes("repos/fixture/repo/pulls") ?
        "[]" : JSON.stringify({ id: 42, fork: false, default_branch: "main" }) };
      if (args.join(" ") === "remote get-url --push --all origin") return { code: 0, stdout: pushUrl };
      return command(program, args.map(arg => arg === pushUrl ? remote : arg), options);
    });
    const service = await WorkspaceService.open(scope, state, { watch: false, createdBranch: true, lookupPr: noPr, run });
    services.push(service);
    const push = service.handle("git.push", {});
    if (outcome === "rejected") await expect(push).rejects.toMatchObject({ code: "GIT_COMMAND_FAILED" });
    else await expect(push).resolves.toMatchObject({ remoteRef: `origin/${branch}` });
    const proof = await git("config", "--local", "--list");
    if (outcome === "rejected") expect(proof).not.toContain("remote.origin.zerospublished");
    else {
      expect(proof).toContain(`remote.origin.zerospublished=${branch} `);
      await expect(service.handle("git.status", { checkFirstPushLocally: true }))
        .resolves.toMatchObject({ firstPushProbeNeeded: false });
    }
    const pushCommands = () => run.mock.calls.flatMap(([program, args]) => program === "git" && args[0] === "push" ? [args] : []);
    expect(pushCommands()).toEqual([["push", "--porcelain", "-u", "origin", `refs/heads/${branch}`]]);
    const metadata = JSON.parse(await readFile(join(state, "workspace.json"), "utf8"));
    if (outcome === "created") expect(metadata.publishedBranch).toEqual({ branch, repository: "fixture/repo", id: "42" });
    else expect(metadata).not.toHaveProperty("publishedBranch");

    await service.archiveBranch(outcome === "rejected" ? head : undefined);
    expect(await git("show-ref", "--verify", "--hash", `refs/zeros/archived/${branch}`)).toBe(head);
    const remoteBranch = await git("ls-remote", "--heads", "--", remote, ref);
    expect(remoteBranch).toBe(outcome === "created" ? "" : `${outcome === "updated" ? head : original}\t${ref}`);
    expect(pushCommands()).toHaveLength(outcome === "created" ? 2 : 1);
  },
);


it("keeps unconfirmed unpublished branches and restores the approved archived tip", async () => {
  const { scope, state, git } = await repositoryFixture();
  const service = await WorkspaceService.open(scope, state, { createdBranch: true, watch: false, lookupPr: noPr });
  services.push(service);
  await service.configure({ ...scope.workspace, behavior: { delete_branch_on_archive: true, archive_on_merge: true } });
  const head = await git("rev-parse", "HEAD");
  expect(await service.archiveStatus()).toMatchObject({ head, clean: true, published: false, deletesBranch: true });
  await service.archiveBranch();
  expect(await git("branch", "--show-current")).toBe(scope.workspace.branch);
  await service.archiveBranch(head);
  expect(await git("branch", "--list", scope.workspace.branch)).toBe("");
  const { prepareCheckout } = await import("../checkout");
  const resumed = await prepareCheckout(scope.workspace);
  expect(await git("rev-parse", "HEAD")).toBe(head);
  expect(resumed.createdBranch).toBe(false);
  await resumed.refresh?.dispose();
});

it.each(["allowed", "fork", "default", "open-pr", "stacked-base", "auth-error", "push-error"])(
  "requires GitHub ownership and PR verification before remote archive cleanup (%s)", async reason => {
    const fixture = await repositoryFixture();
    const root = await realpath(fixture.root), branch = fixture.scope.workspace.branch;
    const repository = "fixture/repo", destination = "https://github.com/fixture/repo.git";
    const scope = new WorkspaceScope({ ...fixture.scope.workspace, checkoutPath: root,
      github: { repository, repositoryId: "42", previousRepositories: [] }, behavior: { delete_branch_on_archive: true } });
    await fixture.git("remote", "add", "origin", destination);
    const head = await fixture.git("rev-parse", "HEAD");
    const run = commandRunner(root, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
    const deletions: string[][] = [];
    const service = await WorkspaceService.open(scope, fixture.state, { watch: false, createdBranch: true,
      lookupPr: noPr, reportGithubCheckout: async () => {}, run: async (program, args, options) => {
        if (program === "gh") {
          if (reason === "auth-error") throw new Error("Authentication unavailable");
          const result = args.includes(`repos/${repository}/pulls`) ? (reason === "open-pr" || reason === "stacked-base" && args.includes(`base=${branch}`) ? [{ number: 1 }] : []) :
            { id: 42, fork: reason === "fork", default_branch: reason === "default" ? branch : "main" };
          return { code: 0, stdout: JSON.stringify(result) };
        }
        if (args[0] === "ls-remote") return { code: 0, stdout: `${head}\tHEAD\n` };
        if (args[0] === "push") {
          if (args.includes("--porcelain")) return { code: 0, stdout: `*\t${head}:refs/heads/${branch}\t[new branch]\n` };
          deletions.push(args);
          if (reason === "push-error") throw new Error("Remote changed");
          return { code: 0, stdout: "" };
        }
        return run(program, args, options);
      } });
    services.push(service);
    await service.handle("workspace.prepareGithub", { branch, baseBranch: "main" });
    const cleanup = service.archiveBranch();
    if (reason === "auth-error" || reason === "push-error") await expect(cleanup).rejects.toThrow();
    else await cleanup;
    expect(await fixture.git("rev-parse", `refs/zeros/archived/${branch}`)).toBe(head);
    const ref = `refs/heads/${branch}`;
    expect(deletions).toEqual(["allowed", "push-error"].includes(reason) ?
      [["push", `--force-with-lease=${ref}:${head}`, "--", destination, `:${ref}`]] : []);
  },
);
