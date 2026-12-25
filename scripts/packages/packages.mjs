// What the packages' own scripts share. Node's modules only: the job with the key imports this.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

export const SYSTEMS = ["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64"];
/** The list of one system's newest version, and of each version we keep. */
export const listName = (system, version) => `zeros-${system}${version === undefined ? "" : `-${version}`}`;

/** The public half of the key that signs the packages. install.sh, install.ps1 and every installed program have the same one. */
export function publicKey(text = readFileSync(new URL("../../install.sh", import.meta.url), "utf8")) {
  const found = /^ {2}key=([A-Za-z0-9+/]{68})(?: # gitleaks:allow)?$/m.exec(text)?.[1];
  const bytes = found && Buffer.from(found, "base64");
  if (!bytes || bytes.length !== 51 || bytes.subarray(0, 19).toString("latin1") !== "\0\0\0\x0bssh-ed25519\0\0\0 ") throw Error("install.sh has no public key for the packages yet.");
  return { kty: "OKP", crv: "Ed25519", x: bytes.subarray(19).toString("base64url") };
}

const BEGIN = "-----BEGIN SSH SIGNATURE-----";
const field = data => { const size = Buffer.alloc(4); size.writeUInt32BE(data.length); return Buffer.concat([size, data]); };
/** A list and what it names, checked against the public key as install.sh does. */
export function readList(text, key = publicKey()) {
  const at = text.indexOf(BEGIN), index = Buffer.from(text.slice(0, at)), envelope = Buffer.from(text.slice(at).replace(/-----[A-Z ]+-----|\s/g, ""), "base64");
  const signed = Buffer.concat([Buffer.from("SSHSIG"), field(Buffer.from("zeros-host-release")), field(Buffer.alloc(0)), field(Buffer.from("sha512")), field(createHash("sha512").update(index).digest())]);
  if (at < 0 || !verify(null, signed, createPublicKey({ key, format: "jwk" }), envelope.subarray(-64))) throw Error("The list isn't signed with the key in install.sh.");
  const [header, ...lines] = index.toString().trimEnd().split("\n");
  return { header, files: lines.map(line => { const [digest, bytes, name] = line.split(" "); return { digest, bytes: Number(bytes), name }; }) };
}
