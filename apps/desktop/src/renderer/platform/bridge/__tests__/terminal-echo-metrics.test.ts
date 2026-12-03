import { afterEach, expect, it, vi } from "vitest";
import { ECHO_TIMEOUT_MS, TERMINAL_ECHO_WINDOW_MS, TerminalEchoMetrics, type TerminalEchoWindow } from "../terminal-echo-metrics";

afterEach(() => { vi.useRealTimers(); });
const cloud = "cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:pty-1";

function recorder(random = Math.random) {
  let now = 0;
  const windows: TerminalEchoWindow[] = [];
  const metrics = new TerminalEchoMetrics(window => windows.push(window), () => now, random);
  return { metrics, windows, at: (ms: number) => { now = ms; } };
}

it("times a person's writes to the terminal's next output, per workspace and minute, never automatic replies", () => {
  vi.useFakeTimers();
  const { metrics, windows, at } = recorder();
  metrics.written(cloud, "l", "user");
  at(40); metrics.written(cloud, "語😀", undefined);
  at(90); metrics.output(cloud);
  metrics.output(cloud);
  metrics.written(cloud, "\u001b[?1;2c", "auto");
  metrics.written("local-pty", "x", "user");
  at(100); metrics.output("local-pty");
  at(TERMINAL_ECHO_WINDOW_MS + 1_000); metrics.flush();
  expect(windows).toEqual([
    // UTF-8 bytes: "l" 1 + "語" 3 + "😀" 4.
    { placement: "cloud", workspace: "22222222", writes: 2, bytes: 8, echoes: 1, echoMsP50: 90, echoMsMax: 90, unanswered: 0 },
    { placement: "local", writes: 1, bytes: 1, echoes: 1, echoMsP50: 10, echoMsMax: 10, unanswered: 0 },
  ]);
});

it("counts a write a silent terminal never answers, even with nothing else happening, and forgets an exited one", () => {
  vi.useFakeTimers();
  const { metrics, windows, at } = recorder();
  metrics.written(cloud, "q", "user");
  at(TERMINAL_ECHO_WINDOW_MS + 1); metrics.flush();
  expect(windows).toEqual([expect.objectContaining({ writes: 1, echoes: 0, unanswered: 1 })]);
  // A write just before a minute ends is still timed in the next one.
  at(2 * TERMINAL_ECHO_WINDOW_MS); metrics.written(cloud, "a", "user");
  at(2 * TERMINAL_ECHO_WINDOW_MS + 100); metrics.flush(true);
  at(2 * TERMINAL_ECHO_WINDOW_MS + 300); metrics.output(cloud);
  metrics.written(cloud, "b", "user"); metrics.closed(cloud);
  at(4 * TERMINAL_ECHO_WINDOW_MS); metrics.flush(true);
  expect(windows.slice(1)).toEqual([
    expect.objectContaining({ writes: 1, echoes: 0, unanswered: 0 }),
    expect.objectContaining({ writes: 1, echoes: 1, echoMsP50: 300, unanswered: 0 }),
  ]);
});

it("samples a busy minute's answers uniformly, so its median is not its first seconds'", () => {
  let seed = 1;
  const { metrics, windows, at } = recorder(() => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; });
  let now = 0;
  for (let index = 0; index < 600; index++) {
    const delay = index < 256 ? 1 : 50;
    at(now); metrics.written(cloud, "k", "user");
    now += delay; at(now); metrics.output(cloud);
  }
  at(TERMINAL_ECHO_WINDOW_MS * 2); metrics.flush(true);
  expect(windows[0]).toMatchObject({ echoes: 600, echoMsMax: 50, echoMsP50: 50 });
  expect(ECHO_TIMEOUT_MS).toBe(5_000);
});

it("keeps reporting after a write rolls a minute over, with only its own timer", async () => {
  vi.useFakeTimers();
  const windows: TerminalEchoWindow[] = [];
  const metrics = new TerminalEchoMetrics(window => windows.push(window), () => Date.now());
  const start = Date.now();
  metrics.written("local-pty", "a", "user"); metrics.output("local-pty");
  await vi.advanceTimersByTimeAsync(1_200);
  metrics.written(cloud, "b", "user"); metrics.output(cloud);
  await vi.advanceTimersByTimeAsync(TERMINAL_ECHO_WINDOW_MS - 1_200 + 2_000 - (Date.now() - start - 1_200));
  // A write after the cloud minute ended rolls it over; nothing answers it.
  metrics.written(cloud, "c", "user");
  await vi.advanceTimersByTimeAsync(3 * TERMINAL_ECHO_WINDOW_MS);
  expect(windows.filter(window => window.placement === "cloud")).toEqual([
    expect.objectContaining({ writes: 1, echoes: 1 }),
    expect.objectContaining({ writes: 1, echoes: 0, unanswered: 1 }),
  ]);
});
