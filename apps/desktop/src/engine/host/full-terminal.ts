import type { RemoteCapability } from "@zeros/protocol/remote-host";

/** The version of the words below, kept with each answer (`host_device_consents`). An earlier yes to "any command as you" counts for its agents too. */
export const FULL_TERMINAL_WORDING = 1;

/**
 * Asks the host's owner, right after a pairing was approved, whether that
 * device may have a full terminal. Asked only where the answer can matter: on
 * an enrolled host, for a device that got a terminal at all. Anything but yes
 * keeps it limited, and never undoes the pairing.
 */
export async function askFullTerminal({ device, capabilities, enrolled, ask, allow, out, platform = process.platform }: {
  device: string;
  /** Everything the approval gave, in any repository. */
  capabilities: Iterable<RemoteCapability>;
  enrolled: boolean;
  /** Null: the input ended or the host is stopping. */
  ask(question: string): Promise<string | null>;
  /** Records the yes on the running host. False: it could not. */
  allow(): Promise<boolean>;
  out(line: string): void;
  platform?: NodeJS.Platform;
}): Promise<boolean> {
  if (!enrolled || !new Set(capabilities).has("terminal")) return false;
  out("Allow a full terminal?");
  out(`${device} could run any command as you, use the network and read every file on this ${platform === "darwin" ? "Mac" : "computer"}. Its agents could do the same without asking.`);
  const answer = await ask("Type yes to allow a full terminal, or press Enter to keep it limited: ");
  if (answer?.trim() !== "yes") {
    if (answer !== null) out("Kept limited.");
    return false;
  }
  const allowed = await allow().catch(() => false);
  out(allowed ? "Allowed a full terminal." : "The full terminal could not be allowed. The device stays paired and limited.");
  return allowed;
}
