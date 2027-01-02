import { app } from "electron";
import type { DesktopMacAccess } from "./mac-access";
import type { ownMacDevices } from "./mac-devices";
import type { OwnMachines } from "./own-machines";

/** What the account knows once remote access has ended here: that this Mac is gone, or that as soon as it can be told. */
export type LeftAccount = "gone" | "follows";
type Mac = { access: Pick<DesktopMacAccess, "view" | "tried" | "disable" | "restore" | "select">; devices: ReturnType<typeof ownMacDevices> };

/**
 * This Mac leaves its person's account. It closes first, which needs no Zeros. What is left to do afterwards is written
 * down before that, and goes on at each chance, also in a later run of the app.
 */
export class LeavingAccount {
  private switching?: Promise<unknown>;
  private pressed?: Promise<LeftAccount>;
  private finishing?: Promise<boolean>;

  constructor(private readonly deps: {
    machines: Pick<OwnMachines, "leaving" | "leaves" | "stays" | "leave">;
    /** Null in a build that can't be reached by other devices. */
    mac(): Promise<Mac> | null;
    signedIn(): boolean;
  }) {}

  /** It rejects when the engine doesn't answer. Then everything is as it was. */
  async leave(): Promise<LeftAccount> {
    // Only now may this Mac be added to the account, and have a number there.
    await this.switching?.catch(() => undefined);
    return this.pressed ??= this.close().finally(() => { this.pressed = undefined; });
  }

  private async close(): Promise<LeftAccount> {
    const { machines } = this.deps, mac = await this.deps.mac();
    if (!mac) throw new Error("Unavailable");
    const { access, devices } = mac;
    await access.tried();
    const before = access.view(), atLogin = app.getLoginItemSettings().openAtLogin;
    const machineId = await devices.machineId();
    if (machineId) machines.leaves(machineId);
    try {
      await access.disable();
      await devices.endAll();
    } catch (error) {
      // After a sign-out it goes on when this account is back.
      if (this.deps.signedIn()) {
        machines.stays();
        if (before.enabled) {
          void access.restore(before.selection);
          void access.select(before.selection);
          if (atLogin) app.setLoginItemSettings({ openAtLogin: true });
        }
      }
      throw error;
    }
    return await machines.leave() ? "gone" : "follows";
  }

  /** Follows somebody who switches remote access on. */
  switchesOn<T>(on: Promise<T>): Promise<T> {
    this.switching = on;
    return on;
  }

  /** Before this Mac is added again. Without an answer from Zeros it must not be: see `OwnMachines.leave`. */
  async left(): Promise<true> {
    await this.pressed?.catch(() => undefined);
    if (await this.finish()) return true;
    throw new Error("This Mac is still leaving the account.");
  }

  /** Whether this Mac has left the account by it. */
  async goOn(): Promise<boolean> {
    return !this.pressed && this.deps.machines.leaving && await this.finish().catch(() => false);
  }

  private finish(): Promise<boolean> {
    return this.finishing ??= (async () => {
      if (!this.deps.machines.leaving) return true;
      await (await this.deps.mac())?.devices.endAll();
      return this.deps.machines.leave();
    })().finally(() => { this.finishing = undefined; });
  }
}
