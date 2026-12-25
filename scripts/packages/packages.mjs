// What the packages' own scripts share. Node's modules only: the job with the key imports this.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

export const SYSTEMS = ["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64"];
/** The list of one system's newest version, and of each version we keep. */
export const listName = (system, version) => `zeros-${system}${version === undefined ? "" : `-${version}`}`;

/**
 * The public halves of the keys that may sign a place's packages: the one in use, then its spare if there is one. install.sh,
 * install.ps1 and every installed program have the same ones and take either.
 */
export function publicKeys(text = readFileSync(new URL("../../install.sh", import.meta.url), "utf8")) {
  const [key, spare] = ["key", "spare"].map(name => new RegExp(`^ {2}${name}=([A-Za-z0-9+/]*)(?: # gitleaks:allow)?$`, "m").exec(text)?.[1]);
  return (spare ? [key, spare] : [key]).map(found => {
    const bytes = Buffer.from(found ?? "", "base64");
    if (bytes.length !== 51 || bytes.toString("base64") !== found || bytes.subarray(0, 19).toString("latin1") !== "\0\0\0\x0bssh-ed25519\0\0\0 ") throw Error("install.sh has no public key for the packages yet.");
    return { kty: "OKP", crv: "Ed25519", x: bytes.subarray(19).toString("base64url") };
  });
}

/**
 * How a package's records are written. Alpha's first programs read only the first form, strictly, and stay until they're
 * exchanged. Nobody has an older one of Production, nor of Windows.
 */
export const formOf = (place, system) => place === "alpha" && !system.startsWith("win32") ? 1 : 2;

const BEGIN = "-----BEGIN SSH SIGNATURE-----";
const field = data => { const size = Buffer.alloc(4); size.writeUInt32BE(data.length); return Buffer.concat([size, data]); };
/** A list and what it names, checked against the public keys as install.sh does. */
export function readList(text, keys = publicKeys()) {
  const at = text.indexOf(BEGIN), index = Buffer.from(text.slice(0, at)), envelope = Buffer.from(text.slice(at).replace(/-----[A-Z ]+-----|\s/g, ""), "base64");
  const signed = Buffer.concat([Buffer.from("SSHSIG"), field(Buffer.from("zeros-host-release")), field(Buffer.alloc(0)), field(Buffer.from("sha512")), field(createHash("sha512").update(index).digest())]);
  if (at < 0 || !keys.some(key => verify(null, signed, createPublicKey({ key, format: "jwk" }), envelope.subarray(-64)))) throw Error("The list isn't signed with a key in install.sh.");
  const [header, ...lines] = index.toString().trimEnd().split("\n");
  return { header, files: lines.map(line => { const [digest, bytes, name] = line.split(" "); return { digest, bytes: Number(bytes), name }; }) };
}
