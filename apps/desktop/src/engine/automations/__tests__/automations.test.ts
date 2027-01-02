import { afterEach, beforeEach, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../../settings/ops", () => ({ opSettingsRead: settings.read }));
import { Automations } from "../automations";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const preferences = (value: unknown) => settings.read.mockReturnValue({ doc: { preferences: value } });

it.each([
  ["nothing was chosen", undefined],
  ["the switch is off", { internal: { automations: false, bots: true } }],
  ["the record can't be read", { internal: { automations: "yes" } }],
])("starts no timer and no request while %s", (_, value) => {
  preferences(value);
  const asked = vi.fn();
  vi.stubGlobal("fetch", asked);
  const begin = vi.fn(() => () => {});
  // The ports of the running engine, with its own reading of the switch.
  const ports = { ...(new Automations() as unknown as { ports: { switchedOn(): boolean; begin(): () => void } }).ports, begin };
  const automations = new Automations(ports);
  automations.start();
  vi.advanceTimersByTime(24 * 60 * 60_000);
  automations.stop();
  expect(begin).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  expect(asked).not.toHaveBeenCalled();
});

it("stays off while the settings can't be read", () => {
  settings.read.mockImplementation(() => { throw new Error("handed off"); });
  expect(() => new Automations().start()).not.toThrow();
  expect(vi.getTimerCount()).toBe(0);
});

it("begins once while the switch is on, and ends with the engine", () => {
  const end = vi.fn(), begin = vi.fn(() => end), automations = new Automations({ switchedOn: () => true, begin });
  automations.start();
  automations.start();
  expect(begin).toHaveBeenCalledTimes(1);
  automations.stop();
  automations.stop();
  expect(end).toHaveBeenCalledTimes(1);
});
