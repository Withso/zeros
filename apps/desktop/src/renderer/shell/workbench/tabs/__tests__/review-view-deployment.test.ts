// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PR, PrDeployment } from "../../../../platform/git";
import { ReviewHeader } from "../review-overview";
import { viewableDeployments } from "../review-model";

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
  document.body.innerHTML = "";
});

const pr = {
  state: "ready",
  number: 42,
  title: "Fix login redirect loop",
  createdAt: Date.now() - 86_400_000,
  updatedAt: Date.now(),
  headBranch: "fix-login",
  baseBranch: "main",
  authorLogin: "contributor",
  authorAvatarUrl: null,
  url: "https://github.com/fixture/repository/pull/42",
} as unknown as PR;
const deployment = (environment: string, url: string | null, state = "success"): PrDeployment =>
  ({ environment, state, description: null, url });

async function render(deployments?: PrDeployment[]) {
  await act(async () =>
    root.render(createElement(ReviewHeader, {
      pr, repoSlug: null, hostLabel: "GitHub", prUrl: null, changes: null, onRefresh: () => {}, deployments,
    })),
  );
  return host.querySelector<HTMLElement>("[data-review-view-deployment]");
}

describe("View deployment in the Review header", () => {
  it("is hidden while no deployment has a web address", async () => {
    expect(await render()).toBeNull();
    expect(await render([deployment("docs", null, "in_progress"), deployment("odd", "javascript:alert(1)")])).toBeNull();
  });

  it("opens the only deployment directly", async () => {
    const button = await render([deployment("docs", null), deployment("Preview", "https://preview.example.test")]);
    expect(button?.tagName).toBe("A");
    expect(button?.getAttribute("href")).toBe("https://preview.example.test");
    expect(button?.getAttribute("target")).toBe("_blank");
    expect(button?.textContent).toBe("View deployment");
  });

  it("lists several by name and state in a menu", async () => {
    const button = await render([
      deployment("Preview", "https://preview.example.test"),
      deployment("staging", "https://staging.example.test", "in_progress"),
      deployment("Preview again", "https://preview.example.test"),
    ]);
    expect(button?.tagName).toBe("BUTTON");
    await act(async () => {
      button!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const options = [...document.querySelectorAll<HTMLAnchorElement>("[data-review-deployment-option]")];
    expect(options.map((option) => [option.dataset.reviewDeploymentOption, option.getAttribute("href"), option.textContent]))
      .toEqual([
        ["Preview", "https://preview.example.test", "PreviewReady"],
        ["staging", "https://staging.example.test", "stagingDeploying"],
      ]);
  });

  it("keeps one entry per address, in the Checks tab's order", () => {
    expect(viewableDeployments([
      deployment("a", "https://a.example.test"),
      deployment("b", null),
      deployment("c", "https://a.example.test"),
      deployment("d", "HTTP://d.example.test"),
    ]).map((d) => d.environment)).toEqual(["a", "d"]);
    expect(viewableDeployments(undefined)).toEqual([]);
  });
});
