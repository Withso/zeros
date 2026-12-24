// Internal, offline build. Supply the operator's Ed25519 signing key over stdin.
// The first executable's digest must reach the installer through a trusted channel.
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { join, resolve } from "node:path";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { build } from "esbuild";
import { builtPlace } from "./internal-release/place.mjs";
import { standaloneFiles } from "./internal-release/standalone.mjs";
import { signIndex } from "./internal-release/standalone-index.mjs";

const [revision, folder] = process.argv.slice(2);
const version = Number(revision);
const standalone = process.argv[4] === "--standalone";
if (process.argv.length !== (standalone ? 5 : 4) || !Number.isSafeInteger(version) || version < 1 || String(version) !== revision ||
    process.stdin.isTTY) throw Error("Supply a positive build number, a new folder, optional --standalone and a signing key on stdin.");
const bytes = readFileSync(0);
const key = createPrivateKey(bytes);
bytes.fill(0);
if (key.asymmetricKeyType !== "ed25519") throw Error("Expected an Ed25519 issuer");
const issuer = createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64");
const dir = resolve(folder);
const digest = data => createHash("sha256").update(data).digest("hex");
// What people call this build. Only the build itself and a file of its own say it: installed updaters read release.json strictly.
const name = process.env.ZEROS_BUILD_NAME ?? "";
if (name && !/^[0-9A-Za-z][0-9A-Za-z .+-]{0,31}$/.test(name)) throw Error("ZEROS_BUILD_NAME is a version such as 0.4.1.");
execFileSync(process.execPath, ["scripts/build-internal-host.mjs", dir], { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, ZEROS_BUILD_NAME: name } });
const files = readdirSync(dir).sort().map(name => {
  const data = readFileSync(join(dir, name));
  return { name, bytes: data.length, digest: digest(data) };
});
function signed(name, contents) {
  const payload = JSON.stringify(contents);
  const signature = sign(null, Buffer.from(payload), key).toString("base64url");
  const record = JSON.stringify({ payload, signature });
  writeFileSync(join(dir, name), record, { flag: "wx", mode: 0o600 });
  return digest(record);
}
const releaseHash = signed("release.json", ["zeros.internal.release.v1", process.platform, process.arch, version, files]);
const compatibility = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "scripts/internal-release/compatibility.ts"], { encoding: "utf8" }));
signed("update.json", ["zeros.internal.update.v1", releaseHash, compatibility]);
if (name) signed("version.json", ["zeros.internal.version.v1", releaseHash, name]);
const result = await build({
  entryPoints: ["apps/desktop/electron/remote-hosts/internal-installer.ts"], bundle: true, write: false,
  platform: "node", target: "node24", format: "cjs", minify: true,
  define: { __ZEROS_INTERNAL_ISSUER__: JSON.stringify(issuer), __ZEROS_INTERNAL_STANDALONE__: String(standalone), __ZEROS_CLI_PLACE__: JSON.stringify(builtPlace()), "import.meta.url": "entryUrl" },
  banner: { js: 'const entryUrl = require("node:url").pathToFileURL(__filename).href;' },
});
const manager = result.outputFiles[0].contents;
writeFileSync(join(dir, "manager.cjs"), manager, { mode: 0o700, flag: "wx" });
if (standalone) {
  const { install, files } = standaloneFiles(dir, releaseHash, digest(manager), digest);
  signed("bootstrap.json", ["zeros.internal.bootstrap.v1", process.platform, process.arch, releaseHash, digest(manager), files]);
  signIndex(dir, key);
  console.log("Standalone installer SHA-256", digest(install));
} else console.log("Internal installer SHA-256", digest(manager));
