import { z } from "zod";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const WorkerLoaded = z.object({
  loadedMs: count, systemdToNodeMs: count.optional(), majorPageFaults: count.optional(),
  ioSomeUs: count.optional(), ioFullUs: count.optional(), cpuSomeUs: count.optional(), cpuFullUs: count.optional(),
}).strict();

const RAN = "zeros-ran-";

// Linux PSI totals are cumulative microseconds. Use shell builtins so sampling needs no other executable.
function pressure(at: "before" | "after"): string[] {
  return ["io", "cpu"].map(resource => `{ while read -r kind a b c total; do
    case "$kind" in some|full) ;; *) continue ;; esac
    case "$total" in total=*) value=\${total#total=} ;; *) continue ;; esac
    case "$value" in ''|*[!0-9]*) ;; *) echo "zeros-psi-${at}-${resource}-$kind-$value" ;; esac
  done </proc/pressure/${resource}; } 2>/dev/null || :`);
}

type Totals = Partial<Record<"ioSomeUs" | "ioFullUs" | "cpuSomeUs" | "cpuFullUs", number>>;
export function commandPressure(stdout: string) {
  const sample: { before?: Totals; after?: Totals } = {};
  for (const [, at, resource, kind, raw] of stdout.matchAll(/^zeros-psi-(before|after)-(io|cpu)-(some|full)-(\d{1,16})\r?$/gm)) {
    if (!Number.isSafeInteger(Number(raw))) continue;
    const totals = sample[at === "before" ? "before" : "after"] ??= {};
    const key = `${resource}${kind === "some" ? "Some" : "Full"}Us` as keyof Totals;
    totals[key] = Number(raw);
  }
  return sample;
}

/** `command`, then how long it ran in ms on a line of its own. Its output and exit code stay. Uptime is read, never the
 * time of day: a machine may set that right just after it woke. One that cannot tell prints nothing. */
export function timedCommand(command: string, wake = false): string {
  const read = (name: string) => `{ read -r zeros_${name} zeros_rest </proc/uptime; } 2>/dev/null || :`;
  // Hundredths are compared behind a 1, so a leading zero makes no octal number.
  return [`zeros_from= zeros_to=`, read("from"), ...(wake ? pressure("before") : []), command, "zeros_code=$?",
    ...(wake ? pressure("after") : []), read("to"),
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
