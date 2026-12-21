import { macController } from "./dev-direct-controller";
import { internalController } from "./internal-controller";
import type { TestRelayTarget } from "./relay-target";

declare const __ZEROS_INTERNAL_RELAY_TARGET__: TestRelayTarget;

export const applicationController = macController((userData, account, sealing) =>
  internalController(userData, account, sealing, __ZEROS_INTERNAL_RELAY_TARGET__));
