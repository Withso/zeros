import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  listeners: new Map<string, (value: unknown) => void>(),
  effects: [] as Array<() => void | (() => void)>,
  session: { access_token: "fixture-session", user: { sub: "account-a", email: "a@example.test", name: null, provider: "workos" as const } },
  enabled: false, list: vi.fn(), detail: vi.fn(),
}));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useEffect: (effect: () => void | (() => void)) => { harness.effects.push(effect); },
}));
vi.mock("../../features/auth/auth-store", async original => ({
  ...await original<typeof import("../../features/auth/auth-store")>(),
  getSession: async () => harness.session,
  onAuthStateChange: () => () => {},
}));
vi.mock("../../platform/runtime", async original => ({
  ...await original<typeof import("../../platform/runtime")>(),
  nativeListen: async (name: string, fn: (value: unknown) => void) => {
    harness.listeners.set(name, fn); return () => harness.listeners.delete(name);
  },
}));
vi.mock("../../platform/cloud-capability", () => ({ cloudWorkspaceCapability: async () => ({ enabled: harness.enabled }) }));
vi.mock("../../platform/cloud-workspaces", async original => ({
  ...await original<typeof import("../../platform/cloud-workspaces")>(), listCloudWorkspaceCatalogSnapshot: harness.list,
  getCloudWorkspaceDocument: harness.detail,
}));

const folder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const chatId = "cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:chat";
beforeEach(() => {
  vi.resetModules();
  harness.effects.length = 0;
  harness.enabled = false;
  harness.list.mockReset().mockResolvedValue({ workspaces: [], catalogVersion: null, complete: true });
  harness.detail.mockReset().mockReturnValue(new Promise(() => {}));
  const storage = new Map([["zeros:ui-state:v1", JSON.stringify({ activePage: "workspace", activeChatId: chatId, lastWorkspaceFolder: folder, activeChatByFolder: { [folder]: chatId } })]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  vi.stubGlobal("window", { setTimeout: vi.fn(() => 1), clearTimeout: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), localStorage });
});

it("starts catalog validation when authoritative membership arrives after a cold lifecycle mount", async () => {
  harness.enabled = true;
  const { CloudWorkspaceLifecycle } = await import("../cloud-workspace-lifecycle");
  const { acceptOrganizationSnapshot } = await import("../../features/team/team-store");
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: vi.fn(), removeEventListener: vi.fn() });
  renderToStaticMarkup(createElement(CloudWorkspaceLifecycle));
  const off = harness.effects[0]!();
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(harness.list).not.toHaveBeenCalled();
    const organizations = [{ id: "11111111-1111-4111-8111-111111111111", name: "Fixture", slug: "fixture", logo: null,
      role: "member" as const, isPersonal: false, defaultTeamId: null, workspaceCapabilities: { local: false, cloud: true },
      teamCapabilities: { multiple: false as const, canCreate: false as const } }];
    acceptOrganizationSnapshot({ user: { id: "account-a", email: "a@example.test", displayName: null, staffRole: null }, organizations, teams: organizations });
    expect(harness.list).toHaveBeenCalledOnce();
    await new Promise(resolve => setTimeout(resolve, 0));
    const { useWorkspaceStore, selectActiveFolder } = await import("../store");
    expect(selectActiveFolder(useWorkspaceStore.getState())).toBeNull();
  } finally { off?.(); }
});
afterEach(() => vi.unstubAllGlobals());

it("keeps the saved cloud route and chat when the same account first installs", async () => {
  const { CloudWorkspaceLifecycle } = await import("../cloud-workspace-lifecycle");
  const { useWorkspaceStore, selectActiveFolder } = await import("../store");
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: vi.fn(), removeEventListener: vi.fn() });
  renderToStaticMarkup(createElement(CloudWorkspaceLifecycle));
  const off = harness.effects[0]!();
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(folder);
    expect(useWorkspaceStore.getState()).toMatchObject({ activePage: "workspace", activeChatId: chatId, pendingWorkspaceValidationFolder: folder });
  } finally { off?.(); }
});

async function readyWindow() {
  harness.enabled = true;
  const { CloudWorkspaceLifecycle } = await import("../cloud-workspace-lifecycle");
  const { acceptOrganizationSnapshot } = await import("../../features/team/team-store");
  vi.useFakeTimers();
  const win = Object.assign(new EventTarget(), { setTimeout, clearTimeout, localStorage });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("window", win); vi.stubGlobal("document", doc);
  renderToStaticMarkup(createElement(CloudWorkspaceLifecycle));
  const off = harness.effects[0]!();
  const focus = () => win.dispatchEvent(new Event("focus"));
  const blur = () => win.dispatchEvent(new Event("blur"));
  const visible = (value: boolean) => {
    doc.visibilityState = value ? "visible" : "hidden"; doc.dispatchEvent(new Event("visibilitychange"));
  };
  acceptOrganizationSnapshot({ user: { id: "account-a", email: "a@example.test", displayName: null, staffRole: null }, organizations: [], teams: [] });
  await vi.advanceTimersByTimeAsync(0);
  harness.listeners.get("cloud-catalog-stream")!({ catalogEvents: true });
  await vi.advanceTimersByTimeAsync(0);
  harness.list.mockClear();
  const hint = () => harness.listeners.get("cloud-catalog-changed")!({ organizationId: "org", workspaceId: "ws" });
  const stop = () => { off?.(); vi.useRealTimers(); };
  return { blur, focus, visible, doc, hint, stop };
}

it("coalesces long blur and visibility returns, preserves hidden hints and retries failed gap repair", async () => {
  const { blur, focus, visible, stop } = await readyWindow();
  try {
    await vi.advanceTimersByTimeAsync(600_000);
    expect(harness.list).not.toHaveBeenCalled();
    blur(); await vi.advanceTimersByTimeAsync(59_999); focus();
    expect(harness.list).not.toHaveBeenCalled();
    blur(); visible(false); await vi.advanceTimersByTimeAsync(60_000); visible(true); await vi.advanceTimersByTimeAsync(20); focus(); focus();
    await vi.advanceTimersByTimeAsync(1500);
    expect(harness.list).toHaveBeenCalledTimes(1);
    visible(false);
    harness.listeners.get("cloud-catalog-changed")!({ organizationId: "org", workspaceId: "ws" });
    await vi.advanceTimersByTimeAsync(1500); visible(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.list).toHaveBeenCalledTimes(2);
    blur(); await vi.advanceTimersByTimeAsync(60_000); focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.list).toHaveBeenCalledTimes(3);
    harness.listeners.get("cloud-catalog-stream")!({ catalogEvents: false });
    harness.list.mockRejectedValueOnce(new Error("offline"));
    harness.listeners.get("cloud-catalog-stream")!({ catalogEvents: true });
    await vi.advanceTimersByTimeAsync(30_001);
    expect(harness.list).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(899_998);
    expect(harness.list).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.list).toHaveBeenCalledTimes(6);
    let finish!: () => void;
    harness.list.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ workspaces: [], complete: true });
    }));
    blur(); await vi.advanceTimersByTimeAsync(60_000); focus();
    harness.listeners.get("cloud-catalog-stream")!({ catalogEvents: false });
    harness.listeners.get("cloud-catalog-stream")!({ catalogEvents: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(harness.list).toHaveBeenCalledTimes(7);
    finish(); await vi.advanceTimersByTimeAsync(1001);
    expect(harness.list).toHaveBeenCalledTimes(8);
  } finally { stop(); }
});

it("lets nobody wait for a list that couldn't be read, but for one that is read again at once", async () => {
  const w = await readyWindow(), other = "22222222-2222-4222-8222-222222222222";
  const { cloudWorkspacesListed } = await import("../cloud-workspace-catalog");
  const { acceptOrganizationSnapshot } = await import("../../features/team/team-store");
  const organization = { id: other, name: "Fixture", slug: "fixture", logo: null, role: "member" as const, isPersonal: false, defaultTeamId: null,
    workspaceCapabilities: { local: false, cloud: true }, teamCapabilities: { multiple: false as const, canCreate: false as const } };
  const account = (organizations: (typeof organization)[]) => acceptOrganizationSnapshot({
    user: { id: "account-a", email: "a@example.test", displayName: null, staffRole: null }, organizations, teams: organizations });
  try {
    let fail!: (error: Error) => void;
    harness.list.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
    w.hint();
    await vi.advanceTimersByTimeAsync(1000);
    // The account changed while it was read: that read ends, and the next one follows at once.
    account([organization]);
    fail(new Error("Cloud organization memberships changed while loading"));
    await vi.advanceTimersByTimeAsync(0);
    expect(cloudWorkspacesListed(other)).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(harness.list).toHaveBeenCalledTimes(2);
    fail(new Error("offline"));
    await vi.advanceTimersByTimeAsync(0);
    expect(cloudWorkspacesListed(other)).toBe(true);
    // The next one, which doesn't bring the wait back while it runs.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.list).toHaveBeenCalledTimes(3);
    expect(cloudWorkspacesListed(other)).toBe(true);
  } finally { w.stop(); }
});

it("owes one focus catch-up when a pre-return list is in flight", async () => {
  const w = await readyWindow();
  let release!: () => void;
  try {
    w.blur();
    await vi.advanceTimersByTimeAsync(60_000);
    harness.list.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ workspaces: [], complete: true });
    }));
    w.hint();
    await vi.advanceTimersByTimeAsync(1000);
    w.focus();
    expect(harness.list).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(2000);
    expect(harness.list).toHaveBeenCalledTimes(2);
  } finally { w.stop(); }
});

it("reads once when focus precedes visibility on the same return", async () => {
  const w = await readyWindow();
  try {
    w.blur(); w.visible(false);
    await vi.advanceTimersByTimeAsync(60_000);
    w.doc.visibilityState = "visible";
    w.focus();
    await vi.advanceTimersByTimeAsync(0);
    w.visible(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(harness.list).toHaveBeenCalledTimes(1);
  } finally { w.stop(); }
});

it("reads once for a hint on a permanently capped catalog", async () => {
  const w = await readyWindow();
  try {
    harness.list.mockResolvedValue({ workspaces: [], catalogVersion: null, complete: false });
    w.hint();
    await vi.advanceTimersByTimeAsync(121_000);
    expect(harness.list).toHaveBeenCalledTimes(1);
  } finally { w.stop(); }
});

it("a catalog hint in a visible window reads only the workspace it names, not the whole list", async () => {
  const { stop } = await readyWindow();
  try {
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "33333333-3333-4333-8333-333333333333" };
    harness.listeners.get("cloud-catalog-changed")!({ ...target, change: "lifecycle" });
    await vi.advanceTimersByTimeAsync(1500);
    expect(harness.detail).toHaveBeenCalledExactlyOnceWith(target, "catalog_hint");
    expect(harness.list).not.toHaveBeenCalled();
  } finally { stop(); }
});
