import type { RemoteHostsServiceDeps } from "./service";

// Only the internal Dev build substitutes the native controller factory.
export const applicationController: RemoteHostsServiceDeps["controller"] = () => null;
