// A checkout's own package for this system, as a release has it: `node scripts/packages/try-own.mjs <new folder>`. For CI only:
// it puts the public half of a key that is gone afterwards into this checkout's install files. try.sh and try.ps1 take the folder. ZEROS_PACKAGE_CHANNEL can name Production.
import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { signRelease, signStandalone } from "../internal-release/sign.mjs";
import { SIGN_IN } from "../internal-release/place.mjs";
import { channelOf, CHANNELS, formOf, listName, SYSTEMS } from "./packages.mjs";

const [folder, extra] = process.argv.slice(2), system = `${process.platform}-${process.arch}`;
if (process.env.CI !== "true" || !folder || extra || !SYSTEMS.includes(system)) throw Error("Expected <new folder>, in CI, on a system with a package.");
const { privateKey: key } = generateKeyPairSync("ed25519"), to = resolve(folder), built = join(to, "built"), dir = join(built, "files"), signed = join(to, "signed");
const ssh = Buffer.concat([Buffer.from("\0\0\0\x0bssh-ed25519\0\0\0 ", "latin1"), Buffer.from(createPublicKey(key).export({ format: "jwk" }).x, "base64url")]).toString("base64");
const channel = channelOf({ ZEROS_PACKAGE_CHANNEL: "alpha", ...process.env });
for (const [file, line] of [["install.sh", /^( {2}key=)[A-Za-z0-9+/]*/m], ["install.ps1", /^( {2}\$key = ')[A-Za-z0-9+/]*/m]]) {
  const at = CHANNELS[channel].scripts + file, text = readFileSync(at, "utf8");
  if (!line.test(text)) throw Error(`${at} has no place for a key.`);
  writeFileSync(at, text.replace(line, `$1${ssh}`));
}
mkdirSync(to);
mkdirSync(signed);
const client = "client_TRY", signIn = SIGN_IN[channel], api = channel === "alpha" ? "https://api-alpha.zeros.build" : "https://api.zeros.build";
execFileSync(process.execPath, ["scripts/packages/build.mjs", "1", built], { stdio: "inherit", env: { ...process.env, ZEROS_PACKAGE_CHANNEL: channel, ZEROS_BUILD_NAME: "0.0.0-try.1",
  VITE_CONTROL_PLANE_URL: api, AUTH_AUDIENCE: api, AUTH_DESKTOP_CLIENT_ID: client, AUTH_ISSUER: `${signIn}/user_management/${client}`, AUTH_JWKS_URL: `${signIn}/sso/jwks/${client}` } });
const { platform, arch, version, name, compatibility, files, start, standalone, place } = JSON.parse(readFileSync(join(built, "facts.json"), "utf8"));
const form = formOf(place, system), release = signRelease(dir, { platform, arch, version, name, compatibility, files, start, form }, key);
signStandalone(dir, { platform, arch, release, files: standalone, form }, key);
const index = readFileSync(join(dir, "index"), "utf8");
for (const line of index.trimEnd().split("\n").slice(1)) { const [digest, , file] = line.split(" "); copyFileSync(join(dir, file), join(signed, digest)); }
writeFileSync(join(signed, listName(system)), index + readFileSync(join(dir, "index.sig"), "utf8"));
console.log(`Signed ${name} for ${system} with a key of its own`);
