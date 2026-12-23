// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControlPlaneError } from "../../features/team/control-plane";
import { useWorkspaceMacs } from "../conversation/use-workspace-macs";

const zeros = vi.hoisted(() => ({ list: vi.fn(), machines: vi.fn() }));
vi.mock("../../platform/local-commands", () => ({ listWorkspaceMacs: zeros.list, localCommandDevice: async () => null }));
vi.mock("../../platform/paired-machines", () => ({ listWorkspaceMachines: zeros.machines }));
vi.mock("../../platform/runtime", async original => ({ ...await original<object>(), isElectron: () => true }));
vi.mock("../../platform/workspace-sync", () => ({ startWorkspaceSyncStatus: () => () => {}, useWorkspaceSyncStatus: () => null }));

const workspace = "11111111-1111-4111-8111-111111111111", other = "21111111-1111-4111-8111-111111111111";
const mac = (name: string) => ({ deviceId: name, name, connected: true, active: false, reachable: true, expiresAt: null });
let root: ReturnType<typeof createRoot>, macs: ReturnType<typeof useWorkspaceMacs>["macs"], machines: ReturnType<typeof useWorkspaceMacs>["machines"];
const show = (open: boolean, workspaceId = workspace) => act(async () => root.render(createElement(Reader, { workspaceId, open })));
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
function Reader({ workspaceId, open }: { workspaceId: string; open: boolean }) { ({ macs, machines } = useWorkspaceMacs(workspaceId, open)); return null; }
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  zeros.list.mockReset();
  zeros.machines.mockReset().mockResolvedValue([]);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("shows the list once a failed read is answered, while the popup stays open", async () => {
  zeros.list.mockRejectedValueOnce(new Error("refused")).mockResolvedValue([mac("Studio")]);
  await show(true);
  expect(macs).toBeNull();
  await pass(2_000);
  expect(macs).toMatchObject([{ name: "Studio" }]);
  await pass(600_000);
  expect(zeros.list).toHaveBeenCalledTimes(2);
});

it("asks again for the paired computers alone when only their list fails", async () => {
  const box = { machineId: other, name: "build-box", platform: "linux", reachable: true };
  zeros.list.mockResolvedValue([mac("Studio")]);
  zeros.machines.mockRejectedValueOnce(new ControlPlaneError(503, "cloud_unavailable", "")).mockResolvedValue([box]);
  await show(true);
  expect(macs).toMatchObject([{ name: "Studio" }]);
  expect(machines).toBeNull();
  await pass(2_000);
  expect(machines).toEqual([box]);
  await pass(600_000);
  expect([zeros.list.mock.calls.length, zeros.machines.mock.calls.length]).toEqual([1, 2]);
});

it("waits longer each time, and then half a minute", async () => {
  zeros.list.mockRejectedValue(new ControlPlaneError(401, "session_revoked", ""));
  await show(true);
  for (const [index, wait] of [2_000, 5_000, 10_000, 30_000, 30_000].entries()) {
    await pass(wait - 1);
    expect(zeros.list).toHaveBeenCalledTimes(index + 1);
    await pass(1);
    expect(zeros.list).toHaveBeenCalledTimes(index + 2);
  }
});

it.each([403, 404] as const)("asks once when the answer is %s", async status => {
  zeros.list.mockRejectedValue(new ControlPlaneError(status, "not_found", ""));
  await show(true);
  await pass(600_000);
  expect(zeros.list).toHaveBeenCalledTimes(1);
});

it("keeps the confirmed list while it is read again", async () => {
  zeros.list.mockResolvedValueOnce([mac("Studio")]);
  await show(true);
  await show(false);
  zeros.list.mockRejectedValueOnce(new Error("refused")).mockResolvedValue([mac("Mini")]);
  await show(true);
  expect(macs).toMatchObject([{ name: "Studio" }]);
  await pass(2_000);
  expect(macs).toMatchObject([{ name: "Mini" }]);
});

it("asks no more for a closed popup or another workspace", async () => {
  zeros.list.mockRejectedValue(new Error("refused"));
  await show(true);
  await show(false);
  await pass(600_000);
  expect(zeros.list).toHaveBeenCalledTimes(1);
  await show(true);
  await show(true, other);
  await pass(600_000);
  expect(zeros.list.mock.calls.filter(([id]) => id === workspace)).toHaveLength(2);
});
