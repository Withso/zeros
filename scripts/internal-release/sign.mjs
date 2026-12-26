// Signs a built release. It imports Node's own modules only, so that it can run where nothing else is installed.
import { createHash, createPublicKey, sign } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { signIndex } from "./standalone-index.mjs";

export const digest = data => createHash("sha256").update(data).digest("hex");
export function inventory(dir, names) {
  return names.map(name => {
    const data = readFileSync(join(dir, name));
    return { name, bytes: data.length, digest: digest(data) };
  });
}
/** Those of a version's files that can be started, as the build made them. `zeros.cjs` is only ever given to Node. */
export const startOf = (dir, files) => files.filter(name => name !== "zeros.cjs" && (process.platform === "win32" ? name.endsWith(".exe") : statSync(join(dir, name)).mode & 0o100));
/** Public keys as the program gets them built in. */
export const issuerList = keys => keys.map(key => key.export({ type: "spki", format: "der" }).toString("base64")).join(" ");
const write = (dir, name, record) => { writeFileSync(join(dir, name), record, { flag: "wx", mode: 0o600 }); return digest(record); };
const signature = (payload, key) => sign(null, Buffer.from(payload), key).toString("base64url");
const older = (dir, key) => (name, contents) => { const payload = JSON.stringify(contents); return write(dir, name, JSON.stringify({ payload, signature: signature(payload, key) })); };
/** A list of signatures, each with the start of its key's fingerprint: a program takes the record if it knows one of them. */
const newer = (dir, keys) => (name, ...contents) => {
  const payload = JSON.stringify(contents), id = key => digest(createPublicKey(key).export({ type: "spki", format: "der" })).slice(0, 16);
  return write(dir, name, JSON.stringify({ payload, signatures: keys.map(key => ({ key: id(key), signature: signature(payload, key) })) }));
};

/**
 * What each version consists of. `files`: its program, `start`: those of them that can be started, `name`: what people call it.
 * `form`: 1 is what every program reads, 2 what the ones from Production's first package on read too. The first of `keys` signs
 * form 1, which has room for one signature. Returns the record's digest.
 */
export function signRelease(dir, { platform, arch, version, files, start = [], compatibility, name, form = 1 }, ...keys) {
  if (form === 2) {
    const { protocol: _, ...works } = compatibility;
    return newer(dir, keys)("release.json", "zeros.host.release.v2", { platform, arch, version, files: startable(inventory(dir, files), start), compatibility: works, ...(name && { title: name }) });
  }
  const signed = older(dir, keys[0]);
  const release = signed("release.json", ["zeros.internal.release.v1", platform, arch, version, inventory(dir, files)]);
  signed("update.json", ["zeros.internal.update.v1", release, compatibility]);
  if (name) signed("version.json", ["zeros.internal.version.v1", release, name]);
  return release;
}
const startable = (files, start) => files.map(file => start.includes(file.name) ? { ...file, start: true } : file);

/** What an installation keeps through every update: its own Node and launcher. Then the list of everything, which a computer without Node can check. */
export function signStandalone(dir, { platform, arch, release, files, form = 1 }, ...keys) {
  const program = readFileSync(join(dir, "manager.cjs"));
  if (form === 2) newer(dir, keys)("bootstrap.json", "zeros.host.bootstrap.v2", { platform, arch,
    files: startable([{ name: "zeros.cjs", bytes: program.length, digest: digest(program) }, ...inventory(dir, files)], ["zeros.cjs", ...files.filter(name => name !== "NODE-LICENSE")]) });
  else older(dir, keys[0])("bootstrap.json", ["zeros.internal.bootstrap.v1", platform, arch, release, digest(program), inventory(dir, files)]);
  signIndex(dir, keys[0], arch, platform);
}
