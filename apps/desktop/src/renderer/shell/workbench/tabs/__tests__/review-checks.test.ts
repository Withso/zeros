// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { PrCheck, PrCheckAnnotations, PrCheckLog, PrChecksResult } from "../../../../platform/git";
import type { ReviewProvider } from "../../../pr/review-provider";
import { ReviewChecksSection } from "../review-checks";
import { requestGitShortcut, resetGitShortcutsForTests } from "../../../pr/git-shortcuts";
import { useWorkspaceStore } from "../../../../state/store";
import { useReviewCheckAnnotations, useReviewCheckLogs } from "../review-check-annotations";
import { CHECK_LOG_PREVIEW_LINES, checkLogLines } from "../review-check-log";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const check = (name: string, conclusion: string | null, extra: Partial<PrCheck> = {}): PrCheck => ({
  name,
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  detailsUrl: null,
  startedAt: null,
  completedAt: null,
  ...extra,
} as PrCheck);

function result(checks: PrCheck[], expected?: Array<{ name: string }>): PrChecksResult {
  return {
    checks,
    deployments: [],
    total: checks.length,
    passed: 0,
    failed: 0,
    pending: 0,
    ...(expected ? { expected } : {}),
  };
}

async function render(data: PrChecksResult, onRerunFailed?: () => Promise<void>) {
  await act(async () =>
    root.render(
      createElement(ReviewChecksSection, {
        data,
        loading: false,
        error: null,
        prNumber: 7,
        branch: "topic",
        onAddToChat: () => {},
        onRetry: () => {},
        onRerunFailed,
      }),
    ),
  );
}

const rerunButton = () =>
  [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Re-run failed"));

describe("pull request checks", () => {
  it("marks the checks the base branch requires", async () => {
    await render(result([check("test", "failure", { required: true }), check("CodeRabbit", "failure")]));
    const badge = (name: string) =>
      host.querySelector(`[data-review-check="${name}"]`)?.textContent?.includes("Required");
    expect(badge("test")).toBe(true);
    expect(badge("CodeRabbit")).toBe(false);
  });

  it("lists required checks that haven't reported between Failed and Running", async () => {
    await render(
      result(
        [check("test", "failure"), check("build", null), check("lint", "success")],
        [{ name: "Preview deployment" }],
      ),
    );
    const groups = [...host.querySelectorAll("section[aria-label]")].map((section) => section.getAttribute("aria-label"));
    expect(groups).toEqual(["Failed checks", "Expected checks", "Running checks", "Passed checks"]);
    const expected = host.querySelector('[data-review-check-expected="Preview deployment"]');
    expect(expected?.textContent).toContain("Required");
    expect(expected?.textContent).toContain("Not reported yet");
    const counts = [...host.querySelectorAll("[data-review-checks-count]")].map((count) => count.textContent);
    expect(counts).toEqual(["1failed", "1running", "1expected", "1passed"]);
  });

  it("says what a list the token can't read in full leaves out, and links to it on GitHub", async () => {
    const annotations = { get: () => undefined, load: vi.fn() };
    const partial = async (checks: PrCheck[], mergeableState: string) => act(async () => root.render(createElement(ReviewChecksSection, {
      data: { ...result(checks), partial: { refused: ["statuses"], unseen: ["ci-ok"] } },
      loading: false, error: null, prNumber: 7, branch: "topic", onAddToChat: () => {}, onRetry: () => {},
      checkAnnotations: annotations, mergeableState, checksUrl: "https://github.com/fixture/repository/pull/7/checks",
    })));
    const note = () => host.querySelector("[data-review-checks-partial]");
    await partial([check("test", "failure", { checkRunId: 41 })], "unstable");
    expect(note()?.querySelector("p")?.textContent).toBe(
      "Some checks may be missing. This GitHub token can’t read every check. " +
      "Give it read access to Commit statuses to show more. Required but not shown: ci-ok.");
    expect(note()?.querySelector("a")?.getAttribute("href")).toBe("https://github.com/fixture/repository/pull/7/checks");
    // GitHub refuses the token annotations too, so the row doesn't open to ask for them.
    expect(host.querySelector("[data-review-check-disclosure]")).toBeNull();
    await partial([], "unstable");
    expect(note()?.textContent).toContain("A check hasn’t passed.");
    expect(host.textContent).not.toContain("No checks reported yet");
  });

  it("shows runs waiting for approval with a clock and their own count, not as running or failed", async () => {
    await render(result([
      check("test", "failure"),
      check("deploy", null, { status: "waiting", startedAt: 1 }),
      check("ci (fork)", "action_required"),
      check("build", null),
      check("lint", "success"),
    ]));
    const groups = [...host.querySelectorAll("section[aria-label]")].map((section) => section.getAttribute("aria-label"));
    expect(groups).toEqual(["Failed checks", "Checks waiting for approval", "Running checks", "Passed checks"]);
    const counts = [...host.querySelectorAll("[data-review-checks-count]")].map((count) => count.textContent);
    expect(counts).toEqual(["1failed", "2waiting", "1running", "1passed"]);
    for (const name of ["deploy", "ci (fork)"]) {
      const row = host.querySelector(`[data-review-check="${name}"]`);
      expect(row?.textContent).toContain("Waiting for approval");
      expect(row?.querySelector('[aria-label="Waiting for approval"]')).not.toBeNull();
      expect(row?.textContent).not.toContain("Add to chat");
    }
  });

  it("shows a branch whose required checks haven't started instead of No checks", async () => {
    await render(result([], [{ name: "test" }]));
    expect(host.textContent).not.toContain("No checks reported yet");
    expect(host.querySelector('[data-review-check-expected="test"]')).not.toBeNull();
    expect(host.querySelector('[data-review-checks-count="expected"]')?.textContent).toBe("1expected");
  });

  it("keeps No checks for a branch with nothing reported or required", async () => {
    await render(result([], []));
    expect(host.textContent).toContain("No checks reported yet");
  });

  it("offers Re-run failed only for failures it can restart", async () => {
    const onRerunFailed = vi.fn(async () => {});
    await render(result([check("CodeRabbit", "failure", { rerunnable: false })]), onRerunFailed);
    expect(rerunButton()).toBeUndefined();
    await render(result([check("test", "failure", { rerunnable: true })]));
    expect(rerunButton()).toBeUndefined();
    await render(result([check("test", "failure", { rerunnable: true })]), onRerunFailed);
    expect(rerunButton()).toBeDefined();
  });

  it("stays busy until the re-run settles", async () => {
    let settle!: () => void;
    const onRerunFailed = vi.fn(() => new Promise<void>((resolve) => { settle = resolve; }));
    await render(result([check("test", "failure", { rerunnable: true })]), onRerunFailed);
    await act(async () => rerunButton()!.click());
    expect(onRerunFailed).toHaveBeenCalledTimes(1);
    expect(rerunButton()!.disabled).toBe(true);
    expect(rerunButton()!.getAttribute("aria-busy")).toBe("true");
    await act(async () => rerunButton()!.click());
    expect(onRerunFailed).toHaveBeenCalledTimes(1);
    await act(async () => settle());
    expect(rerunButton()!.disabled).toBe(false);
  });

  describe("why a check failed", () => {
    const disclosure = (name: string) =>
      host.querySelector<HTMLButtonElement>(`[data-review-check="${name}"] button[aria-expanded]`);
    const reasonText = () => host.querySelector("[data-review-check-reason]");

    it("keeps the reason collapsed until the row's disclosure opens it, and closes it again", async () => {
      await render(result([check("deploy", "startup_failure", { reason: "No runner matches the label gpu.", required: true })]));
      const button = disclosure("deploy")!;
      expect(button.tagName).toBe("BUTTON");
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(button.textContent).toContain("deploy");
      expect(reasonText()).toBeNull();

      await act(async () => button.click());
      expect(button.getAttribute("aria-expanded")).toBe("true");
      expect(reasonText()?.textContent).toBe("No runner matches the label gpu.");
      expect(button.getAttribute("aria-controls")).toBe(reasonText()?.id);

      await act(async () => button.click());
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(reasonText()).toBeNull();
    });

    it("puts a decorative chevron in the X's slot inside the disclosure, right while closed and down while open", async () => {
      await render(result([check("test", "failure", { reason: "3 tests failed" })]));
      const button = disclosure("test")!;
      const chevron = () => button.querySelector("[data-review-check-chevron]")!;
      const cross = button.querySelector(".lucide-circle-x")!;
      expect(chevron().getAttribute("aria-hidden")).toBe("true");
      expect(chevron().parentElement).toBe(cross.parentElement!.parentElement);
      expect(chevron().classList.contains("lucide-chevron-right")).toBe(true);
      expect(button.getAttribute("type")).toBe("button");
      expect(button.hasAttribute("data-list-row-disclosure")).toBe(true);
      await act(async () => button.click());
      expect(chevron().classList.contains("lucide-chevron-down")).toBe(true);
    });

    it("starts closed again when a check fails again after passing", async () => {
      await render(result([check("test", "failure", { reason: "3 tests failed" })]));
      await act(async () => disclosure("test")!.click());
      expect(reasonText()).not.toBeNull();
      await render(result([check("test", "success")]));
      await render(result([check("test", "failure", { reason: "1 test failed" })]));
      expect(disclosure("test")!.getAttribute("aria-expanded")).toBe("false");
      expect(reasonText()).toBeNull();
    });

    it("keeps a check open across refreshes while it keeps failing", async () => {
      await render(result([check("test", "failure", { reason: "3 tests failed" }), check("lint", "failure")]));
      await act(async () => disclosure("test")!.click());
      await render(result([check("lint", "failure"), check("test", "failure", { reason: "2 tests failed" })]));
      expect(reasonText()?.textContent).toBe("2 tests failed");
    });

    it("leaves rows without a reason, and passing rows, as they were", async () => {
      await render(result([check("lint", "failure"), check("build", "success", { reason: "Ignored" })]));
      expect(host.querySelector("button[aria-expanded][data-list-row-disclosure]")).toBeNull();
      expect(host.querySelector("[data-review-check-chevron]")).toBeNull();
      const row = host.querySelector('[data-review-check="lint"]')!;
      expect(row.firstElementChild?.classList.contains("lucide-circle-x")).toBe(true);
    });
  });

  describe("GitHub's failure message, read when a check opens", () => {
    const disclosure = (name: string) =>
      host.querySelector<HTMLButtonElement>(`[data-review-check="${name}"] button[aria-expanded]`);
    const details = () => host.querySelector<HTMLElement>("[data-review-check-reason]");
    let reads: Array<{ checkRunId: number; workspaceId: string; resolve(value: PrCheckAnnotations): void; reject(error: Error): void }>;
    let provider: ReviewProvider;
    beforeEach(() => {
      reads = [];
      provider = {
        cacheKey: "github:test", hostOrigin: "github.com",
        getCheckAnnotations: vi.fn((target: { workspaceId: string }, checkRunId: number) =>
          new Promise<PrCheckAnnotations>((resolve, reject) => reads.push({ checkRunId, workspaceId: target.workspaceId, resolve, reject }))),
      } as unknown as ReviewProvider;
    });

    function View({ data, workspaceId = "local-ws", withReader = true }: {
      data: PrChecksResult; workspaceId?: string; withReader?: boolean }) {
      const reader = useReviewCheckAnnotations({ provider, workspaceId, prNumber: 7 });
      return createElement(ReviewChecksSection, {
        data, loading: false, error: null, prNumber: 7, branch: "topic", onAddToChat: () => {}, onRetry: () => {},
        checkAnnotations: withReader ? reader : undefined,
      });
    }
    const show = (props: Parameters<typeof View>[0]) => act(async () => root.render(createElement(View, props)));
    const failing = result([check("test", "failure", { checkRunId: 41 })]);

    it("reads nothing until the check opens, then reads it once and shows the message", async () => {
      await show({ data: failing });
      expect(provider.getCheckAnnotations).not.toHaveBeenCalled();
      const button = disclosure("test")!;
      expect(button.getAttribute("aria-expanded")).toBe("false");

      await act(async () => button.click());
      expect(reads.map((read) => read.checkRunId)).toEqual([41]);
      expect(details()?.textContent).toBe("Loading…");
      expect(details()?.getAttribute("aria-busy")).toBe("true");
      expect(button.getAttribute("aria-controls")).toBe(details()?.id);

      await act(async () => button.click());
      await act(async () => button.click());
      expect(provider.getCheckAnnotations).toHaveBeenCalledTimes(1);

      await act(async () => reads[0]!.resolve({ reason: "Process completed with exit code 1." }));
      expect(details()?.textContent).toBe("Process completed with exit code 1.");
      expect(details()?.dataset.reviewCheckDetails).toBe("reason");
    });

    it("keeps what it read when the check closes and opens again", async () => {
      await show({ data: failing });
      await act(async () => disclosure("test")!.click());
      await act(async () => reads[0]!.resolve({ reason: "Billing failed." }));
      await act(async () => disclosure("test")!.click());
      expect(details()).toBeNull();
      await show({ data: result([check("test", "failure", { checkRunId: 41 })]) });
      await act(async () => disclosure("test")!.click());
      expect(details()?.textContent).toBe("Billing failed.");
      expect(provider.getCheckAnnotations).toHaveBeenCalledTimes(1);
    });

    it("says GitHub had nothing, and reads again after a failed read", async () => {
      await show({ data: result([check("test", "failure", { checkRunId: 41 }), check("lint", "timed_out", { checkRunId: 42 })]) });
      await act(async () => disclosure("test")!.click());
      await act(async () => reads[0]!.resolve({ reason: null }));
      expect(details()?.textContent).toBe("No details from GitHub.");
      await act(async () => disclosure("test")!.click());

      await act(async () => disclosure("lint")!.click());
      await act(async () => reads[1]!.reject(new Error("unknown op")));
      expect(details()?.textContent).toBe("Couldn’t load details.");
      expect(details()?.dataset.reviewCheckDetails).toBe("error");
      expect(host.querySelector('[data-review-check="lint"]')?.textContent).toContain("lint");
      await act(async () => disclosure("lint")!.click());
      await act(async () => disclosure("lint")!.click());
      expect(reads.map((read) => read.checkRunId)).toEqual([41, 42, 42]);
      expect(details()?.textContent).toBe("Loading…");
    });

    it("keeps Open logs beside a check whose details could not load", async () => {
      await show({ data: result([check("test", "failure", { checkRunId: 41, detailsUrl: "https://github.com/o/r/actions/runs/1" })]) });
      await act(async () => disclosure("test")!.click());
      await act(async () => reads[0]!.reject(new Error("offline")));
      expect(host.querySelector('[data-review-check="test"] a[href="https://github.com/o/r/actions/runs/1"]')).not.toBeNull();
    });

    it("shows a run's own reason without reading annotations", async () => {
      await show({ data: result([check("test", "failure", { checkRunId: 41, reason: "3 tests failed" })]) });
      await act(async () => disclosure("test")!.click());
      expect(details()?.textContent).toBe("3 tests failed");
      expect(provider.getCheckAnnotations).not.toHaveBeenCalled();
    });

    it("opens only check runs that failed, were cancelled, timed out or never started", async () => {
      await show({ data: result([
        check("approval", "action_required", { checkRunId: 43 }),
        check("legacy", "failure"),
        check("cancelled", "cancelled", { checkRunId: 44 }),
        check("startup", "startup_failure", { checkRunId: 45 }),
      ]) });
      expect(disclosure("approval")).toBeNull();
      expect(disclosure("legacy")).toBeNull();
      expect(disclosure("cancelled")).not.toBeNull();
      expect(disclosure("startup")).not.toBeNull();
    });

    it("leaves a check without a reason closed when the provider can't read annotations", async () => {
      await show({ data: failing, withReader: false });
      expect(disclosure("test")).toBeNull();
    });

    it("never shows another pull request's read", async () => {
      await show({ data: failing, workspaceId: "local-a" });
      await act(async () => disclosure("test")!.click());
      await show({ data: failing, workspaceId: "local-b" });
      await act(async () => reads[0]!.resolve({ reason: "From the first workspace" }));
      expect(reads.map((read) => read.workspaceId)).toEqual(["local-a", "local-b"]);
      expect(details()?.textContent).toBe("Loading…");
      await act(async () => reads[1]!.resolve({ reason: "From the second workspace" }));
      expect(details()?.textContent).toBe("From the second workspace");
    });

    it("reads an open check again only when its run changes", async () => {
      await show({ data: failing });
      await act(async () => disclosure("test")!.click());
      await act(async () => reads[0]!.resolve({ reason: "First run" }));
      await show({ data: result([check("test", "failure", { checkRunId: 41, completedAt: 1 })]) });
      expect(details()?.textContent).toBe("First run");
      await show({ data: result([check("test", "failure", { checkRunId: 51 })]) });
      expect(details()?.textContent).toBe("Loading…");
      expect(reads.map((read) => read.checkRunId)).toEqual([41, 51]);
    });

    it("shows a pull request's reads again after visiting another, and finishes one that was loading", async () => {
      await show({ data: failing, workspaceId: "local-a" });
      await act(async () => disclosure("test")!.click());
      await act(async () => reads[0]!.resolve({ reason: "From A" }));
      await show({ data: failing, workspaceId: "local-b" });
      expect(reads.map((read) => read.workspaceId)).toEqual(["local-a", "local-b"]);
      await show({ data: failing, workspaceId: "local-a" });
      expect(details()?.textContent).toBe("From A");
      await act(async () => reads[1]!.resolve({ reason: "From B" }));
      await show({ data: failing, workspaceId: "local-b" });
      expect(details()?.textContent).toBe("From B");
      expect(reads).toHaveLength(2);
    });

    it("announces what it read", async () => {
      await show({ data: failing });
      await act(async () => disclosure("test")!.click());
      expect(details()?.getAttribute("role")).toBe("status");
      expect(details()?.getAttribute("aria-live")).toBe("polite");
    });
  });

  describe("a check's job log, read when it opens", () => {
    const disclosure = (name: string) =>
      host.querySelector<HTMLButtonElement>(`[data-review-check="${name}"] button[aria-expanded]`);
    const panel = () => host.querySelector<HTMLElement>("[data-review-check-log]");
    let reads: Array<{ checkRunId: number; resolve(value: PrCheckLog): void; reject(error: Error): void }>;
    let provider: ReviewProvider;
    beforeEach(() => {
      reads = [];
      provider = {
        cacheKey: "github:test", hostOrigin: "github.com",
        getCheckAnnotations: vi.fn(() => new Promise<PrCheckAnnotations>(() => {})),
        getCheckLog: vi.fn((_target: unknown, checkRunId: number) =>
          new Promise<PrCheckLog>((resolve, reject) => reads.push({ checkRunId, resolve, reject }))),
      } as unknown as ReviewProvider;
    });
    afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

    function View({ data }: { data: PrChecksResult }) {
      const checkAnnotations = useReviewCheckAnnotations({ provider, workspaceId: "local-ws", prNumber: 7 });
      const checkLogs = useReviewCheckLogs({ provider, workspaceId: "local-ws", prNumber: 7 });
      return createElement(ReviewChecksSection, {
        data, loading: false, error: null, prNumber: 7, branch: "topic", onAddToChat: () => {}, onRetry: () => {},
        checkAnnotations, checkLogs,
      });
    }
    const show = (data: PrChecksResult) => act(async () => root.render(createElement(View, { data })));
    const actions = (name: string, conclusion: string | null, checkRunId: number, extra: Partial<PrCheck> = {}) =>
      check(name, conclusion, { checkRunId, rerunnable: true, ...extra });

    it("opens a finished Actions run to its log, read only then, from its end", async () => {
      await show(result([actions("build", "success", 61)]));
      expect(provider.getCheckLog).not.toHaveBeenCalled();
      const button = disclosure("build")!;
      expect(button.getAttribute("aria-expanded")).toBe("false");
      await act(async () => button.click());
      expect(reads.map((read) => read.checkRunId)).toEqual([61]);
      expect(panel()?.dataset.reviewCheckLog).toBe("loading");
      expect(panel()?.getAttribute("aria-busy")).toBe("true");
      expect(button.getAttribute("aria-controls")).toBe(panel()?.id);
      await act(async () => reads[0]!.resolve({
        log: "2026-01-01T00:00:00.1234567Z ##[group]Run npm test\n2026-01-01T00:00:01.0000000Z \u001b[31mfailed\u001b[0m\n" +
          "2026-01-01T00:00:02.0000000Z ##[endgroup]\n2026-01-01T00:00:03.0000000Z ##[error]Process completed with exit code 1.\n",
        truncated: false,
      }));
      expect(panel()?.dataset.reviewCheckLog).toBe("loaded");
      expect(panel()?.querySelector("pre")?.textContent).toBe("Run npm testfailedError: Process completed with exit code 1.");
      expect(panel()?.querySelector(".text-red-text")?.textContent).toBe("Error: Process completed with exit code 1.");
      expect(panel()?.querySelector("[data-review-check-log-count]")?.textContent).toBe("3 lines");
      await act(async () => button.click());
      await act(async () => button.click());
      expect(provider.getCheckLog).toHaveBeenCalledTimes(1);
    });

    it("shows the last lines first, and all that was read on Show all", async () => {
      await show(result([actions("build", "success", 61)]));
      await act(async () => disclosure("build")!.click());
      const lines = Array.from({ length: CHECK_LOG_PREVIEW_LINES + 20 }, (_, n) => `line ${n}`);
      await act(async () => reads[0]!.resolve({ log: lines.join("\n"), truncated: true }));
      const shown = () => panel()!.querySelectorAll("pre > span");
      expect(shown()).toHaveLength(CHECK_LOG_PREVIEW_LINES);
      expect(shown()[0]!.textContent).toBe("line 20");
      expect(panel()?.querySelector("[data-review-check-log-count]")?.textContent).toBe(`Last ${CHECK_LOG_PREVIEW_LINES} lines`);
      const showAll = [...panel()!.querySelectorAll("button")].find((b) => b.textContent === "Show all")!;
      await act(async () => showAll.click());
      expect(shown()).toHaveLength(CHECK_LOG_PREVIEW_LINES + 20);
      expect(panel()?.querySelector("[data-review-check-log-count]")?.textContent).toBe(`Last ${CHECK_LOG_PREVIEW_LINES + 20} lines`);
      expect([...panel()!.querySelectorAll("button")].some((b) => b.textContent === "Show all")).toBe(false);
    });

    it("copies the readable log", async () => {
      const writeText = vi.fn(async () => {});
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
      await show(result([actions("build", "success", 61)]));
      await act(async () => disclosure("build")!.click());
      await act(async () => reads[0]!.resolve({ log: "2026-01-01T00:00:00Z one\n##[warning]two\n", truncated: false }));
      await act(async () => panel()!.querySelector<HTMLButtonElement>('button[aria-label="Copy log"]')!.click());
      expect(writeText).toHaveBeenCalledWith("one\nWarning: two");
    });

    it("says why a log is missing, and tries again", async () => {
      await show(result([actions("build", "success", 61), actions("huge", "success", 62)]));
      await act(async () => disclosure("build")!.click());
      await act(async () => reads[0]!.reject(new Error("offline")));
      expect(panel()?.dataset.reviewCheckLog).toBe("error");
      expect(panel()?.textContent).toContain("Couldn’t load the log.");
      const retry = [...panel()!.querySelectorAll("button")].find((b) => b.textContent === "Try again")!;
      await act(async () => retry.click());
      expect(reads.map((read) => read.checkRunId)).toEqual([61, 61]);
      await act(async () => reads[1]!.resolve({ log: "", truncated: false }));
      expect(panel()?.textContent).toBe("No output.");
      await act(async () => disclosure("build")!.click());
      await act(async () => disclosure("huge")!.click());
      await act(async () => reads[2]!.resolve({ log: null, truncated: true }));
      expect(panel()?.textContent).toBe("This log is too large to show here.");
    });

    it("shows a failed Actions run's reason above its log", async () => {
      await show(result([actions("test", "failure", 63, { reason: "3 tests failed" })]));
      await act(async () => disclosure("test")!.click());
      expect(host.querySelector("[data-review-check-reason]")?.textContent).toBe("3 tests failed");
      expect(panel()?.dataset.reviewCheckLog).toBe("loading");
      expect(provider.getCheckAnnotations).not.toHaveBeenCalled();
      expect(reads.map((read) => read.checkRunId)).toEqual([63]);
    });

    it("opens no log for a running run, another app's run or a commit status", async () => {
      await show(result([
        actions("build", null, 64),
        check("CodeRabbit", "success", { checkRunId: 65, rerunnable: false }),
        check("ci/legacy", "success"),
      ]));
      expect(disclosure("build")).toBeNull();
      expect(disclosure("CodeRabbit")).toBeNull();
      expect(disclosure("ci/legacy")).toBeNull();
    });

    it("closes smoothly, keeping the details inert until they have closed, and at once from the keyboard", async () => {
      vi.useFakeTimers();
      const original = window.matchMedia;
      window.matchMedia = ((query: string) => ({ matches: false, media: query })) as unknown as typeof window.matchMedia;
      onTestFinished(() => { window.matchMedia = original; });
      await show(result([actions("build", "success", 61)]));
      const details = () => host.querySelector<HTMLElement>("[data-review-check-row-details]");
      const press = () => disclosure("build")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      await act(async () => press());
      expect(details()?.hasAttribute("data-open")).toBe(true);
      expect(details()?.hasAttribute("data-instant")).toBe(false);
      await act(async () => press());
      expect(details()?.hasAttribute("data-open")).toBe(false);
      expect(details()?.hasAttribute("inert")).toBe(true);
      await act(async () => { vi.advanceTimersByTime(250); });
      expect(details()).toBeNull();
      await act(async () => disclosure("build")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })));
      expect(details()?.hasAttribute("data-instant")).toBe(true);
      await act(async () => disclosure("build")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })));
      expect(details()).toBeNull();
    });
  });

  describe("a GitHub Actions log as readable lines", () => {
    it("drops timestamps, colour codes and group ends, names markers and marks errors and warnings", () => {
      expect(checkLogLines("\uFEFF2026-01-01T00:00:00.1234567Z ##[group]Run x\r\n" +
        "2026-01-01T00:00:00Z [command]/usr/bin/git fetch\n##[endgroup]\n##[warning]Node 16\n##[error]Boom\n[error] kept as is\n\n\n"))
        .toEqual([
          { text: "Run x" },
          { text: "$ /usr/bin/git fetch" },
          { text: "Warning: Node 16", tone: "warning" },
          { text: "Error: Boom", tone: "error" },
          { text: "[error] kept as is" },
        ]);
    });
  });
});

describe("Fix failing checks shortcut", () => {
  async function renderActive(data: PrChecksResult, onAddToChat: (text: string) => void) {
    await act(async () =>
      root.render(
        createElement(ReviewChecksSection, {
          data, loading: false, error: null, prNumber: 7, branch: "topic",
          onAddToChat, onRetry: () => {}, active: true,
        }),
      ),
    );
  }

  beforeEach(() => {
    resetGitShortcutsForTests();
    useWorkspaceStore.setState({ activeChatId: null, newAgentFolder: "/fixture/checks" });
  });

  it("adds the failing checks to the chat, like Add failures to chat", async () => {
    const added = vi.fn();
    await renderActive(result([check("lint", "failure"), check("unit", "failure"), check("build", "success")]), added);
    await act(async () => requestGitShortcut("fix-checks"));
    expect(added).toHaveBeenCalledOnce();
    expect(added.mock.calls[0]![0]).toContain("lint`, `unit");
  });

  it("adds nothing when no check is failing", async () => {
    const added = vi.fn();
    await renderActive(result([check("build", "success")]), added);
    await act(async () => requestGitShortcut("fix-checks"));
    expect(added).not.toHaveBeenCalled();
  });
});
