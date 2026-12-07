import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../auth/auth-store", () => ({ getSession: async () => ({ access_token: "synthetic-session", user: { sub: "u" } }) }));
vi.mock("../../update/control-plane-fetch", () => ({ controlPlaneFetch: (...args: Parameters<typeof fetch>) => fetch(...args) }));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.resetModules(); });

it("counts the account read and each organization settings request (a legacy fallback too) in the renderer census", async () => {
  vi.stubEnv("VITE_CONTROL_PLANE_URL", "https://api.example.test");
  const { cloudRequestCensus } = await import("../../../platform/cloud-request-census");
  const { controlPlane } = await import("../control-plane");
  const route = vi.spyOn(cloudRequestCensus, "route");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/settings")
    ? Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 })
    : Response.json({ organizations: [] })));
  await controlPlane.me().catch(() => {});
  await controlPlane.getOrganizationSettings("11111111-1111-4111-8111-111111111111").catch(() => {});
  expect(route.mock.calls).toEqual([["account_me"], ["org_settings"], ["org_settings"]]);
  cloudRequestCensus.flush();
});
