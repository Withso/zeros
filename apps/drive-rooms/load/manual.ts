import { run } from "./run";
import { scenarios } from "./faults";

const seconds = Number(process.argv[2] ?? 300);
const speeds = process.argv[3] ? [Number(process.argv[3])] : [1, 10];
for (const speed of speeds) {
  const r = await run(seconds, speed);
  const goals: { goal: string; measured: number; passed: boolean | string }[] = [];
  function check(goal: string, measured: number, limit?: number) {
    const passed = limit === undefined ? "observe" : measured <= limit;
    goals.push({ goal, measured, passed });
    if (!passed) process.exitCode = 1;
  }
  check("Missing or duplicate save identities", r.errors, 0);
  if (speed === 1) {
    check("p95 seen within 2 s (ms)", r.p95, 2000);
    check("p99 seen within 5 s (ms)", r.p99, 5000);
  }
  check("Lifetime SQL writes per version", r.rows, 5);
  check("Ticket requests per hour", r.tickets, 64);
  check("Size reports per five minutes", r.sizes, Math.ceil(seconds / 300));
  check("Restart within 60 s (ms)", r.restart, 60000);
  check("Railway requests", r.railway, 64 + Math.ceil(seconds / 300));
  check("PlanetScale size statements", r.planetScale, Math.ceil(seconds / 300));
  check("Longest room probe round trip (ms)", r.probe);
  check("Peak workerd process RSS (MiB, Linux)", r.peakMiB);
  check("Longest package round trip (ms)", r.maxReplyMs);
  check("Longest generator event loop delay (ms)", r.nodePauseMs);
  check("Elapsed seconds with catch-up", r.seconds);
  check("Saved inputs", r.n);
  check("Conflict copies of earlier versions", r.conflictCopies);
  check("Checked reads", r.reads);
  check("Visibility samples", r.seen);
  console.table(goals);
}
const scale = await scenarios();
console.table([
  { goal: "Idle rooms with no alarm or timer", measured: scale.idle, passed: scale.idle === 1000 },
  { goal: "First two files within 3 s (ms)", measured: scale.first, passed: scale.first <= 3000 },
  { goal: "List within 15 s (ms)", measured: scale.all, passed: scale.all <= 15000 },
]);
if (scale.all > 15000 || scale.first > 3000) process.exitCode = 1;
