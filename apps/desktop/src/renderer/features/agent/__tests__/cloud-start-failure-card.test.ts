// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import type { CloudWorkspaceDocument } from "../../../platform/cloud-workspace-contract";
import * as catalog from "../../../state/cloud-workspace-catalog";
import { toast } from "../../../shared/ui/primitives/elements";
import { TurnFailureCard } from "../turn-failure-card";
import { WORKSPACE_START_FAILED } from "../turn-failure";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const folder = cloudWorkspaceKey(target);
const failure = { kind: WORKSPACE_START_FAILED, message: "Original message", newChatAllowed: true };
const retry = vi.fn();
const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
let doc: CloudWorkspaceDocument;
const render = (key = folder, readOnly = false) => act(() => root.render(createElement(TurnFailureCard,
  { folder: key, failure, onRetry: retry, onRetryNewChat: vi.fn(), readOnly })));
const button = () => container.querySelector("button")!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(container);
  doc = { status: "failed", id: target.workspaceId, organizationId: target.organizationId,
    error: { code: "worker_boot_timeout", message: "The live reason." },
    capabilities: { canWrite: true, canStart: true, recoverable: true } } as CloudWorkspaceDocument;
  vi.spyOn(catalog, "cloudWorkspaceDocument").mockImplementation(key => cloudWorkspaceKey(key) === folder ? doc : undefined);
  vi.spyOn(toast, "error").mockImplementation(() => 1);
  retry.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the reason without a second wake instruction above Start and send again", () => {
  doc = { ...doc, wakesOnUseUntil: null, error: { code: "worker_boot_timeout", message: "The work is kept. Wake it to try again." } };
  render();
  expect(container.textContent).toContain("The work is kept.");
  expect(container.textContent).not.toContain("Wake it to try again.");
  expect(button().textContent?.trim()).toBe("Start and send again");
});

it.each(["recover", "wake"] as const)("starts once via %s before retrying as soon as waking", async operation => {
  if (operation === "wake") delete doc.capabilities.recoverable;
  let resolve!: (value: CloudWorkspaceDocument) => void;
  const start = vi.spyOn(catalog, "manageCloudWorkspace").mockImplementation(() => new Promise(r => { resolve = r; }));
  render();
  expect(container.textContent).toContain("This message wasn't sent.");
  expect(container.textContent).toContain("The live reason.");
  expect(container.querySelectorAll("button")).toHaveLength(1);
  expect(button().textContent?.trim()).toBe("Start and send again");
  act(() => { button().click(); button().click(); });
  expect(button().disabled).toBe(true);
  expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target), operation);
  expect(retry).not.toHaveBeenCalled();
  doc = { ...doc, status: "waking" };
  await act(async () => resolve(doc));
  expect(retry).toHaveBeenCalledTimes(1);
});

it("leaves the card and shows the lifecycle error without sending when start fails", async () => {
  vi.spyOn(catalog, "manageCloudWorkspace").mockRejectedValue(new Error("Start failed"));
  render();
  await act(async () => button().click());
  expect(toast.error).toHaveBeenCalledWith("Couldn't start cloud workspace", expect.anything());
  expect(retry).not.toHaveBeenCalled();
  expect(button().disabled).toBe(false);
  expect(container.textContent).toContain("The live reason.");
});

it("shows no action for permanent failures or readers and reverts to Retry after sleep", () => {
  render(folder, true);
  expect(button()).toBeNull();
  doc = { ...doc, capabilities: { ...doc.capabilities, canStart: false } };
  render();
  expect(container.textContent).toContain("The live reason.");
  expect(button()).toBeNull();
  doc = { ...doc, status: "stopped" };
  render();
  expect(container.textContent).toContain(failure.message);
  expect(button().textContent?.trim()).toBe("Retry");
  act(() => button().click());
  expect(retry).toHaveBeenCalledTimes(1);
});

it.each(["/personal", "/organization", "remote://computer/folder", folder.replace("22222222-", "44444444-")])(
  "does not carry a failed workspace over to %s", key => {
    render();
    render(key);
    expect(container.textContent).toContain(failure.message);
    expect(button().textContent?.trim()).toBe("Retry");
  });

it.each([true, false])("uses a short fallback when no reason arrives (can start %s)", canStart => {
  doc = { ...doc, error: null, capabilities: { ...doc.capabilities, canStart } };
  render();
  expect(container.textContent).toContain(canStart ? "This workspace couldn't start. Start it to try again." : "This cloud workspace is unavailable.");
  expect(!!button()).toBe(canStart);
});

it("does not send if a newer stop has already superseded the start", async () => {
  vi.spyOn(catalog, "manageCloudWorkspace").mockImplementation(async () => {
    doc = { ...doc, status: "stopped", error: null };
    return doc;
  });
  render();
  await act(async () => button().click());
  expect(retry).not.toHaveBeenCalled();
});

it("queues during recovery that first finishes an interrupted stop", async () => {
  vi.spyOn(catalog, "manageCloudWorkspace").mockImplementation(async () => {
    doc = { ...doc, status: "stopping" };
    return doc;
  });
  render();
  await act(async () => button().click());
  expect(retry).toHaveBeenCalledOnce();
});

it("respects a newer user stop in the catalog even when recovery returns waking", async () => {
  vi.spyOn(catalog, "manageCloudWorkspace").mockImplementation(async () => {
    const answer = { ...doc, status: "waking" };
    doc = { ...doc, status: "stopping", personStoppedAt: "2026-12-30T10:00:00Z" };
    return answer;
  });
  render();
  await act(async () => button().click());
  expect(retry).not.toHaveBeenCalled();
});
