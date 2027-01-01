/** How long a start may wait for a place at Boat, from its first refusal. After that it fails as any refused start. */
export const CLOUD_V2_START_WAIT_MS = 60 * 60_000;
/** The next try when Boat names no time of its own. */
export const CLOUD_V2_START_RETRY_MS = 20_000;
/** A start that asks for all and gets no answer holds nobody back for longer. */
const ANSWER_MS = 30_000;
/** Nobody has asked for this long after somebody might have: nobody waits any more. */
const QUIET_MS = 2 * 60_000;
const REMEMBERED = 1024;

type Start = { id: string; updatedAt: string; leaseRenewedAt?: string | null };

function remember<K, V>(map: Map<K, V>, key: K, value: V): V {
  if (map.size >= REMEMBERED && !map.has(key)) map.delete(map.keys().next().value!);
  map.set(key, value);
  return value;
}

/** Boat runs a limited number of machines and starts. Only its refusal for lack of a place, or for too many starts,
 * closes this queue. Then one start asks for all: when it gets a place, everybody goes on. In memory, per lifecycle
 * process: the waiting itself is the workspaces' own state, so a restart only makes them ask again. */
export class CloudV2StartQueue {
  /** When one start may ask again; null while everybody may. */
  private next: number | null = null;
  private asking: { id: string; until: number } | null = null;
  private readonly refusals = new Map<string, { start: string; at: number }>();
  private readonly machines = new Map<string, { start: string; at: number }>();
  private readonly organizations = new Set<string>();

  /** Whether somebody waits for a place, so our own upkeep starts nothing. */
  waiting(now = Date.now()): boolean {
    if (this.next !== null && this.asking === null && now >= this.next + QUIET_MS) this.next = null;
    return this.next !== null;
  }

  /** How many starts may go now. */
  starts(now: number): number {
    return !this.waiting(now) ? Infinity : now >= (this.asking?.until ?? this.next!) ? 1 : 0;
  }

  /** Until the next one may ask; null while everybody may. */
  nextIn(now: number): number | null {
    return this.waiting(now) ? Math.max(0, (this.asking?.until ?? this.next!) - now) : null;
  }

  passes(id: string): boolean { return this.next === null || this.asking?.id === id; }
  asks(id: string, now: number): void { if (this.next !== null) this.asking = { id, until: now + ANSWER_MS }; }

  /** This start got its machine. True when it asked for all, who go on now. A start sent before the refusal proves nothing. */
  placed(id: string): boolean {
    if (this.asking?.id !== id) return false;
    this.next = null; this.asking = null;
    return true;
  }

  /** A start that ended for its own reason says nothing about places: the next one asks. */
  ended(id: string): void { if (this.asking?.id === id) this.asking = null; }

  /** Boat had no place for this start. Returns when it was first refused, `since` unless an earlier refusal is known. */
  refused(start: Start, now: number, waitMs: number, since = now): number {
    this.next = Math.max(this.next ?? 0, now + waitMs);
    this.ended(start.id);
    return this.firstRefusal(start) ?? remember(this.refusals, start.id, { start: start.updatedAt, at: since }).at;
  }

  firstRefusal(start: Start): number | undefined {
    const known = this.refusals.get(start.id);
    return known?.start === start.updatedAt ? known.at : undefined;
  }

  /** When this start got its machine, which its boot deadline counts from. A wake renews the lease at every look, so the
   * first lease read counts; after a restart that is the latest one before it. */
  machineSince(start: Start): number | undefined {
    const known = this.machines.get(start.id), lease = start.leaseRenewedAt ? Date.parse(start.leaseRenewedAt) : NaN;
    if (known?.start === start.updatedAt) return known.at;
    return lease >= Date.parse(start.updatedAt) ? remember(this.machines, start.id, { start: start.updatedAt, at: lease }).at : undefined;
  }

  served(organizationId: string): void {
    this.organizations.delete(organizationId);
    if (this.organizations.size >= REMEMBERED) this.organizations.delete(this.organizations.values().next().value!);
    this.organizations.add(organizationId);
  }
  /** Organizations by their last start, the longest ago first. */
  get lastServed(): string[] { return [...this.organizations]; }
}
