import { holdPower } from "./power-assertion";

/** `asked`: switched on, and not served yet. Only an attached app tries that again. */
export type RemoteServing = "off" | "asked" | "on";

/** Keeps this computer awake only for work that outlives its app, or for its owner's other devices. */
export class ServingPower {
  private held?: ReturnType<typeof holdPower>;
  private remote: RemoteServing = "off";
  private attached = false;
  private working = false;
  private closed = false;

  constructor(private readonly hold: () => ReturnType<typeof holdPower> = holdPower) {}

  readonly serving = (remote: RemoteServing) => {
    this.remote = remote;
    this.settle();
  };

  readonly engine = (state: { attached: boolean; working: boolean }) => {
    this.attached = state.attached;
    this.working = state.working;
    this.settle();
  };

  release() {
    this.closed = true;
    this.settle();
  }

  private settle() {
    // With the app open, its own setting decides about its agents.
    const needed = !this.closed && (this.remote === "on" || (this.attached ? this.remote === "asked" : this.working));
    if (needed === !!this.held) return;
    if (needed) this.held = this.hold();
    else {
      this.held!.release();
      this.held = undefined;
    }
  }
}
