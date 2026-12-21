import { checkP0 } from "./p0.mjs";

const providers = ["claude", "codex", "cursor"];
const repository = /^zeros-dev-tester-[12]\/zd-fixture-1$/;
const modelId = /^[a-zA-Z0-9_.:/[\]-]{1,120}$/;
const workspaceId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const fullStages = [
  "admission", "pro_grant", "organization", "github", "owner_confirmation", "models", "shared_workspace", "p0_counters", ...providers, "reconnect",
  "file_edit", "terminal", "commit", "push", "pr_open", "pr_close", "agent_cost",
];

export async function runFullScenario({ id, target, gateway, desktop, cloudWorkspace, step, Unverified, report, signal, generation, commit, current }) {
  const context = { id, target, generation, commit, current, signal };
  const check = (name, reason, probe) => step(name, reason, async () => {
    signal?.throwIfAborted();
    if (!probe) throw new Unverified();
    return probe();
  });
  try {
    await check("pro_grant", "owner_dev_pro_grant_unverified", gateway.grantPro && desktop.proGrant && (async () => {
      await gateway.grantPro(context);
      await desktop.proGrant();
    }));
    const organization = await check("organization", "synthetic_organization_join_unverified", desktop.organization && (async () => {
      await current?.();
      return desktop.organization();
    }));
    const fixture = await check("shared_workspace", "active_shared_workspace_unavailable", gateway.seedSharedWorkspace && (async () => {
      const seeded = await gateway.seedSharedWorkspace({ ...context, organizationId: organization.id, title: cloudWorkspace, desktop, check });
      if (!workspaceId.test(seeded?.workspaceId) || !repository.test(seeded.repository) || !/^[1-9][0-9]*$/.test(seeded.repositoryId) ||
          !new RegExp(`^zd-${id}-[a-f0-9]{32}$`).test(seeded.branch) ||
          typeof seeded.baseBranch !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,100}$/.test(seeded.baseBranch) ||
          seeded.branch === seeded.baseBranch)
        throw new Unverified();
      const scope = { workspaceId: seeded.workspaceId, repository: seeded.repository, repositoryId: seeded.repositoryId, branch: seeded.branch, baseBranch: seeded.baseBranch };
      await current?.();
      const workspace = await desktop.sharedWorkspace(organization, scope, cloudWorkspace);
      return { scope, models: seeded.models, workspace };
    }));
    await check("p0_counters", "p0_chat_budget_failed_or_unverified", desktop.measureP0 && (() =>
      checkP0({ desktop, workspace: fixture.workspace, report, Unverified }))).catch(() => {});
    const completed = [];
    for (const provider of providers) {
      if (provider === "cursor") {
        await check("reconnect", "shared_workspace_reconnect_unverified", async () => {
          await current?.();
          return desktop.reconnect(organization, fixture.scope, cloudWorkspace, completed);
        }).catch(() => {});
      }
      await check(provider, "provider_model_or_live_delta_unverified", async () => {
        const model = fixture.models?.[provider];
        if (typeof model !== "string" || !modelId.test(model)) throw new Unverified();
        await current?.();
        completed.push(await desktop.stream(fixture.workspace, provider, model, current));
      }).catch(() => {});
    }
    await check("agent_cost", "workspace_agent_cost_unavailable", desktop.cost && (async () => {
      await current();
      const cost = await desktop.cost(fixture.workspace);
      if (!Number.isFinite(cost?.totalUsd) || cost.totalUsd < 0 || typeof cost.estimated !== "boolean") throw new Unverified();
      report.receipts = { ...report.receipts, agentCost: { totalUsd: cost.totalUsd, estimated: cost.estimated } };
    })).catch(() => {});
    for (const [name, action] of [
      ["file_edit", "editFile"], ["terminal", "terminal"], ["commit", "commit"],
      ["push", "push"], ["pr_open", "openPr"],
    ]) {
      if (!await check(name, `${name}_unverified`, desktop[action] && (async () => {
        await current?.();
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
