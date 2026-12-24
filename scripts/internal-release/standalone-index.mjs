import { createHash, createPublicKey, sign } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// OpenSSH PROTOCOL.sshsig v1 lets the target authenticate the inventory before it has Node.
function field(bytes) {
  const data = Buffer.from(bytes);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  return Buffer.concat([size, data]);
}

export function signIndex(folder, key, arch = process.arch, platform = process.platform) {
  const entries = readdirSync(folder).sort().map(name => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]+$/.test(name)) throw Error("Unsupported standalone filename.");
    const bytes = readFileSync(join(folder, name));
    return [createHash("sha256").update(bytes).digest("hex"), bytes.length, name].join(" ");
  });
  const index = Buffer.from([`zeros-host-v1 ${platform} ${arch}`, ...entries, ""].join("\n"));
  const publicKey = createPublicKey(key).export({ format: "jwk" });
  const algorithm = field("ssh-ed25519");
  const ssh = Buffer.concat([algorithm, field(Buffer.from(publicKey.x, "base64url"))]);
  const magic = Buffer.from("SSHSIG");
  const fields = [field("zeros-host-release"), field(""), field("sha512")];
  const signed = Buffer.concat([magic, ...fields, field(createHash("sha512").update(index).digest())]);
  const signature = Buffer.concat([algorithm, field(sign(null, signed, key))]);
  const envelope = Buffer.concat([magic, Buffer.from([0, 0, 0, 1]), field(ssh), ...fields, field(signature)]);
  const record = ["-----BEGIN SSH SIGNATURE-----", ...envelope.toString("base64").match(/.{1,70}/g), "-----END SSH SIGNATURE-----", ""];
  const save = (name, data) => writeFileSync(join(folder, name), data, { flag: "wx", mode: 0o600 });
  save("issuer.pub", "ssh-ed25519 " + ssh.toString("base64") + "\n");
  save("index", index);
  save("index.sig", record.join("\n"));
}
