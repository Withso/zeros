import { latestSchemaVersion } from "../../apps/desktop/src/engine/db/migrations";
import { latestHostSchemaVersion } from "../../apps/desktop/src/engine/host/host-db";
import { REMOTE_DEVICE_KEY_VERSIONS } from "../../packages/protocol/src/remote-pairing";
import { PROTOCOL_VERSION } from "../../packages/protocol/src/version";

console.log(JSON.stringify({
  node: Number(process.versions.node.split(".")[0]), protocol: PROTOCOL_VERSION, remote: REMOTE_DEVICE_KEY_VERSIONS,
  schema: latestSchemaVersion(), hostSchema: latestHostSchemaVersion(),
}));
