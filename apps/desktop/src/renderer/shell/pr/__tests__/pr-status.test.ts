// Priority matrix for the PR status island's single "current" state. The order
// (terminal PR states → local blockers → PR readiness) is the contract the UI
// depends on, so every branch is pinned here.
import { describe, it, expect } from "vitest";

import {
  claimPrIslandAction,
  deriveGitStatus,
  derivePrIslandState,
  isActionDisabledByIslandClaim,
  isActionGatedWhileAgentWorking,
  releasePrIslandAction,
  type PrIslandActionClaim,
  type PrStatusInputs,
} from "../pr-status";

const cleanStatus = {
  uncommitted: 0,
  conflicts: false,
  ahead: 0 as number | null,
  behind: 0 as number | null,
};

function base(overrides: Partial<PrStatusInputs> = {}): PrStatusInputs {
  return {
    prState: "ready",
    status: { ...cleanStatus },
    pr: null,
    checks: null,
    ...overrides,
  };
}

const readyPr = (
  mergeableState: string,
  isMergeable: boolean | null = true,
) => ({
  state: "ready" as const,
  mergeableState,
  isMergeable,
  mergedAt: null,
});

describe("derivePrIslandState — terminal PR states win over everything", () => {
  it("merged (via prState) → Continue + Archive, even with local conflicts", () => {
    const s = derivePrIslandState(
      base({ prState: "merged", status: { ...cleanStatus, conflicts: true } }),
    );
    expect(s.kind).toBe("merged");
    expect(s.tone).toBe("merged");
    expect(s.actions.map((a) => a.kind)).toEqual(["continue", "archive"]);
  });

  it("merged (via pr.mergedAt) is detected even if prState lags", () => {
    const s = derivePrIslandState(
      base({ prState: "ready", pr: { ...readyPr("clean"), mergedAt: 111 } }),
    );
    expect(s.kind).toBe("merged");
  });

  it("closed → red row with a single filled Archive", () => {
    const s = derivePrIslandState(base({ prState: "closed" }));
    expect(s.kind).toBe("closed");
    expect(s.tone).toBe("closed");
    expect(s.actions).toHaveLength(1);
    expect(s.actions[0].kind).toBe("archive");
    expect(s.actions[0].variant).toBe("primary");
  });

  it("merged Continue is a DIRECT action (new branch, same worktree)", () => {
    const s = derivePrIslandState(base({ prState: "merged" }));
    const cont = s.actions.find((a) => a.kind === "continue");
    expect(cont?.behavior).toBe("continue");
  });

  it("merged omits desktop-only Continue for browser/relay clients", () => {
    const s = derivePrIslandState(base({ prState: "merged" }), {
      allowContinue: false,
    });
    expect(s.actions.map((a) => a.kind)).toEqual(["archive"]);
  });
});

describe("derivePrIslandState — local blockers, in priority order", () => {
  it("conflicts beat uncommitted / ahead / behind", () => {
    const s = derivePrIslandState(
      base({
        status: { uncommitted: 5, conflicts: true, ahead: 3, behind: 2 },
      }),
    );
    expect(s.kind).toBe("merge-conflicts");
    expect(s.tone).toBe("warning");
    expect(s.actions[0].kind).toBe("resolve");
  });

  it("uncommitted beats ahead / behind — Commit & Push prompt", () => {
    const s = derivePrIslandState(
      base({
        status: { uncommitted: 11, conflicts: false, ahead: 1, behind: 1 },
      }),
    );
    expect(s.kind).toBe("uncommitted");
    expect(s.actions[0].kind).toBe("commit-and-push");
    expect(s.actions[0].label).toBe("Commit & Push");
    expect(s.actions[0].behavior).toBe("prompt");
  });

  it("ahead → Push (direct), with singular/plural label", () => {
    expect(
      derivePrIslandState(base({ status: { ...cleanStatus, ahead: 1 } })).label,
    ).toBe("Ahead by 1 commit");
    const s = derivePrIslandState(
      base({ status: { ...cleanStatus, ahead: 3 } }),
    );
    expect(s.label).toBe("Ahead by 3 commits");
    expect(s.actions[0].kind).toBe("push");
    expect(s.actions[0].behavior).toBe("push");
  });

  it("diverged → Pull/rebase before Push can be offered", () => {
    const s = derivePrIslandState(
      base({ status: { ...cleanStatus, ahead: 3, behind: 2 } }),
    );
    expect(s.kind).toBe("diverged");
    expect(s.label).toBe("3 ahead and 2 behind");
    expect(s.actions[0].kind).toBe("pull");
    expect(s.actions[0].behavior).toBe("pull");
  });

  it("behind → Pull (direct)", () => {
    const s = derivePrIslandState(
      base({ status: { ...cleanStatus, behind: 2 } }),
    );
    expect(s.kind).toBe("behind");
    expect(s.actions[0].kind).toBe("pull");
    expect(s.actions[0].behavior).toBe("pull");
  });

  it("null ahead/behind (no upstream) are treated as unknown, not blocking", () => {
    const s = derivePrIslandState(
      base({
        prState: "draft",
        status: { uncommitted: 0, conflicts: false, ahead: null, behind: null },
      }),
    );
    expect(s.kind).toBe("draft");
  });
});

describe("derivePrIslandState — draft", () => {
  it("draft prState → Ready for review (direct)", () => {
    const s = derivePrIslandState(base({ prState: "draft" }));
    expect(s.kind).toBe("draft");
    expect(s.actions[0].kind).toBe("ready-for-review");
    expect(s.actions[0].behavior).toBe("ready");
  });

  it("draft via mergeableState is also detected", () => {
    const s = derivePrIslandState(
      base({ prState: "ready", pr: readyPr("draft") }),
    );
    // pr.state 'ready' but mergeableState 'draft' → still draft label
    expect(s.kind).toBe("draft");
  });
});

describe("derivePrIslandState — open PR readiness (needs GitHub metadata)", () => {
  it.each(["clean", "unstable"])("keeps Merge available for a confirmed optional failure when GitHub is %s", (mergeableState) => {
    const state = derivePrIslandState(base({
      pr: readyPr(mergeableState),
      checks: { pending: 0, failed: 1, total: 2, checks: [
        { name: "build", status: "completed", conclusion: "success", required: true },
        { name: "lint", status: "completed", conclusion: "failure", required: false },
      ] },
    }));
    expect(state).toMatchObject({
      kind: "ready-to-merge",
      label: "Ready to merge",
      note: "1 optional check failed",
      actions: [{ kind: "merge" }],
    });
  });

  describe("with a check list the GitHub token can't read in full", () => {
    const rows = (...checks: Array<[name: string, conclusion: string | null]>) => ({
      total: checks.length,
      failed: checks.filter(([, conclusion]) => conclusion === "failure").length,
      pending: checks.filter(([, conclusion]) => conclusion === null).length,
      checks: checks.map(([name, conclusion]) => ({ name, status: conclusion ? "completed" : "in_progress", conclusion, required: false })),
    });
    const partial = (checks: ReturnType<typeof rows>, unseen: string[] = []) => ({ ...checks, partial: { unseen } });
    const seen = rows(["build", "success"]);

    it("keeps Merge, and says so when GitHub knows of a check that hasn't passed", () => {
      const clean = derivePrIslandState(base({ pr: readyPr("clean"), checks: partial(seen) }));
      expect(clean).toMatchObject({ kind: "ready-to-merge", actions: [{ kind: "merge" }] });
      expect(clean).not.toHaveProperty("note");
      expect(derivePrIslandState(base({ pr: readyPr("clean"), checks: partial(rows()) })).kind).toBe("ready-to-merge");
      expect(derivePrIslandState(base({ pr: readyPr("unstable"), checks: partial(seen) }))).toMatchObject({
        kind: "ready-to-merge", note: "a check hasn't passed", actions: [{ kind: "merge" }],
      });
      expect(derivePrIslandState(base({ pr: readyPr("unstable"), checks: partial(rows(["lint", "failure"])) })))
        .toMatchObject({ kind: "ready-to-merge", note: "1 optional check failed · some checks may be missing" });
    });

    it("names the required checks it can't see while GitHub blocks Merge, and still offers auto-merge", () => {
      const pr = { ...readyPr("blocked"), canEnableAutoMerge: true };
      const checks = partial(seen, ["ci-ok", "e2e", "preview"]);
      expect(derivePrIslandState(base({ pr, checks }))).toMatchObject({ kind: "blocked", note: "ci-ok, e2e +1 not shown", actions: [] });
      expect(derivePrIslandState(base({ pr, checks }), { autoMerge: true }).actions.map((a) => a.kind)).toEqual(["merge-when-ready"]);
      expect(derivePrIslandState(base({ pr, checks: partial(seen) }), { autoMerge: true })).toMatchObject({ kind: "blocked", actions: [{ kind: "merge-when-ready" }] });
    });

    it("lets GitHub's verdict hold Merge when every check must pass", () => {
      const options = { waitForAllChecks: true, autoMerge: true };
      expect(derivePrIslandState(base({ pr: readyPr("clean"), checks: partial(seen) }), options).kind).toBe("ready-to-merge");
      expect(derivePrIslandState(base({ pr: readyPr("unstable"), checks: partial(seen) }), options)).toMatchObject({
        kind: "checks-unseen", label: "A check hasn't passed", tone: "neutral", actions: [{ kind: "show-checks" }],
      });
      expect(derivePrIslandState(base({ pr: readyPr("unstable"), checks: partial(rows(["lint", "failure"])) }), options))
        .toMatchObject({ kind: "unable-to-merge", label: "1/1 check failed" });
      // An optional check it can't see may still run, and auto-merge would not wait for it.
      const blocked = { ...readyPr("blocked"), canEnableAutoMerge: true };
      expect(derivePrIslandState(base({ pr: blocked, checks: partial(seen, ["ci-ok"]) }), options).actions).toEqual([]);
    });
  });

  describe("with Wait for every check", () => {
    const optionalFailed = { pending: 0, failed: 1, total: 2, checks: [
      { name: "build", status: "completed", conclusion: "success", required: true },
      { name: "lint", status: "completed", conclusion: "failure", required: false },
    ] };
    const optionalRunning = { pending: 1, failed: 0, total: 2, checks: [
      { name: "build", status: "completed", conclusion: "success", required: true },
      { name: "preview", status: "in_progress", conclusion: null, required: false },
    ] };

    it.each(["clean", "unstable"])("holds Merge for a failed optional check when GitHub is %s", (mergeableState) => {
      expect(derivePrIslandState(base({ pr: readyPr(mergeableState), checks: optionalFailed }), { waitForAllChecks: true }))
        .toMatchObject({ kind: "unable-to-merge", label: "1/2 checks failed", actions: [{ kind: "show-checks" }] });
    });

    it("holds Merge while an optional check still runs", () => {
      expect(derivePrIslandState(base({ pr: readyPr("unstable"), checks: optionalRunning }), { waitForAllChecks: true }))
        .toMatchObject({ kind: "checks-pending", label: "1 check pending…", actions: [] });
    });

    it("keeps today's behaviour when off", () => {
      expect(derivePrIslandState(base({ pr: readyPr("unstable"), checks: optionalRunning })).kind).toBe("ready-to-merge");
      expect(derivePrIslandState(base({ pr: readyPr("clean"), checks: optionalFailed }), { waitForAllChecks: false }).kind)
        .toBe("ready-to-merge");
    });

    it("still offers Merge once every check passed", () => {
      expect(derivePrIslandState(base({ pr: readyPr("clean"), checks: { pending: 0, failed: 0, total: 3 } }), { waitForAllChecks: true }).kind)
        .toBe("ready-to-merge");
    });
  });

  it("keeps Merge available on unstable PRs whose optional check was cancelled", () => {
    const state = derivePrIslandState(base({
      pr: readyPr("unstable"),
      checks: { pending: 0, failed: 1, total: 1, checks: [
        { name: "preview", status: "completed", conclusion: "cancelled", required: false },
      ] },
    }));
    expect(state).toMatchObject({ kind: "ready-to-merge", note: "1 optional check cancelled" });
  });

  it("reports an unclassified failure without calling it optional", () => {
    expect(derivePrIslandState(base({
      pr: readyPr("unstable"),
      checks: { pending: 0, failed: 1, total: 1, checks: [
        { name: "lint", status: "completed", conclusion: "failure" },
      ] },
    }))).toMatchObject({ kind: "ready-to-merge", note: "1 check failed" });
  });

  it.each(["clean", "unstable"])("does not offer Merge for a known required failure when GitHub is %s", (mergeableState) => {
    const state = derivePrIslandState(base({
      pr: readyPr(mergeableState),
      checks: { pending: 0, failed: 1, total: 1, checks: [
        { name: "build", status: "completed", conclusion: "failure", required: true },
      ] },
    }));
    expect(state).toMatchObject({ kind: "unable-to-merge", actions: [{ kind: "show-checks" }] });
  });

  it("keeps the Ready to merge row and supplies the disabled reason when GitHub denies write access", () => {
    const state = derivePrIslandState(base({
      pr: { ...readyPr("clean"), canMerge: false, url: "https://github.com/example/repo/pull/42" },
    }));
    expect(state).toMatchObject({
      kind: "ready-to-merge",
      actions: [{ kind: "merge", disabledReason: "You don't have permission to merge in example/repo" }],
    });
  });

  it("no live pr yet → calm 'PR open' placeholder, no buttons", () => {
    const s = derivePrIslandState(base({ pr: null }));
    expect(s.kind).toBe("pr-open");
    expect(s.actions).toHaveLength(0);
  });

  it("checks pending → count label, no button", () => {
    const s = derivePrIslandState(
      base({
        pr: readyPr("unknown"),
        checks: { pending: 2, failed: 0, total: 5 },
      }),
    );
    expect(s.kind).toBe("checks-pending");
    expect(s.label).toBe("2 checks pending…");
    expect(s.actions).toHaveLength(0);
  });

  it("clean + mergeable + no failures → Ready to merge (Merge)", () => {
    const s = derivePrIslandState(
      base({
        pr: readyPr("clean"),
        checks: { pending: 0, failed: 0, total: 4 },
      }),
    );
    expect(s.kind).toBe("ready-to-merge");
    expect(s.tone).toBe("success");
    expect(s.actions[0].kind).toBe("merge");
    expect(s.actions[0].behavior).toBe("merge");
  });

  it("mergeableState blocked → Blocked, no button", () => {
    const s = derivePrIslandState(base({ pr: readyPr("blocked") }));
    expect(s.kind).toBe("blocked");
    expect(s.actions).toHaveLength(0);
  });

  it("mergeableState behind → Require-up-to-date → update from base", () => {
    const s = derivePrIslandState(base({ pr: readyPr("behind") }));
    expect(s.kind).toBe("behind-base");
    expect(s.label).toBe("Require branch to be up to date");
    expect(s.actions[0].kind).toBe("update-from-base");
    expect(s.actions[0].behavior).toBe("prompt");
  });

  it("mergeableState behind with a compare count → '( N commits behind )'", () => {
    expect(
      derivePrIslandState(base({ pr: { ...readyPr("behind"), behindBy: 4 } }))
        .label,
    ).toBe("Require branch to be up to date ( 4 commits behind )");
    expect(
      derivePrIslandState(base({ pr: { ...readyPr("behind"), behindBy: 1 } }))
        .label,
    ).toBe("Require branch to be up to date ( 1 commit behind )");
  });

  it("keeps Merge available when unstable and GitHub confirms mergeability without a check rollup", () => {
    const s = derivePrIslandState(base({ pr: readyPr("unstable") }));
    expect(s.kind).toBe("ready-to-merge");
    expect(s.actions[0].kind).toBe("merge");
  });

  it("clean but failed checks → 'N/M checks failed' (not Ready)", () => {
    const s = derivePrIslandState(
      base({
        pr: readyPr("clean"),
        checks: { pending: 0, failed: 1, total: 3 },
      }),
    );
    expect(s.kind).toBe("unable-to-merge");
    expect(s.label).toBe("1/3 checks failed");
  });

  it("unstable with unconfirmed mergeability keeps the generic Unable-to-merge label", () => {
    const s = derivePrIslandState(base({
      pr: { ...readyPr("unstable"), isMergeable: null },
    }));
    expect(s.label).toBe("Unable to merge");
  });

  it("a required failure wins over concurrently-pending checks", () => {
    const s = derivePrIslandState(
      base({
        pr: readyPr("unstable"),
        checks: { pending: 1, failed: 1, total: 3, checks: [
          { name: "build", status: "completed", conclusion: "failure", required: true },
        ] },
      }),
    );
    expect(s.kind).toBe("unable-to-merge");
    expect(s.actions[0].kind).toBe("show-checks");
  });

  it("has_hooks (mergeable, repo has pre-receive hooks) → Ready to merge, not stuck Checking", () => {
    const s = derivePrIslandState(
      base({
        pr: readyPr("has_hooks"),
        checks: { pending: 0, failed: 0, total: 2 },
      }),
    );
    expect(s.kind).toBe("ready-to-merge");
    expect(s.actions[0].kind).toBe("merge");
  });

  it("mergeableState dirty → Merge conflicts → Resolve", () => {
    const s = derivePrIslandState(base({ pr: readyPr("dirty") }));
    expect(s.kind).toBe("merge-conflicts");
    expect(s.actions[0].kind).toBe("resolve");
  });

  it("unknown mergeable state → Checking…, no button", () => {
    const s = derivePrIslandState(base({ pr: readyPr("unknown") }));
    expect(s.kind).toBe("checking");
    expect(s.actions).toHaveLength(0);
  });
});

describe("isActionGatedWhileAgentWorking — actions parked mid-turn", () => {
  const stateFor = (input: Partial<PrStatusInputs>) =>
    derivePrIslandState(base(input));

  it("prompt actions are gated (they'd queue behind the in-flight turn)", () => {
    const commitPush = stateFor({
      status: { ...cleanStatus, uncommitted: 3 },
    }).actions[0];
    expect(commitPush.behavior).toBe("prompt");
    expect(isActionGatedWhileAgentWorking(commitPush)).toBe(true);
  });

  it("merge is gated (could ship a half-pushed branch)", () => {
    const merge = stateFor({
      pr: readyPr("clean"),
      checks: { pending: 0, failed: 0, total: 1 },
    }).actions[0];
    expect(merge.behavior).toBe("merge");
    expect(isActionGatedWhileAgentWorking(merge)).toBe(true);
  });

  it("direct branch actions (push / pull / continue) are gated too", () => {
    const push = stateFor({ status: { ...cleanStatus, ahead: 2 } }).actions[0];
    expect(isActionGatedWhileAgentWorking(push)).toBe(true);
    const pull = stateFor({ status: { ...cleanStatus, behind: 2 } }).actions[0];
    expect(isActionGatedWhileAgentWorking(pull)).toBe(true);
    const cont = stateFor({ prState: "merged" }).actions[0];
    expect(cont.behavior).toBe("continue");
    expect(isActionGatedWhileAgentWorking(cont)).toBe(true);
  });

  it("keeps Ready for review available during an agent turn, including one started by the island", () => {
    const ready = stateFor({ prState: "draft" }).actions[0];
    expect(isActionGatedWhileAgentWorking(ready)).toBe(false);
    expect(isActionDisabledByIslandClaim("prompt", ready)).toBe(false);
    expect(isActionDisabledByIslandClaim("push", ready)).toBe(true);
  });

  it("archive and show-checks stay available", () => {
    const archive = stateFor({ prState: "closed" }).actions[0];
    expect(archive.behavior).toBe("archive");
    expect(isActionGatedWhileAgentWorking(archive)).toBe(false);

    const showChecks = stateFor({
      pr: { ...readyPr("unstable"), isMergeable: false },
    }).actions[0];
    expect(showChecks.behavior).toBe("show-checks");
    expect(isActionGatedWhileAgentWorking(showChecks)).toBe(false);
  });
});

describe("PR island action single-flight claim", () => {
  it("rejects a second click synchronously and only the owner can release it", () => {
    const claim: { current: PrIslandActionClaim | null } = { current: null };
    const prompt = claimPrIslandAction(claim, {
      kind: "commit-and-push",
      behavior: "prompt",
    });

    expect(prompt).not.toBeNull();
    expect(
      claimPrIslandAction(claim, {
        kind: "commit-and-push",
        behavior: "prompt",
      }),
    ).toBeNull();
    expect(
      claimPrIslandAction(claim, { kind: "push", behavior: "push" }),
    ).toBeNull();

    releasePrIslandAction(claim, { kind: "push", behavior: "push" });
    expect(claim.current).toBe(prompt);
    releasePrIslandAction(claim, prompt!);
    expect(claim.current).toBeNull();
    expect(
      claimPrIslandAction(claim, { kind: "push", behavior: "push" }),
    ).not.toBeNull();
  });

  it("lets Archive take ownership from a prompt without a stale settle unlocking it", () => {
    const claim: { current: PrIslandActionClaim | null } = { current: null };
    const prompt = claimPrIslandAction(claim, {
      kind: "commit-and-push",
      behavior: "prompt",
    });
    const archive = claimPrIslandAction(claim, {
      kind: "archive",
      behavior: "archive",
    });

    expect(prompt).not.toBeNull();
    expect(archive).not.toBeNull();
    expect(claim.current).toBe(archive);

    releasePrIslandAction(claim, prompt!);
    expect(claim.current).toBe(archive);
    releasePrIslandAction(claim, archive!);
    expect(claim.current).toBeNull();
  });

  it("does not let Archive replace a direct worktree mutation", () => {
    const claim: { current: PrIslandActionClaim | null } = { current: null };
    const push = claimPrIslandAction(claim, {
      kind: "push",
      behavior: "push",
    });

    expect(push).not.toBeNull();
    expect(
      claimPrIslandAction(claim, {
        kind: "archive",
        behavior: "archive",
      }),
    ).toBeNull();
    expect(claim.current).toBe(push);
  });

  it("keeps navigation and archive available during a long-lived prompt claim", () => {
    const archive = derivePrIslandState(base({ prState: "closed" })).actions[0];
    const showChecks = derivePrIslandState(base({ pr: { ...readyPr("unstable"), isMergeable: false } }))
      .actions[0];
    const merge = derivePrIslandState(
      base({
        pr: readyPr("clean"),
        checks: { pending: 0, failed: 0, total: 1 },
      }),
    ).actions[0];

    expect(isActionDisabledByIslandClaim("prompt", archive)).toBe(false);
    expect(isActionDisabledByIslandClaim("prompt", showChecks)).toBe(false);
    expect(isActionDisabledByIslandClaim("prompt", merge)).toBe(true);
  });

  it("keeps Show checks navigable but blocks Archive during a direct mutation", () => {
    const archive = derivePrIslandState(base({ prState: "closed" })).actions[0];
    const showChecks = derivePrIslandState(base({ pr: { ...readyPr("unstable"), isMergeable: false } }))
      .actions[0];

    expect(isActionDisabledByIslandClaim("push", showChecks)).toBe(false);
    expect(isActionDisabledByIslandClaim("push", archive)).toBe(true);
  });
});

// Review's Overview splits the island: the branch on this machine is Git
// status; the pull request on GitHub is PR status (plans.md §1.4).
describe("deriveGitStatus — the local half of the island", () => {
  it("keeps every local blocker and its one action", () => {
    const cases: [Partial<PrStatusInputs["status"]>, string, string][] = [
      [{ conflicts: true }, "merge-conflicts", "resolve"],
      [{ uncommitted: 2 }, "uncommitted", "commit-and-push"],
      [{ ahead: 1, behind: 2 }, "diverged", "pull"],
      [{ ahead: 3 }, "ahead", "push"],
      [{ behind: 1 }, "behind", "pull"],
    ];
    for (const [status, kind, action] of cases) {
      const s = deriveGitStatus(base({ status: { ...cleanStatus, ...status }, pr: readyPr("clean") }));
      expect([s.kind, s.actions.map((a) => a.kind)]).toEqual([kind, [action]]);
    }
  });

  it("owns the branch's place against its base, not the PR's verdict", () => {
    const behind = deriveGitStatus(base({ pr: { ...readyPr("behind"), behindBy: 4 } }));
    expect([behind.kind, behind.actions.map((a) => a.kind)]).toEqual(["behind-base", ["update-from-base"]]);
    expect(behind.label).toBe("4 commits behind the base branch");
    const dirty = deriveGitStatus(base({ pr: readyPr("dirty", false) }));
    expect([dirty.kind, dirty.actions.map((a) => a.kind)]).toEqual(["merge-conflicts", ["resolve"]]);
    for (const pr of [readyPr("clean"), readyPr("blocked"), readyPr("unstable"), null]) {
      const s = deriveGitStatus(base({ pr, checks: { pending: 0, failed: 2, total: 3 } }));
      expect([s.kind, s.label, s.tone, s.actions]).toEqual(["up-to-date", "Branch is up to date", "success", []]);
    }
  });

  it("still reports the branch on a merged or draft pull request", () => {
    expect(deriveGitStatus(base({ prState: "merged", status: { ...cleanStatus, ahead: 1 } })).kind).toBe("ahead");
    expect(deriveGitStatus(base({ prState: "draft" })).kind).toBe("up-to-date");
  });
});

describe("derivePrIslandState — waiting states", () => {
  it.each([
    ["an environment approval", { status: "waiting", conclusion: null }],
    ["an outside contributor's workflow", { status: "completed", conclusion: "action_required" }],
  ])("says checks wait for approval for %s, not failed or running", (_case, run) => {
    // Engines count `action_required` as failed and `waiting` as pending; the rows decide.
    const failedByEngine = run.conclusion === "action_required" ? 1 : 0;
    const state = derivePrIslandState(base({
      pr: readyPr("blocked", null),
      checks: { pending: 1 - failedByEngine, failed: failedByEngine, total: 2, checks: [
        { name: "build", status: "completed", conclusion: "success", required: true },
        { name: "deploy", ...run, required: true },
      ] },
    }));
    expect(state).toMatchObject({
      kind: "checks-waiting",
      label: "1 check waiting for approval",
      tone: "neutral",
      actions: [{ kind: "show-checks" }],
    });
  });

  it("keeps a real failure ahead of a check waiting for approval", () => {
    expect(derivePrIslandState(base({
      pr: readyPr("blocked", null),
      checks: { pending: 1, failed: 1, total: 2, checks: [
        { name: "lint", status: "completed", conclusion: "failure", required: true },
        { name: "deploy", status: "waiting", conclusion: null, required: true },
      ] },
    }))).toMatchObject({ kind: "unable-to-merge", label: "1/2 checks failed" });
  });

  it("does not offer Merge while a required check waits for approval", () => {
    expect(derivePrIslandState(base({
      pr: readyPr("unstable"),
      checks: { pending: 1, failed: 0, total: 1, checks: [
        { name: "deploy", status: "waiting", conclusion: null, required: true },
      ] },
    })).kind).toBe("checks-waiting");
  });

  it("puts a queued PR above ready to merge and hides Merge", () => {
    const state = derivePrIslandState(base({
      pr: { ...readyPr("clean"), mergeQueue: { position: 3 } },
      checks: { pending: 0, failed: 0, total: 2 },
    }));
    expect(state).toEqual({
      kind: "merge-queue",
      label: "In merge queue",
      note: "position 3",
      tone: "neutral",
      actions: [],
    });
  });

  it("shows a queued PR without a position, and keeps local blockers first", () => {
    expect(derivePrIslandState(base({
      pr: { ...readyPr("blocked"), mergeQueue: { position: null } },
      checks: { pending: 0, failed: 1, total: 1 },
    }))).toMatchObject({ kind: "merge-queue", label: "In merge queue", actions: [] });
    expect(derivePrIslandState(base({
      status: { ...cleanStatus, ahead: 1 },
      pr: { ...readyPr("clean"), mergeQueue: { position: 1 } },
    })).kind).toBe("ahead");
    expect(derivePrIslandState(base({
      pr: { ...readyPr("clean"), mergeQueue: null },
    })).kind).toBe("ready-to-merge");
  });

  it("says Waiting for review with the requested reviewers when a review is required", () => {
    const people = (...logins: string[]) => logins.map((login) => ({ login, avatarUrl: null }));
    const waiting = (requestedReviewers: { login: string; avatarUrl: string | null }[]) =>
      derivePrIslandState(base({
        pr: { ...readyPr("blocked", null), reviewDecision: "review_required", requestedReviewers },
        checks: { pending: 0, failed: 0, total: 1 },
      }));
    expect(waiting(people("priya-shah", "sam-lee"))).toEqual({
      kind: "review-required",
      label: "Waiting for review",
      note: "priya-shah, sam-lee",
      tone: "neutral",
      actions: [],
    });
    expect(waiting(people("a", "b", "c", "d")).note).toBe("a, b +2");
    expect(waiting([])).not.toHaveProperty("note");
  });

  it("keeps the generic blocked label for other requirements and running checks ahead of review", () => {
    expect(derivePrIslandState(base({
      pr: { ...readyPr("blocked", null), reviewDecision: "approved" },
    })).label).toBe("Blocked from merging");
    expect(derivePrIslandState(base({
      pr: { ...readyPr("blocked", null), reviewDecision: "review_required" },
      checks: { pending: 1, failed: 0, total: 1 },
    })).kind).toBe("checks-pending");
  });
});

describe("derivePrIslandState — auto-merge", () => {
  const requiredRunning = {
    pending: 1, failed: 0, total: 2,
    checks: [
      { name: "test", status: "in_progress", conclusion: null, required: true },
      { name: "lint", status: "completed", conclusion: "success", required: false },
    ],
  };
  const optionalRunning = {
    pending: 2, failed: 0, total: 2,
    checks: [
      { name: "test", status: "in_progress", conclusion: null, required: true },
      { name: "preview", status: "in_progress", conclusion: null, required: false },
    ],
  };
  const blocked = { ...readyPr("blocked"), canEnableAutoMerge: true };

  it("offers Auto-merge while required checks run, when the setting is on and GitHub allows it", () => {
    const s = derivePrIslandState(base({ pr: blocked, checks: requiredRunning }), { autoMerge: true });
    expect(s.kind).toBe("checks-pending");
    expect(s.actions.map((a) => [a.kind, a.behavior, a.label])).toEqual([["merge-when-ready", "auto-merge", "Auto-merge"]]);
  });

  it("offers nothing new with the setting off, where GitHub refuses it, or on a backend that does not report it", () => {
    expect(derivePrIslandState(base({ pr: blocked, checks: requiredRunning })).actions).toEqual([]);
    expect(derivePrIslandState(base({ pr: { ...blocked, canEnableAutoMerge: false }, checks: requiredRunning }), { autoMerge: true }).actions)
      .toEqual([]);
    expect(derivePrIslandState(base({ pr: readyPr("blocked"), checks: requiredRunning }), { autoMerge: true }).actions).toEqual([]);
  });

  it.each(["review_required", null] as const)("offers Auto-merge while blocked with decision %s", reviewDecision => {
    const input = base({ pr: { ...blocked, reviewDecision } });
    expect(derivePrIslandState(input, { autoMerge: true }).actions).toMatchObject([{ label: "Auto-merge" }]);
    expect(derivePrIslandState(input).actions).toEqual([]);
  });

  it.each([
    ["requested changes", { reviewDecision: "changes_requested" }],
    ["conflicts", { mergeableState: "dirty" }],
    ["a merge queue entry", { mergeQueue: { position: 1 } }],
    ["a repository without auto-merge", { canEnableAutoMerge: false }],
    ["an older engine", { canEnableAutoMerge: undefined }],
  ] as const)("hides Auto-merge for %s even while checks run", (_reason, patch) => {
    for (const checks of [requiredRunning, null]) {
      const input = base({ pr: { ...blocked, ...patch }, checks });
      expect(derivePrIslandState(input, { autoMerge: true }).actions.some(a => a.behavior === "auto-merge")).toBe(false);
    }
  });

  it("explains missing write access on a disabled offer", () => {
    const input = base({ pr: { ...blocked, canMerge: false }, checks: requiredRunning });
    expect(derivePrIslandState(input, { autoMerge: true }).actions).toMatchObject([
      { label: "Auto-merge", disabledReason: expect.stringContaining("permission") },
    ]);
  });

  it("hides Auto-merge when a check fails", () => {
    const input = base({ pr: blocked, checks: { pending: 1, failed: 1, total: 2 } });
    expect(derivePrIslandState(input, { autoMerge: true }).actions.map(a => a.kind)).toEqual(["show-checks"]);
  });

  it("keeps Wait for every check: no auto-merge while an optional check still runs", () => {
    expect(derivePrIslandState(base({ pr: blocked, checks: optionalRunning }), { autoMerge: true, waitForAllChecks: true }).actions)
      .toEqual([]);
    expect(derivePrIslandState(base({ pr: blocked, checks: requiredRunning }), { autoMerge: true, waitForAllChecks: true }).actions
      .map((a) => a.kind)).toEqual(["merge-when-ready"]);
  });

  it("shows an armed auto-merge with Cancel, whoever armed it, and keeps a failure visible", () => {
    const armed = { ...blocked, autoMerge: { method: "squash" as const, enabledAt: 1 }, canDisableAutoMerge: true };
    const waiting = derivePrIslandState(base({ pr: armed, checks: requiredRunning }));
    expect(waiting).toMatchObject({ kind: "auto-merge", label: "Auto-merge on", note: "waiting for 1 check", tone: "neutral" });
    expect(waiting.actions.map((a) => a.kind)).toEqual(["cancel-auto-merge"]);
    const failing = derivePrIslandState(base({ pr: armed, checks: { pending: 0, failed: 1, total: 1,
      checks: [{ name: "test", status: "completed", conclusion: "failure", required: true }] } }));
    expect(failing).toMatchObject({ kind: "auto-merge", note: "1 check failed", tone: "danger" });
    expect(failing.actions.map((a) => a.kind)).toEqual(["show-checks", "cancel-auto-merge"]);
    expect(derivePrIslandState(base({ pr: { ...armed, canDisableAutoMerge: false }, checks: requiredRunning })).actions).toEqual([]);
  });

  it("lets Cancel run while an agent works; Auto-merge waits like Merge", () => {
    const armed = derivePrIslandState(base({ pr: { ...blocked, autoMerge: { method: null, enabledAt: null } }, checks: requiredRunning }));
    expect(isActionGatedWhileAgentWorking(armed.actions[0]!)).toBe(false);
    const offer = derivePrIslandState(base({ pr: blocked, checks: requiredRunning }), { autoMerge: true });
    expect(isActionGatedWhileAgentWorking(offer.actions[0]!)).toBe(true);
  });
});
