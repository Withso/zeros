import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { TerminalWorkbenchLayout } from "../terminal-workbench-layout";

const render = (folder: string, canRunSetup = true) => renderToStaticMarkup(createElement(TerminalWorkbenchLayout, {
  folder, tab: null, entries: [{ id: "setup", title: "Setup", kind: "setup", icon: "Play" }], onSelect: vi.fn(), onClose: vi.fn(), onAdd: vi.fn(),
  onConfigure: vi.fn(), onConfigureIntent: vi.fn(), onRun: vi.fn(), onRunSetup: canRunSetup ? vi.fn() : undefined,
  setupRunDisabled: false, onStop: vi.fn(), onOpenPreview: vi.fn(), onDock: vi.fn(),
  onToggleSidebar: vi.fn(), bodyRef: vi.fn(),
}));

it("only offers the Setup row shortcut to someone allowed to run scripts", () => {
  expect(render("paired", false)).not.toContain('aria-label="Run Setup"');
  expect(render("paired", true)).toContain('aria-label="Run Setup"');
});

it("explains why the Cloud terminal list is missing Run actions", () => {
  const cloudFolder = cloudWorkspaceKey({ organizationId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222" });
  expect(render(cloudFolder)).toContain("Run actions aren’t available in Cloud yet.");
  expect(render("/Users/dev/zeros")).not.toContain("Run actions aren’t available in Cloud yet.");
});
