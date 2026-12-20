// DEV ONLY: the controller test driver's entry, run from a source checkout:
//
//   ZEROS_REMOTE_DRIVER=1 node --import tsx apps/desktop/electron/remote-hosts/driver/entry.ts <command> --profile <dir> …
//
// Not part of the shipped `zeros` launcher or the app: no build bundles it
// (driver-packaging.test.ts checks every shipped entry's import graph).
import { runDriverProcess } from "./process";

runDriverProcess(process.argv.slice(2));
