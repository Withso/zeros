import { afterEach, expect, it, vi } from "vitest";
import type { LocalCommandDevice } from "@zeros/protocol/local-commands";
import { mainCloudRequestCensus } from "../cloud-request-census";
import { DeviceControl } from "../local-commands/control";
import type { CloudRequestWindow } from "../../shared/cloud-request-census";

const W = "11111111-1111-4111-8111-111111111111";
const device: LocalCommandDevice = { deviceId: "33333333-3333-4333-8333-333333333333", registrationId: "44444444-4444-4444-8444-444444444444",
  instanceId: "55555555-5555-4555-8555-555555555555", name: "Fixture Mac", capabilities: ["local-commands-v1"] };

afterEach(() => { vi.restoreAllMocks(); mainCloudRequestCensus.flush(); });

it("every control-plane request main's device control sends is counted once, by route or detail reason", async () => {
  mainCloudRequestCensus.flush();
  const windows: CloudRequestWindow[] = [];
  vi.spyOn(console, "info").mockImplementation(() => {});
  const sink = (mainCloudRequestCensus as unknown as { sink: (window: CloudRequestWindow) => void });
  const original = sink.sink; sink.sink = window => windows.push(window);
  const paths: string[] = [];
  // Every request fails at the network: the count is of requests sent, whatever their reply.
  const control = new DeviceControl({ baseUrl: () => "https://api.example.test", token: async () => "synthetic-session",
    fetch: (async (url: string) => { paths.push(new URL(url).pathname); throw new Error("offline"); }) as unknown as typeof fetch });
  const calls: Array<() => Promise<unknown>> = [
    () => control.register(device.deviceId, { requestId: "r", name: "Mac", capabilities: [] }), () => control.unregister(device),
    () => control.heartbeat(device), () => control.events(device, new AbortController().signal),
    () => control.get(device, "q"), () => control.received(device, "q"), () => control.claim(device, "q", "approve"),
    () => control.result(device, "q", {} as never), () => control.ack(device, "q"),
    () => control.connect(device, W), () => control.setSyncing(device, W, true), () => control.syncConnections(device),
    () => control.archiveWorkspaceState(device, W), () => control.setSyncWanted(device, W, device.deviceId, true),
    () => control.syncGrant(device, W), () => control.terminalGrant(device, W), () => control.readGrant(device, W), () => control.designGrant(device, W),
    () => control.workspaceGitScope(device, W), () => control.githubReadToken(device, W), () => control.disconnect(device, W, device.deviceId),
    () => control.syncRepositories(device, W),
  ];
  try {
    for (const call of calls) await call().catch(() => {});
    mainCloudRequestCensus.flush();
  } finally { sink.sink = original; }
  const [window] = windows as [CloudRequestWindow];
  const counted = Object.values(window.details).reduce((sum, count) => sum + (count ?? 0), 0) +
    Object.values(window.routes ?? {}).reduce((sum, count) => sum + (count ?? 0), 0);
  expect(counted).toBe(paths.length);
  expect(window.details).toEqual({ local_command_archive: 1, local_command_git_scope: 1 });
  expect(window.routes).toMatchObject({ device_register: 1, device_unregister: 1, device_heartbeat: 1, device_events: 1, device_connections: 1,
    command_get: 1, command_received: 1, command_claim: 1, command_result: 1, command_ack: 1, mac_connect: 1, mac_disconnect: 1,
    sync_flag: 1, sync_wanted: 1, sync_grant: 1, terminal_grant: 1, read_grant: 1, design_grant: 1, github_read_token: 1, sync_repositories: 1 });
});
