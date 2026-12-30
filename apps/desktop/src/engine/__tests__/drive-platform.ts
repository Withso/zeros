import os from "node:os";
import { onTestFinished, vi } from "vitest";

export function setDrivePlatform(platform: NodeJS.Platform) {
  const spy = vi.spyOn(os, "platform").mockReturnValue(platform);
  onTestFinished(() => { spy.mockRestore(); });
}
