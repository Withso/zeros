import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { askForMac, DesktopMacAccess } from "../mac-access";

const show = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ dialog: { showMessageBox: show } }));

it("requires Allow on the approved question in the same window, including when Escape or close wins", async () => {
  const window = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as BrowserWindow;
  show.mockResolvedValueOnce({ response: 1 });
  expect(await askForMac(window, () => true)).toBe(false);
  expect(show).toHaveBeenCalledWith(window, expect.objectContaining({
    message: "Allow remote access to this Mac?",
    detail: "Your other computers can read the projects you choose, send messages to agents here and approve what they ask to do. Approving a command runs it on this Mac. Zeros starts at login and keeps this Mac awake while it’s plugged in.",
    buttons: ["Allow", "Cancel"], defaultId: 1, cancelId: 1,
  }));
  show.mockImplementationOnce(async () => { window.emit("closed"); return { response: 0 }; });
  expect(await askForMac(window, () => true)).toBe(false);
  show.mockResolvedValueOnce({ response: 0 });
  expect(await askForMac(window, () => true)).toBe(true);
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
  expect(apply).toHaveBeenCalledWith("all");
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

it("accepts only personal enrollment and Relay room requests over the current private engine channel", async () => {
  const { MacControl } = await import("../mac-control");
  const sent: Array<Record<string, unknown>> = [];
  const request = vi.fn(async () => ({ status: 200, data: {} }));
  let authorized = true;
  const control = new MacControl({ request, current: () => authorized,
    send: data => { sent.push(data); return true; },
    account: randomUUID(), origin: "https://zeros-relay-staging.example.workers.dev", base: "https://example.test" });
  const opening = control.apply("all");
  const id = sent[0]?.id;
  const ask = (path: string, body: unknown) => control.accept({ type: "engine.macRequest", id: randomUUID(), path, body });
  const root = "/v1/remote-hosts/machines";
  await ask(root, { organizationId: randomUUID() });
  await ask(root + "/" + randomUUID() + "/devices", {});
  await ask("/v1/remote-hosts/github-access", {});
  expect(request).not.toHaveBeenCalled();
  const room = { roomId: Buffer.alloc(16).toString("base64url"), roomKey: Buffer.alloc(32).toString("base64url") };
  await ask("/v1/remote-hosts/relay/reserve", room);
  expect(request).toHaveBeenCalledOnce();
  await control.accept({ type: "engine.macAccess", id, ok: true, projects: [] });
  expect(await opening).toEqual([]);
  authorized = false;
  await ask("/v1/remote-hosts/relay/reserve", room);
  expect(request).toHaveBeenCalledOnce();
});
