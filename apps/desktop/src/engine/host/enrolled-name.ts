import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { RemoteDeviceNameSchema } from "@zeros/protocol/remote-pairing";
import { runCliAccount } from "../../cli-account";
import { builtPlace } from "../../cli-place";
import { MachineAdministration } from "./enrollment";
import type { HostUnlockStoreDeps } from "./unlock-store";

/** On Windows only opening the saved sign-in takes some seconds: PowerShell does it. */
const WAIT_MS = process.platform === "win32" ? 20_000 : 5_000;

/** The name a computer has in Zeros, where it may have been changed since. Undefined without a saved sign-in here, or when Zeros doesn't answer in time. */
export async function enrolledName(machineId: string | undefined, { home = homedir(), store = {}, place = builtPlace?.place, account = runCliAccount, waitMs = WAIT_MS }: {
  home?: string; store?: HostUnlockStoreDeps; place?: string; account?: typeof runCliAccount; waitMs?: number;
} = {}): Promise<string | undefined> {
  if (!machineId || !place) return;
  let name: string | undefined;
  // Nobody is asked for a phrase only to learn a name.
  const secret = async (): Promise<never> => { throw new Error("No saved sign-in here."); };
  const asked = account(["whoami", "--preview", place], { home, out: () => {}, secret, store }, async signedIn => {
    name = RemoteDeviceNameSchema.safeParse((await new MachineAdministration(signedIn, machineId).detail()).machine.name).data;
    return 0;
  }, { storedKeys: true }).catch(() => {});
  await Promise.race([asked, sleep(waitMs, undefined, { ref: false })]);
  return name;
}
