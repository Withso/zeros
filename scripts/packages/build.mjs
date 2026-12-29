// One system's public package, without the key: `node scripts/packages/build.mjs <version> <new folder>`. Writes `files/`
// and `facts.json`, which say what was built from which commit. sign.mjs takes it from there.
import { addExchangeList } from "../internal-release/exchange-files.mjs";
import { execFileSync } from "node:child_process";
import { createPublicKey } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { builtPlace } from "../internal-release/place.mjs";
import { digest, inventory, issuerList, startOf } from "../internal-release/sign.mjs";
import { standaloneFiles } from "../internal-release/standalone.mjs";
import { bundledFolders, bundledPackages, licenseTexts } from "./licenses.mjs";
import { checkNative } from "./native.mjs";
import { publicKeys, SYSTEMS } from "./packages.mjs";

const [revision, folder, extra] = process.argv.slice(2), version = Number(revision), system = `${process.platform}-${process.arch}`;
const name = process.env.ZEROS_BUILD_NAME ?? "", place = builtPlace();
if (!Number.isSafeInteger(version) || version < 1 || String(version) !== revision || !folder || extra) throw Error("Expected <version> <new folder>.");
if (!SYSTEMS.includes(system)) throw Error(`There is no package for ${system}.`);
if (!place) throw Error("Name the channel in ZEROS_PACKAGE_CHANNEL.");
if (!/^[0-9A-Za-z][0-9A-Za-z .+-]{0,31}$/.test(name)) throw Error("ZEROS_BUILD_NAME is the version people read, such as 0.4.1-alpha.7.");
if (Object.keys(process.env).some(key => /^ZEROS_INTERNAL_/.test(key))) throw Error("A public package takes no internal setting.");
const issuer = issuerList(publicKeys(place.place).map(key => createPublicKey({ key, format: "jwk" })));

const out = resolve(folder), dir = join(out, "files"), inputs = join(out, "inputs.json");
mkdirSync(out, { mode: 0o700 });
execFileSync(process.execPath, ["scripts/build-internal-host.mjs", dir], { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, ZEROS_BUNDLE_INPUTS: inputs } });
const manager = await build({
  entryPoints: ["apps/desktop/electron/remote-hosts/internal-installer.ts"], bundle: true, write: false, metafile: true,
  platform: "node", target: "node24", format: "cjs", minify: true,
  define: { __ZEROS_INTERNAL_ISSUER__: JSON.stringify(issuer), __ZEROS_INTERNAL_STANDALONE__: "true", __ZEROS_CLI_PLACE__: JSON.stringify(place), "import.meta.url": "entryUrl" },
  banner: { js: 'const entryUrl = require("node:url").pathToFileURL(__filename).href;' },
});
const bundled = [...JSON.parse(readFileSync(inputs, "utf8")), ...Object.keys(manager.metafile.inputs)];
writeFileSync(join(dir, "LICENSES.txt"), licenseTexts(bundledPackages(bundled), bundledFolders(bundled)), { flag: "wx", mode: 0o600 });
const files = readdirSync(dir).sort();
if (process.platform === "linux") for (const file of files.filter(file => file.endsWith(".node"))) checkNative(file, readFileSync(join(dir, file)));
writeFileSync(join(dir, "manager.cjs"), manager.outputFiles[0].contents, { flag: "wx", mode: 0o700 });
// Its launcher for a folder somebody carried over by hand isn't part of a public package.
const standalone = standaloneFiles(dir, null, digest(manager.outputFiles[0].contents), digest).files.map(file => file.name);
const exchange = process.env.ZEROS_PACKAGE_EXCHANGE === "1";
addExchangeList(dir, process.platform, exchange);
const compatibility = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "scripts/internal-release/compatibility.ts"], { encoding: "utf8" }));
const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
writeFileSync(join(out, "facts.json"), JSON.stringify({ platform: process.platform, arch: process.arch, commit, run: process.env.GITHUB_RUN_ID ?? "", place: place.place, version, name, compatibility,
  files, start: startOf(dir, files), standalone, ...(exchange && { exchange }), inventory: inventory(dir, readdirSync(dir).sort()) }), { flag: "wx" });
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Built ${name} (${version}) for ${system} from ${commit}\n`);
console.log(`Built ${system}, version ${version}`);
