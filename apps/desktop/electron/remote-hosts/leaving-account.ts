import type { DesktopMacAccess } from "./mac-access";
import { within, type ownMacDevices } from "./mac-devices";
import type { OwnMachines } from "./own-machines";

/**
 * `gone`: from the account too. `follows`: nobody gets in here any more, and the account is told as soon as it can be.
 * `closing`: it is switched off, and the engine hasn't confirmed yet that nobody gets in. Both go on by themselves.
 */
export type LeftAccount = "gone" | "follows" | "closing";
type Mac = { access: Pick<DesktopMacAccess, "tried" | "disable" | "resume">; devices: ReturnType<typeof ownMacDevices> };

/** How long a press waits for the engine, and after that for Zeros. What it waited for goes on. */
const ENGINE_MS = 10_000, ZEROS_MS = 5_000;

/**
 * This Mac leaves its person's account. It closes first, which needs no Zeros. What is left to do is written down before
 * that, and from then on it only goes forward, at each chance and also in a later run of the app: whoever takes this Mac
 * out must never find it open again because a step failed.
 */
export class LeavingAccount {
  private switching?: Promise<unknown>;
  private pressed?: Promise<LeftAccount>;
  private going?: { closed: Promise<void>; left: Promise<boolean> };
  /** Another chance came while it was going, which a step that got stuck before doesn't see. */
  private again = false;

  constructor(private readonly deps: {
    machines: Pick<OwnMachines, "leaving" | "leaves" | "leave">;
    /** Null in a build that can't be reached by other devices. */
    mac(): Promise<Mac> | null;
    /** This Mac has left, perhaps long after the press. */
    left(): void;
  }) {}

  /** It rejects when the engine doesn't answer and nothing is written down: this Mac is still in the account, or never was. */
  async leave(): Promise<LeftAccount> {
    // Only now may this Mac be added to the account, and have a number there.
    await this.switching?.catch(() => undefined);
    return this.pressed ??= this.close().finally(() => { this.pressed = undefined; });
  }

  private async close(): Promise<LeftAccount> {
    const { machines } = this.deps, mac = await this.deps.mac(), silent = () => new Error("The engine doesn't answer.");
    if (!mac) throw new Error("Unavailable");
    const { access, devices } = mac;
    try {
      const machineId = await within(ENGINE_MS, access.tried().then(devices.machineId));
      if (machineId === undefined) throw silent();
      if (machineId) machines.leaves(machineId);
    } catch (error) {
      // An earlier press wrote it down.
      if (!machines.leaving) throw error;
    }
    const { closed, left } = this.go(access.disable());
    try {
      if (!await within(ENGINE_MS, closed.then(() => true))) throw silent();
    } catch (error) {
      if (machines.leaving) return "closing";
      throw error;
    }
    return await within(ZEROS_MS, left) ? "gone" : "follows";
  }

  /** Follows somebody who switches remote access on. */
  switchesOn<T>(on: Promise<T>): Promise<T> {
    this.switching = on;
    return on;
  }

  /** Before this Mac is added again. Without an answer from Zeros it must not be: see `OwnMachines.leave`. */
  async left(): Promise<true> {
    await this.pressed?.catch(() => undefined);
    if (!this.going && !this.deps.machines.leaving || await this.go().left) return true;
    throw new Error("This Mac is still leaving the account.");
  }

  goOn(): void {
    if (this.deps.machines.leaving) this.go();
  }

  /** One at a time. Remote access is off already, or goes off with `off`. */
  private go(off?: Promise<void>) {
    this.again = !!this.going;
    if (this.going) return this.going;
    const closed = (async () => {
      await off;
      const mac = await this.deps.mac();
      // An engine that didn't hear of it is told again.
      await mac?.access.resume();
      await mac?.devices.endAll();
    })();
    const left = closed.then(() => this.deps.machines.leave()), over = (left: boolean) => {
      this.going = undefined;
      if (left) this.deps.left();
      else if (this.again) this.goOn();
    };
    void left.catch(() => false).then(over);
    return this.going = { closed, left };
  }
}
