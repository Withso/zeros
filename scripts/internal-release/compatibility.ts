import { latestSchemaVersion } from "../../apps/desktop/src/engine/db/migrations";
import { latestHostSchemaVersion } from "../../apps/desktop/src/engine/host/host-db";
import { REMOTE_DEVICE_KEY_VERSIONS } from "../../packages/protocol/src/remote-pairing";

console.log(JSON.stringify({
  // `protocol`: Alpha's first programs take only a version with the number that they have. It was the app's own protocol, which no
  // computer speaks with anybody, so it stays as it is here whatever the app's becomes. Newer programs don't look at it.
  node: Number(process.versions.node.split(".")[0]), protocol: 22, remote: REMOTE_DEVICE_KEY_VERSIONS,
  schema: latestSchemaVersion(), hostSchema: latestHostSchemaVersion(),
}));
