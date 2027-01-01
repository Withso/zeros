// A separate one-shot process. On a stop the service has already drained and
// stopped. On a machine that was built again it hasn't had a sign-in yet.
// The deadline on the parent command covers Node startup and blocked syscalls.
import { text } from "node:stream/consumers";
import { withinBudget } from "../../control-plane/src/cloud/small-backup/deadline";
import { restoreOnMachine, runOnMachine, type MachineInput, type RestoreInput } from "../../control-plane/src/cloud/small-backup/machine";
import { readWorkerToken, WORKER_TOKEN_FILE } from "./worker-token";
import { joinBasePath } from "./base-url";

const left = (limit: number) => {
  const remaining = Math.floor(Number(process.argv[3]) - process.uptime() * 1000);
  if (!(remaining > 0 && remaining <= limit)) throw new Error();
  return remaining;
};

try {
  if (process.argv[2] === "restore") {
    const input = JSON.parse(await text(process.stdin)) as RestoreInput;
    const { placed, beside, failed } = await restoreOnMachine(input, AbortSignal.timeout(left(90_000)));
    process.stdout.write(`small-backup restored ${placed} ${beside} ${failed}\n`);
  } else {
    const input = JSON.parse(Buffer.from(process.argv[2]!, "base64url").toString()) as MachineInput;
    input.url = joinBasePath(input.url, "/v2/cloud/worker/small-backup").href;
    const { result, bytes, omitted } = await withinBudget(undefined, async budget =>
      runOnMachine(input, await readWorkerToken(WORKER_TOKEN_FILE), budget), left(5000));
    process.stdout.write(`small-backup ${result} ${bytes} ${omitted}\n`);
  }
} catch {
  // No machine output, paths, credential material or storage URLs.
  process.exitCode = 1;
}
