import { app, safeStorage } from "electron";
import { safeStorageSealing } from "./controller-identity";
import { internalController } from "./internal-controller";
import type { TestRelayTarget } from "./relay-target";
import type { RemoteHostsServiceDeps } from "./service";

declare const __ZEROS_INTERNAL_RELAY_TARGET__: TestRelayTarget;

export const applicationController: RemoteHostsServiceDeps["controller"] = account => {
  if (process.platform !== "darwin" || !app.isReady()) return null;
  try {
    return internalController(app.getPath("userData"), account, safeStorageSealing(safeStorage), __ZEROS_INTERNAL_RELAY_TARGET__);
  } catch {
    return null;
  }
};
