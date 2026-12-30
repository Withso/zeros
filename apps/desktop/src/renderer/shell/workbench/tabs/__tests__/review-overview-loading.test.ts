// @vitest-environment jsdom

import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { expect, it } from "vitest";
import type { PR } from "../../../../platform/git";
import type { ReviewProvider } from "../../../pr/review-provider";
import { GitStatusCard } from "../../../pr/git-status-card";
import { resetPrIslandStabilityForTesting, stabilizeReviewPrStatusView } from "../../../pr/pr-status-stability";
import { ReviewCommentsSkeleton } from "../review-comments";
import { PrStatusCard, ReviewHeader, ReviewHeaderLoading, ReviewKnownHeader, ReviewOverviewLayout, ReviewOverviewLoading, ReviewRail } from "../review-overview";
import { derivePrStatusView, type PrStatusView } from "../review-model";
import { reviewStatusPending, reviewStatusUnavailable } from "../review-data";

it("reserves the Review Overview status, comments, and details footprint on cold load", () => {
  const html = renderToString(createElement(ReviewOverviewLoading, {
    comments: createElement(ReviewCommentsSkeleton),
    baseBranch: "main",
  }));
  expect(html).toContain('data-review-overview-loading=""');
  expect(html).toContain('data-review-pr-status="loading"');
  expect(html).toContain('data-review-comments-skeleton=""');
  expect(html).not.toContain("Reading the branch…");
  expect(html).not.toContain("Counting…");
});

it("keeps the Details card border space but hides its outline while the Changes count loads", () => {
  const pr = {
    url: "https://github.com/withso/zeros/pull/1507",
    body: "",
    authorLogin: "arun",
    requestedReviewers: [],
    assignees: [],
    labels: [],
  } as unknown as PR;
  const html = renderToString(createElement(ReviewOverviewLayout, {
    gitStatus: null,
    prStatus: null,
    comments: null,
    rail: createElement(ReviewRail, { pr, timeline: null, changes: null, onOpenChanges: () => {} }),
    detailsLoading: true,
  }));
  const root = document.createElement("div");
  root.innerHTML = html;
  const skeleton = root.querySelector("[data-review-details-skeleton]");
  const card = skeleton?.closest(".bg-bg1-raised");
  expect(skeleton).not.toBeNull();
  expect(card).not.toBeNull();
  expect(card?.classList.contains("border")).toBe(true);
  expect(card?.classList.contains("border-transparent")).toBe(true);
  expect(card?.classList.contains("border-border2")).toBe(false);
});

it("uses the same Git status card and inner row for the cold skeleton", () => {
  const overview = renderToString(createElement(ReviewOverviewLoading, {
    comments: createElement(ReviewCommentsSkeleton),
    baseBranch: "main",
  }));
  const gitStatus = renderToString(createElement(GitStatusCard, {
    state: null,
    checklist: { uncommitted: null, ahead: null, behind: null, conflicts: null, behindBase: null, baseBranch: "main" },
    actionState: () => ({ running: false, disabled: false, reason: null }),
    onAction: () => {},
  }));
  const geometry = (html: string) => {
    const cardStart = html.indexOf('data-review-git-status="loading"');
    const cardEnd = html.indexOf(">", cardStart);
    const cardClass = html.slice(cardStart, cardEnd).match(/class="([^"]+)"/)?.[1] ?? null;
    const skeletonStart = html.indexOf('data-review-git-status-skeleton=""', cardStart);
    const rowStart = skeletonStart < 0 ? -1 : html.lastIndexOf("<div", skeletonStart);
    const rowEnd = rowStart < 0 ? -1 : html.indexOf(">", rowStart);
    const rowClass = rowStart < 0 ? null : html.slice(rowStart, rowEnd).match(/class="([^"]+)"/)?.[1] ?? null;
    return { cardClass, rowClass };
  };
  const coldGeometry = geometry(overview);
  expect(coldGeometry).toEqual(geometry(gitStatus));
  expect(coldGeometry.cardClass).toContain("border-transparent");
  expect(coldGeometry.cardClass?.split(/\s+/)).toContain("border");
  expect(coldGeometry.cardClass).not.toContain("border-border2");
  expect(overview).toContain('data-slot="skeleton"');
  expect(overview).toContain("bg-fg1/5");
});

it("matches the loaded age line height and preserves the full title in the reserved header", () => {
  const title = "Read only the cloud workspace a change hint names; repair the catalog after every stream restart";
  const pr = {
    state: "ready",
    number: 1507,
    title,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    headBranch: "iamarunkr/targeted-catalog-hints",
    baseBranch: "main",
    authorLogin: "iamarunkr",
    authorAvatarUrl: null,
    url: null,
  } as unknown as PR;
  const full = renderToString(createElement(ReviewHeader, {
    pr,
    repoSlug: "withso-zeros",
    hostLabel: "GitHub",
    prUrl: null,
    changes: null,
    onRefresh: () => {},
  }));
  const known = renderToString(createElement(ReviewKnownHeader, {
    prNumber: pr.number,
    repoSlug: "withso-zeros",
    hostLabel: "GitHub",
    prUrl: null,
    baseBranch: pr.baseBranch,
    branch: pr.headBranch,
  }));
  const pending = renderToString(createElement(ReviewHeaderLoading, {
    prNumber: pr.number,
    repoSlug: "withso-zeros",
    baseBranch: pr.baseBranch,
    branch: pr.headBranch,
  }));
  const headerClass = (html: string) => html.match(/data-review-header=""[^>]*class="([^"]+)"/)?.[1];
  expect(headerClass(full)).toContain("min-h-52");
  expect(headerClass(known)).toContain("min-h-52");
  expect(headerClass(pending)).toContain("min-h-52");
  expect(pending).toContain('data-review-header-title-skeleton=""');
  expect(pending).toContain('data-review-header-age-skeleton=""');
  expect(pending).toContain('data-slot="skeleton"');
  expect(pending).toContain("bg-fg1/5");
  const ageBarClass = pending.match(/data-review-header-age-skeleton=""[^>]*>\s*<span[^>]*class="([^"]+)"/)?.[1];
  expect(ageBarClass).toContain("h-4.5");
  expect(full).toContain(title);
});

it("reserves the PR verdict card while checks and reviews are pending", () => {
  const view: PrStatusView = {
    title: "Ready to merge",
    detail: null,
    tone: "success",
    action: "merge",
    blockers: [],
    done: "53 checks passed",
  };
  const html = renderToString(createElement(PrStatusCard, {
    view,
    loading: true,
    provider: {} as unknown as ReviewProvider,
    pr: {} as unknown as PR,
    islandKind: null,
    agentWorking: false,
    acting: null,
    busy: false,
    commitCount: null,
    baseBranch: "main",
    onMerge: () => {},
    onMarkReady: () => {},
    onAddToChat: () => {},
  }));
  expect(html).toContain('data-review-pr-status="loading"');
  const cardClass = html.match(/data-review-pr-status="loading"[^>]*class="([^"]+)"/)?.[1] ?? "";
  expect(cardClass).toContain("border-transparent");
  expect(cardClass.split(/\s+/)).toContain("border");
  expect(cardClass).not.toContain("border-border2");
  expect(html).toContain('data-slot="skeleton"');
  expect(html).toContain("bg-fg1/5");
  expect(html).not.toContain("Ready to merge");
  expect(html).not.toContain("53 checks passed");
});

it("uses a quiet loading card on a cold mergeability read and retains the Review verdict on revalidation", () => {
  resetPrIslandStabilityForTesting();
  const key = "review-overview-pr-1507@main:head";
  const pr = {
    number: 1507,
    url: "https://github.com/withso/zeros/pull/1507",
    state: "ready",
    title: "Feature",
    body: "",
    authorLogin: "arun",
    baseBranch: "main",
    headBranch: "feature",
    headSha: "head",
    mergeableState: "unknown",
    isMergeable: null,
    createdAt: 0,
    updatedAt: 0,
    mergedAt: null,
  } as unknown as PR;
  const checking = derivePrStatusView({ pr, branch: pr.headBranch, checks: null, timeline: null });
  const cold = stabilizeReviewPrStatusView(key, checking);
  const props = {
    provider: { cacheKey: "review-loading-test", capabilities: { mergeMethods: [] } } as unknown as ReviewProvider,
    pr,
    islandKind: null,
    agentWorking: false,
    acting: null,
    busy: false,
    commitCount: null,
    baseBranch: "main",
    onMerge: () => {},
    onMarkReady: () => {},
    onAddToChat: () => {},
  };
  const coldHtml = renderToString(createElement(PrStatusCard, {
    ...props,
    view: cold ?? checking,
    loading: cold === null,
  }));
  expect(coldHtml).toContain('data-review-pr-status="loading"');
  expect(coldHtml).toContain('data-slot="skeleton"');
  expect(coldHtml).not.toContain("Checking mergeability…");

  const confirmed = derivePrStatusView({
    pr: { ...pr, mergeableState: "clean", isMergeable: true },
    branch: pr.headBranch,
    checks: null,
    timeline: null,
  });
  stabilizeReviewPrStatusView(key, confirmed);
  const revalidating = stabilizeReviewPrStatusView(key, checking);
  expect(revalidating?.title).toBe("Ready to merge");
});

it("keeps a retained Merge action disabled while mergeability is unresolved", () => {
  const pr = {
    number: 1507,
    url: "https://github.com/withso/zeros/pull/1507",
    state: "ready",
    title: "Feature",
    body: "",
    authorLogin: "arun",
    baseBranch: "main",
    headBranch: "feature",
    headSha: "head",
    mergeableState: "clean",
    isMergeable: true,
    canMerge: true,
    allowedMergeMethods: ["squash"],
    createdAt: 0,
    updatedAt: 0,
    mergedAt: null,
  } as unknown as PR;
  const html = renderToString(createElement(PrStatusCard, {
    view: {
      title: "Ready to merge",
      detail: null,
      tone: "success",
      action: "merge",
      blockers: [],
      done: null,
    },
    mergeabilityChecking: true,
    provider: {
      cacheKey: "review-retained-ready-test",
      capabilities: {
        reviewNoun: "pull request",
        mergeMethods: [{ id: "squash", label: "Squash and merge" }],
      },
    } as unknown as ReviewProvider,
    pr,
    islandKind: "ready-to-merge",
    agentWorking: false,
    acting: null,
    busy: false,
    commitCount: null,
    baseBranch: "main",
    onMerge: () => {},
    onMarkReady: () => {},
    onAddToChat: () => {},
  }));
  const mergeButton = new DOMParser().parseFromString(html, "text/html")
    .querySelector<HTMLButtonElement>('[data-slot="split-button"] button');
  expect(mergeButton?.disabled).toBe(true);
});

it("keeps a draft Ready action available while merge status reads are unknown", () => {
  const pr = {
    state: "draft",
    number: 1507,
    title: "Draft feature",
    baseBranch: "main",
    headBranch: "feature",
    mergeableState: "draft",
  } as unknown as PR;
  const view = derivePrStatusView({ pr, branch: pr.headBranch, checks: null, timeline: null });
  const baseProps = {
    view,
    provider: {} as unknown as ReviewProvider,
    pr,
    islandKind: "draft",
    agentWorking: false,
    acting: null,
    busy: false,
    commitCount: null,
    baseBranch: "main",
    onMerge: () => {},
    onMarkReady: () => {},
    onAddToChat: () => {},
  };
  const pending = { checks: null, timeline: null, resourceErrors: { checks: null, commits: null, timeline: null } };
  const failed = { checks: null, timeline: null, resourceErrors: { checks: new Error(), commits: null, timeline: new Error() } };
  expect(view.action).toBe("ready");
  const pendingHtml = renderToString(createElement(PrStatusCard, { ...baseProps, loading: reviewStatusPending(pending) }));
  const unavailableHtml = renderToString(createElement(PrStatusCard, { ...baseProps, unavailable: reviewStatusUnavailable(failed) }));
  for (const html of [pendingHtml, unavailableHtml]) {
    const readyButton = new DOMParser().parseFromString(html, "text/html").querySelector("button");
    expect(html).toContain("Draft");
    expect(readyButton?.textContent).toContain("Ready for review");
    expect(readyButton?.disabled).toBe(false);
    expect(html).not.toContain("Ready to merge");
    expect(html).not.toContain('data-review-pr-action-skeleton=""');
  }
  expect(unavailableHtml).toContain("Merge readiness unavailable");
});

it.each([true, false])("drops an externally cancelled auto-merge during revalidation (can cancel: %s)", canDisableAutoMerge => {
  resetPrIslandStabilityForTesting();
  const pr = { state: "ready", mergeableState: "unknown", canDisableAutoMerge, autoMerge: { method: "squash", enabledAt: 1 } } as PR;
  const args = { branch: "feature", checks: null, timeline: null };
  const armed = derivePrStatusView({ ...args, pr });
  expect(stabilizeReviewPrStatusView("same-head", armed)?.title).toBe("Auto-merge on");
  const checking = derivePrStatusView({ ...args, pr: { ...pr, autoMerge: null } });
  expect(stabilizeReviewPrStatusView("same-head", checking)).toBeNull();
});

it("keeps a confirmed conflict and Cancel visible if Review cannot read the checks", () => {
  const pr = { state: "ready", mergeableState: "dirty", baseBranch: "main", autoMerge: { method: "squash", enabledAt: 1 } } as PR;
  const view = derivePrStatusView({ pr, branch: "feature", checks: null, timeline: null });
  const props = {
    view, pr, provider: {} as ReviewProvider, unavailable: true, islandKind: "merge-conflicts",
    agentWorking: true, acting: null, busy: false, commitCount: null, baseBranch: "main",
    onMerge: () => {}, onMarkReady: () => {}, onCancelAutoMerge: () => {}, onAddToChat: () => {},
  };
  const html = renderToString(createElement(PrStatusCard, props));
  expect(html).toContain("Conflicts with main");
  expect(html).toContain("Cancel");
  for (const acting of ["prompt", "push"] as const) {
    const card = renderToString(createElement(PrStatusCard, { ...props, acting }));
    const cancel = new DOMParser().parseFromString(card, "text/html").querySelector("button");
    expect(cancel?.textContent).toBe("Cancel");
    expect(cancel?.disabled).toBe(acting !== "prompt");
  }
  expect(renderToString(createElement(PrStatusCard, { ...props, confirmed: false }))).not.toContain("Cancel");
});

it("replaces the branch loading sentence with a shaped skeleton", () => {
  const html = renderToString(createElement(GitStatusCard, {
    state: null,
    checklist: { uncommitted: null, ahead: null, behind: null, conflicts: null, behindBase: null, baseBranch: "main" },
    actionState: () => ({ running: false, disabled: true, reason: null }),
    onAction: () => {},
  }));
  expect(html).toContain("data-review-git-status-skeleton");
  expect(html).not.toContain("Reading the branch…");
});

it("keeps the status header footprint stable for zero-check and late-summary states", () => {
  const baseProps = {
    provider: {} as unknown as ReviewProvider,
    pr: {} as unknown as PR,
    islandKind: null,
    agentWorking: false,
    acting: null,
    busy: false,
    commitCount: null,
    baseBranch: "main",
    onMerge: () => {},
    onMarkReady: () => {},
    onAddToChat: () => {},
  };
  const noChecks: PrStatusView = {
    title: "Merged",
    detail: null,
    tone: "merged",
    action: null,
    blockers: [],
    done: null,
  };
  const skeleton = renderToString(createElement(PrStatusCard, { ...baseProps, view: noChecks, loading: true }));
  const ready = renderToString(createElement(PrStatusCard, {
    ...baseProps,
    view: { ...noChecks, title: "Ready to merge", tone: "success", done: "53 checks passed" },
  }));
  const headerClass = (html: string) => html.match(/data-review-pr-status-header="" class="([^"]+)"/)?.[1];
  expect(headerClass(skeleton)).toContain("min-h-13");
  expect(headerClass(skeleton)).toContain("py-2");
  expect(headerClass(ready)).toBe(headerClass(skeleton));
  expect(skeleton).not.toContain('data-review-pr-action-skeleton=""');
  expect(ready).toContain('data-review-pr-status-summary=""');
  expect(ready).toContain("53 checks passed");
});

it("does not show a healthy verdict after required reads fail", () => {
  const html = renderToString(createElement(PrStatusCard, {
    view: {
      title: "Ready to merge",
      detail: null,
      tone: "success",
      action: "merge",
      blockers: [],
      done: null,
    },
    loading: false,
    unavailable: true,
    provider: {} as unknown as ReviewProvider,
    pr: {} as unknown as PR,
    islandKind: null,
    agentWorking: false,
    acting: null,
    busy: false,
    commitCount: null,
    baseBranch: "main",
    onMerge: () => {},
    onMarkReady: () => {},
    onAddToChat: () => {},
  }));
  expect(html).toContain('data-review-pr-status="unavailable"');
  expect(html).not.toContain("Ready to merge");
});

it("holds every PR status action while Review shows a saved copy", () => {
  const pr = {
    number: 9,
    state: "draft",
    headBranch: "feature",
    mergeableState: "draft",
  } as unknown as PR;
  const view = derivePrStatusView({ pr, branch: pr.headBranch, checks: null, timeline: null });
  const props = {
    view,
    provider: {} as unknown as ReviewProvider,
    pr,
    islandKind: "draft",
    agentWorking: false,
    acting: null,
    busy: false,
    commitCount: null,
    baseBranch: "main",
    onMerge: () => {},
    onMarkReady: () => {},
    onAddToChat: () => {},
    confirmed: false,
  };
  expect(view.action).toBe("ready");
  const loading = renderToString(createElement(PrStatusCard, { ...props, loading: true }));
  expect(loading).toContain('data-review-pr-status="loading"');
  expect(loading).not.toContain("Ready for review");
  const failed = renderToString(createElement(PrStatusCard, { ...props, unavailable: true }));
  expect(failed).toContain('data-review-pr-status="unavailable"');
  expect(failed).not.toContain("Ready for review");
});

it("labels a saved copy in the header only when it is given", () => {
  const pr = {
    state: "ready",
    number: 9,
    title: "Saved title",
    createdAt: Date.now() - 86_400_000,
    updatedAt: Date.now(),
    headBranch: "feature",
    baseBranch: "main",
    authorLogin: "contributor",
    authorAvatarUrl: null,
    url: null,
  } as unknown as PR;
  const props = { pr, repoSlug: null, hostLabel: "GitHub", prUrl: null, changes: null, onRefresh: () => {} };
  expect(renderToString(createElement(ReviewHeader, props))).not.toContain("data-review-saved-copy");
  const saved = renderToString(createElement(ReviewHeader, { ...props, savedAt: Date.now() - 2 * 3_600_000 }));
  expect(saved).toContain('data-review-saved-copy=""');
  expect(saved).toContain("Saved copy from 2h ago");
});
