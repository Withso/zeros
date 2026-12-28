import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalCommandDevice, LocalCommandMacResult, LocalCommandNotice, LocalCommandPendingNotice } from "@zeros/protocol/local-commands";
import { DeviceControlError, type DeviceEvent } from "../local-commands/control";
import { alwaysAllowFor, setAlwaysAllowFor } from "../local-commands/device-identity";
import { LocalCommandJournal } from "../local-commands/journal";
import { LocalCommandService, type LocalCommandServiceDeps } from "../local-commands/service";

// The journal's rename is the moment a write counts.
vi.mock("node:fs/promises", async original => { const real = await original<typeof import("node:fs/promises")>(); return { ...real, rename: vi.fn(real.rename) }; });
const account = "55555555-5555-4555-8555-555555555555", deviceId = "7f1f6c1e-3b0a-4f7e-9d43-8a0b2b9c6d11";
const device: LocalCommandDevice = { deviceId, registrationId: "8f1f6c1e-3b0a-4f7e-9d43-8a0b2b9c6d12", instanceId: "9f1f6c1e-3b0a-4f7e-9d43-8a0b2b9c6d13", name: "Studio", capabilities: ["local-commands-v1"] };
const R1 = "a1111111-1111-4111-8111-111111111111", R2 = "a2222222-2222-4222-8222-222222222222";
const directories: string[] = [];
afterEach(async () => { vi.useRealTimers(); for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

const notice = (requestId: string, extra: Partial<LocalCommandPendingNotice> = {}): LocalCommandPendingNotice => ({
  requestId, state: "pending", workspace: { id: "11111111-1111-4111-8111-111111111111", name: "w-7", title: "Fix login" }, chat: { id: "chat-1", title: "Simulator" },
  input: { command: "echo hi", cwd: "~/src" }, mac: "Studio", defaultMac: "Studio", isDefaultTarget: true,
  createdAt: new Date(Date.now()).toISOString(), approvalDeadline: new Date(Date.now() + 120_000).toISOString(), runDeadline: null, ...extra });

/** A scripted device channel: push events; the control records every call. */
function harness(options: { journalRoot?: string; alwaysAllow?: boolean; run?: LocalCommandServiceDeps["run"]; claim?: (requestId: string, decision: string) => Promise<LocalCommandNotice> } = {}) {
  const calls: string[] = [], results: Array<{ requestId: string; result: LocalCommandMacResult }> = [];
  const queue: Array<DeviceEvent | null> = [];
  const waiting: Array<(event: DeviceEvent | null) => void> = [];
  const push = (event: DeviceEvent | null) => { const next = waiting.shift(); if (next) next(event); else queue.push(event); };
  const events = async function* (_device: LocalCommandDevice, signal: AbortSignal): AsyncGenerator<DeviceEvent> {
    for (;;) {
      const event = queue.shift() ?? await new Promise<DeviceEvent | null>(resolve => { waiting.push(resolve); signal.addEventListener("abort", () => resolve(null), { once: true }); });
      if (!event || signal.aborted) return;
      yield event;
    }
  };
  let always = options.alwaysAllow ?? false;
  const published: Array<string[]> = [], notified: string[] = [];
  const running = new Map<string, AbortSignal>();
  const deps: LocalCommandServiceDeps = {
    control: {
      register: vi.fn(async () => { calls.push("register"); return { device, presence: { presenceRequired: false, reachableUntil: null }, heartbeatIntervalMs: 25000 as const }; }),
      unregister: vi.fn(async () => { calls.push("unregister"); }),
      heartbeat: vi.fn(async () => { calls.push("heartbeat"); return { presenceRequired: true, reachableUntil: null }; }),
      received: vi.fn(async (_device: LocalCommandDevice, requestId: string) => { calls.push(`received ${requestId}`); return notice(requestId); }),
      claim: vi.fn(async (_device: LocalCommandDevice, requestId: string, decision: "approve" | "deny") => {
        calls.push(`claim ${requestId} ${decision}`);
        return options.claim ? options.claim(requestId, decision) : decision === "approve" ? { ...notice(requestId), state: "claimed" as const } : { requestId, state: "terminal" as const, outcome: "denied" as const };
      }),
      get: vi.fn(async (_device: LocalCommandDevice, requestId: string) => { calls.push(`get ${requestId}`); return { requestId, state: "terminal" as const, outcome: "cancelled" as const }; }),
      result: vi.fn(async (_device: LocalCommandDevice, requestId: string, result: LocalCommandMacResult) => { calls.push(`result ${requestId} ${result.outcome}`); results.push({ requestId, result }); return { outcome: result.outcome }; }),
      ack: vi.fn(async (_device: LocalCommandDevice, requestId: string) => { calls.push(`ack ${requestId}`); }),
    },
    events,
    journal: async () => LocalCommandJournal.open(options.journalRoot!, account),
    run: options.run ?? (async (input, signal) => { running.set(input.command, signal); calls.push(`run ${input.command}`); return { outcome: "completed", code: 0, stdout: "hi\n", stderr: "", cwd: "/Users/alex/src" }; }),
    identity: { deviceId: () => deviceId, name: async () => "Studio", machineId: async accountId => `machine:${accountId}` },
    settings: { alwaysAllow: () => always, setAlwaysAllow: (_accountId, value) => { always = value; calls.push(`always ${value}`); } },
    session: async () => ({ accountId: account, sessionId: "s1" }),
    publish: approvals => { published.push(approvals.map(approval => approval.requestId)); },
    notify: approval => { notified.push(approval.requestId); },
    sleep: async () => {},
  };
  return { deps, calls, results, published, notified, running, push, alwaysAllowed: () => always };
}
// Each journal write syncs its file and directory, which can take over a second on a busy CI disk.
const wait = <T>(check: () => T) => vi.waitFor(check, { timeout: 10_000 });
async function setup(options: Parameters<typeof harness>[0] = {}) {
  const root = options.journalRoot ?? await mkdtemp(join(tmpdir(), "local-command-service-")); if (!options.journalRoot) directories.push(root);
  const h = harness({ ...options, journalRoot: root });
  const service = new LocalCommandService(h.deps);
  await service.start();
  await wait(() => expect(h.calls).toContain("register"));
  return { ...h, service, root };
}
const until = (read: () => unknown) => wait(() => expect(read()).toBeTruthy());

it("registers with this Mac's machine id for the signed-in account", async () => {
  const s = await setup();
  expect(vi.mocked(s.deps.control.register).mock.calls[0]![2]).toBe(`machine:${account}`);
  await s.service.stop();
});

describe("local command service", () => {
  it("asks, journals before claiming, runs once after the claim, reports the result and acknowledges the terminal notice", async () => {
    const s = await setup();
    s.push({ event: "request", data: notice(R1) });
    await until(() => s.published.at(-1)?.includes(R1));
    expect(s.calls).toEqual(["register", `received ${R1}`]);
    expect(s.notified).toEqual([R1]);
    await s.service.decide(R1, "yes");
    await until(() => s.results.length === 1);
    expect(s.calls.slice(2)).toEqual([`claim ${R1} approve`, "run echo hi", `result ${R1} completed`]);
    expect(s.results[0]!.result).toEqual({ outcome: "completed", code: 0, stdout: "hi\n", stderr: "", cwd: "/Users/alex/src" });
    expect(s.published.at(-1)).toEqual([]);
    s.push({ event: "request", data: notice(R1) });
    s.push({ event: "request", data: { requestId: R1, state: "terminal", outcome: "completed" } });
    await until(() => s.calls.includes(`ack ${R1}`));
    expect(s.calls.filter(call => call.startsWith("run")).length).toBe(1);
    expect(s.calls.filter(call => call.startsWith("claim")).length).toBe(1);
    await s.service.stop();
  });

  it("refuses a decision for a request it never offered, a second decision, and one after the approval deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const s = await setup();
    await s.service.decide(R2, "yes");
    s.push({ event: "request", data: notice(R1) });
    await wait(() => expect(s.published.at(-1)).toEqual([R1]));
    await s.service.decide(R1, "deny");
    await s.service.decide(R1, "yes");
    expect(s.calls.filter(call => call.startsWith("claim"))).toEqual([`claim ${R1} deny`]);
    s.push({ event: "request", data: notice(R2) });
    await wait(() => expect(s.published.at(-1)).toEqual([R2]));
    await vi.advanceTimersByTimeAsync(121_000);
    expect(s.published.at(-1)).toEqual([]);
    await s.service.decide(R2, "yes");
    expect(s.calls.some(call => call.startsWith(`claim ${R2}`))).toBe(false);
    await s.service.stop();
  });

  it("ignores an approval made after the local approval deadline, even before its timer fires, and sends no claim", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const s = await setup();
    s.push({ event: "request", data: notice(R1) });
    await wait(() => expect(s.published.at(-1)).toEqual([R1]));
    // The clock passes the deadline without the withdrawal timer running (a Mac waking from sleep).
    vi.setSystemTime(Date.now() + 121_000);
    await s.service.decide(R1, "yes");
    // decide queues its claim behind a journal write; give that real time.
    vi.useRealTimers(); await new Promise(resolve => setTimeout(resolve, 100));
    expect(s.published.at(-1)).toEqual([]);
    expect(s.calls.some(call => call.startsWith("claim") || call.startsWith("run"))).toBe(false);
    await s.service.stop();
  });

  it("never offers or auto-runs a request that arrives after its approval deadline", async () => {
    const s = await setup({ alwaysAllow: true });
    s.push({ event: "request", data: notice(R1, { approvalDeadline: new Date(Date.now() - 1_000).toISOString() }) });
    s.push({ event: "request", data: notice(R2, { isDefaultTarget: false, approvalDeadline: new Date(Date.now() - 1_000).toISOString() }) });
    await until(() => s.calls.includes(`received ${R2}`));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(s.calls.some(call => call.startsWith("claim") || call.startsWith("run"))).toBe(false);
    expect(s.notified).toEqual([]);
    expect(s.service.approvals()).toEqual([]);
    await s.service.stop();
  });

  it("runs without asking only for the chat's own target with Always allow on; an explicit Mac always asks", async () => {
    const s = await setup({ alwaysAllow: true });
    s.push({ event: "request", data: notice(R1) });
    await until(() => s.results.length === 1);
    expect(s.published.flat()).not.toContain(R1);
    s.push({ event: "request", data: notice(R2, { isDefaultTarget: false, input: { command: "ls", mac: "Studio" } }) });
    await until(() => s.published.at(-1)?.includes(R2));
    expect(s.calls.some(call => call.startsWith(`claim ${R2}`))).toBe(false);
    await s.service.stop();
  });

  it("turns on Always allow with Yes always", async () => {
    const s = await setup();
    s.push({ event: "request", data: notice(R1) });
    await until(() => s.published.at(-1)?.includes(R1));
    await s.service.decide(R1, "always");
    await until(() => s.results.length === 1);
    expect(s.alwaysAllowed()).toBe(true);
    await s.service.stop();
  });

  it("keeps Always allow with the account that chose it: the next account on this Mac is asked", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-command-service-")); directories.push(root);
    const values = new Map<string, string>(), store = { get: (key: string) => values.get(key) ?? "", set: (key: string, value: string) => { values.set(key, value); } };
    const b = "66666666-6666-4666-8666-666666666666";
    let signedIn = account;
    const h = harness({ journalRoot: root });
    h.deps.settings = { alwaysAllow: id => alwaysAllowFor(store, id), setAlwaysAllow: (id, value) => setAlwaysAllowFor(store, id, value) };
    h.deps.session = async () => ({ accountId: signedIn, sessionId: signedIn });
    h.deps.journal = async id => LocalCommandJournal.open(root, id);
    const service = new LocalCommandService(h.deps);
    await service.start();
    await wait(() => expect(h.calls).toContain("register"));
    h.push({ event: "request", data: notice(R1) });
    await until(() => h.published.at(-1)?.includes(R1));
    await service.decide(R1, "always");
    await until(() => h.results.length === 1);

    await service.beforeSignOut();
    signedIn = b;
    await service.start();
    await wait(() => expect(h.calls.filter(call => call === "register")).toHaveLength(2));
    h.push(null); // The scripted channel's waiter from A's aborted stream takes one event.
    h.push({ event: "request", data: notice(R2) });
    await until(() => h.published.at(-1)?.includes(R2));
    expect(h.calls.some(call => call.startsWith(`claim ${R2}`))).toBe(false);
    expect(alwaysAllowFor(store, account)).toBe(true);
    await service.stop();
  });

  it("kills a running command when its notice turns terminal (Stop)", async () => {
    let release!: () => void;
    const s = await setup({ run: async (_input, signal) => new Promise(resolve => {
      release = () => resolve({ outcome: "cancelled" }); signal.addEventListener("abort", () => release(), { once: true }); }) });
    s.push({ event: "request", data: notice(R1) });
    await until(() => s.published.at(-1)?.includes(R1));
    await s.service.decide(R1, "yes");
    await until(() => s.calls.includes(`claim ${R1} approve`));
    s.push({ event: "request", data: { requestId: R1, state: "terminal", outcome: "cancelled" } });
    await until(() => s.calls.includes(`ack ${R1}`));
    await until(() => s.results.some(entry => entry.result.outcome === "cancelled"));
    await s.service.stop();
  });

  it.each([["remote-access-paused", 503, true], ["remote_machines_not_available", 403, true], ["unavailable", 503, false]] as const)(
    "a stream refused with %s ends what runs here: %s %s", async (code, status, ends) => {
      let signal: AbortSignal | undefined, refused = 0, open = true;
      const s = await setup({ alwaysAllow: true, run: async (_input, abort) => new Promise(resolve => {
        signal = abort; abort.addEventListener("abort", () => resolve({ outcome: "cancelled" }), { once: true }); }) });
      const events = s.deps.events;
      s.deps.events = async function* (device, abort) {
        if (!open) { if (++refused > 3) await new Promise(() => undefined); throw new DeviceControlError(status, code); }
        yield* events(device, abort);
      };
      s.push({ event: "request", data: notice(R1) });
      await until(() => signal);
      open = false;
      s.push(null);
      await until(() => refused > 3);
      expect(signal!.aborted).toBe(ends);
      expect(s.calls.filter(call => call === "register")).toHaveLength(1);
    });

  // Escaped in CI: Stop arrived between the claim and the process start, was lost, and the command ran anyway.
  it("never starts a command that was stopped while its claim was in flight", async () => {
    let s!: Awaited<ReturnType<typeof setup>>;
    s = await setup({ claim: async requestId => {
      s.push({ event: "request", data: { requestId, state: "terminal", outcome: "cancelled" } });
      await until(() => s.published.length > 0);
      await new Promise(resolve => setTimeout(resolve, 20));
      return { ...notice(requestId), state: "claimed" as const };
    } });
    s.push({ event: "request", data: notice(R1) });
    await until(() => s.published.at(-1)?.includes(R1));
    await s.service.decide(R1, "yes");
    await until(() => s.results.some(entry => entry.result.outcome === "cancelled"));
    expect(s.calls.some(call => call.startsWith("run"))).toBe(false);
    await until(() => s.calls.includes(`ack ${R1}`));
    await s.service.stop();
  });

  it("never runs a claim the server refused, and reconciles it by GET only", async () => {
    const s = await setup({ claim: async () => { throw new DeviceControlError(409, "local_command_not_pending"); } });
    s.push({ event: "request", data: notice(R1) });
    await until(() => s.published.at(-1)?.includes(R1));
    await s.service.decide(R1, "yes");
    await until(() => s.calls.includes(`get ${R1}`));
    expect(s.calls.some(call => call.startsWith("run"))).toBe(false);
    await s.service.stop();
  });

  it("reports interrupted after a restart for a request approved before it, and never runs it", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-command-service-")); directories.push(root);
    const journal = await LocalCommandJournal.open(root, account);
    await journal.begin(R1); await journal.mark(R1, "approved");
    const s = await setup({ journalRoot: root });
    s.push({ event: "ready", data: { deviceId, registrationId: device.registrationId, instanceId: device.instanceId,
      presence: { presenceRequired: true, reachableUntil: null }, heartbeatIntervalMs: 300_000 } });
    await until(() => s.calls.includes(`result ${R1} interrupted`));
    s.push({ event: "request", data: { ...notice(R1), state: "claimed" } });
    s.push({ event: "request", data: { requestId: R1, state: "terminal", outcome: "interrupted" } });
    await until(() => s.calls.includes(`ack ${R1}`));
    expect(s.calls.some(call => call.startsWith("run") || call.startsWith(`claim ${R1}`))).toBe(false);
    await s.service.stop();
  });

  describe("after a restart, with one request approved and one running before it", () => {
    const ready = (features?: string[], mayHaveRun?: boolean) => ({ event: "ready", ...(mayHaveRun ? { mayHaveRun } : {}), data: { deviceId,
      registrationId: device.registrationId, instanceId: device.instanceId, presence: { presenceRequired: true, reachableUntil: null },
      heartbeatIntervalMs: 300_000, ...(features ? { features } : {}) } }) as DeviceEvent;
    const plain = [{ requestId: R1, result: { outcome: "interrupted" } }, { requestId: R2, result: { outcome: "interrupted" } }];
    const word = [{ requestId: R1, result: { outcome: "interrupted", mayHaveRun: false } }, { requestId: R2, result: { outcome: "interrupted", mayHaveRun: true } }];
    async function restarted(deps: Partial<LocalCommandServiceDeps> = {}, fails = 0) {
      const root = await mkdtemp(join(tmpdir(), "local-command-service-")); directories.push(root);
      const journal = await LocalCommandJournal.open(root, account);
      await journal.begin(R1); await journal.mark(R1, "approved");
      await journal.begin(R2); await journal.mark(R2, "approved"); await journal.mark(R2, "running");
      const h = harness({ journalRoot: root }), service = new LocalCommandService({ ...h.deps, ...deps });
      for (let failing = 0; failing < fails; failing++) vi.mocked(rename).mockRejectedValueOnce(new Error("disk full"));
      await service.start();
      await until(() => h.calls.includes("register"));
      return { ...h, root, service };
    }
    it("a paired machine says at once whether each may have run", async () => {
      const s = await restarted({ reportsMayHaveRun: true });
      await until(() => s.results.length === 2);
      expect(s.results).toEqual(word);
      await s.service.stop();
    });
    it.each([["its ready", ready(["device-liveness-v1", "device-may-have-run-v1"]), word], ["its topic", ready(undefined, true), word],
      ["no server feature", ready(["device-liveness-v1"]), plain]] as const)("a Mac says it once the stream opened, as far as %s allows", async (_name, event, expected) => {
      const s = await restarted();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(s.results).toEqual([]);
      s.push(event);
      await until(() => s.results.length === 2);
      expect(s.results).toEqual(expected);
      // A second stream of the same registration has nothing left to report.
      s.push(null); s.push(event);
      await wait(async () => expect((await LocalCommandJournal.open(s.root, account)).recover()).toHaveLength(0));
      expect(s.results).toHaveLength(2);
      expect(s.calls.some(call => call.startsWith("run") || call.startsWith("claim"))).toBe(false);
      await s.service.stop();
    });
    it("a server that refuses the word still gets the interruption", async () => {
      const s = await restarted();
      vi.mocked(s.deps.control.result).mockImplementation(async (_device, requestId, result) => {
        if (result.mayHaveRun !== undefined) throw new DeviceControlError(400, "invalid_request");
        s.results.push({ requestId, result }); return { outcome: result.outcome };
      });
      s.push(ready(["device-may-have-run-v1"]));
      await until(() => s.results.length === 2);
      expect(s.results).toEqual(plain);
      await s.service.stop();
    });
    it("is recorded before a stop ends, and not begun after one", async () => {
      const s = await restarted(), written = vi.mocked(rename).mock.calls.length;
      let write!: () => void, stopped = false;
      const real = vi.mocked(rename).getMockImplementation()!;
      vi.mocked(rename).mockImplementationOnce(async (...paths) => { await new Promise<void>(resolve => { write = resolve; }); return real(...paths); });
      s.push(ready());
      await until(() => write);
      const stopping = s.service.stop().then(() => { stopped = true; });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(stopped).toBe(false);
      write(); await stopping;
      expect((await LocalCommandJournal.open(s.root, account)).recover()).toEqual([{ requestId: R2, outcome: "interrupted", state: "running" }]);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(vi.mocked(rename).mock.calls.length).toBe(written + 1);
    });
    it.each([true, false])("goes on when it can't be recorded (a paired machine: %s)", async reportsMayHaveRun => {
      const log = vi.fn(), s = await restarted({ reportsMayHaveRun, log }, 2);
      s.push(ready());
      await until(() => log.mock.calls.filter(([line]) => line.startsWith("journal write failed")).length === 2);
      s.push({ event: "request", data: notice("a3333333-3333-4333-8333-333333333333") });
      await until(() => s.published.at(-1)?.includes("a3333333-3333-4333-8333-333333333333"));
      await s.service.stop();
    });
    it("left unsaid when the app ends before a stream opened, it is said after the next start", async () => {
      const s = await restarted();
      await s.service.stop();
      expect((await LocalCommandJournal.open(s.root, account)).recover()).toHaveLength(2);
    });
  });

  it("reads approval deadlines on the clock it is given, so a device whose clock runs behind never runs a late request", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-command-service-")); directories.push(root);
    const h = harness({ journalRoot: root });
    // The control plane's clock is 3 minutes ahead of this computer's: a 2-minute deadline already passed.
    const service = new LocalCommandService({ ...h.deps, now: () => Date.now() + 180_000 });
    await service.start();
    await until(() => h.calls.includes("register"));
    h.push({ event: "request", data: notice(R1) });
    await until(() => h.calls.includes(`received ${R1}`));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(h.notified).toEqual([]);
    await service.decide(R1, "yes");
    expect(h.calls.some(call => call.startsWith("claim") || call.startsWith("run"))).toBe(false);
    await service.stop();
  });

  it("unregisters before sign-out, withdraws approvals and stops running work", async () => {
    let seen: AbortSignal | undefined;
    const s = await setup({ run: async (_input, signal) => { seen = signal; return new Promise(resolve => signal.addEventListener("abort", () => resolve({ outcome: "cancelled" }), { once: true })); } });
    s.push({ event: "request", data: notice(R1) });
    s.push({ event: "request", data: notice(R2) });
    await until(() => s.published.at(-1)?.length === 2);
    await s.service.decide(R1, "yes");
    await until(() => seen);
    await s.service.beforeSignOut();
    expect(seen!.aborted).toBe(true);
    expect(s.calls).toContain("unregister");
    expect(s.published.at(-1)).toEqual([]);
    expect(s.service.deviceHeaders()).toBeNull();
  });

  it("hands a notify event to NotifyUser and nothing else: no journal, no received, no approval", async () => {
    const notified: unknown[] = [];
    const root = await mkdtemp(join(tmpdir(), "local-command-service-")); directories.push(root);
    const s = harness({ journalRoot: root });
    const service = new LocalCommandService({ ...s.deps, notifyUser: event => { notified.push(event); } });
    await service.start();
    await wait(() => expect(s.calls).toContain("register"));
    const event = { notificationId: "0f0e0d0c-0b0a-4908-8706-050403020100", workspace: { id: "11111111-1111-4111-8111-111111111111", name: "w-7", title: "Fix login" },
      chat: { id: "chat-1", title: "Simulator" }, kind: "review" as const, title: "Ready for review", message: "Done.", createdAt: new Date().toISOString() };
    s.push({ event: "notify", data: event });
    await wait(() => expect(notified).toEqual([event]));
    expect(s.calls).toEqual(["register"]);
    expect(service.approvals()).toEqual([]);
    await service.stop();
  });

  it("exposes this Mac's H values only while registered", async () => {
    const s = await setup();
    expect(s.service.deviceHeaders()).toEqual({ "X-Zeros-Device-Id": deviceId, "X-Zeros-Device-Registration": device.registrationId, "X-Zeros-Device-Instance": device.instanceId });
    await s.service.stop();
    expect(s.service.deviceHeaders()).toBeNull();
  });
});

describe("R1 device-liveness-v1", () => {
  const ready = (heartbeatIntervalMs: 25_000 | 300_000) => ({ event: "ready" as const, data: { deviceId, registrationId: device.registrationId, instanceId: device.instanceId,
    presence: { presenceRequired: true, reachableUntil: null }, heartbeatIntervalMs, ...(heartbeatIntervalMs === 300_000 ? { features: ["device-liveness-v1" as const] } : {}) } });

  it("offers device-liveness-v1 and falls back one capability at a time on an older control plane", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-command-liveness-")); directories.push(root);
    const h = harness({ journalRoot: root });
    const offered: string[][] = [];
    let refusals = 2;
    (h.deps.control.register as ReturnType<typeof vi.fn>).mockImplementation(async (_name: unknown, registration: { capabilities: string[] }) => {
      offered.push([...registration.capabilities]);
      if (refusals-- > 0) throw new DeviceControlError(400, "invalid_request");
      return { device, presence: { presenceRequired: false, reachableUntil: null }, heartbeatIntervalMs: 25_000 as const };
    });
    const service = new LocalCommandService(h.deps); await service.start();
    await wait(() => expect(offered).toHaveLength(3));
    expect(offered).toEqual([["local-commands-v1", "local-commands-reason-v1", "device-liveness-v1"], ["local-commands-v1", "local-commands-reason-v1"], ["local-commands-v1"]]);
    await service.stop();
  });

  it("heartbeats at the interval the ready frame names: 5 min with the feature, 25 s without", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const s = await setup();
    const beats = () => s.calls.filter(call => call === "heartbeat").length;
    s.push(ready(300_000));
    await wait(() => expect(beats()).toBeGreaterThan(0));
    await vi.advanceTimersByTimeAsync(1);
    const initial = beats();
    // The server's own stream heartbeats keep the channel alive; the Mac's presence beat is what changes.
    const serverPulse = async (ms: number) => {
      for (let left = ms; left > 0; left -= 30_000) {
        s.push({ event: "heartbeat", data: { at: new Date(Date.now()).toISOString(), presence: { presenceRequired: true, reachableUntil: null } } });
        await vi.advanceTimersByTimeAsync(Math.min(30_000, left));
      }
    };
    // No 25 s beat any more.
    await serverPulse(60_000);
    expect(beats()).toBe(initial);
    await serverPulse(240_000);
    expect(beats()).toBe(initial + 1);
    await s.service.stop();
  });
});

describe("device-socket-liveness-v1 (the device topic's socket proves the Mac live)", () => {
  const ready = { event: "ready" as const, data: { deviceId, registrationId: device.registrationId, instanceId: device.instanceId,
    presence: { presenceRequired: true, reachableUntil: null }, heartbeatIntervalMs: 1_800_000 as const, features: ["device-liveness-v1" as const] } };

  it("sends no heartbeat POST while its stream offers it, and beats again on a stream that does not", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const s = await setup();
    const beats = () => s.calls.filter(call => call === "heartbeat").length;
    s.push({ ...ready, socketLiveness: true });
    for (let minute = 0; minute < 61; minute++) {
      s.push({ event: "heartbeat", data: { at: new Date(Date.now()).toISOString(), presence: { presenceRequired: true, reachableUntil: null } } });
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(beats()).toBe(0);
    // The route's stream (or an older server's topic) carries no such offer: the POST resumes at once.
    s.push(null);
    await vi.advanceTimersByTimeAsync(10_000);
    s.push(ready);
    await vi.advanceTimersByTimeAsync(1);
    await wait(() => expect(beats()).toBe(1));
    await s.service.stop();
  });
});

describe("idle is quiet: the device stream hints sync only when something it reads changed", () => {
  it("hints on ready and on a presenceRequired flip, never on a presence frame that only extends reachableUntil", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-command-hints-")); directories.push(root);
    const h = harness({ journalRoot: root });
    let hints = 0;
    const service = new LocalCommandService({ ...h.deps, syncHint: () => { hints++; } });
    await service.start();
    await wait(() => expect(h.calls).toContain("register"));
    const presence = (presenceRequired: boolean, at: number) => ({ event: "presence" as const, data: { presenceRequired, reachableUntil: new Date(at).toISOString() } });
    h.push({ event: "ready", data: { deviceId, registrationId: device.registrationId, instanceId: device.instanceId, presence: { presenceRequired: false, reachableUntil: null }, heartbeatIntervalMs: 25_000 } });
    await wait(() => expect(hints).toBe(1));
    for (let i = 1; i <= 5; i++) h.push(presence(false, 1_000 * i));
    h.push(presence(true, 10_000));
    await wait(() => expect(hints).toBe(2));
    for (let i = 11; i <= 15; i++) h.push(presence(true, 1_000 * i));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(hints).toBe(2);
    await service.stop();
  });
});

describe("device-sync-hints-v1: the stream pushes each change, so a quiet reopen reads nothing", () => {
  const ready = (features?: Array<"device-liveness-v1" | "device-sync-hints-v1">) => ({ event: "ready" as const, data: { deviceId, registrationId: device.registrationId,
    instanceId: device.instanceId, presence: { presenceRequired: false, reachableUntil: null }, heartbeatIntervalMs: 300_000 as const, ...(features ? { features } : {}) } });
  const PUSHED = ["device-liveness-v1", "device-sync-hints-v1"] as Array<"device-liveness-v1" | "device-sync-hints-v1">;
  async function hinted(prepare?: (h: ReturnType<typeof harness>) => void) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const root = await mkdtemp(join(tmpdir(), "local-command-sync-hints-")); directories.push(root);
    const h = harness({ journalRoot: root });
    prepare?.(h);
    let hints = 0;
    const service = new LocalCommandService({ ...h.deps, syncHint: () => { hints++; } });
    await service.start();
    await wait(() => expect(h.calls).toContain("register"));
    const reopen = async (next: ReturnType<typeof ready>) => { await vi.advanceTimersByTimeAsync(6_000); h.push(null); await vi.advanceTimersByTimeAsync(1); h.push(next); await vi.advanceTimersByTimeAsync(1); };
    return { ...h, service, hints: () => hints, reopen, settle: () => vi.advanceTimersByTimeAsync(1) };
  }
  it("hints on each sync event", async () => {
    const s = await hinted();
    s.push(ready(PUSHED)); await s.settle();
    expect(s.hints()).toBe(1);
    s.push({ event: "sync", data: {} }); s.push({ event: "sync", data: {} }); await s.settle();
    expect(s.hints()).toBe(3);
    await s.service.stop();
  });
  it("skips the hint on a clean reopen when both streams pushed, and reports pushes live across it", async () => {
    const s = await hinted();
    expect(s.service.syncPushed()).toBe(false);
    s.push(ready(PUSHED)); await s.settle();
    expect([s.hints(), s.service.syncPushed()]).toEqual([1, true]);
    await s.reopen(ready(PUSHED));
    expect([s.hints(), s.service.syncPushed()]).toEqual([1, true]);
    await s.service.stop();
    expect(s.service.syncPushed()).toBe(false);
  });
  it.each([["the earlier stream did not push", [undefined, PUSHED]], ["the new stream does not push", [PUSHED, ["device-liveness-v1"]]]] as const)(
    "still hints on a clean reopen when %s", async (_case, [before, after]) => {
      const s = await hinted();
      s.push(ready(before ? [...before] : undefined)); await s.settle();
      await s.reopen(ready([...after]));
      expect(s.hints()).toBe(2);
      expect(s.service.syncPushed()).toBe((after as readonly string[]).includes("device-sync-hints-v1"));
      await s.service.stop();
    });
  it("hints after a clean reopen that registers again (capability renegotiation)", async () => {
    let refuse = true;
    const s = await hinted(h => (h.deps.control.register as ReturnType<typeof vi.fn>).mockImplementation(async (_name: unknown, registration: { capabilities: string[] }) => {
      h.calls.push("register");
      if (refuse && registration.capabilities.length === 3) { refuse = false; throw new DeviceControlError(400, "invalid_request"); }
      return { device, presence: { presenceRequired: false, reachableUntil: null }, heartbeatIntervalMs: 25_000 as const };
    }));
    await wait(() => expect(s.calls.filter(call => call === "register").length).toBe(2));
    s.push(ready(PUSHED)); await s.settle();
    const hints = s.hints(), registers = s.calls.filter(call => call === "register").length;
    // The pushed stream stays open past the 30-minute mark; its clean end offers the full set again.
    vi.setSystemTime(Date.now() + 31 * 60_000);
    s.push(null); await vi.advanceTimersByTimeAsync(1);
    await wait(() => expect(s.calls.filter(call => call === "register").length).toBe(registers + 1));
    s.push(ready(PUSHED)); await s.settle();
    expect(s.hints()).toBe(hints + 1);
    await s.service.stop();
  });
  it("hints after a stream that ended before its ready, and stops reporting pushes in between", async () => {
    const s = await hinted();
    s.push(ready(PUSHED)); await s.settle();
    await vi.advanceTimersByTimeAsync(6_000); s.push(null); await vi.advanceTimersByTimeAsync(1);
    s.push(null); await vi.advanceTimersByTimeAsync(1);
    expect(s.service.syncPushed()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    s.push(ready(PUSHED)); await s.settle();
    expect(s.hints()).toBe(2);
    await s.service.stop();
  });
});

describe("device ready diagnostics", () => {
  it("logs the ready's heartbeat interval and features on every channel open, with no ids or tokens", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-command-ready-log-")); directories.push(root);
    const h = harness({ journalRoot: root });
    const lines: string[] = [];
    const service = new LocalCommandService({ ...h.deps, log: line => { lines.push(line); } });
    await service.start();
    await wait(() => expect(h.calls).toContain("register"));
    h.push({ event: "ready", data: { deviceId, registrationId: device.registrationId, instanceId: device.instanceId, presence: { presenceRequired: false, reachableUntil: null },
      heartbeatIntervalMs: 300_000, features: ["device-liveness-v1"] } });
    await wait(() => expect(lines).toContain("ready heartbeat_interval_ms=300000 features=device-liveness-v1"));
    expect(lines.some(line => line.startsWith("registered capabilities=3"))).toBe(true);
    expect(lines.join("\n")).not.toContain(device.registrationId);
    await service.stop();
  });
});

describe("idle is quiet: a token-rollover reopen", () => {
  const readyFrame = (heartbeatIntervalMs: 25_000 | 300_000 | 1_800_000) => ({ event: "ready" as const, data: { deviceId, registrationId: device.registrationId, instanceId: device.instanceId,
    presence: { presenceRequired: true, reachableUntil: null }, heartbeatIntervalMs } });

  it("sends no extra heartbeat when the last beat is still inside its interval", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const s = await setup();
    const beats = () => s.calls.filter(call => call === "heartbeat").length;
    s.push(readyFrame(25_000));
    await wait(() => expect(beats()).toBe(1));
    await vi.advanceTimersByTimeAsync(10_000);
    s.push(null);                                   // the server ends the stream at token expiry
    await vi.advanceTimersByTimeAsync(1);
    s.push(readyFrame(25_000));
    await vi.advanceTimersByTimeAsync(1);
    expect(beats()).toBe(1);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(beats()).toBe(2);
    await s.service.stop();
  });

  it("beats every 30 minutes, and not on rollover reopens, while the stream's lease holds its presence", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const s = await setup();
    const beats = () => s.calls.filter(call => call === "heartbeat").length;
    s.push(readyFrame(1_800_000));
    await wait(() => expect(beats()).toBe(1));
    // Each rollover restarts the interval; the first reopen past 30 minutes since the last beat reports presence.
    for (let reopen = 1; reopen <= 8; reopen++) {
      // The server's own heartbeat events keep the stream alive in between; only the clock matters here.
      vi.setSystemTime(Date.now() + 4 * 60_000);
      s.push(null); await vi.advanceTimersByTimeAsync(1);
      s.push(readyFrame(1_800_000)); await vi.advanceTimersByTimeAsync(1);
      expect([reopen, beats()]).toEqual([reopen, reopen < 8 ? 1 : 2]);
    }
    await s.service.stop();
  });

  it("re-offers device-liveness-v1 after a downgrade, at most every 30 min, on a clean reopen", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const root = await mkdtemp(join(tmpdir(), "local-command-renegotiate-")); directories.push(root);
    const h = harness({ journalRoot: root });
    const offered: number[] = [];
    let refuse = true;
    (h.deps.control.register as ReturnType<typeof vi.fn>).mockImplementation(async (_name: unknown, registration: { capabilities: string[] }) => {
      offered.push(registration.capabilities.length);
      if (refuse && registration.capabilities.length === 3) { refuse = false; throw new DeviceControlError(400, "invalid_request"); }
      return { device, presence: { presenceRequired: false, reachableUntil: null }, heartbeatIntervalMs: 25_000 as const };
    });
    const lines: string[] = [];
    const service = new LocalCommandService({ ...h.deps, log: line => { lines.push(line); } }); await service.start();
    await wait(() => expect(offered).toEqual([3, 2]));
    const reopen = async () => { h.push(readyFrame(25_000)); await vi.advanceTimersByTimeAsync(6_000); h.push(null); await vi.advanceTimersByTimeAsync(1); };
    await reopen();
    expect(offered).toEqual([3, 2]);               // a reopen inside 30 min keeps the registration
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    await reopen(); await vi.advanceTimersByTimeAsync(200_000);
    await wait(() => expect(offered).toEqual([3, 2, 3]));
    await service.stop();
  });
});
