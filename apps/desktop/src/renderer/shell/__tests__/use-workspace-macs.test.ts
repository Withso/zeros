// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "../../shared/ui/primitives/elements";
import { ControlPlaneError } from "../../features/team/control-plane";
import { useWorkspaceMacs } from "../conversation/use-workspace-macs";

const zeros = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../../platform/cloud-workspaces", () => ({ cloudAccountRequest: zeros.request }));
vi.mock("../../platform/local-commands", () => ({ listWorkspaceMacs: async () => [], localCommandDevice: async () => null }));
vi.mock("../../platform/runtime", async original => ({ ...await original<object>(), isElectron: () => true }));
vi.mock("../../platform/workspace-sync", () => ({ startWorkspaceSyncStatus: () => () => {}, useWorkspaceSyncStatus: () => null }));

const workspace = "11111111-1111-4111-8111-111111111111", box = "21111111-1111-4111-8111-111111111111", path = `/v1/cloud-v2/workspaces/${workspace}/machines`;
let root: ReturnType<typeof createRoot>, read: ReturnType<typeof useWorkspaceMacs>, row: object, refusal: Error | null;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  row = { machineId: box, name: "build-box", platform: "linux", reachable: true, connected: false };
  refusal = null;
  zeros.request.mockReset().mockImplementation(async (_path: string, schema: { parse(value: unknown): unknown }, input?: { method?: string }) => {
    if (!input) return schema.parse({ machines: [row] });
    if (refusal) throw refusal;
    if (input.method === "DELETE") { row = { machineId: box, name: "build-box", platform: "linux", reachable: true, connected: false }; return null; }
    row = { ...row, connected: true, expiresAt: "2026-12-20T22:00:00.000Z" };
    return schema.parse({ expiresAt: "2026-12-20T22:00:00.000Z" });
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  function Reader() { read = useWorkspaceMacs(workspace, true); return null; }
  await act(async () => root.render(createElement(Reader)));
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("connects a paired computer to this workspace and takes it off again", async () => {
  expect(read.machines).toEqual([row]);
  await act(async () => read.connectMachine(box));
  expect(zeros.request.mock.calls.at(-2)).toMatchObject([`${path}/${box}/connect`, {}, { body: {} }]);
  expect(read.machines).toMatchObject([{ machineId: box, connected: true, expiresAt: "2026-12-20T22:00:00.000Z" }]);
  await act(async () => read.disconnectMachine(box));
  expect(read.machines).toMatchObject([{ machineId: box, connected: false }]);
  expect(read.busyDeviceId).toBeUndefined();
});

it("says so when it couldn't connect, and shows what the list says now", async () => {
  const error = vi.spyOn(toast, "error").mockReturnValue("");
  refusal = new ControlPlaneError(409, "machine_offline", "");
  row = { ...row, reachable: false };
  await act(async () => read.connectMachine(box));
  expect(error).toHaveBeenCalledExactlyOnceWith("Couldn’t connect this machine.");
  expect(read.machines).toMatchObject([{ machineId: box, reachable: false }]);
});
