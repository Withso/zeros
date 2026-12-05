import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

import { spawnStdioAgent } from "../../shared/stdio-process";
import { parseAntigravityUsage, readAntigravityUsage } from "../usage";

vi.mock("../../shared/stdio-process", () => ({ spawnStdioAgent: vi.fn() }));

const payload = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  duration_seconds: 2,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      description: "Account usage",
      groups: [
        {
          name: "Standard",
          description: "Fixture model group",
          buckets: [
            {
              id: "standard-weekly",
              name: "Weekly",
              description: "Weekly account quota",
              window: "weekly",
              remaining_fraction: 0.81,
              reset_time: "2030-01-01T00:00:00Z",
            },
            {
              id: "standard-short",
              name: "5-hour",
              description: "Short account quota",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2030-01-01T01:00:00Z",
            },
          ],
        },
        {
          name: "Fast",
          description: "Fixture model group",
          buckets: [
            { id: "fast-weekly", name: "Weekly", window: "weekly", remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
};

const limits = [
  { label: "Standard · Weekly", usedPercent: 19, resetsAt: Date.UTC(2030, 0, 1) },
  { label: "Standard · 5-hour", usedPercent: 100, resetsAt: Date.UTC(2030, 0, 1, 1) },
  { label: "Fast · Weekly", usedPercent: 0 },
];
const probe = { command: "/runtime/antigravity", cwd: "/checkout", version: "1.5.23", env: {} };

function usageProcess() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
  });
  const close = (code: number) => {
    stdout.end();
    child.emit("close", code);
  };
  const stop = vi.fn(async () => { close(0); });
  const proc = {
    child: child as unknown as ChildProcess,
    processGroupId: null,
    exited: Promise.resolve({ code: 0, signal: null }),
    stop,
  };
  vi.mocked(spawnStdioAgent).mockReturnValue(proc);
  return { stdin, stdout, close, stop };
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("converts the dedicated usage command's named quota buckets and reset times", () => {
  expect(parseAntigravityUsage(JSON.stringify(payload))).toEqual(limits);
});

it.each([
  { ...payload, status: "ERROR" },
  { ...payload, num_turns: 1 },
  { ...payload, command: { ...payload.command, name: "other" } },
])("rejects quota that did not come from a successful, zero-turn usage command", invalid => {
  expect(() => parseAntigravityUsage(JSON.stringify(invalid))).toThrow();
});

it("reads quota only with the dedicated JSON usage subcommand and waits for complete output", async () => {
  const { stdin, stdout, close, stop } = usageProcess();
  const result = readAntigravityUsage(probe);
  const output = Buffer.from(JSON.stringify(payload));
  stdout.write(output.subarray(0, 10));
  stdout.write(output.subarray(10));
  close(0);

  expect(spawnStdioAgent).toHaveBeenCalledWith({
    command: probe.command, cwd: probe.cwd, env: probe.env, args: ["usage", "--json"],
  });
  expect(stdin.writableEnded).toBe(true);
  await expect(result).resolves.toEqual(limits);
  expect(stop).toHaveBeenCalledOnce();
});

it("does not spawn the usage command on an older override", async () => {
  const { close } = usageProcess();
  const result = readAntigravityUsage({ ...probe, version: "1.5.21" });
  close(1);

  await expect(result).rejects.toThrow("Usage limits unavailable");
  expect(spawnStdioAgent).not.toHaveBeenCalled();
});

it("rejects timed-out output even when stopping produces a successful exit", async () => {
  vi.useFakeTimers();
  const { stdout, stop } = usageProcess();
  const result = readAntigravityUsage(probe).catch((error: unknown) => error);
  stdout.write(Buffer.from(JSON.stringify(payload)));

  await vi.advanceTimersByTimeAsync(30_000);

  await expect(result).resolves.toMatchObject({ message: "Usage limits unavailable" });
  expect(stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("halts a runtime whose quota JSON exceeds the byte budget", async () => {
  const { stdout, stop } = usageProcess();
  const result = readAntigravityUsage(probe);
  stdout.write(Buffer.alloc(256 * 1024 + 1));

  await expect(result).rejects.toThrow("Usage limits unavailable");
  expect(stop).toHaveBeenCalledOnce();
});

it("discards raw provider diagnostics when stdout is invalid", async () => {
  const { stdout, close, stop } = usageProcess();
  const result = readAntigravityUsage(probe);
  stdout.write(Buffer.from("fixture provider diagnostic"));
  close(0);

  await expect(result).rejects.toThrow(/^Usage limits unavailable$/);
  expect(stop).toHaveBeenCalledOnce();
});
