// The one step with the key, which it reads from stdin: `node scripts/packages/sign.mjs <folder with a build of each
// system> <new folder>`. Two keys, one after the other, both sign: while one takes over from the other. It imports Node's own modules only and can't publish. publish.mjs takes the result.
import { createPrivateKey, createPublicKey } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inventory, signRelease, signStandalone } from "../internal-release/sign.mjs";
import { channelOf, formOf, listName, publicKeys, SYSTEMS } from "./packages.mjs";

/** `keys`: one, or two while one takes over from the other. `commit`, `run`: this run's own. A build from any other isn't signed. */
export function signPackages(from, to, keys, { commit, run, channel = channelOf(), trusted = publicKeys(channel) }) {
  if (!keys.length || keys.some(key => key.asymmetricKeyType !== "ed25519")) throw Error("ZEROS_PACKAGES_SIGNING_KEY isn't an Ed25519 key.");
  if (!keys.every(key => trusted.some(({ x }) => createPublicKey(key).export({ format: "jwk" }).x === x)))
    throw Error("ZEROS_PACKAGES_SIGNING_KEY doesn't belong to a public key in install.sh. Nothing was signed, and packages that are out stay valid. Put the first key back.");
  const builds = SYSTEMS.map(system => {
    const root = join(from, system), dir = join(root, "files"), facts = JSON.parse(readFileSync(join(root, "facts.json"), "utf8"));
    if (`${facts.platform}-${facts.arch}` !== system) throw Error(`The build for ${system} is one for another system.`);
    if (!commit || !run || facts.commit !== commit || facts.run !== run) throw Error(`The build for ${system} isn't from this run and commit.`);
    if (JSON.stringify(inventory(dir, readdirSync(dir).sort())) !== JSON.stringify(facts.inventory)) throw Error(`The build for ${system} changed on its way.`);
    return { system, dir, facts };
  });
  if (new Set(builds.map(({ facts }) => JSON.stringify([facts.version, facts.name, facts.place]))).size !== 1) throw Error("The builds have different versions.");
  if (builds[0].facts.place !== channel) throw Error(`These builds aren't for ${channel}.`);
  mkdirSync(to, { mode: 0o700 });
  for (const { system, dir, facts } of builds) {
    const { platform, arch, version, name, compatibility, files, start, standalone } = facts, form = formOf(facts.place, system);
    const release = signRelease(dir, { platform, arch, version, name, compatibility, files, start, form }, ...keys);
    signStandalone(dir, { platform, arch, release, files: standalone, form }, ...keys);
    const index = readFileSync(join(dir, "index"), "utf8");
    for (const line of index.trimEnd().split("\n").slice(1)) {
      const [digest, , file] = line.split(" ");
      if (!existsSync(join(to, digest))) copyFileSync(join(dir, file), join(to, digest));
    }
    writeFileSync(join(to, listName(system)), index + readFileSync(join(dir, "index.sig"), "utf8"), { flag: "wx" });
  }
  const { version, name } = builds[0].facts;
  writeFileSync(join(to, "version.json"), JSON.stringify({ version, name, commit }), { flag: "wx" });
  return { version, name };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [from, to, extra] = process.argv.slice(2), bytes = readFileSync(0);
  let keys;
  try { keys = bytes.toString("latin1").match(/-----BEGIN[^-]+-----[^-]+-----END[^-]+-----/g).map(key => createPrivateKey(key)); } catch { throw Error("ZEROS_PACKAGES_SIGNING_KEY is missing or damaged."); } finally { bytes.fill(0); }
  if (from === "--show") for (const key of keys) console.log("ssh-ed25519 " + Buffer.concat([Buffer.from("\0\0\0\x0bssh-ed25519\0\0\0 ", "latin1"), Buffer.from(createPublicKey(key).export({ format: "jwk" }).x, "base64url")]).toString("base64"));
  else {
    if (!from || !to || extra) throw Error("Expected <builds> <new folder>, or --show for the public key.");
    const { version, name } = signPackages(resolve(from), resolve(to), keys, { commit: process.env.GITHUB_SHA, run: process.env.GITHUB_RUN_ID });
    console.log(`Signed ${name} (${version}) for ${SYSTEMS.join(", ")}`);
  }
}
