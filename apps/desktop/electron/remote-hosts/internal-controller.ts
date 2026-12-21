import { createWorkspaceStorage } from "./workspace-storage";
import { RemoteHostController } from "./controller";
import { accountControllerProfile, sealedPairingKeys, type DeviceKeySealing } from "./controller-identity";
import { DevControllerRelay } from "./controller-relay";
import { discoverLocalProfile, openLocalHost } from "./local-carrier";
import { PairedHostStore } from "./paired-hosts";
import { relayEndpoint, type TestRelayTarget } from "./relay-target";
import { openSshCarrier } from "./ssh-carrier";
import { UncertainSendStore } from "./uncertain-sends";

/** Only the main process supplies the endpoint. An invitation never selects the network destination. */
export function internalController(userData: string, account: string, sealing: DeviceKeySealing, target: TestRelayTarget) {
  relayEndpoint(target);
  const profile = accountControllerProfile(userData, account);
  const store = new PairedHostStore(profile.hosts);
  const keys = sealedPairingKeys(profile, sealing);
  return new RemoteHostController({
    promptQueue: () => createWorkspaceStorage(profile.root, sealing).queue,
    account, profile, store, keys,
    notices: new UncertainSendStore(profile.uncertain, sealing),
    relay: new DevControllerRelay({ ...target, enabled: true, keys, store, sealing }),
    openLocal: openLocalHost,
    discoverLocalProfile,
    open: ssh => openSshCarrier(ssh, { sessionDirectory: profile.sshRuns }),
  });
}
