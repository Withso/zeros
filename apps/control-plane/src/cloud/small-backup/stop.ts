import type { CloudV2Compute } from "../boat.js";
import { WORKER_UNIT_CHECK } from "../checkpoint.js";
import { withinBudget } from "./deadline.js";
import { check } from "./git.js";
import type { SmallBackupStops } from "./stop-store.js";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export const BACKUP_WAKE_CHANNEL = "zeros_cloud_v2_backup_wake";

export function backupCommand({ id, pin }: { id: string; pin: string }, url: string, ms: number) {
  check(ms <= 5000);
  const input = Buffer.from(JSON.stringify({ id, url })).toString("base64url");
  return helperCommand(pin, ms, input + " " + ms, "(disabled|masked|not-found)");
}

// Neither half of the backup ever runs beside a live worker or an install.
export function helperCommand(pin: string, ms: number, args: string, enabled: string) {
  check(/^[a-f0-9]{64}$/.test(pin) && Number.isInteger(ms) && ms > 0);
  const verified = [
    "set -eu",
    "exec 9</opt/zeros/runtime/.install.lock",
    "flock -n -x 9",
    `test "$(readlink /opt/zeros/worker)" = /opt/zeros/runtime/${pin}`,
    "test -f /opt/zeros/worker/.complete",
    `unit=$(${WORKER_UNIT_CHECK})`,
    `[[ $unit =~ ^zeros-worker-unit\\ enabled=${enabled}\\ active=(inactive|failed)$ ]] || exit 1`,
    `exec node /opt/zeros/worker/small-backup.mjs ${args}`,
  ];
  return `timeout -s KILL ${ms / 1000}s bash -c ${quote(verified.join("\n"))} 2>/dev/null`;
}

export class StopBackups {
  private readonly pending = new Map<string, AbortController>();
  private nextReport = -Infinity;
  constructor(private readonly store: Pick<SmallBackupStops, "reserve" | "report">, private readonly exec: CloudV2Compute["exec"],
    private readonly url: string, private readonly supports: (pin: string, signal: AbortSignal) => Promise<boolean>,
    private readonly log: (line: string) => void) {}

  /** Nothing in the storage is removed yet, so once a day the log says how much there is. */
  async report(now = Date.now()) {
    if (now < this.nextReport) return;
    this.nextReport = now + 86_400_000;
    const { live, megabytes, expired, pending, retired } = await this.store.report();
    this.log(`[cloud-v2] small backups stored live=${live} expired=${expired} megabytes=${megabytes} replaced=${retired} unfinished=${pending}`);
  }

  wake(id: string) { this.pending.get(id)?.abort(); }
  disconnect() { for (const pending of this.pending.values()) pending.abort(); }

  async run({ id, stopGeneration }: { id: string; stopGeneration: string }, boatSandboxId: string) {
    if (this.pending.has(id)) return;
    const wake = new AbortController(), started = performance.now();
    this.pending.set(id, wake);
    let result = "skipped", bytes = 0, omitted = 0;
    try {
      await withinBudget(wake.signal, async budget => {
        const claim = await this.store.reserve({ id, stopGeneration, boatSandboxId }, pin => this.supports(pin, budget.signal), budget);
        budget.check();
        if (!claim) return;
        const ms = Math.floor(budget.end - performance.now());
        const output = await this.exec(boatSandboxId, backupCommand(claim, this.url, ms), Math.ceil(ms / 1000), budget.signal);
        budget.check();
        const match = /^small-backup (saved|unchanged) (\d{1,8}) (\d{1,8})\n?$/.exec(output.stdout);
        check(output.exitCode === 0 && !output.timedOut && match);
        result = match[1]!;
        bytes = Number(match[2]);
        omitted = Number(match[3]);
      });
    } catch (error) {
      result = wake.signal.aborted ? "wake" : error instanceof Error && error.message === "backup_timeout" ? "timeout" : "failed";
    } finally {
      this.pending.delete(id);
      this.log(`[cloud-v2] small backup workspace=${id.slice(0, 8)} generation=${stopGeneration} result=${result} bytes=${bytes} omitted=${omitted} ms=${Math.round(performance.now() - started)}`);
    }
  }
}
