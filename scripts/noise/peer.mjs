import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { generateEphemeralKeyPair } from "../../packages/protocol/src/crypto/primitives.ts";
import {
  acceptRelay,
  beginRelay,
} from "../../packages/protocol/src/crypto/noise/relay-noise.ts";

const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
async function receive() {
  const line = await input.next();
  if (line.done) throw new Error("Peer stopped early");
  return Buffer.from(line.value, "hex");
}
function send(bytes) {
  process.stdout.write(Buffer.from(bytes).toString("hex") + "\n");
}

for (let i = 0; i < 1000; i++) {
  const roomId = randomBytes(16);
  const context = { roomId, relayKeyGeneration: i + 1, environment: "dev" };
  send(roomId);
  let session;
  if (i % 2 === 0) {
    const key = generateEphemeralKeyPair();
    send(key.publicKey);
    const result = acceptRelay(context, key.secretKey, await receive());
    send(result.message);
    session = result.session;
  } else {
    const start = beginRelay(context, await receive());
    send(start.message);
    session = start.finish(await receive());
  }
  send(session.binding);
  for (let j = 0; j < 2; j++) {
    const payload = session.open(await receive());
    send(session.seal(payload));
  }
  session.close();
}
