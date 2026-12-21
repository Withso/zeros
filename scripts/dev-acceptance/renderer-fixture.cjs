"use strict";

async function fixtureAction(action, value) {
  const { getActiveBridge } = await import("/apps/desktop/src/renderer/platform/bridge/active-bridge.ts");
  const { cloudWorkspaceKey } = await import("/apps/desktop/src/renderer/platform/bridge/cloud-workspace-key.ts");
  const { cloudWorkspaceDocument } = await import("/apps/desktop/src/renderer/state/cloud-workspace-catalog.ts");
  const { getActiveWorkspaceFolder } = await import("/apps/desktop/src/renderer/state/active-workspace-folder.ts");
  const target = { workspaceId: value.workspaceId, organizationId: value.organizationId };
  const key = cloudWorkspaceKey(target);
  const doc = cloudWorkspaceDocument(target);
  const bridge = getActiveBridge();
  if (!bridge || getActiveWorkspaceFolder() !== key || !doc || doc.privateOwnerUserId || doc.repositories?.length ||
      !["ready", "busy"].includes(doc.status) || doc.sharing?.viewerRole !== "creator" || !doc.capabilities.canWrite ||
      doc.repository.forge !== "github.com" || `${doc.repository.owner}/${doc.repository.name}` !== value.repository ||
      !/^[1-9][0-9]*$/.test(value.repositoryId) || doc.github?.repositoryId !== value.repositoryId ||
      !/^zeros-dev-tester-[12]\/zd-fixture-1$/.test(value.repository) ||
      !/^zd-[a-z0-9]{8}-[a-f0-9]{32}$/.test(value.branch) || doc.github?.branch !== value.branch ||
      doc.github?.baseBranch !== value.baseBranch || value.branch === value.baseBranch ||
      !/^[0-9a-f]{24}$/.test(value.marker)) return null;
  const path = `zd-acceptance-${value.marker}.txt`;
  const content = `Zeros Dev fixture ${value.marker}\n`;
  const title = `Zeros Dev fixture ${value.marker}`;
  const git = await import("/apps/desktop/src/renderer/platform/bridge/workspace-bridge.ts");
  if (action === "file-edit") {
    const previous = await git.bridgeFileRead(bridge, key, path);
    if (previous.kind !== "error") return null;
    await git.bridgeFileWrite(bridge, key, path, content);
    const file = await git.bridgeFileRead(bridge, key, path);
    return file.kind === "text" && file.content === content;
  }
  if (action === "terminal") {
    const pty = await import("/apps/desktop/src/renderer/platform/bridge/pty-bridge.ts");
    const sessionId = globalThis.crypto.randomUUID();
    const token = globalThis.crypto.randomUUID();
    const receipt = `\n${token} 0\n`;
    let output = "", off = () => {}, timer;
    try {
      const session = await pty.bridgePtyCreate(bridge, { sessionId, cwd: key, cols: 200, rows: 24, ephemeral: true });
      if (!session) return null;
      const result = new Promise(resolve => {
        timer = setTimeout(() => resolve(false), 15_000);
        off = pty.subscribeBridgePtyData(bridge, data => {
          if (data.sessionId !== sessionId) return;
          output = (output + data.data.replaceAll("\r", "")).slice(-16_384);
          if (output.includes(receipt)) resolve(true);
        });
      });
      pty.bridgePtyWrite(bridge, { sessionId,
        data: `test "$(cat -- '${path}')" = '${content.trimEnd()}'; printf '\\n%s %s\\n' '${token}' "$?"\n` });
      return await result;
    } finally {
      clearTimeout(timer);
      off();
      pty.bridgePtyKill(bridge, { sessionId });
    }
  }
  if (action === "commit") {
    const commit = await git.bridgeGitCommit(bridge, { workspaceId: key, message: title, files: [path] });
    return commit.branch === value.branch && /^[a-f0-9]{40}$/.test(commit.sha) ? commit.sha : null;
  }
  if (!/^[a-f0-9]{40}$/.test(value.commit)) return null;
  if (action === "push") {
    const result = await git.workspaceOp(bridge, "workspace.prepareGithub", {
      workspaceId: key, branch: value.branch, baseBranch: value.baseBranch,
    }, 135_000);
    return result.branch === value.branch && result.baseBranch === value.baseBranch && result.headSha === value.commit;
  }
  const { requestCloudGithubPr, cloudGithubPrAuthority } = await import("/apps/desktop/src/renderer/platform/cloud-github-pr.ts");
  const current = await requestCloudGithubPr(target, "gh.prSync", {});
  const authority = cloudGithubPrAuthority(target);
  if (authority?.repository !== value.repository || authority.branch !== value.branch || authority.baseBranch !== value.baseBranch)
    return null;
  const expected = pr => pr?.headBranch === value.branch && pr?.headSha === value.commit && pr?.title === title &&
    Number.isSafeInteger(pr.number) && pr.number > 0;
  if (action === "pr-open") {
    if (current) return null;
    const pr = await git.bridgeGhPrCreate(bridge, { workspaceId: key, title, body: "Dev acceptance fixture.", draft: true });
    return expected(pr) && pr.state === "draft";
  }
  if (action === "pr-close" && expected(current)) {
    if (current.state === "closed") return true;
    const closed = await requestCloudGithubPr(target, "gh.prUpdate",
      { prNumber: current.number, headSha: current.headSha, baseSha: current.baseSha, state: "closed" });
    return expected(closed) && closed.state === "closed";
  }
  return null;
}

module.exports = fixtureAction;
