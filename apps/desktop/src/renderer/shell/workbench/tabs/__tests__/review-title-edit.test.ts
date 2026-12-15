// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({ toastError: vi.fn(), ghPrUpdate: vi.fn() }));
vi.mock("@/renderer/shared/ui/primitives/elements", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  toast: { error: f.toastError, success: vi.fn() },
}));
vi.mock("../../../../platform/git", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ghPrUpdate: f.ghPrUpdate,
}));

import type { PR } from "../../../../platform/git";
import { resolveReviewProvider } from "../../../pr/review-provider";
import { normalizePrTitle, ReviewHeader } from "../review-overview";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const pr = {
  number: 42,
  title: "Fix login redirect loop",
  state: "ready",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  headBranch: "alex/fix-login",
  baseBranch: "main",
  authorLogin: "alex",
  authorAvatarUrl: null,
  url: "https://github.com/acme/web/pull/42",
} as unknown as PR;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  f.toastError.mockReset();
  f.ghPrUpdate.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const render = async (onSaveTitle: ((title: string) => Promise<void>) | null, shown: PR = pr) =>
  act(async () =>
    root.render(
      createElement(ReviewHeader, {
        pr: shown, repoSlug: "acme/web", hostLabel: "GitHub", prUrl: shown.url, changes: null, onRefresh: () => {}, onSaveTitle,
      }),
    ),
  );
const title = () => host.querySelector<HTMLElement>("[data-review-title]")!;
const key = async (k: string) =>
  act(async () => { title().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
const edit = async () => act(async () => { title().dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });

describe("Review header title", () => {
  it("double-click edits the heading in place; Enter saves the new title", async () => {
    const save = vi.fn(async () => {});
    await render(save);
    const staticClass = title().className;
    await edit();
    expect(title().tagName).toBe("H2");
    expect(title().getAttribute("contenteditable")).toBe("plaintext-only");
    expect(title().textContent).toBe(pr.title);
    // Same type and box as the static heading; no border or ring is added.
    expect(title().className).toBe(`${staticClass} cursor-text outline-none`);
    expect(host.querySelector("button[aria-label='Save'], input, textarea")).toBeNull();
    title().textContent = "  Fix the login\nredirect loop ";
    await key("Enter");
    expect(save).toHaveBeenCalledWith("Fix the login redirect loop");
    expect(title().hasAttribute("contenteditable")).toBe(false);
  });

  it("Escape restores the title without saving", async () => {
    const save = vi.fn(async () => {});
    await render(save);
    await edit();
    title().textContent = "Something else";
    await key("Escape");
    expect(save).not.toHaveBeenCalled();
    expect(title().hasAttribute("contenteditable")).toBe(false);
    expect(title().textContent).toBe(pr.title);
  });

  it("leaving the title saves it; an unchanged or empty title just stops editing", async () => {
    const save = vi.fn(async () => {});
    await render(save);
    await edit();
    await act(async () => { title().dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    expect(save).not.toHaveBeenCalled();
    await edit();
    title().textContent = "   ";
    await key("Enter");
    expect(save).not.toHaveBeenCalled();
    expect(title().textContent).toBe(pr.title);
    await edit();
    title().textContent = "Renamed";
    await act(async () => { title().dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    expect(save).toHaveBeenCalledWith("Renamed");
  });

  it("a failed save keeps the typed text and says why", async () => {
    const save = vi.fn(async () => { throw new Error("Resource not accessible by integration"); });
    await render(save);
    await edit();
    title().textContent = "My better title";
    await key("Enter");
    expect(f.toastError).toHaveBeenCalledWith("Couldn’t rename the pull request", {
      description: "Resource not accessible by integration",
    });
    expect(title().getAttribute("contenteditable")).toBe("plaintext-only");
    expect(title().textContent).toBe("My better title");
  });

  it("stays static when the title can't be saved (a saved copy)", async () => {
    await render(null);
    await edit();
    expect(title().hasAttribute("contenteditable")).toBe(false);
  });

  it("normalizes pasted whitespace", () => {
    expect(normalizePrTitle("\n a \t b \n")).toBe("a b");
  });
});

describe("GitHub review provider", () => {
  it("renames through the same PR update call as the description, sending only the title", async () => {
    f.ghPrUpdate.mockResolvedValue(pr);
    const provider = resolveReviewProvider("github.com")!;
    await provider.updateTitle!({ workspaceId: "ws-1", hostOrigin: "github.com", reviewRef: "42" } as never, "New title");
    expect(f.ghPrUpdate).toHaveBeenCalledWith({ workspaceId: "ws-1", prNumber: 42, title: "New title" });
  });
});
