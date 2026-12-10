// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrCheck, PrChecksResult } from "../../../../platform/git";
import { ReviewChecksSection } from "../review-checks";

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

    it("swaps the red X for a chevron on hover or keyboard focus, turned down while open", async () => {
      await render(result([check("test", "failure", { reason: "3 tests failed" })]));
      const row = host.querySelector('[data-review-check="test"]')!;
      const chevron = () => row.querySelector("[data-review-check-chevron]")!;
      const glyph = row.querySelector(".lucide-circle-x")!.parentElement!;
      expect(glyph.className).toContain("group-hover:invisible");
      expect(glyph.className).toContain("group-has-[[data-list-row-disclosure]:focus-visible]:invisible");
      expect(chevron().getAttribute("class")).toContain("hidden");
      expect(chevron().getAttribute("class")).toContain("group-hover:block");
      expect(chevron().getAttribute("class")).toContain("group-has-[[data-list-row-disclosure]:focus-visible]:block");
      expect(chevron().getAttribute("class")).toContain("lucide-chevron-right");
      expect(row.className).not.toMatch(/hover:bg-(?!bg1-hover)/);
      await act(async () => disclosure("test")!.click());
      expect(chevron().getAttribute("class")).toContain("lucide-chevron-down");
    });

    it("leaves rows without a reason, and passing rows, as they were", async () => {
      await render(result([check("lint", "failure"), check("build", "success", { reason: "Ignored" })]));
      expect(host.querySelector("button[aria-expanded][data-list-row-disclosure]")).toBeNull();
      expect(host.querySelector("[data-review-check-chevron]")).toBeNull();
      const row = host.querySelector('[data-review-check="lint"]')!;
      expect(row.firstElementChild?.classList.contains("lucide-circle-x")).toBe(true);
    });
  });
});
