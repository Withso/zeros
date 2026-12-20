import { SYNC_LIMITS } from "@zeros/protocol/workspace-sync";
import type { SyncUsage } from "./sync-tracker";

/** One repository's sync, as the budget measures it. */
export interface SyncBudgetMember {
  /** Its share of the totals now: nothing before its first scan, while it is stopped, or once disposed. */
  usage(): SyncUsage;
  /** Measure it again (a rescan), when it syncs. */
  changed(): void;
}

/**
 * sync-repositories-v1: one mirror's totals (SYNC_LIMITS.totalFiles and totalBytes) shared by a workspace's
 * repositories, admitted in position order.
 * - A repository is measured at each of its scans: its first (admission), each rescan after its own change (growth or
 *   deletion), and each rescan after an earlier repository's usage changed. It may use what the totals leave after the
 *   repositories before it, as they last measured.
 * - The first repository that would cross a total stops with too_many_files or too_many_bytes, and counts nothing
 *   while stopped; the repositories before it keep syncing, and one after it that still fits keeps syncing too.
 * - Once an earlier repository shrinks, a stopped one is admitted again at that rescan if it fits.
 * The 100 MiB per-file limit and the `.context/` budget stay each repository's own.
 */
export class SyncBudget {
  private readonly members = new Map<number, SyncBudgetMember>();
  constructor(private readonly totals: SyncUsage = { files: SYNC_LIMITS.totalFiles, bytes: SYNC_LIMITS.totalBytes }) {}

  add(position: number, member: SyncBudgetMember): void { this.members.set(position, member); }
  remove(position: number, member: SyncBudgetMember): void { if (this.members.get(position) === member) this.members.delete(position); }

  /** What the totals leave the repository at `position` after every repository before it. */
  allowance(position: number): SyncUsage {
    let files = this.totals.files, bytes = this.totals.bytes;
    for (const [other, member] of this.members) if (other < position) {
      const used = member.usage();
      files -= used.files; bytes -= used.bytes;
    }
    return { files: Math.max(0, files), bytes: Math.max(0, bytes) };
  }

  /** The repository at `position` changed its usage: every later one is measured again. */
  measured(position: number): void {
    for (const [other, member] of [...this.members].sort(([a], [b]) => a - b)) if (other > position) member.changed();
  }
}
