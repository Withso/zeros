import { app, safeStorage } from "electron";
import { safeStorageSealing } from "./controller-identity";
import { directController } from "./direct-controller";
import type { RemoteHostsServiceDeps } from "./service";

export function macController(create: typeof directController): RemoteHostsServiceDeps["controller"] {
  return account => {
    if (process.platform !== "darwin" || !app.isReady()) return null;
    try {
      return create(app.getPath("userData"), account, safeStorageSealing(safeStorage));
    } catch {
      return null;
    }
  };
}

export const applicationController = macController(directController);
