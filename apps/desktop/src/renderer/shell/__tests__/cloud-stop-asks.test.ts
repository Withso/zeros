// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudScopedId, cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { remoteWorkspaceRow } from "../../platform/bridge/remote-panel-requests";
import type { CloudWorkspaceDocument } from "../../platform/cloud-workspaces";
import type { Workspace } from "../../platform/git";
import { BLANK, useSessionsStore } from "../../features/agent/sessions-store";
import { TooltipProvider } from "../../shared/ui/primitives";

const mocks = vi.hoisted(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof IntersectionObserver;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return { manage: vi.fn(async () => {}), live: null as "working" | "waiting" | null, turns: true };
});
vi.mock("../../features/team/cloud-workspace-account-access", async original => ({
  ...await original<typeof import("../../features/team/cloud-workspace-account-access")>(), useCloudWorkspaceAccountAccess: () => true,
}));
vi.mock("../../state/cloud-workspace-catalog", async original => ({
  ...await original<typeof import("../../state/cloud-workspace-catalog")>(), manageCloudWorkspace: mocks.manage,
}));
vi.mock("../../state/cloud-account-stream", async original => ({
  ...await original<typeof import("../../state/cloud-account-stream")>(), accountStreamLiveTurn: () => mocks.live, accountStreamProvesTurnsFor: () => mocks.turns,
}));

import { acceptCloudWorkspaceDocument, clearCloudWorkspaceCatalog } from "../../state/cloud-workspace-catalog";
import { CloudWorkspaceDetails } from "../conversation/cloud-workspace-details";
import { SidebarWorkspaceRow } from "../sidebar-workspace-row";

const organizationId = "11111111-1111-4111-8111-111111111111", workspaceId = "22222222-2222-4222-8222-222222222222";
const folder = cloudWorkspaceKey({ organizationId, workspaceId }), chat = cloudScopedId({ organizationId, workspaceId }, "chat");
const document_ = {
  id: workspaceId, organizationId, teamId: organizationId, name: "w-7", createdBy: organizationId, placement: "cloud",
  status: "ready", version: 1, error: null, createdAt: "2026-09-26T00:00:00Z", updatedAt: "2026-09-26T00:00:00Z", deletedAt: null,
  capabilities: { canWrite: true, canManage: true, canStart: false, startUnavailableReason: null },
  repository: { forge: "github.com", owner: "example", name: "repo", revision: "refs/heads/main" },
  generation: { number: 1, architecture: "x86_64", resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 }, observedState: "ready", lastObservedAt: null },
} as CloudWorkspaceDocument;
const row = { ...remoteWorkspaceRow({ hostId: organizationId, workspaceId }, { title: "Fix login", branch: "" }) as Workspace, id: folder, path: folder, placement: undefined } as Workspace;

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  mocks.manage.mockClear(); mocks.live = null; mocks.turns = true;
  Element.prototype.getAnimations ??= () => [];
  Element.prototype.checkVisibility ??= () => true;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
  window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  clearCloudWorkspaceCatalog(); acceptCloudWorkspaceDocument(document_);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = ""; clearCloudWorkspaceCatalog();
  useSessionsStore.setState(useSessionsStore.getInitialState());
});

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
const named = (role: string, text: string) => [...document.querySelectorAll<HTMLElement>(role)].find(item => item.textContent?.trim() === text);
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][data-state="open"]:not([aria-label])');

let draw: (workspace: CloudWorkspaceDocument) => void;
/** Each place with "Stop workspace", and a press on it. */
const places = {
  "the left bar": async () => {
    draw = () => root.render(createElement(TooltipProvider, { children: createElement(SidebarWorkspaceRow, {
      workspace: row, repositoryLead: false, grouped: true, active: false, project: null, chatIds: [chat], onSelect() {}, onPrefetch() {},
    }) }));
    await act(async () => draw(document_));
    await act(async () => { document.querySelector("[data-sidebar-workspace-row], [role=button], button")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 5, clientY: 5 })); });
    await act(async () => named('[role="menuitem"]', "Stop workspace")!.click());
    await settle();
  },
  "the details card": async () => {
    draw = workspace => root.render(createElement(TooltipProvider, { children: createElement(CloudWorkspaceDetails, { folder, name: "w-7", title: "Fix login", workspace }) }));
    await act(async () => draw(document_));
    await act(async () => document.querySelector<HTMLElement>("button")!.click());
    await act(async () => named("button", "Stop workspace")!.click());
    await settle();
  },
};
const work = {
  "works": () => useSessionsStore.getState().setSession(chat, { ...BLANK, agentId: "claude", cwd: folder, status: "streaming" } as never),
  "waits for an answer": () => useSessionsStore.getState().setSession(chat, { ...BLANK, agentId: "codex", cwd: folder, status: "streaming", pendingQuestions: [{ questionId: "q", request: { blocking: true } }] } as never),
  // Its turn has settled, the question stands: nothing but the question says so.
  "waits for a yes": () => useSessionsStore.getState().setSession(chat, { ...BLANK, agentId: "claude", cwd: folder, status: "ready", pendingPermission: { permissionId: "p", request: { options: [] } } } as never),
  "works for somebody on another computer": () => { mocks.live = "working"; },
  // Compact now runs outside a turn.
  "compacts its chat": () => useSessionsStore.getState().setSession(chat, { ...BLANK, agentId: "codex", cwd: folder, status: "ready",
    messages: [{ id: "c", kind: "tool", toolKind: "compaction", toolCallId: "c", title: "Compact", status: "in_progress", createdAt: 1 }] } as never),
  // The chat isn't loaded here: only its question is known.
  "waits for this computer": () => useSessionsStore.getState().setAskingChats(new Set([chat])),
};

describe.each(Object.entries(places))("Stop workspace in %s", (_, press) => {
  it.each(Object.entries(work))("asks first while an agent %s", async (_state, begin) => {
    act(() => { begin(); });
    await press();
    expect(mocks.manage).not.toHaveBeenCalled();
    expect(dialog()?.textContent).toContain("“Fix login” is working. Its agent stops; its files and chats are kept.");
    await act(async () => named('[role="dialog"] button', "Cancel")!.click());
    expect(dialog()).toBeNull();
    expect(mocks.manage).not.toHaveBeenCalled();
    act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await press();
    await act(async () => [...dialog()!.querySelectorAll("button")].find(item => item.textContent === "Stop workspace")!.click());
    expect(mocks.manage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ organizationId, workspaceId }), "stop");
  });

  it("asks too when this computer can't tell, and says so", async () => {
    mocks.turns = false;
    await press();
    expect(mocks.manage).not.toHaveBeenCalled();
    expect(dialog()?.textContent).toContain("“Fix login” may be working. Its agent stops; its files and chats are kept.");
    await act(async () => [...dialog()!.querySelectorAll("button")].find(item => item.textContent === "Stop workspace")!.click());
    expect(mocks.manage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ organizationId, workspaceId }), "stop");
  });

  it("stops at once when none works", async () => {
    act(() => useSessionsStore.getState().setSession(chat, { ...BLANK, agentId: "claude", cwd: folder, status: "ready" } as never));
    await press();
    expect(dialog()).toBeNull();
    expect(mocks.manage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ organizationId, workspaceId }), "stop");
  });

  it("takes the question away when the workspace stops meanwhile, for good", async () => {
    act(() => { work.works(); });
    await press();
    expect(dialog()).not.toBeNull();
    for (const [status, version] of [["stopped", 2], ["ready", 3]] as const) {
      const next = { ...document_, status, version, updatedAt: `2026-09-26T00:0${version}:00Z` } as CloudWorkspaceDocument;
      await act(async () => { acceptCloudWorkspaceDocument(next); draw(next); });
      expect(dialog()).toBeNull();
    }
    expect(mocks.manage).not.toHaveBeenCalled();
  });
});
