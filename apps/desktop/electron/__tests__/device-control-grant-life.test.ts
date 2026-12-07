import { afterEach, expect, it, vi } from "vitest";
import { DIRECT_GRANT_LIFE_HEADER, DIRECT_GRANT_LIFE_HEADER_VALUE } from "@zeros/protocol/workspace-sync";
import type { LocalCommandDevice } from "@zeros/protocol/local-commands";
import { mainCloudRequestCensus } from "../cloud-request-census";
import { DeviceControl } from "../local-commands/control";

const W = "11111111-1111-4111-8111-111111111111";
const device: LocalCommandDevice = { deviceId: "33333333-3333-4333-8333-333333333333", registrationId: "44444444-4444-4444-8444-444444444444",
  instanceId: "55555555-5555-4555-8555-555555555555", name: "Fixture Mac", capabilities: ["local-commands-v1"] };
const grant = { url: "https://worker-abc.example.test/", portAuth: "port-auth-fixture-0123", grant: "v1.fixture-claims.fixture-signature", expiresAt: "2026-12-07T12:01:00.000Z" };

afterEach(() => { vi.restoreAllMocks(); mainCloudRequestCensus.flush(); });

function control(reply: Record<string, unknown>) {
  const headers: Array<Record<string, string>> = [];
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => { headers.push(init.headers as Record<string, string>); return Response.json(reply); });
  return { control: new DeviceControl({ baseUrl: () => "https://api.example.test", token: async () => "synthetic-session", fetch: fetcher as unknown as typeof fetch }), headers };
}

it("asks for direct-grant-life-v1 on terminal and read grants only, and accepts a reply's deadlineAt", async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  const withLife = { ...grant, deadlineAt: "2026-12-07T12:04:30.000Z" };
  const f = control(withLife);
  await expect(f.control.terminalGrant(device, W)).resolves.toEqual(withLife);
  await expect(f.control.readGrant(device, W)).resolves.toEqual(withLife);
  expect(f.headers.map(each => each[DIRECT_GRANT_LIFE_HEADER])).toEqual([DIRECT_GRANT_LIFE_HEADER_VALUE, DIRECT_GRANT_LIFE_HEADER_VALUE]);
  // The sync grant's strict reply and request are unchanged.
  const sync = control(grant);
  await expect(sync.control.syncGrant(device, W)).resolves.toEqual(grant);
  expect(sync.headers[0]![DIRECT_GRANT_LIFE_HEADER]).toBeUndefined();
});

it("an older control plane's reply (no deadlineAt) is accepted as before", async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  const f = control(grant);
  await expect(f.control.readGrant(device, W)).resolves.toEqual(grant);
  await expect(f.control.terminalGrant(device, W)).resolves.toEqual(grant);
});
