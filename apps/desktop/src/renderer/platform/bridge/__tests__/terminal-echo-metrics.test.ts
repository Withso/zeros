import { afterEach, expect, it, vi } from "vitest";
import { ECHO_TIMEOUT_MS, TERMINAL_ECHO_WINDOW_MS, TerminalEchoMetrics, type TerminalEchoWindow } from "../terminal-echo-metrics";

afterEach(() => { vi.useRealTimers(); });
const cloud = "cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:pty-1";

it("times a person's input to the terminal's first answer, per workspace and minute, never automated input", () => {
  vi.useFakeTimers();
  let now = 0;
  const windows: TerminalEchoWindow[] = [];
  const metrics = new TerminalEchoMetrics(window => windows.push(window), () => now);
  metrics.written(cloud, "l", "user");
  now = 40; metrics.written(cloud, "s", undefined);
  now = 90; metrics.output(cloud);
  metrics.output(cloud);
  metrics.written(cloud, "echo hi\r", "auto");
  metrics.written("local-pty", "x", "user");
  now = 100; metrics.output("local-pty");
  // Nothing answers this one.
  now = 200; metrics.written(cloud, "q", "user");
  now = 200 + ECHO_TIMEOUT_MS + 1; metrics.output(cloud);
  now = TERMINAL_ECHO_WINDOW_MS + 1_000; metrics.flush();
  expect(windows).toEqual([
    { placement: "cloud", workspace: "22222222", writes: 3, bytes: 3, echoes: 1, echoMsP50: 90, echoMsMax: 90, unanswered: 1 },
    { placement: "local", writes: 1, bytes: 1, echoes: 1, echoMsP50: 10, echoMsMax: 10, unanswered: 0 },
  ]);
});
