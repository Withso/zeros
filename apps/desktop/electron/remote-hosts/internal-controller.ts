import { RemoteHostController } from "./controller";
import type { DeviceKeySealing } from "./controller-identity";
import { DevControllerRelay } from "./controller-relay";
import { controllerResources } from "./direct-controller";
import { relayEndpoint, type TestRelayTarget } from "./relay-target";

/** Only the main process supplies the endpoint. An invitation never selects the network destination. */
export function internalController(userData: string, account: string, sealing: DeviceKeySealing, target: TestRelayTarget) {
  relayEndpoint(target);
  const resources = controllerResources(userData, account, sealing);
  return new RemoteHostController({
    ...resources,
    relay: new DevControllerRelay({ ...target, enabled: true, keys: resources.keys, store: resources.store, sealing }),
  });
}
