import { expect, it, vi } from "vitest";
import { captureWake, systemdDelay } from "../wake-sample";

it("takes pressure and major faults at loaded, leaving the service query until after hello", async () => {
  const read = vi.fn((path: string) => path === "/proc/pressure/io"
    ? "some avg10=0 avg60=0 avg300=0 total=19\nfull avg10=0 avg60=0 avg300=0 total=0\n"
    : "some avg10=0 avg60=0 avg300=0 total=44\nfull avg10=0 avg60=0 avg300=0 total=invalid\n");
  const show = vi.fn(async () => `MainPID=${process.pid}\nExecMainStartTimestampMonotonic=10000000\n`);
  const report = captureWake(1602, { read, service: show, nodeStartedUs: () => 15951000, faults: () => 9 });
  expect(read.mock.calls).toEqual([["/proc/pressure/io"], ["/proc/pressure/cpu"]]);
  expect(show).not.toHaveBeenCalled();
  expect(await report()).toEqual({ loadedMs: 1602, ioSomeUs: 19, ioFullUs: 0, cpuSomeUs: 44, majorPageFaults: 9, systemdToNodeMs: 5951 });
  expect(read).toHaveBeenCalledTimes(2);
});

it("omits missing readings independently, even when service status and process usage are unavailable", async () => {
  const missing = () => { throw new Error("missing"); };
  const report = captureWake(12, { read: path => path.endsWith("io") ? missing() : "some a b c total=57\nfull a b c total=9007199254740992\n",
    service: missing, nodeStartedUs: () => 30000, faults: missing });
  expect(await report()).toEqual({ loadedMs: 12, cpuSomeUs: 57 });
});

it("never attributes a service timestamp to the wrong process or compares it with wall time", () => {
  for (const input of ["MainPID=41\nExecMainStartTimestampMonotonic=12000", "MainPID=42\nExecMainStartTimestamp=12345",
    "MainPID=42\nExecMainStartTimestampMonotonic=0", "MainPID=42\nExecMainStartTimestampMonotonic=21000", "MainPID=42\nExecMainStartTimestampMonotonic=1s"])
    expect(systemdDelay(input, 42, 20000)).toBeUndefined();
});
