import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../features/auth/auth-store", () => ({ getSession: async () => ({ access_token: "synthetic-session", user: { sub: "u" } }) }));
vi.mock("../../features/team/team-store", () => ({ getOrganizationStoreGeneration: () => 0 }));
vi.mock("../../features/team/control-plane", () => ({ CONTROL_PLANE_URL: "https://api.example.test", ControlPlaneError: class extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); } } }));
vi.mock("../../features/update/control-plane-fetch", () => ({ controlPlaneFetch: (...args: Parameters<typeof fetch>) => fetch(...args) }));
import { cloudRequestCensus } from "../cloud-request-census";
import { connectCloudV2Workspace, getCloudV2InstalledRepositories, listCloudV2Workspaces, warmCloudV2RepositoryAccess } from "../cloud-v2";
import { readCloudWorkspaceEvents } from "../cloud-workspace-events";

const ORG = "11111111-1111-4111-8111-111111111111", W = "22222222-2222-4222-8222-222222222222";
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); cloudRequestCensus.flush(); });

it("the renderer counts each catalog page, relay connect, Cloud Computer repository read and warm, and workspace events stream", async () => {
  const route = vi.spyOn(cloudRequestCensus, "route");
  // Refused: the census counts requests sent, whatever they answer.
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: "unavailable", message: "no" } }, { status: 503 })));
  await listCloudV2Workspaces(ORG).catch(() => {});
  await connectCloudV2Workspace({ organizationId: ORG, workspaceId: W }, { wake: false }).catch(() => {});
  await getCloudV2InstalledRepositories(ORG).catch(() => {});
  await warmCloudV2RepositoryAccess(ORG, "example/project").catch(() => {});
  await readCloudWorkspaceEvents({ organizationId: ORG, workspaceId: W }, new AbortController().signal).next().catch(() => {});
  expect(route.mock.calls).toEqual([["catalog_list"], ["relay_connect"], ["computer_repositories"], ["computer_repositories_warm"], ["workspace_events"]]);
});

it("a catalog of several pages counts each page", async () => {
  const route = vi.spyOn(cloudRequestCensus, "route");
  let page = 0;
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ workspaces: [], teamSharing: 1, ...(page++ === 0 ? { nextCursor: "next" } : {}) })));
  await listCloudV2Workspaces(ORG);
  expect(route.mock.calls).toEqual([["catalog_list"], ["catalog_list"]]);
});
