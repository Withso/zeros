import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetWorkingAgents,
  holdQuitForConfirm,
  installQuitConfirmHost,
  isAskingBeforeQuit,
  quitConfirmDetail,
  quitEngineDetail,
  quitUnderway,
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

  describe("with an engine that outlives the app", () => {
    let choice: "keep" | "stop" | null = "keep";
    const engine = {
      remembered: () => choice,
      remember: vi.fn((next: "keep" | "stop") => { choice = next; }),
      stop: vi.fn(async () => {}),
    };
    beforeEach(() => {
      resetQuitConfirmForTests();
      choice = "keep";
      installQuitConfirmHost({ ...host, engine }, true);
    });

    it("asks on the first quit even when nothing is running, whatever the working-agents preference says", async () => {
      resetQuitConfirmForTests();
      choice = null;
      installQuitConfirmHost({ ...host, engine }, false);
      expect(holdQuitForConfirm(quitEvent())).toBe(true);
      expect(host.ask).toHaveBeenCalledWith(0, false);
      answer({ quit: false, dontAskAgain: false });
      await settle();
      expect(engine.remember).not.toHaveBeenCalled();
      expect(holdQuitForConfirm(quitEvent())).toBe(true);
    });

    it("follows the last answer on later quits without Don't ask again", async () => {
      choice = null;
      holdQuitForConfirm(quitEvent());
      answer({ quit: true, dontAskAgain: false, stopEngine: true });
      await settle();
      expect(engine.stop).toHaveBeenCalledOnce();
      expect(host.saveAsking).not.toHaveBeenCalled();
      // The next launch.
      resetQuitConfirmForTests();
      installQuitConfirmHost({ ...host, engine }, true);
      expect(holdQuitForConfirm(quitEvent())).toBe(true);
      await settle();
      expect(host.ask).toHaveBeenCalledOnce();
      expect(engine.stop).toHaveBeenCalledTimes(2);
      expect(host.quit).toHaveBeenCalledTimes(2);
    });

    it("keeps the engine running when the person chooses to", async () => {
      reportWorkingAgents(1);
      expect(holdQuitForConfirm(quitEvent())).toBe(true);
      answer({ quit: true, dontAskAgain: true, stopEngine: false });
      await settle();
      expect(engine.stop).not.toHaveBeenCalled();
      expect(engine.remember).toHaveBeenCalledWith("keep");
      expect(host.quit).toHaveBeenCalledOnce();
      expect(holdQuitForConfirm(quitEvent())).toBe(false);
    });

    it("quits only after the engine confirmed it stopped, and remembers that choice", async () => {
      let stopped = () => {};
      engine.stop.mockImplementationOnce(() => new Promise<void>(resolve => { stopped = resolve; }));
      reportWorkingAgents(2);
      holdQuitForConfirm(quitEvent());
      answer({ quit: true, dontAskAgain: true, stopEngine: true });
      await settle();
      expect(engine.remember).toHaveBeenCalledWith("stop");
      expect(host.quit).not.toHaveBeenCalled();
      const again = quitEvent();
      expect(holdQuitForConfirm(again)).toBe(true);
      expect(again.preventDefault).toHaveBeenCalledOnce();
      expect(engine.stop).toHaveBeenCalledOnce();
      stopped();
      await settle();
      expect(host.quit).toHaveBeenCalledOnce();
      expect(holdQuitForConfirm(quitEvent())).toBe(false);
    });

    it("applies a remembered stop without asking, even when idle", async () => {
      resetQuitConfirmForTests();
      choice = "stop";
      installQuitConfirmHost({ ...host, engine }, false);
      expect(holdQuitForConfirm(quitEvent())).toBe(true);
      await settle();
      expect(host.ask).not.toHaveBeenCalled();
      expect(engine.stop).toHaveBeenCalledOnce();
      expect(host.quit).toHaveBeenCalledOnce();
    });

    it("stays open and asks again when the engine could not finish saving", async () => {
      engine.stop.mockRejectedValueOnce(new Error("pending save"));
      reportWorkingAgents(1);
      holdQuitForConfirm(quitEvent());
      answer({ quit: true, dontAskAgain: false, stopEngine: true });
      await settle();
      expect(host.quit).not.toHaveBeenCalled();
      expect(host.ask).toHaveBeenLastCalledWith(1, true);
      answer({ quit: true, dontAskAgain: false, stopEngine: false });
      await settle();
      expect(host.quit).toHaveBeenCalledOnce();
    });

    it("never stops the engine for an update restart or an idle quit that keeps it", () => {
      expect(holdQuitForConfirm(quitEvent())).toBe(false);
      for (const next of ["stop", null] as const) {
        resumeQuitConfirm();
        choice = next;
        skipQuitConfirm();
        expect(holdQuitForConfirm(quitEvent())).toBe(false);
      }
      expect(engine.stop).not.toHaveBeenCalled();
    });

    it("distinguishes working, idle and saving failures", () => {
      expect(quitEngineDetail(0, false)).toBe("Zeros can stay available in the background.");
      expect(quitEngineDetail(1, false)).toBe("1 agent is still working. They can finish in the background.");
      expect(quitEngineDetail(2, false)).toBe("2 agents are still working. They can finish in the background.");
      expect(quitEngineDetail(2, true)).toBe("It couldn't finish saving. Your agents are still working.");
      expect(quitEngineDetail(0, true)).toBe("It couldn't finish saving.");
    });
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

describe("while the window can't say how many agents work", () => {
  const withEngine = (count: number) => installQuitConfirmHost({ ...host, engineAgents: () => count }, true);

  it("asks with the engine's number from the crash until the window reports again", () => {
    withEngine(3);
    reportWorkingAgents(1);
    forgetWorkingAgents();
    expect(holdQuitForConfirm(quitEvent())).toBe(true);
    expect(host.ask).toHaveBeenCalledWith(3);
  });

  it("keeps the larger count without adding overlapping chats", () => {
    withEngine(3);
    forgetWorkingAgents();
    reportWorkingAgents(4);
    holdQuitForConfirm(quitEvent());
    expect(host.ask).toHaveBeenCalledWith(4);
    resetQuitConfirmForTests();
    withEngine(3);
    reportWorkingAgents(0);
    expect(holdQuitForConfirm(quitEvent())).toBe(true);
    expect(host.ask).toHaveBeenCalledWith(3);
  });

  it("quits at once when the engine has none", () => {
    withEngine(0);
    forgetWorkingAgents();
    expect(holdQuitForConfirm(quitEvent())).toBe(false);
  });
});

describe("a quit that is under way", () => {
  it("begins with the answer, not with the question, and ends when an install is given up", async () => {
    expect(quitUnderway()).toBe(false);
    reportWorkingAgents(1);
    holdQuitForConfirm(quitEvent());
    expect(quitUnderway()).toBe(false);
    answer({ quit: true, dontAskAgain: false });
    await settle();
    expect(quitUnderway()).toBe(true);
    resetQuitConfirmForTests();
    // "Restart to update" goes on without a question.
    skipQuitConfirm();
    expect(quitUnderway()).toBe(true);
    resumeQuitConfirm();
    expect(quitUnderway()).toBe(false);
  });

  it("covers an engine that is still stopping, until it refuses and the person cancels", async () => {
    let refuse!: (error: Error) => void;
    const engine = { remembered: () => null, remember: vi.fn(), stop: () => new Promise<void>((_, reject) => { refuse = reject; }) };
    installQuitConfirmHost({ ...host, engine }, true);
    reportWorkingAgents(1);
    holdQuitForConfirm(quitEvent());
    answer({ quit: true, dontAskAgain: false, stopEngine: true });
    await settle();
    expect(quitUnderway()).toBe(true);
    refuse(new Error("busy"));
    await settle();
    answer({ quit: false, dontAskAgain: false });
    await settle();
    expect(quitUnderway()).toBe(false);
  });
});
