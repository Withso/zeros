// Internal, offline build. Supply the operator's Ed25519 signing key over stdin.
// The manager's own digest must reach the installer through a trusted channel.
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { join, resolve } from "node:path";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { build } from "esbuild";

const [revision, folder] = process.argv.slice(2);
const version = Number(revision);
if (process.argv.length !== 4 || !Number.isSafeInteger(version) || version < 1 || String(version) !== revision ||
    process.stdin.isTTY) throw Error("Supply a positive build number, a new folder and a signing key on stdin.");
const bytes = readFileSync(0);
const key = createPrivateKey(bytes);
bytes.fill(0);
if (key.asymmetricKeyType !== "ed25519") throw Error("Expected an Ed25519 issuer");
const issuer = createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64");
const dir = resolve(folder);
const digest = data => createHash("sha256").update(data).digest("hex");
execFileSync(process.execPath, ["scripts/build-internal-host.mjs", dir], { stdio: ["ignore", "ignore", "inherit"] });
const files = readdirSync(dir).sort().map(name => {
  const data = readFileSync(join(dir, name));
  return { name, bytes: data.length, digest: digest(data) };
});
const payload = JSON.stringify(["zeros.internal.release.v1", process.platform, process.arch, version, files]);
const signature = sign(null, Buffer.from(payload), key).toString("base64url");
writeFileSync(join(dir, "release.json"), JSON.stringify({ payload, signature }), { flag: "wx", mode: 0o600 });
const result = await build({
  entryPoints: ["apps/desktop/electron/remote-hosts/internal-installer.ts"], bundle: true, write: false,
  platform: "node", target: "node24", format: "cjs", minify: true,
  define: { __ZEROS_INTERNAL_ISSUER__: JSON.stringify(issuer), "import.meta.url": "entryUrl" },
  banner: { js: 'const entryUrl = require("node:url").pathToFileURL(__filename).href;' },
});
const manager = result.outputFiles[0].contents;
writeFileSync(join(dir, "manager.cjs"), manager, { mode: 0o700, flag: "wx" });
console.log("Internal installer SHA-256", digest(manager));
