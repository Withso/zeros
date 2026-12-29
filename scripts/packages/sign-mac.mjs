// Puts Zeros' own signature on the programs in a Mac package: `node scripts/packages/sign-mac.mjs <build>`, in a job of its own
// between build.mjs and sign.mjs. The certificate comes as CSC_LINK and its password as CSC_KEY_PASSWORD. It imports Node's own
// modules only, loads nothing and starts nothing of the build. Production's programs are checked by Apple as well, with APPLE_ID and
// APPLE_APP_SPECIFIC_PASSWORD, and it ends red if Apple refuses them. `--ad-hoc` takes no certificate: for a try of the rights alone.
// `--try <build>` starts the signed Node with the parts that others wrote, in a step that has no secret.
import { addExchangeList } from "../internal-release/exchange-files.mjs";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostLauncher } from "../internal-release/host-launcher.mjs";
import { startFile } from "../internal-release/standalone.mjs";
import { digest, inventory } from "../internal-release/sign.mjs";

/** Who signs Node for the Mac. Only theirs gets our name. */
const NODE_TEAM = "HX7739G8FX";
export const IDENTIFIER = "build.zeros.host";
const ENTITLEMENTS = fileURLToPath(new URL("mac-entitlements.plist", import.meta.url));

const PROGRAMS = ["node", "pty.node", "spawn-helper", "sqlite.node"];
/** For one processor, 64 or 32 bit, or for several at once. */
const HEADS = ["cffaedfe", "cefaedfe", "cafebabe", "cafebabf"];

/** Everything in it that macOS runs or loads. Another one than we know, or one of them gone or of another kind, would go out unsigned. */
export function programsIn(dir) {
  const found = readdirSync(dir).sort().filter(name => {
    const fd = openSync(join(dir, name), "r"), head = Buffer.alloc(4);
    try { return readSync(fd, head) === 4 && HEADS.includes(head.toString("hex")); } finally { closeSync(fd); }
  });
  if (JSON.stringify(found) !== JSON.stringify(PROGRAMS)) throw Error(`The programs for the Mac are ${found.join(", ")}. Expected ${PROGRAMS.join(", ")}.`);
  return found;
}

/** The first one of ours that is valid now, among whatever else the certificate's file holds. */
export function identityIn(said) {
  const found = /^ *\d+\) ([0-9A-F]{40}) "Developer ID Application: .+ \(([A-Z0-9]{10})\)"$/m.exec(said);
  if (!found) throw Error("The certificate has no Developer ID Application that is valid now.");
  return { identity: found[1], team: found[2] };
}

/** Apple's server for the time stamp is away now and then. */
export function again(step, pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), waits = [15_000, 60_000]) {
  for (const wait of waits) try { return step(); } catch { pause(wait); }
  return step();
}

/** The version's program, the start file and the build's own list know each file by its fingerprint, and a signature changes the file. */
export function renewed(root) {
  const dir = join(root, "files"), at = join(root, "facts.json"), facts = JSON.parse(readFileSync(at, "utf8"));
  const names = readdirSync(dir).sort();
  if (JSON.stringify(names) !== JSON.stringify(facts.inventory.map(({ name }) => name))) throw Error("The build has other files than it says.");
  const start = join(dir, "zeros"), hash = name => digest(readFileSync(join(dir, name)));
  const beside = facts.files.filter(name => name !== "zeros.cjs" && name !== "LICENSES.txt");
  writeFileSync(join(dir, "zeros.cjs"), hostLauncher(facts.platform, facts.arch, beside.map(name => [name, hash(name)])));
  writeFileSync(start, startFile(facts.platform, hash("node"), hash("manager.cjs")));
  chmodSync(start, 0o700);
  addExchangeList(dir, facts.platform, facts.exchange);
  writeFileSync(at, JSON.stringify({ ...facts, inventory: inventory(dir, names) }));
}

const run = (file, args, options = {}) => execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
const signedBy = file => /^TeamIdentifier=(.+)$/m.exec(execFileSync("/bin/sh", ["-c", 'exec /usr/bin/codesign -dv --verbose=2 "$1" 2>&1', "sh", file], { encoding: "utf8" }))?.[1];

/** A keychain for this one step. Neither the password nor the certificate is in any program's arguments. */
function certificate(folder, { CSC_LINK: link, CSC_KEY_PASSWORD: password }) {
  if (!link || !password) throw Error("The certificate for the Mac is missing: CSC_LINK, CSC_KEY_PASSWORD.");
  const [store, key, keychain] = ["certificate.p12", "certificate.pem", "sign.keychain-db"].map(name => join(folder, name));
  writeFileSync(store, Buffer.from(link.replace(/^data:.*;base64,/, ""), "base64"), { mode: 0o600 });
  try { run("/usr/bin/openssl", ["pkcs12", "-in", store, "-nodes", "-passin", "env:PASSWORD", "-out", key], { env: { PASSWORD: password } }); }
  catch { throw Error("The certificate for the Mac can't be read with this password."); }
  run("/usr/bin/security", ["create-keychain", "-p", "", keychain]);
  run("/usr/bin/security", ["unlock-keychain", "-p", "", keychain]);
  // codesign looks for the key only in the keychains on this list. Deleting this one takes it off again.
  const others = [...run("/usr/bin/security", ["list-keychains", "-d", "user"]).matchAll(/"([^"]+)"/g)].map(([, name]) => name);
  run("/usr/bin/security", ["list-keychains", "-d", "user", "-s", keychain, ...others]);
  run("/usr/bin/security", ["import", key, "-k", keychain, "-f", "pemseq", "-T", "/usr/bin/codesign"]);
  run("/usr/bin/security", ["set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", "", keychain]);
  return { ...identityIn(run("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning", keychain])), keychain };
}

/** What Apple's program says at its end, once for each step before. */
export const accepted = said => [...said.matchAll(/^\s*status: (.+?)\s*$/gm)].at(-1)?.[1] === "Accepted";
const ASK = `set timeout 2700
spawn -noecho /usr/bin/xcrun notarytool submit $env(PACK) --apple-id $env(APPLE) --team-id $env(TEAM) --wait
expect {
  -re {[Pp]assword[^:]*:} { send -- "$env(PASSWORD)\\r" }
  eof { exit 3 }
  timeout { exec kill -9 [exp_pid]; exit 4 }
}
expect { eof {} timeout { exec kill -9 [exp_pid]; exit 4 } }
exit [lindex [wait] 3]`;

/** Only Production's programs go to Apple, as only its app does. Without the account none of them goes out. */
export function appleAccount(place, { APPLE_ID: id, APPLE_APP_SPECIFIC_PASSWORD: password }) {
  if (place !== "production") return null;
  if (!id || !password) throw Error("The account for Apple's check is missing: APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD.");
  return { id, password };
}

/**
 * Apple keeps the answer for exactly these programs. A Mac asks for it when it starts one that came from the internet, or where
 * its company allows nothing else. notarytool asks for the password by itself, so it isn't in any program's arguments.
 */
function checkedByApple(folder, dir, names, team, { id, password }) {
  const pack = join(folder, "programs.zip");
  run("/usr/bin/zip", ["-q", "-X", "-j", pack, ...names.map(name => join(dir, name))]);
  let said;
  try { said = run("/usr/bin/expect", ["-c", ASK], { env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME, PACK: pack, APPLE: id, TEAM: team, PASSWORD: password } }); }
  // Only its last word: the rest names the account.
  catch (error) { throw Error(`Apple's check couldn't be made. ${/^Error: .*$/m.exec(error.stdout ?? "")?.[0].trim() ?? "No answer."}`); }
  if (!accepted(said)) throw Error("Apple didn't accept the programs.");
}

function sign(root, adHoc) {
  const dir = join(root, "files"), facts = JSON.parse(readFileSync(join(root, "facts.json"), "utf8")), node = join(dir, "node");
  if (facts.platform !== "darwin") throw Error("Only a Mac package has this signature.");
  if (JSON.stringify(inventory(dir, readdirSync(dir).sort())) !== JSON.stringify(facts.inventory)) throw Error("The build changed on its way.");
  run("/usr/bin/codesign", ["--verify", "--strict", node]);
  if (signedBy(node) !== NODE_TEAM) throw Error("This Node isn't the one of its makers.");
  const apple = adHoc ? null : appleAccount(facts.place, process.env), folder = mkdtempSync(join(tmpdir(), "zeros-sign-"));
  let own;
  try {
    own = adHoc ? { identity: "-" } : certificate(folder, process.env);
    for (const name of programsIn(dir)) {
      const file = join(dir, name);
      again(() => run("/usr/bin/codesign", ["--force", "--options", "runtime", ...(own.keychain ? ["--timestamp", "--keychain", own.keychain] : []), "--sign", own.identity,
        ...(name === "node" ? ["--identifier", IDENTIFIER, "--entitlements", ENTITLEMENTS] : ["--identifier", `${IDENTIFIER}.${name}`]), file]));
      run("/usr/bin/codesign", ["--verify", "--strict", file]);
      if (own.team && signedBy(file) !== own.team) throw Error(`${name} doesn't have our signature.`);
    }
    if (apple) checkedByApple(folder, dir, programsIn(dir), own.team, apple);
  } finally {
    try { if (own?.keychain) run("/usr/bin/security", ["delete-keychain", own.keychain]); } finally { rmSync(folder, { recursive: true, force: true }); }
  }
  renewed(root);
  console.log(`Signed ${programsIn(dir).join(", ")}${own.team ? ` for team ${own.team}` : " without a certificate"}${apple ? ", checked by Apple" : ""}`);
}

/** With the new rights it still starts, makes code while it runs and loads both native parts. */
function start(root) {
  const dir = join(root, "files"), node = join(dir, "node");
  // A build loses this on its way between two jobs.
  chmodSync(node, 0o700);
  const said = run(node, ["--no-global-search-paths", "-e", `
    const wasm = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0,1,7,1,96,2,127,127,1,127,3,2,1,0,7,7,1,3,97,100,100,0,0,10,9,1,7,0,32,0,32,1,106,11])));
    let sum = 0; for (let i = 0; i < 3e6; i++) sum = wasm.exports.add(sum, i % 7);
    for (const name of ["sqlite.node", "pty.node"]) { const part = { exports: {} }; process.dlopen(part, require("path").join(process.argv[1], name)); if (!Object.keys(part.exports).length) throw Error(name); }
    console.log("works", sum);`, dir], { env: {} });
  if (said !== "works 8999994\n") throw Error("The signed Node doesn't work.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [folder, option, extra] = process.argv.slice(2).sort((a, b) => Number(a.startsWith("--")) - Number(b.startsWith("--")));
  if (!folder || (option && !["--ad-hoc", "--try"].includes(option)) || extra || process.platform !== "darwin") throw Error("Expected <build>, --ad-hoc <build> or --try <build>, on a Mac.");
  if (option === "--try") start(resolve(folder));
  else sign(resolve(folder), option === "--ad-hoc");
}
