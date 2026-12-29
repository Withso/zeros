import { describe, expect, it, vi } from "vitest";
import { ProgramActivity, type JobProcess } from "./program-activity";

const proc = (pid: number, ppid: number, ticks = 0, start = pid): JobProcess => ({ pid, ppid, ticks, start: String(start) });
function fixture() {
  let rows: JobProcess[] = [], output = 0, delivery: string | undefined = "first";
  const progress = vi.fn(), program = vi.fn();
  const monitor = new ProgramActivity({
    workspaceId: "workspace", terminals: () => new Map([[10, output]]),
    turn: chat => chat === "chat" ? delivery : undefined,
    progress, program,
  }, async () => ({ rows, agents: new Map([[20, "chat"]]) }));
  return { progress, program, monitor, output() { ++output; }, turn(value?: string) { delivery = value; },
    sample(...list: JobProcess[]) { rows = list; return monitor.sample(); } };
}

describe("one minute of program activity", () => {
  it("leaves a waiting server alone and observes a silent build for twenty minutes", async () => {
    const f = fixture();
    const sample = (ticks: number) => f.sample(proc(10, 1), proc(11, 10, ticks));
    for (let i = 0; i <= 20; i++) await sample(13 * i);
    expect(f.program).not.toHaveBeenCalled();
    for (let i = 1; i <= 20; i++) await sample(260 + 300 * i);
    expect(f.program).toHaveBeenCalledTimes(20);
    await f.sample(proc(10, 1));
    await f.sample(proc(10, 1));
    expect(f.program).toHaveBeenCalledTimes(20);
  });
  it("counts fresh terminal output even without CPU and sends only one report for several jobs", async () => {
    const f = fixture();
    await f.sample(proc(10, 1), proc(11, 10));
    f.output();
    await f.sample(proc(10, 1), proc(11, 10));
    await f.sample(proc(10, 1), proc(11, 10));
    expect(f.program).toHaveBeenCalledTimes(1);
    f.output();
    await f.sample(proc(10, 1), proc(11, 10, 400), proc(12, 10, 500));
    expect(f.program).toHaveBeenCalledTimes(2);
  });
  it("attributes a busy grandchild to its delivery, then to the program alone after the turn", async () => {
    const f = fixture();
    const sample = (i: number) => f.sample(proc(20, 1, i * 900), proc(21, 20), proc(22, 21, i * 400));
    await sample(0);
    for (let i = 1; i <= 35; i++) await sample(i);
    expect(f.progress).toHaveBeenCalledTimes(35);
    expect(f.progress).toHaveBeenLastCalledWith("chat", "first");
    expect(f.program).toHaveBeenCalledTimes(35);
    f.turn();
    await sample(36);
    f.turn("second");
    await sample(37);
    expect(f.progress).toHaveBeenCalledTimes(35);
    expect(f.program).toHaveBeenCalledTimes(37);
    await f.sample(proc(20, 1), proc(23, 20));
    await f.sample(proc(20, 1), proc(23, 20, 400));
    expect(f.progress).toHaveBeenLastCalledWith("chat", "second");
  });
  it("tracks a surviving detached job only as a program, never assigns it by name or PID alone", async () => {
    const f = fixture();
    await f.sample(proc(20, 1), proc(21, 20), proc(22, 21));
    await f.sample(proc(22, 1, 500));
    await f.sample(proc(22, 1, 3000, 123));
    await f.sample(proc(22, 1, 6000, 123));
    expect(f.program).toHaveBeenCalledTimes(1);
    expect(f.progress).not.toHaveBeenCalled();
  });
  it("ignores the agent's own CPU, unrelated work and a reused job PID", async () => {
    const f = fixture();
    await f.sample(proc(20, 1), proc(21, 20), proc(55, 1));
    await f.sample(proc(20, 1, 6000), proc(21, 20, 3000, 100), proc(55, 1, 9000));
    expect(f.progress).not.toHaveBeenCalled();
    expect(f.program).not.toHaveBeenCalled();
  });
});

it("counts the new child’s CPU in a surviving shell even if the child PID was reused", async () => {
  const f = fixture();
  await f.sample(proc(10, 1), proc(11, 10));
  await f.sample(proc(10, 1), proc(11, 10, 500, 111));
  expect(f.program).toHaveBeenCalledOnce();
});

it("counts redirected output of a surviving program only while the same stream advances", async () => {
  const f = fixture();
  f.turn();
  const sample = (inode: string, position: number) => f.sample(proc(20, 1), proc(21, 20),
    { ...proc(22, 21), streams: [{ inode, position }] });
  await sample("a", 200);
  await sample("a", 202);
  expect(f.program).toHaveBeenCalledTimes(1);
  await sample("a", 202);
  await sample("b", 300);
  expect(f.program).toHaveBeenCalledTimes(1);
});
