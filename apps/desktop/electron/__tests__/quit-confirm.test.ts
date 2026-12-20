import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  holdQuitForConfirm,
  installQuitConfirmHost,
  isAskingBeforeQuit,
  quitConfirmDetail,
  reportWorkingAgents,
  resetQuitConfirmForTests,
  resumeQuitConfirm,
  skipQuitConfirm,
  type QuitConfirmAnswer,
} from "../quit-confirm";

let answer: (value: QuitConfirmAnswer) => void;
const host = {
  ask: vi.fn((_working: number) => new Promise<QuitConfirmAnswer>((resolve) => { answer = resolve; })),
  quit: vi.fn(),
  saveAsking: vi.fn(),
};
const quitEvent = () => ({ preventDefault: vi.fn() });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetQuitConfirmForTests();
  installQuitConfirmHost(host, true);
});
afterEach(() => vi.clearAllMocks());

describe("quit confirm", () => {
  it("quits at once when no Local agent is working", () => {
    const event = quitEvent();
    expect(holdQuitForConfirm(event)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(host.ask).not.toHaveBeenCalled();
  });

  it("holds the quit and asks with the number of working agents", () => {
    reportWorkingAgents(2);
    const event = quitEvent();
    expect(holdQuitForConfirm(event)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(host.ask).toHaveBeenCalledWith(2);
  });

  it("Cancel keeps the app running and asks again next time", async () => {
    reportWorkingAgents(1);
    holdQuitForConfirm(quitEvent());
    answer({ quit: false, dontAskAgain: false });
    await settle();
    expect(host.quit).not.toHaveBeenCalled();
    expect(holdQuitForConfirm(quitEvent())).toBe(true);
    expect(host.ask).toHaveBeenCalledTimes(2);
  });

  it("Quit restarts the quit, which then proceeds without asking", async () => {
    reportWorkingAgents(1);
    holdQuitForConfirm(quitEvent());
    answer({ quit: true, dontAskAgain: false });
    await settle();
    expect(host.quit).toHaveBeenCalledOnce();
    expect(holdQuitForConfirm(quitEvent())).toBe(false);
    expect(host.saveAsking).not.toHaveBeenCalled();
  });

  it("Don't ask again with Quit turns the confirm off", async () => {
    reportWorkingAgents(1);
    holdQuitForConfirm(quitEvent());
    answer({ quit: true, dontAskAgain: true });
    await settle();
    expect(host.saveAsking).toHaveBeenCalledWith(false);
    expect(isAskingBeforeQuit()).toBe(false);
  });

  it("a second Cmd-Q while the confirm is open quits", async () => {
    reportWorkingAgents(1);
    holdQuitForConfirm(quitEvent());
    const second = quitEvent();
    expect(holdQuitForConfirm(second)).toBe(false);
    expect(second.preventDefault).not.toHaveBeenCalled();
    answer({ quit: false, dontAskAgain: false });
    await settle();
    expect(host.quit).not.toHaveBeenCalled();
  });

  it("an update restart skips the confirm, and an aborted one asks again", () => {
    reportWorkingAgents(3);
    skipQuitConfirm();
    expect(holdQuitForConfirm(quitEvent())).toBe(false);
    resumeQuitConfirm();
    expect(holdQuitForConfirm(quitEvent())).toBe(true);
  });

  it("does not ask when the preference is off", () => {
    resetQuitConfirmForTests();
    installQuitConfirmHost(host, false);
    reportWorkingAgents(2);
    expect(holdQuitForConfirm(quitEvent())).toBe(false);
  });

  it("ignores malformed counts", () => {
    reportWorkingAgents(Number.NaN);
    expect(holdQuitForConfirm(quitEvent())).toBe(false);
  });

  it("says how many agents a quit stops", () => {
    expect(quitConfirmDetail(1)).toBe("1 agent is still working. Quitting stops it.");
    expect(quitConfirmDetail(2)).toBe("2 agents are still working. Quitting stops them.");
  });
});
