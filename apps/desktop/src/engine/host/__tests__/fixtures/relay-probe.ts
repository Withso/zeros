// Runs in the network-denied engine child. The controller and connector
// live in the parent process, with only the connector allowed to dial out.
import { randomBytes } from "node:crypto";
import { RelayKeys } from "@zeros/protocol/relay/rotation";
import { RelayIngress } from "../../../transport/relay-ingress";
import { principalOf } from "../../controllers";
import { HOST_DEVICE_ADMISSION_FLAG, hostServeSteps, resolveHostAdmission, serveHost } from "../../serve";

interface Probe {
  dir: string;
  token: string;
  roomId: string;
  roomKey: string;
  controllerKey: string;
}

async function start({ dir, token, roomId, roomKey, controllerKey }: Probe) {
  let relay!: RelayIngress;
  let hostKey!: string;
  const host = await serveHost(hostServeSteps({
    root: dir,
    deviceAdmission(stateRoot, db) {
      const device = resolveHostAdmission(db, stateRoot, { [HOST_DEVICE_ADMISSION_FLAG]: "1" });
      if (!device) throw new Error("missing-device-fixture");
      return {
        ...device,
        relay(controllers, signer) {
          hostKey = signer.publicKey;
          return relay = new RelayIngress({
            enabled: true, token, roomId, roomKey, db, controllers,
            keys: new RelayKeys(signer, { roomId, environment: "dev" }), invitationKey: randomBytes(32),
          });
        },
      };
    },
  }));
  const grant = host.services.controllers.register({
    deviceKey: controllerKey, displayName: "Fixture", repositories: { web: ["read", "create-workspace"] },
  });
  process.on("message", async command => {
    if (command === "probe") {
      const cert = await relay.publish();
      const { session: pass } = await relay.authority.issueFor(grant, () => true);
      process.send!({ cert, pass, principal: principalOf(grant), pin: { ...host.profile.identity, hostKey } });
    } else if (command === "detached") {
      process.send!(!relay.connected && host.services.transport.connected(grant.controllerId) === 0);
    } else if (command === "stop") {
      await host.stop();
      process.disconnect();
    }
  });
  process.send!("ready");
}
process.once("message", start);
