import { describe, expect, it } from "vitest";
import { SERVICE_EXIT } from "../service-exit";
import { superviseService, SUPERVISOR_MAX_DELAY_MS, type ServiceChild, type SupervisorDeps } from "../service-supervisor";

type Exit = { code: number | null; signal: string | null; ranMs?: number };

/** A supervisor whose children exit in turn with `exits`, on a fake clock. */
function harness(exits: Exit[], extra: Partial<SupervisorDeps> = {}) {
  let clock = 0;
  const sleeps: number[] = [], lines: string[] = [], markers: number[] = [];
  let starts = 0;
  const control = new AbortController();
  const deps: SupervisorDeps = {
    start(): ServiceChild {
      starts++;
      const next = exits.shift();
      if (!next) {
        control.abort();
        return { exit: Promise.resolve({ code: 0, signal: "SIGTERM" }), stop() {} };
      }
      clock += next.ranMs ?? 1000;
      return { exit: Promise.resolve({ code: next.code, signal: next.signal }), stop() {} };
    },
    folderReady: () => true,
    readMarker: () => null,
    writeMarker: code => { markers.push(code); },
    log: line => { lines.push(line); },
    async sleep(ms) { sleeps.push(ms); clock += ms; },
    now: () => clock,
    stop: control.signal,
    permanentExit: "zero",
    ...extra,
  };
  return { deps, sleeps, lines, markers, control, starts: () => starts };
}

describe("the service supervisor", () => {
  it("retries transient failures forever with back-off to a 10-minute cap, counting a signal as transient", async () => {
    const exits: Exit[] = [];
    for (let i = 0; i < 12; i++) exits.push(i % 3 === 2 ? { code: null, signal: "SIGKILL" } : { code: i % 2 ? SERVICE_EXIT.retryLater : SERVICE_EXIT.failed, signal: null });
    const h = harness(exits);
    expect(await superviseService(h.deps)).toBe(SERVICE_EXIT.stopped);
    expect(h.sleeps).toEqual([30, 60, 120, 240, 480, 600, 600, 600, 600, 600, 600, 600].map(s => s * 1000));
    expect(h.markers).toEqual([]);
    expect(h.lines).toContain("restarting in 120 s after signal SIGKILL");
  });

  it("starts the back-off over after a child ran for 10 minutes", async () => {
    const h = harness([{ code: 1, signal: null }, { code: 1, signal: null }, { code: 1, signal: null, ranMs: SUPERVISOR_MAX_DELAY_MS }]);
    await superviseService(h.deps);
    expect(h.sleeps).toEqual([30_000, 60_000, 30_000]);
  });

  it("records a permanent stop and ends: 0 for launchd and Task Scheduler, the code for systemd", async () => {
    for (const [permanentExit, expected] of [["zero", 0], ["code", SERVICE_EXIT.unlockUnavailable]] as const) {
      const h = harness([{ code: 1, signal: null }, { code: SERVICE_EXIT.unlockUnavailable, signal: null }], { permanentExit });
      expect(await superviseService(h.deps)).toBe(expected);
      expect(h.markers).toEqual([SERVICE_EXIT.unlockUnavailable]);
      expect(h.starts()).toBe(2);
    }
  });

  it("stays stopped while a marker is present, and ends when the program exits normally", async () => {
    const marked = harness([{ code: 1, signal: null }], { readMarker: () => SERVICE_EXIT.relayRoomGone, permanentExit: "code" });
    expect(await superviseService(marked.deps)).toBe(SERVICE_EXIT.relayRoomGone);
    expect(marked.starts()).toBe(0);
    const stopped = harness([{ code: 0, signal: null }]);
    expect(await superviseService(stopped.deps)).toBe(0);
    expect(stopped.starts()).toBe(1);
  });

  it("waits for the folder without giving up, backing off to the cap", async () => {
    let checks = 0;
    const h = harness([], { folderReady: () => ++checks > 10 });
    await superviseService(h.deps);
    expect(h.sleeps).toEqual([5, 10, 20, 40, 80, 160, 320, 600, 600, 600].map(s => s * 1000));
    expect(h.starts()).toBe(1);
  });

  it("forwards a stop to the running child and ends with 0", async () => {
    const control = new AbortController();
    let stopped = 0;
    let finish!: (exit: { code: number | null; signal: string | null }) => void;
    const h = harness([], {
      stop: control.signal,
      start: () => ({ exit: new Promise(resolve => { finish = resolve; }), stop() { stopped++; finish({ code: null, signal: "SIGTERM" }); } }),
    });
    const done = superviseService(h.deps);
    await Promise.resolve();
    control.abort();
    expect(await done).toBe(0);
    expect(stopped).toBe(1);
    expect(h.markers).toEqual([]);
  });
});
