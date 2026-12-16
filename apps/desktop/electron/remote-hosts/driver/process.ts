// DEV ONLY: the driver as a process: stdin lines in, JSON lines out, and a
// stop on SIGINT or SIGTERM. driver/entry.ts runs it as is; the driver's
// process tests run it with their fake ssh. Not part of any shipped build.
import { createInterface } from "node:readline";
import { runRemoteDriver, type DriverDeps } from "./driver";

export function runDriverProcess(argv: readonly string[], overrides: Partial<Omit<DriverDeps, "io" | "signal">> = {}): void {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  const stop = new AbortController();
  // A stop also ends the wait for the next line, so a driver waiting on its terminal exits instead of hanging on stdin.
  const onSignal = () => {
    stop.abort();
    input.close();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  void runRemoteDriver(argv, {
    ...overrides,
    io: {
      out: value => process.stdout.write(`${JSON.stringify(value)}\n`),
      err: line => process.stderr.write(`${line}\n`),
      line: async () => {
        if (stop.signal.aborted) return null;
        const next = await lines.next();
        return next.done ? null : next.value;
      },
    },
    signal: stop.signal,
  }).then(code => {
    input.close();
    process.stdout.write("", () => process.exit(code));
  });
}
