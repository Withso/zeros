import { createWorkspaceStorage } from "./workspace-storage";
import { clearPromptFiles, createPromptFiles } from "./prompt-files";
import { RemoteHostController, type RemoteControllerDeps } from "./controller";
import { accountControllerProfile, accountControllerRoots, sealedPairingKeys, type DeviceKeySealing } from "./controller-identity";
import { localHostOwner } from "./local-attachment";
import { discoverLocalProfile, openLocalHost } from "./local-carrier";
import { PairedHostStore } from "./paired-hosts";
import { openSshCarrier } from "./ssh-carrier";
import { UncertainSendStore } from "./uncertain-sends";

export function controllerResources(userData: string, account: string, sealing: DeviceKeySealing): RemoteControllerDeps {
  const profile = accountControllerProfile(userData, account);
  return {
    promptQueue: () => createWorkspaceStorage(profile.root, sealing).queue,
    historyCache: () => createWorkspaceStorage(profile.root, sealing).cache,
    workspaceNames: () => createWorkspaceStorage(profile.root, sealing).names,
    clearHistory: hostId => createWorkspaceStorage(profile.root, sealing).forgetHost({ accountId: account, hostId }),
    promptFiles: () => createPromptFiles(profile.root, sealing, { accounts: () => accountControllerRoots(userData) }),
    clearFiles: hostId => clearPromptFiles(profile.root, hostId),
    account, profile, store: new PairedHostStore(profile.hosts), keys: sealedPairingKeys(profile, sealing),
    notices: new UncertainSendStore(profile.uncertain, sealing),
    openLocal: openLocalHost,
    discoverLocalProfile,
    localOwner: localHostOwner(),
    open: ssh => openSshCarrier(ssh, { sessionDirectory: profile.sshRuns }),
  };
}

export function directController(userData: string, account: string, sealing: DeviceKeySealing) {
  return new RemoteHostController(controllerResources(userData, account, sealing));
}
