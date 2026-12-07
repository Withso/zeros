import { afterEach, expect, it, vi } from "vitest";
import { mainCloudRequestCensus } from "../cloud-request-census";
import { GithubAppClient } from "../github-app-client";
import { resolveWorkOSDesktopAccountId } from "../workos-desktop-account";

const prior = process.env.ZEROS_CONTROL_PLANE_URL;
afterEach(() => {
  vi.restoreAllMocks();
  mainCloudRequestCensus.flush();
  if (prior === undefined) delete process.env.ZEROS_CONTROL_PLANE_URL; else process.env.ZEROS_CONTROL_PLANE_URL = prior;
});

it("main counts its GitHub token rotation and account read in the [cloud-requests] census, answered or not", async () => {
  const route = vi.spyOn(mainCloudRequestCensus, "route");
  const fetchImpl = vi.fn(async () => Response.json({ error: { code: "unavailable", message: "no" } }, { status: 503 }));
  const client = new GithubAppClient({ baseUrl: "https://api.example.test/", fetch: fetchImpl as unknown as typeof fetch, now: () => 0 });
  await client.refresh("synthetic-session", "synthetic-refresh", `zghrb_v1.${"a".repeat(43)}.${"b".repeat(43)}`).catch(() => {});
  process.env.ZEROS_CONTROL_PLANE_URL = "https://api.example.test";
  await resolveWorkOSDesktopAccountId("synthetic-session", fetchImpl as unknown as typeof fetch).catch(() => {});
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(route.mock.calls).toEqual([["github_oauth_refresh"], ["account_me"]]);
});
