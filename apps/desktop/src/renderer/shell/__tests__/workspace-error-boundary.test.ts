// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../platform/observability/analytics/posthog", () => ({ captureException: vi.fn() }));
const copied: string[] = [];
vi.mock("../../shared/lib/clipboard", () => ({
  copyToClipboardWithFallback: vi.fn(async (text: string) => { copied.push(text); return true; }),
}));

import { WorkspaceErrorBoundary } from "../workspace-error-boundary";

let host: HTMLDivElement;
let root: Root;
let crashing = new Set<string>();
// React rethrows caught render errors to window in development.
const swallow = (event: ErrorEvent) => event.preventDefault();

function Body({ workspace }: { workspace: string }) {
  if (crashing.has(workspace)) throw new Error(`render failed in ${workspace}`);
  return createElement("p", { "data-body": workspace }, `body ${workspace}`);
}

function Sidebar() {
  return createElement("nav", { "data-sidebar": "" }, "sidebar");
}

async function render(workspace: string) {
  await act(async () => root.render(createElement("div", null,
    createElement(Sidebar),
    createElement(WorkspaceErrorBoundary, {
      workspaceKey: workspace,
      name: workspace,
      children: createElement(Body, { workspace }),
    }),
  )));
}

function button(label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find((node) => node.textContent === label);
  if (!found) throw new Error(`no ${label} button`);
  return found;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  window.addEventListener("error", swallow);
  crashing = new Set();
  copied.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  window.removeEventListener("error", swallow);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps a crash inside the workspace area, so the sidebar stays", async () => {
  crashing.add("w-1");
  await render("w-1");

  expect(host.querySelector("[data-sidebar]")).not.toBeNull();
  const panel = host.querySelector("[data-workspace-error]");
  expect(panel?.getAttribute("role")).toBe("alert");
  expect(panel?.textContent).toContain("w-1 couldn't be shown");
  expect(host.querySelector("[data-body]")).toBeNull();
});

it("Retry remounts the workspace once the error is gone", async () => {
  crashing.add("w-1");
  await render("w-1");
  crashing.delete("w-1");

  await act(async () => button("Retry").click());

  expect(host.querySelector("[data-workspace-error]")).toBeNull();
  expect(host.querySelector('[data-body="w-1"]')).not.toBeNull();
});

it("switching to another workspace shows that workspace, not the old error", async () => {
  crashing.add("w-1");
  await render("w-1");

  await render("w-2");

  expect(host.querySelector("[data-workspace-error]")).toBeNull();
  expect(host.querySelector('[data-body="w-2"]')).not.toBeNull();
});

it("Copy details copies the error and its stacks", async () => {
  crashing.add("w-1");
  await render("w-1");

  await act(async () => button("Copy details").click());

  expect(copied).toHaveLength(1);
  expect(copied[0]).toContain("Error: render failed in w-1");
  expect(copied[0]).toContain("Component stack:");
  expect(copied[0]).toContain("Body");
});

it("wraps the workspace's chat and workbench, not the sidebar", () => {
  const source = readFileSync(resolve(process.cwd(), "apps/desktop/src/renderer/app-shell.tsx"), "utf8");
  const start = source.indexOf("<WorkspaceErrorBoundary");
  const end = source.indexOf("</WorkspaceErrorBoundary>");
  expect(start).toBeGreaterThan(-1);
  const wrapped = source.slice(start, end);
  expect(wrapped).toContain("<ConversationPane");
  expect(wrapped).toContain("<WorkbenchPane");
  expect(wrapped).not.toContain("<AppSidebar");
});
