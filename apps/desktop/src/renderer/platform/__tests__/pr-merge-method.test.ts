// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  mergeButtonTooltip,
  rememberPrMergeMethods,
  savePreferredMergeMethod,
  usePrMergeMethods,
  GITHUB_REVIEW_KEY,
} from "../pr-merge-method";

afterEach(() => window.localStorage.clear());

describe("mergeButtonTooltip", () => {
  it("names squash when nothing is remembered and every method is allowed", () => {
    expect(mergeButtonTooltip(undefined)).toBe("Squash and merge");
  });

  it("names the remembered method when the repository allows it", () => {
    savePreferredMergeMethod(GITHUB_REVIEW_KEY, "rebase");
    expect(mergeButtonTooltip(["squash", "rebase", "merge"])).toBe("Rebase and merge");
  });

  it("falls back to the first allowed method when the remembered one is not allowed", () => {
    savePreferredMergeMethod(GITHUB_REVIEW_KEY, "squash");
    expect(mergeButtonTooltip(["merge"])).toBe("Create a merge commit");
  });

  it("says Merge when the repository allows no method", () => {
    expect(mergeButtonTooltip([])).toBe("Merge");
  });
});

describe("usePrMergeMethods", () => {
  it("shares a read PR's allowed methods by workspace and PR number", () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const seen: Array<readonly string[] | undefined> = [];
    function Probe() {
      seen.push(usePrMergeMethods("ws-a", 7));
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(createElement(Probe)));
    expect(seen.at(-1)).toBeUndefined();
    act(() => rememberPrMergeMethods("ws-a", 7, ["merge"]));
    expect(seen.at(-1)).toEqual(["merge"]);
    const first = seen.at(-1);
    const renders = seen.length;
    act(() => rememberPrMergeMethods("ws-a", 7, ["merge"]));
    act(() => rememberPrMergeMethods("ws-b", 7, ["rebase"]));
    expect(seen.length).toBe(renders);
    expect(seen.at(-1)).toBe(first);
    act(() => root.unmount());
  });
});
