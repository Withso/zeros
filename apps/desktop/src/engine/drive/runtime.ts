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
  start(notify: () => void) {
    this.unsubscribe = watchDrive(notify);
    this.stopFolders = driveFolders()?.start();
  }
  configure(enabled: boolean) {
    const apply = this.tail.then(async () => {
      const active = (enabled || this.override === "1") && process.env.ZEROS_HOST_PROFILE === undefined;
      if (active !== !!this.stopFolders) {
        if (active) {
          process.env.ZEROS_DRIVE_ENABLED = "1";
          this.stopFolders = driveFolders()?.start();
        } else await this.disable();
        driveChanged();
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
    this.unsubscribe?.();
    await this.tail;
    if (this.stopFolders) await this.disable();
  }
}
