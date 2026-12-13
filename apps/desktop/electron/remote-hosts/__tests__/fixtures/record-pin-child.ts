// One registrant in the concurrent pin registration test: waits until the
// shared start time, then records its key and prints the outcome.
import { recordSshHostPin } from "../../ssh-carrier";

const [pins, alias, key, start] = process.argv.slice(2);
const at = Number(start);
while (Date.now() < at) {
  // Spin so every registrant starts within the same few milliseconds.
}
process.stdout.write(`${recordSshHostPin(pins!, alias!, { algorithm: "ssh-ed25519", key: key! })}\n`);
