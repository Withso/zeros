import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CloudWorker } from "../worker";
import { commandRunner } from "../workspace/commands";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { CLIENT_A, FakeRelay, browserFrame, config } from "./worker-fixtures";

it.each(["before read", "during read", "unpublished"] as const)("distinguishes archive activity from unpublished work (%s)", async phase => {
  const { git, root, scope, state } = await repositoryFixture();
  const head = await git("rev-parse", "HEAD");
  await git("switch", "-C", scope.workspace.branch);
  if (phase !== "unpublished") await git("update-ref", `refs/remotes/origin/${scope.workspace.branch}`, head);
  const relay = Object.assign(new FakeRelay(), { localCommandsPending: 0 });
  const run = commandRunner(root);
  const worker = new CloudWorker({ directory: state, transport: relay, prepareCheckout: async () => {},
    workspaceServices: { watch: false, run: (program, args, options) => {
      if (phase === "during read" && program === "git" && args[0] === "rev-list") relay.localCommandsPending = 1;
      return run(program, args, options);
    } } });
  try {
    worker.start();
    await relay.receive({ ...config, workspace: { ...scope.workspace, behavior: { archive_on_merge: true } } });
    await relay.receive({ t: "open", clientId: CLIENT_A });
    if (phase === "before read") relay.localCommandsPending = 1;
    const frame = browserFrame("WORKSPACE_REQUEST", { op: "workspace.get", params: {
      workspaceId: scope.workspace.id, archiveCheck: true, mergedPullRequest: { head, branch: scope.workspace.branch },
    } });
    await relay.request(CLIENT_A, frame);
    const response = relay.response(frame.id);
    expect(response).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { archiveCheck: { eligible: false } } });
    expect((response as { result: { archiveCheck: { reason?: string } } }).result.archiveCheck.reason)
      .toBe(phase === "unpublished" ? undefined : "busy");
  } finally { await worker.dispose(); }
});

it.each(["keep", "later archive", "stale delete"] as const)("applies the %s decision at archive stop", async decision => {
  const { root, state, directory, git, scope } = await repositoryFixture();
  const branch = scope.workspace.branch;
  const bare = join(directory, "origin.git");
  await git("init", "--bare", bare);
  await git("remote", "add", "origin", bare);
  await git("commit", "--allow-empty", "-m", "unpublished");
  const head = await git("rev-parse", "HEAD");

  const relay = new FakeRelay();
  const worker = new CloudWorker({ directory: state, transport: relay, workspaceServices: { watch: false },
    prepareCheckout: async () => ({ createdBranch: true }) });
  async function check(params: Record<string, unknown> = {}) {
    const frame = browserFrame("WORKSPACE_REQUEST", { op: "workspace.get",
      params: { workspaceId: scope.workspace.id, archiveCheck: true, ...params } });
    await relay.request(CLIENT_A, frame);
    const response = relay.response(frame.id);
    expect(response).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { archiveCheck: { eligible: true } } });
    return (response as { result: { archiveCheck: { confirmation?: string } } }).result.archiveCheck.confirmation;
  }
  try {
    worker.start();
    await relay.receive({ ...config, workspace: { ...scope.workspace, checkoutPath: root, behavior: { delete_branch_on_archive: true } } });
    await relay.receive({ t: "open", clientId: CLIENT_A });
    const token = await check();
    expect(token).toEqual(expect.any(String));

    if (decision === "stale delete") {
      await git("commit", "--allow-empty", "-m", "another unpublished change");
      const next = await check({ confirmedUnpushedHead: token });
      expect(next).toEqual(expect.any(String));
      expect(next).not.toBe(token);
    } else {
      await git("push", "origin", branch);
      expect(await check({ keepBranch: true, confirmedUnpushedHead: token })).toBeUndefined();
      if (decision === "later archive") expect(await check()).toBeUndefined();
    }
    await relay.receive({ t: "stop", id: randomUUID(), archive: true });
    expect(await git("branch", "--list", "--format=%(refname:short)", branch)).toBe(decision === "later archive" ? "" : branch);
    if (decision === "keep") {
      expect(await git("rev-parse", `refs/heads/${branch}`)).toBe(head);
      expect(await git("--git-dir", bare, "rev-parse", `refs/heads/${branch}`)).toBe(head);
    }
  } finally { await worker.dispose(); }
});
