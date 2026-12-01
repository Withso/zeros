const providers = ["claude", "codex", "cursor"];
const repository = /^[a-zA-Z0-9_.-]{1,100}\/zd-fixture-1$/;
const modelId = /^[a-zA-Z0-9_.:/[\]-]{1,120}$/;
const workspaceId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const fullStages = [
  "organization", "shared_workspace", ...providers, "reconnect",
  "file_edit", "terminal", "commit", "push", "pr_open", "pr_close", "p0_counters",
];

export async function runFullScenario({ id, target, gateway, desktop, cloudWorkspace, step, Unverified, report, signal }) {
  const context = { id, target };
  const check = (name, reason, probe) => step(name, reason, async () => {
    signal?.throwIfAborted();
    if (!probe) throw new Unverified();
    return probe();
  });
  let baseline;
  try {
    baseline = await gateway.p0Counters?.(context);
  } catch {
    // The final check reports missing baseline evidence.
  }
  try {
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
    await step("p0_counters", "p0_push_write_counters_unverified", async () => {
      if (!baseline || !gateway.p0Counters) throw new Unverified();
      const after = await gateway.p0Counters(context).catch(() => { throw new Unverified(); });
      const counters = Object.fromEntries(["alpha", "production"].map(environment => {
        const delta = {};
        for (const name of ["pushes", "writes"]) {
          const first = baseline[environment]?.[name];
          const last = after?.[environment]?.[name];
          if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || last < first)
            throw new Unverified();
          delta[name] = last - first;
        }
        return [environment, delta];
      }));
      report.receipts = { ...report.receipts, p0: counters };
      if (Object.values(counters).some(({ pushes, writes }) => pushes !== 0 || writes !== 0))
        throw new Error("p0_counter_changed");
    }).catch(() => {});
  }
}
