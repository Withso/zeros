import { localDriveEnabled } from "./availability";
import { watchDrive } from "./events";
import { driveFolders } from "./folders";
import { openDriveStore } from "./store";
import { clearDriveStream } from "./window";

export class DriveRuntime {
  private stopFolders?: () => Promise<void>;
  private unsubscribe?: () => void;

  start(notify: () => void) {
    if (!localDriveEnabled()) return;
    this.unsubscribe = watchDrive(notify);
    this.stopFolders = driveFolders()?.start();
  }

  async stop() {
    this.unsubscribe?.();
    if (!this.stopFolders) return;
    const store = openDriveStore();
    if (store) clearDriveStream(store);
    const stop = this.stopFolders;
    this.stopFolders = undefined;
    await stop();
  }
}
