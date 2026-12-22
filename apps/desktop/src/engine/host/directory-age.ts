/** `wall` is this computer's clock, which anyone may set. `awake` never goes back, but stops while the computer sleeps. */
export interface DirectoryClock { wall(): number; awake(): number }
/** As `host_directory` keeps it. `ageMs` null: it can no longer be told. */
export interface SavedAge { ageMs: number | null; at: number | null }

/** A clock corrected by less than this while the host was off is taken at its word. */
const CORRECTION_MS = 2 * 60_000;
const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * How long ago the control plane last answered this host. Each look adds
 * whichever clock moved further since the last one: `awake` when someone set
 * the other back, `wall` across sleep and time switched off. The host looks
 * at least every minute, because a clock set back and a sleep between two
 * looks would hide each other. If the clock went back while the host was off,
 * that time can't be told, and it counts as too old.
 */
export class DirectoryAge {
  private age: number;
  private wall: number;
  private awake: number;

  /** With nothing saved, the host was answered just now. */
  constructor(private readonly clock: DirectoryClock, saved?: SavedAge) {
    this.wall = clock.wall();
    this.awake = clock.awake();
    this.age = saved === undefined ? 0 : this.resumed(saved);
  }

  /** The control plane answered this host's own question. */
  renew(): void {
    this.now();
    this.age = 0;
  }

  now(): number {
    const wall = this.clock.wall(), awake = this.clock.awake();
    this.age += Math.max(wall - this.wall, awake - this.awake, 0);
    this.wall = wall;
    this.awake = awake;
    return this.age;
  }

  /** `limitMs` null: a personal machine, which has none. */
  within(limitMs: number | null): boolean {
    return this.now() < (limitMs ?? Infinity) || limitMs === null;
  }

  save(): SavedAge {
    const age = this.now();
    return Number.isFinite(age) ? { ageMs: Math.ceil(age), at: this.wall } : { ageMs: null, at: null };
  }

  private resumed(saved: SavedAge): number {
    if (!whole(saved?.ageMs) || !whole(saved.at)) return Infinity;
    const off = this.wall - saved.at;
    return off < -CORRECTION_MS ? Infinity : saved.ageMs + Math.max(off, 0);
  }
}
