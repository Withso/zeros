// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ user: "first", request: vi.fn(), signIn: vi.fn() }));
vi.mock("../../team/team-store", async original => ({
  ...await original<typeof import("../../team/team-store")>(),
  useTeams: () => ({ me: { user: { id: fixture.user } } }),
}));
vi.mock("../../../platform/cloud-workspaces", async original => ({
  ...await original<typeof import("../../../platform/cloud-workspaces")>(),
  cloudAccountRequest: fixture.request,
}));
vi.mock("../cloud-provider-sign-in", () => ({ connectCloudProviderSignIn: fixture.signIn }));

import { CloudAgentConnection, CloudProviderConnections } from "../cloud-provider-connections";
import { clearCloudProviderConnections, cloudOrganizationConnectionsCache } from "../cloud-provider-connection";
import { settingsOwnerKey } from "../settings-scope";

const org = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const empty = { credentials: [], connections: [] };
const saved = { credentials: [{ id: "33333333-3333-4333-8333-333333333333", kind: "claude-api-key",
  displayName: "Saved account", revision: 1, revoked: false }], connections: [] };
let container: HTMLDivElement, root: Root;
const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const buttons = (label: string) => [...container.querySelectorAll("button")].filter(button => button.textContent === label);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  fixture.user = "first";
  fixture.request.mockReset().mockResolvedValue(empty);
  fixture.signIn.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  clearCloudProviderConnections();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each(["organization", "agent"])("%s Cloud connections", view => {
  const count = view === "organization" ? 3 : 1;
  const show = (organizationId = org, surfaceActive = true) => act(async () => {
    root.render(view === "organization"
      ? createElement(CloudProviderConnections, { organizationId, surfaceActive })
      : createElement(CloudAgentConnection, { organizationId, surfaceActive, userId: fixture.user, agentId: "claude", title: "Cloud" }));
  });

  it("reserves the rows during one shared read and offers Connect only after an empty answer", async () => {
    let finish!: () => void;
    fixture.request.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(empty); }));
    await show();
    expect(fixture.request).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("Not connected");
    expect(buttons("Connect")).toHaveLength(0);
    expect(container.querySelectorAll('[aria-busy="true"] [data-slot=skeleton]')).toHaveLength(2 * count);
    finish();
    await settle();
    expect(buttons("Connect")).toHaveLength(count);
    expect(container.textContent).toContain("Not connected");
    expect(container.querySelector("[aria-busy=true]")).toBeNull();
  });

  it.each(["Failed to fetch", "invalid_type: credentials"])("offers one safe retry after %s", async message => {
    fixture.request.mockRejectedValue(new Error(message));
    await show();
    await settle(2000);
    expect(fixture.request).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain(message);
    expect(container.textContent).not.toContain("Not connected");
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(buttons("Retry")).toHaveLength(1);
    expect(buttons("Connect")).toHaveLength(0);
    fixture.request.mockResolvedValue(saved);
    await act(async () => { buttons("Retry")[0]!.click(); });
    expect(container.textContent).toContain("Saved account");
    expect(buttons("Retry")).toHaveLength(0);
    expect(fixture.request).toHaveBeenCalledTimes(3);
    expect(fixture.signIn).not.toHaveBeenCalled();
  });

  it("keeps the same owner's confirmed accounts on refresh failure and stops recovery when hidden", async () => {
    fixture.request.mockResolvedValueOnce(saved).mockRejectedValue(new Error("offline"));
    await show();
    await act(async () => { cloudOrganizationConnectionsCache.invalidate(settingsOwnerKey(fixture.user, org)); });
    await settle(2000);
    expect(container.textContent).toContain("Saved account");
    expect(buttons("Retry")).toHaveLength(1);
    await show(org, false);
    const reads = fixture.request.mock.calls.length;
    await settle(90_000);
    expect(fixture.request).toHaveBeenCalledTimes(reads);
  });

  it("keeps a queued refresh with the organization that requested it", async () => {
    let finish!: () => void;
    fixture.request.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(empty); }));
    await show();
    await act(async () => { cloudOrganizationConnectionsCache.invalidate(settingsOwnerKey(fixture.user, org)); });
    await show(other);
    finish();
    await settle();
    expect(fixture.request.mock.calls.map(([path]) => path)).toEqual(
      [org, other, org].map(id => `/v1/organizations/${id}/agent-connections`),
    );
  });

  it("does not start a read when hidden or retry a failure after leaving", async () => {
    await show(org, false);
    expect(fixture.request).not.toHaveBeenCalled();
    let fail!: () => void;
    fixture.request.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("offline")); }));
    await show();
    await show(org, false);
    fail();
    await settle(90_000);
    expect(fixture.request).toHaveBeenCalledOnce();
  });

  it("keeps late answers with the original organization and user", async () => {
    let finish!: () => void;
    fixture.request.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(saved); }));
    await show();
    await show(other);
    finish();
    await settle();
    expect(container.textContent).not.toContain("Saved account");
    await show(org);
    expect(container.textContent).toContain("Saved account");
    fixture.user = "next";
    await show();
    expect(container.textContent).not.toContain("Saved account");
    expect(fixture.request).toHaveBeenCalledTimes(3);
  });
});
