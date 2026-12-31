export interface EngineActivityFrame {
  type: "engine.heartbeat";
  instance: string;
  sequence: number;
  activeRequests: number;
  activeTurns: number;
  workingAgents?: number;
  needsKeepAwake?: boolean;
}

/** Private host evidence that this exact engine is progressing through work.
 * HTTP can be delayed by workspace load; its supervisor must not infer that
 * every workspace's agents are dead from a short probe timeout alone. */
export class EngineActivityHeartbeat {
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private activeRequests = 0;
  private sequence = 0;

  constructor(
    private readonly options: {
      instance: string;
      publish: (frame: EngineActivityFrame) => void;
      activeTurns: () => number;
      workingAgents?: () => number;
      needsKeepAwake?: () => boolean;
      /** Local host lifecycle calls refresh on every activity transition. */
      stopWhenIdle?: boolean;
    },
  ) {}

  get idle(): boolean {
    return this.activeRequests === 0;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.refresh();
  }

  stop(): void {
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  refresh(): void {
    if (!this.started) return;
    try {
      const activeTurns = this.options.activeTurns();
      const workingAgents = this.options.workingAgents?.();
      if (this.options.stopWhenIdle && this.activeRequests === 0 && activeTurns === 0 && !workingAgents) {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
      } else if (!this.timer) {
        this.timer = setInterval(() => this.refresh(), 3_000);
        this.timer.unref?.();
      }
      this.options.publish({
        type: "engine.heartbeat",
        instance: this.options.instance,
        sequence: ++this.sequence,
        activeRequests: this.activeRequests,
        activeTurns,
        ...(workingAgents !== undefined && { workingAgents }),
        ...(this.options.needsKeepAwake && { needsKeepAwake: this.options.needsKeepAwake() }),
      });
    } catch {
      // Diagnostics never fail a request or interrupt an accepted agent turn.
    }
  }

  async track<T>(operation: () => Promise<T>): Promise<T> {
    this.activeRequests++;
    if (this.activeRequests === 1) this.refresh();
    try {
      return await operation();
    } finally {
      this.activeRequests--;
      if (this.activeRequests === 0) this.refresh();
    }
  }
}
