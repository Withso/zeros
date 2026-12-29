import { WORKLOAD_OOM_SCORE, workloadGroup } from "./linux-groups";

// The child joins its group and sets its own score before it forks, also before
// Bubblewrap hides both. Only shell builtins run before exec, so the PTY keeps
// the same PID. Neither may ever keep a terminal or agent from starting. A
// higher inherited score stays.
const launch = `{
  if read -r score < /proc/self/oom_score_adj && [ "$score" -lt ${WORKLOAD_OOM_SCORE} ]; then
    printf '%s\\n' ${WORKLOAD_OOM_SCORE} > /proc/self/oom_score_adj
  fi
} 2>/dev/null
exec "$@"`;

/** `group`: what it joins; null for none. */
export function linuxWorkload(command: string, args: string[], platform = process.platform, group = platform === "linux" ? workloadGroup() : null): [string, string[]] {
  if (platform !== "linux") return [command, args];
  return ["/bin/sh", ["-c", group ? `{ printf 0 > "$0/cgroup.procs"; } 2>/dev/null\n${launch}` : launch, group ?? "sh", command, ...args]];
}
