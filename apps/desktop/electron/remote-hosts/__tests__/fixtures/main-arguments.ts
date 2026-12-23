import { REMOTE_HOSTS_ARGS } from "../../../ipc/commands/remote-hosts-args";

/** Refuses what main would refuse before anything else, and a command it has no rule for. */
export function checkArguments(command: string, args: unknown): void {
  const rule = REMOTE_HOSTS_ARGS[command];
  if (!rule) throw new Error(`${command} has no entry in REMOTE_HOSTS_ARGS`);
  if (!rule.safeParse(args).success) throw new Error("Invalid remote host request");
}
