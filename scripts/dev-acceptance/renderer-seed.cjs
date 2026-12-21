"use strict";

// Serialized into fixture A's renderer. Only product metadata crosses the private socket.
module.exports = async function seed(action, value, expectedUrl) {
  const { controlPlane, CONTROL_PLANE_URL } = await import("/apps/desktop/src/renderer/features/team/control-plane.ts");
  const { getActiveTeamId } = await import("/apps/desktop/src/renderer/features/team/active-team.ts");
  const match = /^https:\/\/dev-api\.zeros\.build\/p\/(zd-[a-z0-9]{8})\/[0-9a-f]{12}$/.exec(expectedUrl);
  const { organizationId, email, tester, models } = value;
  if (!match || CONTROL_PLANE_URL !== expectedUrl || !/^zd-test-[1-9][0-9]{0,29}@zeros\.build$/.test(email) ||
      !/^zeros-dev-tester-[12]$/.test(tester) || getActiveTeamId() !== organizationId) return null;
  const owner = async () => {
    const me = await controlPlane.me();
    return me.user.email === email && me.capabilities?.pro === true && me.organizations.some(org =>
      org.id === organizationId && org.role === "owner" && !org.isPersonal && org.workspaceCapabilities?.cloud &&
      org.seat !== "hold") && getActiveTeamId() === organizationId ? me.user.id : null;
  };
  const userId = await owner();
  if (!userId) return null;

  if (action === "fixture-ready") {
    const { refreshCloudWorkspace } = await import("/apps/desktop/src/renderer/state/cloud-workspace-catalog.ts");
    const doc = await refreshCloudWorkspace({ organizationId, workspaceId: value.workspaceId }, "harness");
    if (doc.id !== value.workspaceId || doc.organizationId !== organizationId || doc.ownerUserId !== userId ||
        doc.name !== value.title || doc.privateOwnerUserId || doc.placement !== "cloud" || doc.repositories?.length ||
        doc.sharing?.viewerRole !== "creator" || !["ready", "busy"].includes(doc.status) || !doc.capabilities.canWrite ||
        doc.capabilities.promptOutbox !== 1 || doc.capabilities.githubPullRequests !== 1 ||
        doc.repository.forge !== "github.com" || doc.repository.owner !== tester || doc.repository.name !== "zd-fixture-1" ||
        doc.github?.repositoryId !== value.repositoryId || !new RegExp("^" + match[1] + "-[a-f0-9]{32}$").test(doc.github?.branch) ||
        doc.github.baseBranch !== value.baseBranch || doc.github.branch === doc.github.baseBranch) return null;
    return { workspaceId: doc.id, repositoryId: doc.github.repositoryId, repository: tester + "/zd-fixture-1", branch: doc.github.branch, baseBranch: doc.github.baseBranch };
  }

  const github = await import("/apps/desktop/src/renderer/platform/cloud-github-connection.ts");
  const status = await github.readCloudGithubConnection(userId, organizationId);
  if (status.fixtureOnly !== true || !status.appAvailable || status.methods.pat?.configured) return null;
  const app = status.methods["github-app"];
  if (action === "tester-start") {
    if (status.selectedMethod || app.configured || await owner() !== userId) return null;
    const { shellOpenUrl } = await import("/apps/desktop/src/renderer/platform/app.ts");
    const started = await github.beginCloudGithubConnection(userId, organizationId, status.generation);
    await shellOpenUrl(started.url);
    return true;
  }
  if (status.selectedMethod !== "github-app" || app.login !== tester || !app.configured || app.health !== "connected") return null;
  const page = await github.readSelectedCloudRepositories(userId, organizationId, status.generation);
  const matches = page.repositories.filter(repo => repo.owner === tester && repo.name === "zd-fixture-1");
  if (page.generation !== status.generation || !page.complete || page.nextPage !== null || matches.length !== 1 || !matches[0].private) return null;
  const repo = matches[0];
  const repository = { id: repo.id, generation: status.generation, baseBranch: repo.defaultBranch };
  if (action === "tester-ready") return repository;
  if (value.repositoryId !== repo.id || value.generation !== status.generation || value.baseBranch !== repo.defaultBranch) return null;

  const { readCloudOrganizationConnections } = await import("/apps/desktop/src/renderer/features/settings/cloud-provider-connection.ts");
  const { credentials, connections } = await readCloudOrganizationConnections(organizationId);
  if (action === "before-registration") return credentials.length === 0 && connections.length === 0;
  const selected = [];
  for (const provider of ["claude", "codex", "cursor"]) {
    const current = connections.filter(row => row.provider === provider);
    if (current.length !== 1) return null;
    const connection = current[0];
    const key = credentials.find(row => row.id === connection.credentialId);
    if (!key || key.revoked || key.kind !== provider + "-api-key" || !connection.connected ||
        connection.health?.status !== "ready" || connection.health.credentialRevision !== key.revision ||
        !connection.allModels || !connection.models.includes(models[provider])) return null;
    selected.push([key.id, connection.revision, key.revision, connection.health.materialVersion]);
  }
  if (action === "provider-ready") return selected;
  if (action !== "fixture-create" || JSON.stringify(selected) !== JSON.stringify(value.selection) ||
      !value.title?.trim() || value.title.length > 200 || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value.idempotencyKey)) return null;
  const { createCloudWorkspaceWithPending } = await import("/apps/desktop/src/renderer/state/cloud-workspace-create.ts");
  if (await owner() !== userId) return null;
  const doc = await createCloudWorkspaceWithPending({ organizationId, name: value.title, repository: { owner: tester, name: repo.name },
    baseBranch: repo.defaultBranch, idempotencyKey: value.idempotencyKey }, "code");
  return doc.organizationId === organizationId && doc.ownerUserId === userId && doc.placement === "cloud" &&
    doc.name === value.title && doc.repository.owner === tester && doc.repository.name === repo.name ? { workspaceId: doc.id } : null;
};
