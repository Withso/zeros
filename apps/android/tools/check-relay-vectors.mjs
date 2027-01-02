import { readFileSync } from "node:fs";
import { join } from "node:path";

const protocol = join(process.argv[2], "packages", "protocol", "src");
const fixture = (file) => new URL("core/src/test/resources/relay/" + file, new URL("..", import.meta.url));

try {
  const noise = join(protocol, "crypto", "noise", "__tests__");
  for (const name of ["snow.json", "cacophony.json"]) {
    const vectors = JSON.parse(readFileSync(join(noise, name), "utf8"));
    const selected = vectors.map(({ protocol_name, init_prologue, init_remote_static, init_ephemeral, handshake_hash, messages }) => ({
      protocol_name, init_prologue, init_remote_static, init_ephemeral, handshake_hash, messages,
    }));
    if (!selected.length || selected.some((v) => v.protocol_name !== "Noise_NK_25519_ChaChaPoly_SHA256")) throw Error();
    if (JSON.stringify(selected) !== JSON.stringify(JSON.parse(readFileSync(fixture(name), "utf8")))) throw Error();
  }
  const test = readFileSync(join(protocol, "relay", "__tests__", "vectors.test.ts"), "utf8");
  const hashes = test.match(/[a-f0-9]{64}/g);
  if ([hashes[0], hashes[3]].join("\n") !== readFileSync(fixture("v4.txt"), "utf8").trim()) throw Error();
} catch {
  throw Error("Relay vector mismatch");
}
