// Signs a built release. It imports Node's own modules only, so that it can run where nothing else is installed.
import { createHash, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { signIndex } from "./standalone-index.mjs";

export const digest = data => createHash("sha256").update(data).digest("hex");
export function inventory(dir, names) {
  return names.map(name => {
    const data = readFileSync(join(dir, name));
    return { name, bytes: data.length, digest: digest(data) };
  });
}
const signer = (dir, key) => (name, contents) => {
  const payload = JSON.stringify(contents);
  const record = JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), key).toString("base64url") });
  writeFileSync(join(dir, name), record, { flag: "wx", mode: 0o600 });
  return digest(record);
};

/** What each version consists of. `files`: its program, `name`: what people call it. Returns the record's digest. */
export function signRelease(dir, { platform, arch, version, files, compatibility, name }, key) {
  const signed = signer(dir, key);
  const release = signed("release.json", ["zeros.internal.release.v1", platform, arch, version, inventory(dir, files)]);
  signed("update.json", ["zeros.internal.update.v1", release, compatibility]);
  if (name) signed("version.json", ["zeros.internal.version.v1", release, name]);
  return release;
}

/** What an installation keeps through every update: its own Node and launcher. Then the list of everything, which a computer without Node can check. */
export function signStandalone(dir, { platform, arch, release, files }, key) {
  signer(dir, key)("bootstrap.json", ["zeros.internal.bootstrap.v1", platform, arch, release, digest(readFileSync(join(dir, "manager.cjs"))), inventory(dir, files)]);
  signIndex(dir, key, arch, platform);
}
