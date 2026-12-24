import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { MacRefusedError } from "../../../shared/mac-access";
import { askForMac, DesktopMacAccess } from "../mac-access";

const show = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ dialog: { showMessageBox: show } }));

it("requires Allow on the approved question in the same window, including when Escape or close wins", async () => {
  const window = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as BrowserWindow;
  show.mockResolvedValueOnce({ response: 1 });
  expect(await askForMac(window)).toBe(false);
  expect(show).toHaveBeenCalledWith(window, expect.objectContaining({
    message: "Allow remote access to this Mac?",
    detail: "Your other computers can read the projects you choose, send messages to agents here and approve what they ask to do. Approving a command runs it on this Mac. Zeros starts at login and keeps this Mac awake while it’s plugged in.",
    buttons: ["Allow", "Cancel"], defaultId: 1, cancelId: 1,
  }));
  show.mockImplementationOnce(async () => { window.emit("closed"); return { response: 0 }; });
  expect(await askForMac(window)).toBe(false);
  show.mockResolvedValueOnce({ response: 0 });
  expect(await askForMac(window)).toBe(true);
});

it("sends nothing and registers no login item until Allow, then adjusts projects without another question", async () => {
  const question = vi.fn(async () => true).mockResolvedValueOnce(false);
  const login = vi.fn(), remember = vi.fn();
  const apply = vi.fn(async () => []);
  const mac = new DesktopMacAccess({ login, apply, remember });
  expect(mac.view()).toMatchObject({ enabled: false });
  await mac.enable(question);
  expect(apply).not.toHaveBeenCalled();
  expect(login).not.toHaveBeenCalled();
  await mac.enable(question);
  expect(login.mock.calls).toEqual([[true]]);
  expect(apply).toHaveBeenCalledWith("all", true);
  const project = randomUUID();
  await mac.select([project]);
  expect(mac.view()).toMatchObject({ enabled: true, selection: [project] });
  expect(question).toHaveBeenCalledTimes(2);
  await mac.disable();
  expect(remember).toHaveBeenLastCalledWith(null);
  expect(login.mock.calls).toEqual([[true], [false]]);
  expect(apply).toHaveBeenLastCalledWith(null);
});

it("does not restore the login item after the person removed it in System Settings", async () => {
  const login = vi.fn(), apply = vi.fn(async () => []);
  const mac = new DesktopMacAccess({ login, apply, remember: vi.fn() });
  await mac.restore("all");
  await mac.select([]);
  expect(login).not.toHaveBeenCalled();
  expect(apply).toHaveBeenCalledTimes(2);
});

it("stays on through a try the engine fails, tells a new engine at once, and stops asking once it is switched off", async () => {
  vi.useFakeTimers();
  try {
    const login = vi.fn(), remember = vi.fn(), ready = { id: randomUUID(), name: "web" };
    const apply = vi.fn(async (_: unknown) => [ready]).mockRejectedValueOnce(new Error("not attached yet")).mockRejectedValueOnce(new Error("busy"));
    const mac = new DesktopMacAccess({ login, apply, remember });
    await mac.restore("all");
    expect(mac.view()).toMatchObject({ enabled: true, selection: "all", projects: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(apply).toHaveBeenCalledTimes(2);
    // An engine that attaches doesn't wait for the next try.
    await mac.resume();
    expect(mac.view().projects).toEqual([ready]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(apply).toHaveBeenCalledTimes(3);

    // What is chosen while the engine is away counts, and nothing is switched off for it.
    apply.mockRejectedValueOnce(new Error("engine restarting"));
    await mac.select([ready.id]);
    expect(remember.mock.calls).toEqual([[[ready.id]]]);
    expect(mac.view()).toMatchObject({ enabled: true, selection: [ready.id] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(apply).toHaveBeenLastCalledWith([ready.id]);

    apply.mockRejectedValueOnce(new Error("engine restarting"));
    await mac.resume();
    await mac.disable();
    const asked = apply.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    await mac.resume();
    expect(apply).toHaveBeenCalledTimes(asked);
    expect(apply).toHaveBeenLastCalledWith(null);
    expect(login.mock.calls).toEqual([[false]]);
  } finally { vi.useRealTimers(); }
});

it.each(["disable", "suspend"] as const)("is off at once without an engine to tell, and tells the next one: %s", async how => {
  const apply = vi.fn(async (_: unknown) => []), remember = vi.fn();
  const mac = new DesktopMacAccess({ login: vi.fn(), apply, remember });
  await mac.restore("all");
  apply.mockRejectedValueOnce(new Error("not attached"));
  await mac[how]();
  expect(mac.view().enabled).toBe(false);
  await mac.resume();
  await mac.resume();
  expect(apply.mock.calls).toEqual([["all"], [null], [null]]);
});

it("ends what an engine that outlived the app serves, when nothing is switched on here", async () => {
  const apply = vi.fn(async (_: unknown) => []);
  const mac = new DesktopMacAccess({ login: vi.fn(), apply, remember: vi.fn() });
  await mac.restore(null);
  expect(apply.mock.calls).toEqual([[null]]);
  expect(mac.view().enabled).toBe(false);
});

it("changes nothing that was saved when switching on fails, and says why when that has words", async () => {
  const login = vi.fn(), remember = vi.fn(), apply = vi.fn(async (_: unknown) => []);
  const mac = new DesktopMacAccess({ login, apply, remember });
  apply.mockRejectedValueOnce(new Error("no engine"));
  await expect(mac.enable(async () => true)).rejects.toThrow("no engine");
  apply.mockRejectedValueOnce(new MacRefusedError("machine-limit"));
  expect(await mac.enable(async () => true)).toBe("machine-limit");
  expect(mac.view().enabled).toBe(false);
  expect(apply).toHaveBeenLastCalledWith(null);
  expect([login.mock.calls, remember.mock.calls]).toEqual([[], []]);
  expect(await mac.enable(async () => true)).toBeUndefined();
  expect(mac.view().enabled).toBe(true);
});

it("only stops serving when the account signs out", async () => {
  const login = vi.fn(), remember = vi.fn(), apply = vi.fn(async () => []);
  const mac = new DesktopMacAccess({ login, apply, remember });
  await mac.restore("all");
  await mac.suspend();
  expect(apply).toHaveBeenLastCalledWith(null);
  expect(mac.view().enabled).toBe(false);
  expect(remember).not.toHaveBeenCalled();
  expect(login).not.toHaveBeenCalled();
});

it("accepts only personal enrollment and Relay room requests over the current private engine channel", async () => {
  const { MacControl } = await import("../mac-control");
  const account = randomUUID();
  const sent: Array<Record<string, unknown>> = [];
  const request = vi.fn(async () => ({ status: 200, data: {} }));
  let authorized = true;
  const outcome = vi.fn(), identified = vi.fn(), removed = vi.fn();
  const control = new MacControl({ request, outcome, identified, removed, current: () => authorized, settled: async () => {},
    send: data => { sent.push(data); return true; },
    account, origin: "https://zeros-relay-staging.example.workers.dev", base: "https://example.test" });
  const opening = control.apply("all");
  const id = sent[0]?.id;
  const ask = (path: string, body: unknown, owner = account) => control.accept({ type: "engine.macRequest", id: randomUUID(), account: owner, path, body });
  const root = "/v1/remote-hosts/machines";
  await ask(root, { organizationId: randomUUID() });
  await ask(root + "/" + randomUUID() + "/devices", {});
  await ask("/v1/remote-hosts/github-access", {});
  expect(request).not.toHaveBeenCalled();
  const room = { roomId: Buffer.alloc(16).toString("base64url"), roomKey: Buffer.alloc(32).toString("base64url") };
  // An engine that still serves somebody else gets nothing for them from this sign-in.
  await ask("/v1/remote-hosts/relay/reserve", room, randomUUID());
  expect(request).not.toHaveBeenCalled();
  expect(sent.at(-1)).toMatchObject({ type: "host.macAnswer", result: { status: 403, data: null } });
  await ask("/v1/remote-hosts/relay/reserve", room);
  expect(request).toHaveBeenCalledOnce();
  await control.accept({ type: "engine.macAccess", id, ok: true, projects: [], hostId: account });
  expect(await opening).toEqual([]);
  expect(identified.mock.calls).toEqual([[account]]);
  await control.accept({ type: "engine.macRemoved", account: randomUUID() });
  expect(removed).not.toHaveBeenCalled();
  await control.accept({ type: "engine.macRemoved", account });
  expect(removed).toHaveBeenCalledOnce();
  authorized = false;
  await ask("/v1/remote-hosts/relay/reserve", room);
  expect(request).toHaveBeenCalledOnce();
  authorized = true;
  const first = (id: unknown) => control.accept({ type: "engine.macOutcome", id, refused: "ticket-limit" });
  await first(randomUUID());
  expect(outcome).not.toHaveBeenCalled();
  await first(id);
  expect(outcome.mock.calls).toEqual([["ticket-limit"]]);

  // Once it is off, only the room may still be given back, by the person it belongs to.
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    void control.apply(null).catch(() => undefined);
    request.mockClear();
    const remove = () => ask("/v1/remote-hosts/relay/remove", { roomId: room.roomId, slot: room.roomId });
    await first(id);
    expect(outcome).toHaveBeenCalledOnce();
    await ask("/v1/remote-hosts/relay/reserve", room);
    authorized = false;
    await remove();
    expect(request).not.toHaveBeenCalled();
    authorized = true;
    await remove();
    expect(request).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(60_000);
    await remove();
    expect(request).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it("tells how the first try went to whoever pressed the switch, and nobody after a restart", async () => {
  const mac = new DesktopMacAccess({ login: vi.fn(), apply: vi.fn(async () => []), remember: vi.fn() });
  await mac.restore("all");
  mac.settled("room-limit");
  expect(await mac.outcome()).toBeNull();
  await mac.disable();
  await mac.enable(async () => true);
  const first = mac.outcome();
  mac.settled("ticket-limit");
  mac.settled(null);
  expect(await first).toBe("ticket-limit");
  await mac.disable();
  await mac.enable(async () => true);
  const next = mac.outcome();
  await mac.disable();
  expect(await next).toBeNull();
});
