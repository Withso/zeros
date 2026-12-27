// @vitest-environment jsdom
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const control = vi.hoisted(() => ({
  generation: 1,
  values: new Map<string, boolean>(),
  calls: [] as Array<{ path: string; method?: string; body?: unknown }>,
  hold: undefined as undefined | Promise<void>,
  fail: false,
}));
vi.mock("../../team/team-store", () => ({ getOrganizationStoreGeneration: () => control.generation }));
vi.mock("../../../platform/cloud-workspaces", () => ({
  cloudAccountRequest: async (path: string, schema: { parse(value: unknown): unknown }, input?: { body: { workspaceApiAccess: boolean }; method?: string }) => {
    control.calls.push({ path, ...(input ? { method: input.method, body: input.body } : {}) });
    await control.hold;
    if (control.fail) throw new Error("unavailable");
    const organization = /organizations\/([^/]+)\/api-access/.exec(path)![1];
    if (input) control.values.set(organization, input.body.workspaceApiAccess);
    return schema.parse({ workspaceApiAccess: control.values.get(organization) ?? true });
  },
}));
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkspaceApiAccessSetting, showsWorkspaceApiAccess } from "../workspace-api-access-setting";
import { clearWorkspaceApiAccess, loadWorkspaceApiAccess, saveWorkspaceApiAccess, workspaceApiAccessSnapshot } from "../workspace-api-access";

const A = "11111111-1111-4111-8111-111111111111", B = "33333333-3333-4333-8333-333333333333";
beforeEach(() => {
  control.generation = 1; control.values = new Map(); control.calls = []; control.hold = undefined; control.fail = false;
  clearWorkspaceApiAccess();
});

describe("workspace API access setting", () => {
  it("reads and writes the organization's own route, defaulting to on", async () => {
    await expect(loadWorkspaceApiAccess(A)).resolves.toBe(true);
    await saveWorkspaceApiAccess(A, false);
    expect(control.calls).toEqual([
      { path: `/v1/cloud-v2/organizations/${A}/api-access` },
      { path: `/v1/cloud-v2/organizations/${A}/api-access`, method: "PUT", body: { workspaceApiAccess: false } },
    ]);
    expect(workspaceApiAccessSnapshot(A)).toMatchObject({ value: false, saving: false, failed: false });
  });

  it("shares a read in flight and keeps the last confirmed value while it revalidates", async () => {
    await loadWorkspaceApiAccess(A);
    let release!: () => void; control.hold = new Promise(resolve => { release = resolve; });
    const [first, second] = [loadWorkspaceApiAccess(A), loadWorkspaceApiAccess(A)];
    expect(workspaceApiAccessSnapshot(A).value).toBe(true);
    release(); await Promise.all([first, second]);
    expect(control.calls.filter(call => !call.method)).toHaveLength(2);
  });

  it("keeps each organization's value apart through A → B → A, and a late read cannot undo a newer write", async () => {
    control.values.set(B, false);
    await loadWorkspaceApiAccess(A); await loadWorkspaceApiAccess(B);
    expect([workspaceApiAccessSnapshot(A).value, workspaceApiAccessSnapshot(B).value]).toEqual([true, false]);
    let release!: () => void; control.hold = new Promise(resolve => { release = resolve; });
    const reading = loadWorkspaceApiAccess(A);
    control.hold = undefined;
    await saveWorkspaceApiAccess(A, false);
    control.values.set(A, true); release(); await reading;
    expect(workspaceApiAccessSnapshot(A).value).toBe(false);
    expect(workspaceApiAccessSnapshot(B).value).toBe(false);
  });

  it("shows a write at once and reverts it when the server refuses", async () => {
    await loadWorkspaceApiAccess(A);
    control.fail = true;
    const saving = saveWorkspaceApiAccess(A, false);
    expect(workspaceApiAccessSnapshot(A)).toMatchObject({ value: false, saving: true });
    await expect(saving).rejects.toThrow();
    expect(workspaceApiAccessSnapshot(A)).toMatchObject({ value: true, saving: false });
  });

  it("forgets every value when the account changes", async () => {
    await loadWorkspaceApiAccess(A);
    control.generation = 2;
    expect(workspaceApiAccessSnapshot(A).value).toBeUndefined();
    control.fail = true;
    await expect(loadWorkspaceApiAccess(A)).rejects.toThrow();
    expect(workspaceApiAccessSnapshot(A)).toMatchObject({ value: undefined, failed: true });
  });

  it.each(["organization", "account"])("ignores a late retry after changing %s", async change => {
    control.fail = true;
    await expect(loadWorkspaceApiAccess(A)).rejects.toThrow();
    control.fail = false;
    let release!: () => void;
    control.hold = new Promise(resolve => { release = resolve; });
    const retry = loadWorkspaceApiAccess(A);
    control.hold = undefined;
    const active = change === "organization" ? B : A;
    if (change === "account") control.generation++;
    control.values.set(active, false);
    await loadWorkspaceApiAccess(active);
    control.values.set(A, true);
    release();
    await expect(retry).resolves.toBe(true);
    expect(workspaceApiAccessSnapshot(active).value).toBe(false);
  });
});

describe("workspace API access row", () => {
  it.each([true, false])("retries a failed read in place and recovers %s without a write", async value => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const node = document.createElement("div");
    const root = createRoot(node);
    onTestFinished(() => {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    });
    const show = (surfaceActive: boolean) => act(async () => {
      root.render(createElement(WorkspaceApiAccessSetting, { organizationId: A, surfaceActive }));
    });
    const retry = () => node.querySelector<HTMLButtonElement>('[aria-label="Retry workspace API access"]');
    const toggle = () => node.querySelector<HTMLButtonElement>('[role="switch"]')!;
    control.fail = true;
    await show(false);
    expect(control.calls).toHaveLength(0);
    await show(true);
    expect(toggle().disabled).toBe(true);
    expect(retry()?.textContent).toBe("Retry");
    expect(retry()?.parentElement?.textContent).toContain("Couldn't load this setting.");
    expect(retry()?.closest("label")).toBeNull();
    expect(node.textContent).not.toContain("Reopen Settings");

    await act(async () => { retry()!.click(); });
    expect(control.calls).toHaveLength(2);
    expect(toggle().disabled).toBe(true);
    control.fail = false;
    control.values.set(A, value);
    let release!: () => void;
    control.hold = new Promise(resolve => { release = resolve; });
    await act(async () => { retry()!.click(); retry()!.click(); });
    expect(toggle().disabled).toBe(true);
    await show(false);
    expect(retry()!.disabled).toBe(true);
    await show(true);
    await act(async () => { release(); });
    expect(retry()).toBeNull();
    expect(toggle().disabled).toBe(false);
    expect(toggle().getAttribute("aria-checked")).toBe(String(value));
    expect(control.calls).toEqual(Array(3).fill({ path: `/v1/cloud-v2/organizations/${A}/api-access` }));
  });

  it("appears for a cloud organization the account may use, never for the Local owner, an organization without cloud, or a paused account", () => {
    expect(showsWorkspaceApiAccess({ isPersonal: false, workspaceCapabilities: { cloud: true } }, true)).toBe(true);
    expect(showsWorkspaceApiAccess({ isPersonal: true, workspaceCapabilities: { cloud: true } }, true)).toBe(false);
    expect(showsWorkspaceApiAccess({ isPersonal: false, workspaceCapabilities: { cloud: false } }, true)).toBe(false);
    expect(showsWorkspaceApiAccess({ isPersonal: false }, true)).toBe(false);
    expect(showsWorkspaceApiAccess({ isPersonal: false, workspaceCapabilities: { cloud: true } }, false)).toBe(false);
    expect(showsWorkspaceApiAccess(undefined, true)).toBe(false);
  });

  it("renders one labelled switch, disabled until the organization's value is known", async () => {
    const before = renderToStaticMarkup(createElement(WorkspaceApiAccessSetting, { organizationId: A, surfaceActive: false }));
    expect(before).toContain("Workspace API access");
    expect(before).toMatch(/role="switch"[^>]*disabled=""|disabled=""[^>]*role="switch"/);
    await loadWorkspaceApiAccess(A);
    const after = renderToStaticMarkup(createElement(WorkspaceApiAccessSetting, { organizationId: A, surfaceActive: false }));
    expect(after).toContain('aria-checked="true"');
    expect(after).not.toMatch(/role="switch"[^>]*disabled=""/);
  });
});
