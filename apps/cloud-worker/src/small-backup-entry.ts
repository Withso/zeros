// A separate one-shot process. The service has already drained and stopped.
// The deadline on the parent command covers Node startup and blocked syscalls.
import { withinBudget } from "../../control-plane/src/cloud/small-backup/deadline";
import { runOnMachine, type MachineInput } from "../../control-plane/src/cloud/small-backup/machine";
import { readWorkerToken, WORKER_TOKEN_FILE } from "./worker-token";
import { joinBasePath } from "./base-url";

try {
  const input = JSON.parse(Buffer.from(process.argv[2]!, "base64url").toString()) as MachineInput;
  input.url = joinBasePath(input.url, "/v2/cloud/worker/small-backup").href;
  const remaining = Math.floor(Number(process.argv[3]) - process.uptime() * 1000);
  if (!(remaining > 0 && remaining <= 5000)) throw new Error();
  const { result, bytes, omitted } = await withinBudget(undefined, async budget =>
    runOnMachine(input, await readWorkerToken(WORKER_TOKEN_FILE), budget), remaining);
  process.stdout.write(`small-backup ${result} ${bytes} ${omitted}\n`);
} catch {
  // No machine output, paths, credential material or storage URLs.
  process.exitCode = 1;
}
