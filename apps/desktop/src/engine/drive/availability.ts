import os from "node:os";

// Only the engine sees the host profile. Actual operations also require
// Personal Local workspace authority, checked by the engine.
export function localDriveEnabled() {
  return os.platform() === "darwin" && process.env.ZEROS_HOST_PROFILE === undefined;
}
