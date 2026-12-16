// Test child: the driver as a real process (driver/process.ts, the same
// stdin, signal and exit handling as driver/entry.ts), with the test's fake
// ssh and a desktop root list that names nothing on this machine.
import { runDriverProcess } from "../../driver/process";

const env = process.env;
runDriverProcess(process.argv.slice(2), {
  env,
  platform: "linux",
  ssh: { sshPath: env.ZEROS_TEST_SSH!, agentSocket: null },
  checks: { env, desktop: { profileRoots: [], appData: "/nonexistent-app-data" } },
});
