import type { RemoteHostsServiceDeps } from "./service";

// The build substitutes the native controller factory (controller-build.ts), in an internal Dev app and in Alpha once it is on.
export const applicationController: RemoteHostsServiceDeps["controller"] = () => null;
