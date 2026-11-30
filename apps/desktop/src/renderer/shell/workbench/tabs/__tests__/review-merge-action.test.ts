// @vitest-environment jsdom

import React, { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { resolveReviewProvider } from "../../../pr/review-provider";
import { MergeAction } from "../review-overview";

vi.mock("@/renderer/shared/ui/primitives", async (load) => ({
  ...await load<typeof import("@/renderer/shared/ui/primitives")>(),
  Tooltip: ({ label, children }: { label: string; children: ReactNode }) =>
    createElement("div", { "data-tooltip": label }, children),
  DropdownMenuContent: ({ children }: { children: ReactNode }) => children,
  DropdownMenuLabel: ({ children }: { children: ReactNode }) => children,
  DropdownMenuRadioGroup: ({ children }: { children: ReactNode }) => children,
  DropdownMenuRadioItem: (props: React.HTMLAttributes<HTMLDivElement>) => createElement("div", props),
}));

vi.mock("@/renderer/shared/ui/primitives/split-button", () => ({
  SplitButton: ({ children, menu, onClick, disabled }: {
    children: ReactNode; menu: ReactNode; onClick: () => void; disabled: boolean;
  }) => createElement(React.Fragment, null,
    createElement("button", { onClick, disabled }, children), menu),
}));

afterEach(() => window.localStorage.clear());

const provider = resolveReviewProvider("github.com")!;

function withMergeAction(
  props: Pick<React.ComponentProps<typeof MergeAction>, "allowedMethods" | "disabledReason">,
  inspect: (host: HTMLElement, onMerge: ReturnType<typeof vi.fn>) => void,
) {
  const host = document.createElement("div");
  const root = createRoot(host);
  const onMerge = vi.fn();
  try {
    act(() => root.render(createElement(MergeAction, {
      ...props, provider, onMerge, busy: false, baseBranch: "main", commitCount: 3,
    })));
    inspect(host, onMerge);
  } finally {
    act(() => root.unmount());
  }
}

it("shows only permitted methods and ignores a remembered method the repo disabled", () => {
  window.localStorage.setItem("zeros.review.merge-method.github:github.com", "squash");
  withMergeAction({ allowedMethods: ["merge", "rebase"], disabledReason: null }, (host, onMerge) => {
    expect([...host.querySelectorAll("[data-merge-method]")].map((item) => item.getAttribute("data-merge-method")))
      .toEqual(["merge", "rebase"]);
    host.querySelector("button")?.click();
    expect(onMerge).toHaveBeenCalledWith("rebase");
  });
});

it("uses the remembered method when repository settings are unknown", () => {
  window.localStorage.setItem("zeros.review.merge-method.github:github.com", "merge");
  withMergeAction({ allowedMethods: undefined, disabledReason: null }, (host, onMerge) => {
    host.querySelector("button")?.click();
    expect(onMerge).toHaveBeenCalledWith("merge");
  });
});

it.each([
  [["squash"] as ["squash"], "You don't have permission to merge in example/repo", "You don't have permission to merge in example/repo"],
  [[], null, "This repository has no merge method enabled."],
] as const)("disables Merge and supplies a tooltip for %s", (allowedMethods, disabledReason, tooltip) => {
  withMergeAction({ allowedMethods: [...allowedMethods], disabledReason }, (host) => {
    expect(host.querySelector("button")?.disabled).toBe(true);
    expect(host.querySelector("[data-tooltip]")?.getAttribute("data-tooltip")).toBe(tooltip);
  });
});
