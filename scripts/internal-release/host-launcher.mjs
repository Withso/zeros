// Node's own modules only: the job that signs a Mac's programs uses it as well.
import { generateKeyPairSync, sign } from "node:crypto";

/** A version's `zeros.cjs`: it starts the host only with exactly these files beside it, each `[name, SHA-256]`. */
export function hostLauncher(platform, arch, files) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const signature = sign(null, Buffer.from(JSON.stringify(["zeros.internal.host.v1", platform, arch, ...files.map(([, digest]) => digest)])), privateKey).toString("base64");
  return `#!/usr/bin/env node
const {join} = require("node:path");
const {createHash, verify, createPublicKey} = require("node:crypto");
const {lstatSync, readFileSync} = require("node:fs");
function digest(name) {
  const file = join(__dirname, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) throw Error("Missing host file " + name);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > (/^(claude|codex)([.]exe)?$/.test(name) ? 512 : 128) * 1024 * 1024) throw Error("Invalid host file");
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
const key = createPublicKey({format:"der",type:"spki",key: Buffer.from("${publicKey.export({ format: "der", type: "spki" }).toString("base64")}","base64")});
const manifest = JSON.stringify(["zeros.internal.host.v1",process.platform,process.arch,...${JSON.stringify(files.map(([name]) => name))}.map(digest)]);
if (process.versions.node.split(".")[0] !== "24" || !verify(null, Buffer.from(manifest), key, Buffer.from("${signature}", "base64")))
  throw Error("Incompatible platform or damaged host");
require("./host.cjs");
`;
}
