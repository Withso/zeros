// @vitest-environment jsdom
// Removing a server on the organization page, through the real page, dialog and
// control-plane client: only the HTTP call and the account are stubs.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrganizationSummary } from "../../team/control-plane";
import type { CloudMcpExtension } from "../mcp-cloud-api";

const fixture = vi.hoisted(() => ({ generation: 1, request: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock("../../team/control-plane", () => ({ CONTROL_PLANE_URL: "https://control.example.test" }));
vi.mock("../../team/team-store", () => ({
  getTeamStoreState: () => ({ me: { user: { id: "account" } } }), getOrganizationStoreGeneration: () => fixture.generation,
  getActiveOrganizationIdSnapshot: () => null, getActiveCloudOrganizationIdSnapshot: () => null, subscribeOrganizationSnapshots: () => () => {},
}));
vi.mock("../../team/active-team", () => ({ subscribeActiveTeam: () => () => {} }));
vi.mock("../../settings/settings-navigation", () => ({ requestProviderSettings: vi.fn() }));
vi.mock("../../../platform/cloud-workspaces", () => ({ cloudAccountRequest: fixture.request }));
vi.mock("../../../platform/app", () => ({ shellOpenUrl: vi.fn() }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { success: fixture.success, error: fixture.error } }));

const { OrganizationMcpPage } = await import("../mcp-organization-page");
const { cloudMcpCache } = await import("../mcp-cloud-api");

const organization = { id: "11111111-1111-4111-8111-111111111111", name: "Acme", role: "owner" } as OrganizationSummary;
const server = (id: string, over: Partial<CloudMcpExtension> = {}): CloudMcpExtension => ({
  id: `${id.repeat(8)}-${id.repeat(4)}-4${id.repeat(3)}-8${id.repeat(3)}-${id.repeat(12)}`, kind: "mcp", owner: "organization", repository: null, revision: 3,
  config: { name: "figma", transport: "http", url: "https://mcp.example.test" }, secrets: { env: [], headers: [], oauthClientSecret: false },
  canEdit: true, updatedAt: new Date(0).toISOString(), ...over,
});
const shared = server("2");
let root: Root, rows: CloudMcpExtension[], reply: () => unknown;
const render = (surfaceActive = true) => act(async () => root.render(createElement(OrganizationMcpPage, { organization, surfaceActive })));
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = () => {};
  fixture.generation++; cloudMcpCache.clear();
  for (const mock of [fixture.request, fixture.success, fixture.error]) mock.mockReset();
  rows = [shared]; reply = () => { rows = []; return { ok: true }; };
  fixture.request.mockImplementation(async (path: string, schema: { parse(value: unknown): unknown }, options?: { method?: string }) => schema.parse(
    path.endsWith("?kind=mcp") ? { extensions: rows } : options?.method === "DELETE" ? await reply() : { repositories: [] }));
  const container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); vi.unstubAllGlobals(); });

const deletes = () => fixture.request.mock.calls.filter(([, , options]) => options?.method === "DELETE");
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const press = (target: Element, key: string) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
const inDialog = (name: string) => [...dialog()!.querySelectorAll("button")].find(node => node.textContent === name)!;
const menuButton = (name = "figma") => document.querySelector<HTMLElement>(`[aria-label="More actions for ${name}"]`)!;
// Radix hands focus back in a timer after the dialog unmounts.
const focusReturns = () => vi.waitFor(() => expect(document.activeElement).toBe(menuButton()));
const askToRemove = async (name?: string) => {
  menuButton(name).focus();
  await press(menuButton(name), "Enter");
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent === "Remove")!.click());
};

describe("removing a server on the organization page", () => {
  it("asks first, naming the server, who loses it and what goes with it", async () => {
    await render(); await askToRemove();
    expect(deletes()).toHaveLength(0);
    expect(dialog()!.textContent).toContain("Remove figma?");
    expect(dialog()!.textContent).toContain("Removes it for everyone in Acme, with its keys, tool choices and sign-ins.");
  });

  it.each([
    [{ repository: "withso/web" }, "Removes it from withso/web for everyone in Acme, with", "figma removed from withso/web for everyone in Acme"],
    [{ owner: "user" as const }, "Removes it for you in Acme, on every computer and in cloud chats, with", "figma removed"],
  ])("says whose server it is: %j", async (over, question, done) => {
    rows = [server("2", over)];
    await render(); await askToRemove();
    expect(dialog()!.textContent).toContain(question);
    await act(async () => inDialog("Remove").click());
    expect(fixture.success).toHaveBeenCalledExactlyOnceWith(done);
  });

  it.each(["Cancel", "Escape"])("changes nothing on %s", async way => {
    await render(); await askToRemove();
    if (way === "Escape") await press(dialog()!, "Escape");
    else await act(async () => inDialog("Cancel").click());
    expect(dialog()).toBeNull();
    expect(deletes()).toHaveLength(0);
    await focusReturns();
    expect(fixture.success).not.toHaveBeenCalled();
  });

  it("removes the exact server once and says so", async () => {
    rows = [shared, server("3", { config: { ...shared.config, name: "figma-2" } })];
    reply = () => { rows = rows.slice(0, 1); return { ok: true }; };
    await render(); await askToRemove("figma-2");
    await act(async () => { inDialog("Remove").click(); inDialog("Remove").click(); });
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0]![0]).toContain("/33333333-3333-4333-8333-333333333333");
    expect(deletes()[0]![2]).toMatchObject({ body: { expectedRevision: 3 } });
    expect(fixture.success).toHaveBeenCalledExactlyOnceWith("figma-2 removed for everyone in Acme");
    expect(dialog()).toBeNull();
    expect(menuButton("figma-2")).toBeNull();
    expect(menuButton()).not.toBeNull();
  });

  it("stays open while it runs, then says why it failed and keeps the server", async () => {
    let fail!: (error: Error) => void;
    reply = () => new Promise((_, reject) => { fail = reject; });
    await render(); await askToRemove();
    await act(async () => inDialog("Remove").click());
    await press(dialog()!, "Escape");
    expect(dialog()).not.toBeNull();
    await act(async () => fail(new Error("This MCP server changed. Reload it and try again.")));
    expect(fixture.error).toHaveBeenCalledExactlyOnceWith("This MCP server changed. Reload it and try again.");
    expect(fixture.success).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
    await focusReturns();
  });

  it("drops the question when the page is hidden", async () => {
    await render(); await askToRemove();
    await render(false);
    expect(dialog()).toBeNull();
    await render();
    expect(dialog()).toBeNull();
    expect(deletes()).toHaveLength(0);
  });

  it("offers a member no Remove for a shared server", async () => {
    rows = [server("2", { canEdit: false })];
    await render();
    menuButton().focus(); await press(menuButton(), "Enter");
    expect([...document.querySelectorAll('[role="menuitem"]')].map(node => node.textContent)).toEqual(["View"]);
  });
});
