import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewProvider } from "../../../pr/review-provider";
import type { PR, PrChecksResult } from "../../../../platform/git";

const fixture = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  refs: [] as Array<{ current: unknown }>, cursor: 0, liveMs: null as number | null,
}));
// A cloud PR this Mac reads from GitHub itself, when `liveMs` is set.
vi.mock("../../../../platform/cloud-pr-direct", () => ({
  canReadCloudPrDirect: () => fixture.liveMs !== null,
  cloudPrLiveCadenceMs: () => fixture.liveMs !== null && document.visibilityState === "visible" && document.hasFocus() ? fixture.liveMs : null,
}));
vi.mock("react", async original => ({ ...await original<typeof import("react")>(),
  useCallback: (callback: unknown) => callback,
  useRef: (initial: unknown) => fixture.refs[fixture.cursor++] ??= { current: initial },
  useEffect: (effect: () => void | (() => void)) => { fixture.effects.push(effect); },
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
let review: typeof import("../review-data");
let page: EventTarget & { visibilityState: string; hasFocus: () => boolean };
let focused: boolean;
let provider: ReviewProvider;
const cleanups: Array<() => void> = [];
const pending: PrChecksResult = { checks: [], deployments: [], total: 1, passed: 0, failed: 0, pending: 1 };
const settled: PrChecksResult = { ...pending, total: 0, pending: 0 };
function unmount() { for (const cleanup of cleanups.splice(0)) cleanup(); }
function Fixture(workspaceId = "personal-workspace", active = true, refreshKey = 1) {
  fixture.cursor = 0;
  const value = review.useReviewLiveData({ provider, workspaceId, prNumber: 42, active, refreshKey });
  for (const effect of fixture.effects.splice(0)) { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); }
  return value;
}
beforeEach(async () => {
  vi.resetModules(); vi.useFakeTimers(); vi.setSystemTime(1_000_000);
  fixture.effects.length = 0; fixture.refs.length = 0; fixture.liveMs = null;
  review = await import("../review-data");
  focused = true;
  page = Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => focused });
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval }));
  provider = {
    family: "github", hostOrigin: "github.com", cacheKey: "github:activity", hostLabel: "GitHub",
    capabilities: { reviewNoun: "pull request", mergeMethods: [] },
    authStatus: vi.fn(async () => ({ authenticated: true, login: "reviewer" })),
    getPr: vi.fn(async target => ({ number: 42, state: "ready", title: target.workspaceId } as PR)),
    getChecks: vi.fn(async () => settled), getCommits: vi.fn(async () => []), getTimeline: vi.fn(async () => []),
    addComment: vi.fn(), merge: vi.fn(), markReady: vi.fn(),
  };
});
afterEach(() => { unmount(); expect(vi.getTimerCount()).toBe(0); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("Review of a PR this Mac reads itself", () => {
  it("makes no PR queries for ordinary file changes, as Conductor; a ref change still refreshes", async () => {
    const { invalidateWorkspacePrRefs } = await import("../../../pr/pr-ref-version");
    const id = "cloud://org/files";
    fixture.liveMs = 5_000;
    await review.prefetchReviewLiveData(provider, id, 42);
    Fixture(id, true, 1); unmount();
    vi.mocked(provider.getPr).mockClear(); vi.mocked(provider.getCommits).mockClear();
    // New refresh keys (file changes) within the resume age: only the refresh-key path could read.
    for (let key = 2; key < 6; key++) { Fixture(id, true, key); await vi.advanceTimersByTimeAsync(0); unmount(); }
    expect(provider.getCommits).not.toHaveBeenCalled();
    invalidateWorkspacePrRefs([id]);
    Fixture(id, true, 6);
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.getCommits).toHaveBeenCalled();
  });
});

describe("Review after a confirmed access refusal", () => {
  it("does not reload at once on mount, so a persistent denial costs one request per interval", async () => {
    const { noteCloudPrRefusal } = await import("../../../../platform/cloud-pr-refusals");
    noteCloudPrRefusal("cloud://org/refused");
    Fixture("cloud://org/refused");
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.getPr).not.toHaveBeenCalled();
    // One retry when the pause ends, so recovered access shows within the interval.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(provider.getPr).toHaveBeenCalledOnce();
  });
});

describe("Review writes", () => {
  it("apply to the revision the rendered controls show, not one a background refresh published since", async () => {
    const id = "cloud://org/clicked", a = "a".repeat(40), b = "b".repeat(40);
    vi.mocked(provider.getPr).mockResolvedValue({ number: 42, state: "ready", title: "t", headSha: a, baseSha: "c".repeat(40) } as PR);
    await review.prefetchReviewLiveData(provider, id, 42);
    const rendered = Fixture(id);
    unmount();
    vi.mocked(provider.getPr).mockResolvedValue({ number: 42, state: "ready", title: "t", headSha: b, baseSha: "c".repeat(40) } as PR);
    await review.prefetchReviewLiveData(provider, id, 42, { force: true });
    expect(review.peekReviewLiveData(provider, id, 42).pr?.headSha).toBe(b);
    vi.mocked(provider.merge).mockResolvedValue({ sha: "d".repeat(40) });
    await rendered.merge("squash");
    expect(vi.mocked(provider.merge).mock.calls[0]![0].revision).toEqual({ headSha: a, baseSha: "c".repeat(40) });
  });
});

describe("Local Review observation activity", () => {
  it("re-reads only the PR row and checks of a cloud PR this Mac reads itself, at Conductor's cadence while focused", async () => {
    const id = "cloud://org/live";
    fixture.liveMs = 5_000;
    await review.prefetchReviewLiveData(provider, id, 42);
    for (const read of [provider.getPr, provider.getChecks, provider.getCommits, provider.getTimeline]) vi.mocked(read).mockClear();
    Fixture(id);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(provider.getPr).toHaveBeenCalledOnce(); expect(provider.getChecks).toHaveBeenCalledOnce();
    expect(provider.getCommits).not.toHaveBeenCalled(); expect(provider.getTimeline).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(provider.getPr).toHaveBeenCalledTimes(2);
    focused = false; page.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider.getPr).toHaveBeenCalledTimes(2);
  });

  it.each(["personal-workspace", "organization-workspace", "cloud://org/workspace"])(
    "refreshes %s immediately on a ref hint while retaining its confirmed PR", async id => {
      const { invalidateWorkspacePrRefs } = await import("../../../pr/pr-ref-version");
      await review.prefetchReviewLiveData(provider, id, 42);
      const confirmed = review.peekReviewLiveData(provider, id, 42).pr;
      Fixture(id); unmount(); vi.mocked(provider.getPr).mockClear();
      invalidateWorkspacePrRefs([id]); Fixture(id, true, 2);
      expect(review.peekReviewLiveData(provider, id, 42).pr).toBe(confirmed);
      await vi.advanceTimersByTimeAsync(0);
      expect(provider.getPr).toHaveBeenCalledOnce();
    },
  );
  it.each([
    ["personal-workspace", "hidden"], ["personal-workspace", "blurred"], ["personal-workspace", "retained"],
    ["organization-workspace", "hidden"], ["organization-workspace", "blurred"],
  ])("starts no reads or timers for %s while %s", async (id, mode) => {
    if (mode === "hidden") page.visibilityState = "hidden";
    if (mode === "blurred") focused = false;
    const watch = vi.spyOn(window, "addEventListener");
    Fixture(id, mode !== "retained"); await vi.advanceTimersByTimeAsync(60_000);
    console.info(JSON.stringify({ mode, id, reads: vi.mocked(provider.getPr).mock.calls.length, timers: vi.getTimerCount() }));
    expect(provider.authStatus).not.toHaveBeenCalled(); expect(provider.getPr).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    if (mode === "retained") expect(watch).not.toHaveBeenCalled();
  });

  it.each(["hidden", "blurred"])("disarms both full and pending-check lanes while %s and preserves the snapshot", async mode => {
    vi.mocked(provider.getChecks).mockResolvedValue(pending);
    await review.prefetchReviewLiveData(provider, "personal-workspace", 42);
    const confirmed = review.peekReviewLiveData(provider, "personal-workspace", 42);
    vi.mocked(provider.getPr).mockClear(); vi.mocked(provider.getChecks).mockClear();
    Fixture();
    if (mode === "hidden") page.visibilityState = "hidden";
    else focused = false;
    page.dispatchEvent(new Event("visibilitychange")); window.dispatchEvent(new Event("blur"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider.getPr).not.toHaveBeenCalled(); expect(provider.getChecks).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(review.peekReviewLiveData(provider, "personal-workspace", 42).pr).toBe(confirmed.pr);
    page.visibilityState = "visible"; focused = true;
    window.dispatchEvent(new Event("focus")); page.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.getPr).toHaveBeenCalledOnce(); expect(provider.getChecks).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(2);
  });

  it("cancels a delayed refresh on blur and preserves its invalidation until return", async () => {
    await review.prefetchReviewLiveData(provider, "personal-workspace", 42);
    Fixture(); unmount();
    vi.mocked(provider.getPr).mockClear();
    Fixture("personal-workspace", true, 2);
    expect(vi.getTimerCount()).toBeGreaterThan(1);
    focused = false; window.dispatchEvent(new Event("blur"));
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider.getPr).not.toHaveBeenCalled();
    focused = true; window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.getPr).toHaveBeenCalledOnce();
  });

  it("names a cloud post by the account the caller knows, since cloud reads skip the account check", async () => {
    let posted: (value: { id: number; url: string }) => void = () => {};
    vi.mocked(provider.addComment).mockImplementation(() => new Promise((resolve) => { posted = resolve; }));
    Fixture("cloud://org/workspace");
    await vi.advanceTimersByTimeAsync(0);
    const live = Fixture("cloud://org/workspace");
    expect(provider.authStatus).not.toHaveBeenCalled();
    expect(live.snap.login).toBeNull();
    const sending = live.postComment("Ship it", { login: "reviewer", avatarUrl: "https://avatars.githubusercontent.com/u/3" });
    expect(Fixture("cloud://org/workspace").snap.timeline?.at(-1)).toMatchObject({
      author: "reviewer",
      authorAvatarUrl: "https://avatars.githubusercontent.com/u/3",
      optimistic: true,
    });
    posted({ id: 9, url: "https://github.com/o/r/pull/42#issuecomment-9" });
    await sending;
  });

  it("keeps the GitHub account's photo for the comment box and a posting comment", async () => {
    vi.mocked(provider.authStatus).mockResolvedValue({
      authenticated: true,
      login: "reviewer",
      avatarUrl: "https://avatars.githubusercontent.com/u/3",
    });
    let posted: (value: { id: number; url: string }) => void = () => {};
    vi.mocked(provider.addComment).mockImplementation(() => new Promise((resolve) => { posted = resolve; }));
    // The first render starts the read; the second sees what it returned.
    Fixture();
    await vi.advanceTimersByTimeAsync(0);
    const live = Fixture();
    expect(live.snap).toMatchObject({ login: "reviewer", avatarUrl: "https://avatars.githubusercontent.com/u/3" });
    const sending = live.postComment("Ship it");
    expect(Fixture().snap.timeline?.at(-1)).toMatchObject({
      author: "reviewer",
      authorAvatarUrl: "https://avatars.githubusercontent.com/u/3",
      optimistic: true,
    });
    posted({ id: 9, url: "https://github.com/o/r/pull/42#issuecomment-9" });
    await sending;
  });

  it("restores only the exact owner through A to hidden B to A", async () => {
    Fixture("personal-workspace"); await vi.advanceTimersByTimeAsync(0); unmount();
    const before = review.peekReviewLiveData(provider, "personal-workspace", 42).pr;
    focused = false; fixture.refs.length = 0;
    expect(Fixture("organization-workspace").snap.pr).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider.getPr).toHaveBeenCalledOnce();
    focused = true; window.dispatchEvent(new Event("focus")); await vi.advanceTimersByTimeAsync(0); unmount();
    fixture.refs.length = 0;
    expect(Fixture("personal-workspace").snap.pr).toBe(before);
    await vi.advanceTimersByTimeAsync(0);
    expect(review.peekReviewLiveData(provider, "organization-workspace", 42).pr?.title).toBe("organization-workspace");
  });

  it("defers a superseded in-flight successor while hidden and keeps the last confirmed snapshot", async () => {
    await review.prefetchReviewLiveData(provider, "personal-workspace", 42);
    const confirmed = review.peekReviewLiveData(provider, "personal-workspace", 42).pr;
    let finish!: (value: PR) => void;
    vi.mocked(provider.getPr).mockClear().mockImplementationOnce(() => new Promise(done => { finish = done; }));
    Fixture(); await vi.advanceTimersByTimeAsync(60_000);
    expect(provider.getPr).toHaveBeenCalledOnce();
    focused = false; window.dispatchEvent(new Event("blur")); unmount();
    Fixture("personal-workspace", true, 2);
    finish({ ...confirmed!, title: "superseded" }); await vi.advanceTimersByTimeAsync(0);
    expect(provider.getPr).toHaveBeenCalledOnce();
    expect(review.peekReviewLiveData(provider, "personal-workspace", 42).pr).toBe(confirmed);
    focused = true; window.dispatchEvent(new Event("focus")); await vi.advanceTimersByTimeAsync(0);
    expect(provider.getPr).toHaveBeenCalledTimes(2);
    expect(review.peekReviewLiveData(provider, "personal-workspace", 42).pr?.title).toBe("personal-workspace");
  });

  it.each(["hidden", "blurred", "retained"])("starts no cloud reads or timers while %s", async mode => {
    if (mode === "hidden") page.visibilityState = "hidden";
    if (mode === "blurred") focused = false;
    Fixture("cloud://organization/workspace", mode !== "retained");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider.getPr).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
