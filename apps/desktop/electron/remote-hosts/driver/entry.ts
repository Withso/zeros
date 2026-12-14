// DEV ONLY: the controller test driver's entry, run from a source checkout:
//
//   ZEROS_REMOTE_DRIVER=1 node --import tsx apps/desktop/electron/remote-hosts/driver/entry.ts <command> --profile <dir> …
//
// Not part of the shipped `zeros` launcher or the app: no build bundles it
// (driver-packaging.test.ts checks every shipped entry's import graph).
import { createInterface } from "node:readline";
import { runRemoteDriver } from "./driver";

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })[Symbol.asyncIterator]();
const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());

void runRemoteDriver(process.argv.slice(2), {
  io: {
    out: value => process.stdout.write(`${JSON.stringify(value)}\n`),
    err: line => process.stderr.write(`${line}\n`),
    line: async () => {
      const next = await lines.next();
      return next.done ? null : next.value;
    },
  },
  signal: stop.signal,
}).then(code => {
  process.stdout.write("", () => process.exit(code));
});
