const RAN = "zeros-ran-";

/** `command`, then how long it ran in ms on a line of its own. Its output and exit code stay. Uptime is read, never the
 * time of day: a machine may set that right just after it woke. One that cannot tell prints nothing. */
export function timedCommand(command: string): string {
  const read = (name: string) => `{ read -r zeros_${name} zeros_rest </proc/uptime; } 2>/dev/null || :`;
  // Hundredths are compared behind a 1, so a leading zero makes no octal number.
  return [`zeros_from= zeros_to=`, read("from"), command, "zeros_code=$?", read("to"),
    `case "$zeros_from:$zeros_to" in`,
    "  *[!0-9.:]* | *.*.*:* | *:*.*.*) ;;",
    `  ?*.??:?*.??) echo "${RAN}$(( (\${zeros_to%.*} - \${zeros_from%.*}) * 1000 + (1\${zeros_to#*.} - 1\${zeros_from#*.}) * 10 ))" ;;`,
    "esac", "exit $zeros_code"].join("\n");
}

/** How long a call waited before its command ran: the call without the command's own time. Undefined when the machine
 * did not tell, or told what cannot be. */
export function waitedMs(stdout: string, callMs: number): number | undefined {
  const ran = new RegExp(`^${RAN}(\\d{1,9})\\r?$`, "m").exec(stdout)?.[1];
  const waited = ran === undefined ? -1 : Math.round(callMs) - Number(ran);
  return waited < 0 ? undefined : waited;
}
