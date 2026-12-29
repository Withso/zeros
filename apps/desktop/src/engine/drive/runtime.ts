import { z } from "zod";
import { DrivePipe } from "./pipe";
import { MacDrives } from "./mac";
import { driveChanged, watchDrive } from "./events";
import { driveFolders } from "./folders";
import { openDriveStore } from "./store";
import { clearDriveStream } from "./window";

// Reconnects and multiple windows can repeat the same setting. Wait for a
// previous watcher to drain before starting a replacement.
export class DriveRuntime {
  private readonly override = process.env.ZEROS_DRIVE_ENABLED;
  private tail = Promise.resolve();
  private stopFolders?: () => Promise<void>;
  private unsubscribe?: () => void;
  private mac?: MacDrives;
  private generation = 0;
  private wanted?: string;
  constructor(private write?: (line: string) => void) {}
  accept(value: unknown) {
    const type = (value as { type?: unknown } | null)?.type;
    if (type === "host.drive.reset") this.detach();
    else if (type === "host.drive.resume") {
      if (this.wanted && (value as { account?: unknown }).account === this.wanted)
        void this.configure(true, this.wanted);
    } else if (type === "host.drive.reply") this.mac?.pipe.receive(value);
    else return false;
    return true;
  }
  detach() {
    this.generation++;
    const mac = this.mac;
    if (!mac) return;
    this.mac = undefined;
    const folders = driveFolders();
    if (folders?.mac === mac) folders.mac = undefined;
    const draining = mac.stop();
    this.tail = Promise.allSettled([this.tail, draining]).then(() => {});
  }
  start(notify: () => void) {
    this.unsubscribe = watchDrive(notify);
    this.stopFolders = driveFolders()?.start();
  }
  configure(enabled: boolean, cloudAccount?: string) {
    const account = enabled ? z.uuid().safeParse(cloudAccount).data : undefined;
    this.wanted = account;
    if (this.mac?.pipe.account !== account || !account) this.detach();
    const generation = this.generation;
    const apply = this.tail.then(async () => {
      const active = (enabled || this.override === "1") && process.env.ZEROS_HOST_PROFILE === undefined;
      if (active !== !!this.stopFolders) {
        if (active) {
          process.env.ZEROS_DRIVE_ENABLED = "1";
          this.stopFolders = driveFolders()?.start();
        } else await this.disable();
        driveChanged();
      }
      if (active && this.write && account && !this.mac && generation === this.generation) {
        const folders = driveFolders();
        if (folders) folders.mac = this.mac = new MacDrives(new DrivePipe(account, this.write));
      }
      return { available: true as const, enabled: active };
    });
    this.tail = apply.then(
      () => {},
      () => {},
    );
    return apply;
  }
  private async disable() {
    const store = openDriveStore();
    if (store) clearDriveStream(store);
    if (this.override === undefined) delete process.env.ZEROS_DRIVE_ENABLED;
    else process.env.ZEROS_DRIVE_ENABLED = this.override;
    const stop = this.stopFolders;
    this.stopFolders = undefined;
    await stop?.();
  }
  async stop() {
    this.wanted = undefined;
    this.detach();
    this.unsubscribe?.();
    await this.tail;
    if (this.stopFolders) await this.disable();
  }
}
