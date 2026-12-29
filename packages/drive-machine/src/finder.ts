import { statfsSync } from "node:fs";

function available(root: string) {
  const fs = statfsSync(root);
  return fs.bavail * fs.bsize;
}

// All Finder placements on this Mac share this budget. A reservation counts
// before the first network read. It never authorizes evicting another copy.
export class FinderSpace {
  private drives = new Map<string, Map<string, number>>();
  private totals = new Map<string, number>();
  private total = 0;
  constructor(private limits: { perDrive?: number; total?: number; available?: typeof available } = {}) {}
  load(root: string, copies: { k: string; size: number }[]) {
    this.total -= this.totals.get(root) ?? 0;
    const used = copies.reduce((n, c) => n + c.size, 0);
    this.drives.set(root, new Map(copies.map((c) => [c.k, c.size])));
    this.totals.set(root, used);
    this.total += used;
  }
  record(root: string, key: string, size: number) {
    const files = this.drives.get(root)!;
    const delta = size - (files.get(key) ?? 0);
    if (size) files.set(key, size);
    else files.delete(key);
    this.totals.set(root, this.totals.get(root)! + delta);
    this.total += delta;
  }
  reserve(root: string, key: string, size: number) {
    const delta = size - (this.drives.get(root)?.get(key) ?? 0);
    if (
      delta > 0 &&
      (this.total + delta > (this.limits.total ?? 10_000_000_000) ||
        this.totals.get(root)! + delta > (this.limits.perDrive ?? 2_000_000_000))
    )
      return false;
    try {
      if ((this.limits.available ?? available)(root) < 10_000_000_000) return false;
    } catch {
      return false;
    }
    this.record(root, key, size);
    return true;
  }
}
