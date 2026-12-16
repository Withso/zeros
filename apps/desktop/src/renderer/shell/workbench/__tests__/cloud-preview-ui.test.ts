import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserTab } from "../tab-model";
vi.mock("../../../features/team/cloud-workspace-account-access", () => ({ useCloudWorkspaceAccountAccess: () => true, hasCloudWorkspaceAccountAccess: () => true }));

vi.mock("../../../features/agent/sessions-hooks", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../features/agent/sessions-hooks")
  >()),
  useAgentSessions: () => ({}),
}));
vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  useNativeRuntime: () => ({ ready: true }),
}));

const folder =
  "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
afterEach(() => vi.unstubAllEnvs());

describe("preview-free cloud UI", () => {
  it("mounts a blank admission frame instead of navigating to Mac localhost", async () => {
    vi.stubEnv("VITE_CLOUD_WORKSPACE_PREVIEW_HOST_SUFFIXES", "preview.example.test");
    const { BrowserTab } = await import("../tabs/browser-tab");
    const { TooltipProvider } = await import("../../../shared/ui/primitives");
    const markup = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(BrowserTab, { tab: createBrowserTab({ url: "http://localhost:5173/" }), active: true, scope: folder })));
    expect(markup).not.toContain('src="http://localhost:5173/"');
  });
  it("hides cloud Open controls but retains Stop and Local controls", async () => {
    vi.stubEnv("VITE_CLOUD_WORKSPACE_PREVIEW_HOST_SUFFIXES", "");
    const { RunSessionButtons } =
      await import("../../terminal/run-session-buttons");
    const { TooltipProvider } = await import("../../../shared/ui/primitives");
    const props = {
      title: "Dev server",
      previewUrl: "http://localhost:5173/",
      onStop: () => {},
      onOpenPreview: () => {},
    };
    const cloud = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(RunSessionButtons, { ...props, folderKey: folder }),
      ),
    );
    expect(cloud).toContain('aria-label="Stop Dev server"');
    expect(cloud).not.toContain('aria-label="Open Dev server in Browser"');
    const local = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(RunSessionButtons, { ...props, folderKey: "/repo" }),
      ),
    );
    expect(local).toContain('aria-label="Open Dev server in Browser"');
  });
  it.each([["Local", "/repo"], ["Cloud", folder]])("shows a busy Stopping… control from the click until the run ends (%s)", async (_label, folderKey) => {
    const { RunSessionButtons } = await import("../../terminal/run-session-buttons");
    const { TooltipProvider } = await import("../../../shared/ui/primitives");
    const { setRunPending, clearRunPending } = await import("../../terminal/run-pending-store");
    const { runSessionId } = await import("../../../platform/workspace-run-identity");
    // The Stop button's own markup, from its opening tag to its close.
    const render = () => /<button[^>]*aria-label="Stop Dev server"[^>]*>.*?<\/button>/.exec(
      renderToStaticMarkup(createElement(TooltipProvider, null, createElement(RunSessionButtons, {
        title: "Dev server", folderKey, runActionId: "dev", showLabels: true, onStop: () => {}, onOpenPreview: () => {},
      }))))![0];
    const idle = render();
    expect(idle).toContain(">Stop</span>");
    expect(idle).not.toMatch(/ disabled=""| aria-busy=/);
    setRunPending(runSessionId(folderKey, "dev"), "stopping");
    try {
      const stop = render();
      expect(stop).toContain(">Stopping…</span>");
      expect(stop).toContain('disabled=""');
      expect(stop).toContain('aria-busy="true"');
    } finally {
      clearRunPending(runSessionId(folderKey, "dev"));
    }
  });
  it("does not restore a VM-local run URL as an unconfigured cloud iframe", async () => {
    vi.stubEnv("VITE_CLOUD_WORKSPACE_PREVIEW_HOST_SUFFIXES", "");
    const { BrowserTab } = await import("../tabs/browser-tab");
    const tab = createBrowserTab({ url: "http://localhost:5173/" });
    const markup = renderToStaticMarkup(
      createElement(BrowserTab, { tab, active: true, scope: folder }),
    );
    expect(markup).toContain("Previews aren’t available in cloud workspaces yet");
    // Nothing to retry: a plain state, not an error banner.
    expect(markup).not.toContain("Retry");
    expect(markup).not.toContain("<iframe");
  });
  it("does not suggest VM-local previews in an empty cloud Browser", async () => {
    vi.stubEnv("VITE_CLOUD_WORKSPACE_PREVIEW_HOST_SUFFIXES", "");
    const { BrowserTab } = await import("../tabs/browser-tab");
    const { TooltipProvider } = await import("../../../shared/ui/primitives");
    const render = (scope: string) =>
      renderToStaticMarkup(
        createElement(
          TooltipProvider,
          null,
          createElement(BrowserTab, {
            tab: createBrowserTab(),
            active: true,
            scope,
          }),
        ),
      );
    const cloud = render(folder);
    expect(cloud).not.toContain("localhost:3000");
    expect(cloud).not.toContain("localhost:5173");
    expect(cloud).not.toContain("localhost:8080");
    expect(cloud).not.toContain("Local servers");
    expect(cloud).not.toContain("Server options");
    expect(cloud).toContain("Previews aren’t available in cloud workspaces yet");
    expect(cloud).not.toContain("<iframe");
    const local = render("/repo");
    expect(local).toContain("Local servers");
    expect(local).toContain("Server options");
    expect(local).not.toContain("Previews aren’t available");
  });
  it("keeps conversation-owned agent browsers independent from preview domains", async () => {
    vi.stubEnv("VITE_CLOUD_WORKSPACE_PREVIEW_HOST_SUFFIXES", "");
    const { BrowserTab } = await import("../tabs/browser-tab");
    const { TooltipProvider } = await import("../../../shared/ui/primitives");
    const tab = createBrowserTab({
      url: "http://localhost:5173/",
      browserConversationId: "33333333-3333-4333-8333-333333333333",
    });
    const markup = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(BrowserTab, { tab, active: false, scope: folder }),
      ),
    );
    // The agent's own browser keeps its toolbar; only the empty page's server
    // list says previews are unavailable here.
    expect(markup).toContain('aria-label="Browser URL"');
    expect(markup).toContain("The agent’s browser opens here when it visits a page.");
    expect(markup).not.toContain("<iframe");
  });
});
