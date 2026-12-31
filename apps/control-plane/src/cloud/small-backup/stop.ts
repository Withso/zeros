import type { CloudV2Compute } from "../boat.js";
import { WORKER_UNIT_CHECK } from "../checkpoint.js";
import { withinBudget } from "./deadline.js";
import { check } from "./git.js";
import type { SmallBackupStops } from "./stop-store.js";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export const BACKUP_WAKE_CHANNEL = "zeros_cloud_v2_backup_wake";

export function backupCommand({ id, pin }: { id: string; pin: string }, url: string, ms: number) {
  check(/^[a-f0-9]{64}$/.test(pin) && Number.isInteger(ms) && ms > 0 && ms <= 5000);
  const input = Buffer.from(JSON.stringify({ id, url })).toString("base64url");
  const verified = [
    "set -eu",
    "exec 9</opt/zeros/runtime/.install.lock",
    "flock -n -x 9",
    `test "$(readlink /opt/zeros/worker)" = /opt/zeros/runtime/${pin}`,
    "test -f /opt/zeros/worker/.complete",
    `unit=$(${WORKER_UNIT_CHECK})`,
    "[[ $unit =~ ^zeros-worker-unit\\ enabled=(disabled|masked|not-found)\\ active=(inactive|failed)$ ]] || exit 1",
    `exec node /opt/zeros/worker/small-backup.mjs ${input} ${ms}`,
  ];
  return `timeout -s KILL ${ms / 1000}s bash -c ${quote(verified.join("\n"))} 2>/dev/null`;
}

export class StopBackups {
  private readonly pending = new Map<string, AbortController>();
  constructor(private readonly store: Pick<SmallBackupStops, "reserve">, private readonly exec: CloudV2Compute["exec"],
    private readonly url: string, private readonly supports: (pin: string, signal: AbortSignal) => Promise<boolean>,
    private readonly log: (line: string) => void) {}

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
