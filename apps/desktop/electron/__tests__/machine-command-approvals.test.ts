import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DeviceApprovalElsewhere } from "@zeros/protocol/device-commands";
import type { WorkspaceCommandApprovalView } from "@zeros/protocol/workspace-commands";
import type { LocalCommandApprovalView } from "../../shared/local-commands";
import { DeviceControlError } from "../local-commands/control";
import { DeviceApprovalError, type DeviceApprovalShown } from "../local-commands/device-approvals";
import { MachineCommandApprovals } from "../local-commands/machine-approvals";

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(Date.parse("2026-12-20T10:00:00.000Z")); });
afterEach(() => { vi.useRealTimers(); });

const request = (requestId: string, more: Partial<DeviceApprovalShown["input"]> = {}, seconds = 120): DeviceApprovalShown => ({ requestId,
  workspace: { id: "w", name: "w-7", title: "Fix login" }, chat: { id: "chat", title: "Deploy" }, machine: { id: "m", name: "build-box", platform: "win32", shell: "powershell" },
  input: { command: "make", cwd: null, timeoutMs: 60_000, description: null, reason: null, extendedTimeoutReason: null, platform: "win32", shell: "powershell", ...more },
  approvalDeadline: new Date(Date.now() + seconds * 1_000).toISOString() });
function setup() {
  const zeros = { waiting: [] as DeviceApprovalShown[], elsewhere: [] as DeviceApprovalElsewhere[], workspaces: [] as WorkspaceCommandApprovalView[],
    list: vi.fn(async () => ({ shown: zeros.waiting, workspaces: zeros.workspaces, elsewhere: zeros.elsewhere })), decide: vi.fn(async (_id: string, _decision: string) => {}) };
  const seen: { shown: string[]; added: string[] }[] = [];
  const machines: MachineCommandApprovals = new MachineCommandApprovals({ approvals: zeros,
    changed: added => { seen.push({ shown: machines.views().map(view => view.requestId), added: added.map(view => view.requestId) }); }, sleep: async () => {} });
  return { zeros, machines, seen };
}

it("shows a paired computer's command with every field that is signed, and takes it away once it no longer waits", async () => {
  const { zeros, machines, seen } = setup();
  zeros.waiting = [request("a", { cwd: "C:\\src", description: "Build", reason: "Needs Windows", extendedTimeoutReason: "Slow", timeoutMs: 1_800_000 }), request("b")];
  await machines.refresh();
  expect(machines.views()[0]).toEqual<LocalCommandApprovalView>({ requestId: "a", workspaceId: "w", workspaceName: "w-7", workspaceTitle: "Fix login", chatId: "chat", chatTitle: "Deploy",
    macName: "build-box", machine: { platform: "win32", shell: "powershell" }, command: "make", cwd: "C:\\src", description: "Build", reason: "Needs Windows",
    extendedTimeoutReason: "Slow", timeoutMs: 1_800_000, approvalDeadline: "2026-12-20T10:02:00.000Z" });
  await machines.refresh();
  // Answered at its terminal or on another Mac.
  zeros.waiting = [zeros.waiting[1]!];
  await machines.refresh();
  expect(seen).toEqual([{ shown: ["a", "b"], added: ["a", "b"] }, { shown: ["b"], added: [] }]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(machines.views()).toEqual([]);
});

it.each([["deny", "deny"], ["yes", "approve"], ["always", "approve_always"]] as const)("sends %s as %s, once", async (press, sent) => {
  const { zeros, machines } = setup();
  zeros.waiting = [request("a")];
  await machines.refresh();
  // A read that began before the answer still lists it.
  const [, before] = [zeros.list.mockImplementationOnce(async () => { await machines.decide("a", press); return { shown: zeros.waiting, workspaces: [], elsewhere: [] }; }), machines.refresh()];
  await before;
  expect(zeros.decide.mock.calls).toEqual([["a", sent]]);
  expect(machines.has("a")).toBe(false);
});

it("only takes the question away when somebody answered first or it was too late, and keeps it when the answer couldn't be sent", async () => {
  const { zeros, machines } = setup();
  const answer = async (error: Error) => {
    zeros.waiting = [request(crypto.randomUUID())];
    await machines.refresh();
    zeros.decide.mockRejectedValueOnce(error);
    const { requestId } = zeros.waiting[0]!;
    const said = await machines.decide(requestId, "yes").then(() => "taken", () => "failed");
    return [said, machines.has(requestId)];
  };
  for (const gone of [new DeviceControlError(409, "approval_decided"), new DeviceControlError(409, "local_command_not_pending"), new DeviceControlError(404, "not_found"),
    new DeviceApprovalError("unknown", "")]) expect(await answer(gone)).toEqual(["taken", false]);
  for (const failed of [new TypeError("fetch failed"), new DeviceControlError(503, "unavailable"), new DeviceControlError(409, "device_registration_changed"),
    new DeviceApprovalError("not_ready", "")]) expect(await answer(failed)).toEqual(["failed", true]);
});

it("reads again after a failure, once more when the list changed meanwhile, and forgets everything with the sign-in", async () => {
  const { zeros, machines, seen } = setup();
  zeros.waiting = [request("a")];
  zeros.list.mockRejectedValueOnce(new TypeError("fetch failed"));
  await machines.refresh();
  expect([zeros.list.mock.calls.length, machines.has("a")]).toEqual([2, true]);
  let answer!: (list: Awaited<ReturnType<typeof zeros.list>>) => void;
  zeros.list.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  const reading = machines.refresh();
  zeros.waiting = [request("b")];
  void machines.refresh();
  answer({ shown: [request("a")], workspaces: [], elsewhere: [] });
  await reading;
  expect(machines.views().map(view => view.requestId)).toEqual(["b"]);
  zeros.list.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  const late = machines.refresh();
  machines.clear();
  answer({ shown: [request("c")], workspaces: [], elsewhere: [] });
  await late;
  expect(machines.views()).toEqual([]);
  expect(seen.at(-1)).toEqual({ shown: [], added: [] });
});

it("knows where a command waits that this app may not answer, without a question or a notification", async () => {
  const { zeros, machines, seen } = setup();
  zeros.elsewhere = [{ requestId: "a", workspaceId: "w", chatId: "chat", machine: { id: "m", name: "build-box" }, approvalDeadline: "2026-12-20T10:02:00.000Z" }];
  await machines.refresh();
  expect(machines.elsewhere()).toEqual([{ requestId: "a", workspaceId: "w", chatId: "chat", macName: "build-box" }]);
  expect([machines.views(), machines.has("a")]).toEqual([[], false]);
  await machines.refresh();
  zeros.elsewhere = [];
  await machines.refresh();
  expect(machines.elsewhere()).toEqual([]);
  expect(seen).toEqual([{ shown: [], added: [] }, { shown: [], added: [] }]);
  zeros.elsewhere = [{ requestId: "b", workspaceId: "w", chatId: "chat", machine: { id: "m", name: "build-box" }, approvalDeadline: "2026-12-20T10:02:00.000Z" }];
  await machines.refresh();
  machines.clear();
  expect(machines.elsewhere()).toEqual([]);
});

it("shows a command for another workspace beside them, with its whole folder only when one was named", async () => {
  const { zeros, machines } = setup();
  const view: WorkspaceCommandApprovalView = { requestId: "a", workspace: { id: "w", name: "w-7", title: "Fix login" }, chat: { id: "chat", title: "Deploy" },
    input: { command: "make", workspace: "Fix export" }, target: { id: "t", name: "w-9", title: "Fix export", asleep: true, cwd: "/home/user/zeros/app" }, digest: "d".repeat(64),
    createdAt: new Date().toISOString(), approvalDeadline: "2026-12-20T10:02:00.000Z" };
  zeros.waiting = [request("m")];
  zeros.workspaces = [view, { ...view, requestId: "b", input: { ...view.input, cwd: "app", timeoutMs: 5_000, description: "Build", reason: "It has the cache", extendedTimeoutReason: "Slow" } }];
  await machines.refresh();
  const shown: LocalCommandApprovalView = { requestId: "a", workspaceId: "w", workspaceName: "w-7", workspaceTitle: "Fix login", chatId: "chat", chatTitle: "Deploy", macName: "w-9",
    target: { id: "t", title: "Fix export", asleep: true }, command: "make", timeoutMs: 60_000, approvalDeadline: "2026-12-20T10:02:00.000Z" };
  expect(machines.views().slice(1)).toEqual([shown, { ...shown, requestId: "b", cwd: "/home/user/zeros/app", timeoutMs: 5_000, description: "Build", reason: "It has the cache", extendedTimeoutReason: "Slow" }]);
  await machines.decide("a", "yes");
  expect(zeros.decide).toHaveBeenCalledExactlyOnceWith("a", "approve");
  expect(machines.views().map(item => item.requestId)).toEqual(["m", "b"]);
});
