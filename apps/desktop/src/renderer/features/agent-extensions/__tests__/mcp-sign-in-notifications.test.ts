// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudMcpExtension } from "../mcp-cloud-api";

const fixture = vi.hoisted(() => ({
  data: undefined as CloudMcpExtension[] | undefined, toast: vi.fn(), dispatch: vi.fn(), settings: new Map<string, unknown>(),
  connect: vi.fn(() => true),
}));
const organization = "11111111-1111-4111-8111-111111111111";
const serverId = "33333333-3333-4333-8333-333333333333";
vi.mock("../../auth/use-auth", () => ({ useAuth: () => ({ status: "authenticated", userId: "user-a" }) }));
vi.mock("../../team/team-store", () => ({ useActiveOrganization: () => ({ id: organization }) }));
vi.mock("../../team/cloud-owner", () => ({ usableCloudOrganization: (value: unknown) => value }));
vi.mock("../../../state/store", () => ({ useWorkspaceDispatch: () => fixture.dispatch }));
vi.mock("../../../state/use-recovering-read", () => ({ useRecoveringRead: () => ({ data: fixture.data, refresh: () => {}, updatedAt: 1 }) }));
vi.mock("../../../platform/settings", () => ({
  getSetting: (key: string, fallback: unknown) => fixture.settings.get(key) ?? fallback,
  setSetting: (key: string, value: unknown) => { fixture.settings.set(key, value); return true; },
}));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: fixture.toast }));
vi.mock("../../agent/cloud-failure-navigation", () => ({ captureOrganizationMcpOwner: () => "owner", requestOrganizationMcpConnect: fixture.connect }));
vi.mock("../mcp-cloud-api", () => ({
  cloudMcpKey: (id: string) => `key:${id}`, readCloudMcp: vi.fn(),
  cloudMcpCache: { getSnapshot: () => ({ data: fixture.data }) },
}));
const { McpSignInNotifications } = await import("../mcp-sign-in-notifications");

const server = (status: "connected" | "needs-auth"): CloudMcpExtension[] => [{
  id: serverId, kind: "mcp", owner: "organization", repository: null, revision: 1, canEdit: false, updatedAt: "2026-12-15T00:00:00Z",
  config: { name: "Linear", auth: "oauth" }, secrets: { env: [], headers: [], oauthClientSecret: false }, oauth: { status },
}];
let root: Root, container: HTMLDivElement;
const render = () => act(async () => root.render(createElement(McpSignInNotifications)));
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.settings.clear(); fixture.toast.mockReset(); fixture.dispatch.mockReset(); fixture.connect.mockClear();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it("shows one Connect toast when a connected server needs sign-in, then opens it in Customize", async () => {
  fixture.data = server("connected");
  await render();
  expect(fixture.toast).not.toHaveBeenCalled();
  fixture.data = server("needs-auth");
  await render();
  fixture.data = [...server("needs-auth")];
  await render();
  expect(fixture.toast).toHaveBeenCalledOnce();
  const [title, options] = fixture.toast.mock.calls[0] as [string, { action: { label: string; onClick: () => void } }];
  expect(title).toBe("Linear needs sign-in");
  expect(options.action.label).toBe("Connect");
  options.action.onClick();
  expect(fixture.connect).toHaveBeenCalledWith(organization, serverId, "owner");
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "SET_ACTIVE_PAGE", page: "customize" });
});
