// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  ownersError: null as Error | null,
  openSettings: vi.fn(),
}));
// The owners read after its one silent retry has settled on a failure.
vi.mock("../../../state/use-recovering-read", () => ({
  useRecoveringRead: () => ({ data: undefined, error: mocks.ownersError, refresh: vi.fn() }),
}));
vi.mock("../../../features/settings/use-open-github-settings", () => ({
  useOpenGithubSettings: () => mocks.openSettings,
}));

import { InitializeProjectDialog } from "../initialize-project";
import { PublishToGithubDialog } from "../publish-to-github";
import { WorkspaceOpError } from "../../../platform/bridge/workspace-bridge";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.replaceChildren();
  vi.clearAllMocks();
});
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(item => item.textContent === label)!;

describe("Initialize a folder", () => {
  it("offers to publish to GitHub, off until asked", () => {
    const onConfirm = vi.fn();
    act(() => root.render(createElement(InitializeProjectDialog, { folder: "/code/app", onClose: vi.fn(), onConfirm })));
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("Create a workspace?");
    const toggle = document.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    act(() => button("Initialize git and create").click());
    expect(onConfirm).toHaveBeenLastCalledWith("/code/app", { publish: false });
    act(() => toggle.click());
    act(() => button("Initialize git and create").click());
    expect(onConfirm).toHaveBeenLastCalledWith("/code/app", { publish: true });
  });
});

describe("Publish to GitHub", () => {
  it("offers sign-in when GitHub isn't connected", async () => {
    mocks.ownersError = new WorkspaceOpError({ type: "WORKSPACE_ERROR", op: "gh.listOwners", code: "NOT_AUTHENTICATED", message: "Not signed in" });
    const onOpenChange = vi.fn();
    await act(async () => {
      root.render(createElement(TooltipProvider, null,
        createElement(PublishToGithubDialog, { open: true, onOpenChange, repoRoot: "/code/app" })));
    });
    expect(document.body.textContent).toContain("Sign in to GitHub to publish.");
    act(() => button("Sign in").click());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(mocks.openSettings).toHaveBeenCalledOnce();
  });

  it("keeps Retry for other failures", async () => {
    mocks.ownersError = new WorkspaceOpError({ type: "WORKSPACE_ERROR", op: "gh.listOwners", code: "NETWORK_ERROR", message: "offline" });
    await act(async () => {
      root.render(createElement(TooltipProvider, null,
        createElement(PublishToGithubDialog, { open: true, onOpenChange: vi.fn(), repoRoot: "/code/app" })));
    });
    expect(document.body.textContent).toContain("Couldn't load GitHub accounts.");
    expect(document.body.textContent).not.toContain("Sign in");
  });
});
