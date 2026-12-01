import { checkP0 } from "./p0.mjs";

const providers = ["claude", "codex", "cursor"];
const repository = /^[a-zA-Z0-9_.-]{1,100}\/zd-fixture-1$/;
const modelId = /^[a-zA-Z0-9_.:/[\]-]{1,120}$/;
const workspaceId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const fullStages = [
  "pro_grant", "organization", "shared_workspace", "p0_counters", ...providers, "reconnect",
  "file_edit", "terminal", "commit", "push", "pr_open", "pr_close",
];

export async function runFullScenario({ id, target, gateway, desktop, cloudWorkspace, step, Unverified, report, signal }) {
  const context = { id, target };
  const check = (name, reason, probe) => step(name, reason, async () => {
    signal?.throwIfAborted();
    if (!probe) throw new Unverified();
    return probe();
  });
  try {
    await check("pro_grant", "owner_dev_pro_grant_unverified", desktop.proGrant);
    const organization = await check("organization", "synthetic_organization_join_unverified", desktop.organization);
    const fixture = await check("shared_workspace", "active_shared_workspace_unavailable", gateway.seedSharedWorkspace && (async () => {
      const seeded = await gateway.seedSharedWorkspace({ ...context, organizationId: organization.id, title: cloudWorkspace });
      if (!workspaceId.test(seeded?.workspaceId) || !repository.test(seeded.repository) ||
          !new RegExp(`^zd-${id}-[A-Za-z0-9_-]{1,60}$`).test(seeded.branch) ||
          typeof seeded.baseBranch !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.\/-]{0,100}$/.test(seeded.baseBranch) ||
          seeded.branch === seeded.baseBranch)
        throw new Unverified();
      const scope = { workspaceId: seeded.workspaceId, repository: seeded.repository, branch: seeded.branch, baseBranch: seeded.baseBranch };
      const workspace = await desktop.sharedWorkspace(organization, scope, cloudWorkspace);
      return { scope, models: seeded.models, workspace };
    }));
    await check("p0_counters", "p0_chat_budget_failed_or_unverified", desktop.measureP0 && (() =>
      checkP0({ desktop, gateway, context, workspace: fixture.workspace, report, Unverified }))).catch(() => {});
    const completed = [];
    for (const provider of providers) {
      if (provider === "cursor") {
        await check("reconnect", "shared_workspace_reconnect_unverified", () =>
          desktop.reconnect(organization, fixture.scope, cloudWorkspace, completed)).catch(() => {});
      }
      await check(provider, "provider_model_or_live_delta_unverified", async () => {
        const model = fixture.models?.[provider];
        if (typeof model !== "string" || !modelId.test(model)) throw new Unverified();
        completed.push(await desktop.stream(fixture.workspace, provider, model));
      }).catch(() => {});
    }
    for (const [name, action] of [
      ["file_edit", "editFile"], ["terminal", "terminal"], ["commit", "commit"],
      ["push", "push"], ["pr_open", "openPr"],
    ]) {
      if (!await check(name, `${name}_unverified`, desktop[action] && (async () => {
        await desktop[action](fixture);
        return true;
      })).catch(() => false)) break;
    }
  } finally {
    if (report.steps.push.status === "passed" && report.steps.pr_open.reason !== "prerequisite_not_completed") {
      // PR cleanup has to run even if the acceptance signal was cancelled.
      await step("pr_close", "fixture_pr_close_unverified", async () => {
        if (!desktop.closePr) throw new Unverified();
        await desktop.closePr();
      }).catch(() => {});
    }
  }
}
