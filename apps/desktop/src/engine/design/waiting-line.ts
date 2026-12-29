/** Places for work that can't all run at once. When none is free, the one that
 * waits longest gets the next. */
export class WaitingLine {
  private readonly waiting: (() => void)[] = [];
  private taken = 0;
  constructor(private readonly places: number) {}

  get full(): boolean { return this.taken === this.places; }
  get length(): number { return this.waiting.length; }

  /** Takes a free place, and answers with what gives it back. */
  take(): (() => void) | undefined {
    if (this.full) return undefined;
    this.taken += 1;
    return this.held();
  }

  /** The same once it is this one's turn. */
  wait(signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const start = () => {
        signal.removeEventListener("abort", leave);
        resolve(this.held());
      };
      const leave = () => {
        this.waiting.splice(this.waiting.indexOf(start), 1);
        reject(signal.reason);
      };
      signal.addEventListener("abort", leave, { once: true });
      this.waiting.push(start);
    });
  }

  private held(): () => void {
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const next = this.waiting.shift();
      if (next) next();
      else this.taken -= 1;
    };
  }
}
