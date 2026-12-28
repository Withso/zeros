// The same preference as the cloud worker. Keep a higher inherited score.
export const WORKLOAD_OOM_SCORE = 800;

// The child sets its own score before it forks, also before Bubblewrap hides
// /proc. Only shell builtins run before exec, so the PTY keeps the same PID.
// A restricted /proc must never keep a terminal or agent from starting.
const launch = `{
  if read -r score < /proc/self/oom_score_adj && [ "$score" -lt ${WORKLOAD_OOM_SCORE} ]; then
    printf '%s\\n' ${WORKLOAD_OOM_SCORE} > /proc/self/oom_score_adj
  fi
} 2>/dev/null
exec "$@"`;

export function linuxWorkload(command: string, args: string[], platform = process.platform): [string, string[]] {
  return platform === "linux" ? ["/bin/sh", ["-c", launch, "sh", command, ...args]] : [command, args];
}
