// Makes the two keys for Zeros' packages in Production, on a Mac: `node scripts/packages/make-keys.mjs`.
// It needs Node and nothing else, loads nothing and sends nothing. No private key is shown, or in the arguments of any program.
import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const NAME = "zeros-spare-key.pem", FILE = join(homedir(), NAME);
const stop = message => { console.error(message); process.exit(1); };
if (process.platform !== "darwin") stop("This is for a Mac.");
if (!process.stdin.isTTY || !process.stdout.isTTY) stop("Please start it in the Terminal, by itself.");
if (readdirSync(homedir()).includes(NAME)) stop(`Nothing was made: ${FILE} is there from an earlier start.
If you saved the first key on GitHub then, put this file into your password manager and delete it here.
If not, delete it and start again.`);

/** On this Mac only, and marked as a password: it goes to no other device, and a list of what was copied leaves it out. */
const PUT = `ObjC.import("AppKit");
const text = $.NSString.alloc.initWithDataEncoding($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile, 4), board = $.NSPasteboard.generalPasteboard;
board.prepareForNewContentsWithOptions(1);
if (!board.setStringForType(text, "public.utf8-plain-text") || !board.setStringForType("", "org.nspasteboard.ConcealedType")) throw Error("clipboard");
board.changeCount;`;
/** Only while nobody has copied anything else since. */
const CLEAR = `ObjC.import("AppKit");
function run([count]) { const board = $.NSPasteboard.generalPasteboard; if (String(board.changeCount) === count) board.clearContents; }`;
const script = (text, args = [], input = "") => execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", text, ...args], { input, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }).trim();
let copied = null;
function clear() { if (copied !== null) try { script(CLEAR, [copied]); } catch { console.error("A key may still be on the clipboard. Please copy something else now."); } copied = null; }

function pair() {
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
  return { pem, open: publicHalf(pem) };
}
/** As install.sh has it, out of the private key as somebody will read it later. */
function publicHalf(pem) {
  const key = createPrivateKey(pem), test = Buffer.from("zeros");
  if (key.asymmetricKeyType !== "ed25519" || !verify(null, test, createPublicKey(key), sign(null, test, key))) stop("This key doesn't work. Please start again.");
  return Buffer.concat([Buffer.from("\0\0\0\x0bssh-ed25519\0\0\0 ", "latin1"), Buffer.from(createPublicKey(key).export({ format: "jwk" }).x, "base64url")]).toString("base64");
}

const input = createInterface({ input: process.stdin, output: process.stdout });
let made = false;
input.on("close", () => {
  clear();
  if (made === "done") return;
  console.log(made ? `\nStopped. The second key is still in ${FILE}. Put it into your password manager, then delete it here.` : "\nStopped. Neither key counts: start again from the beginning, which makes two new ones.");
  process.exit(1);
});
for (const signal of ["SIGHUP", "SIGTERM"]) process.on(signal, () => input.close());
const ask = question => new Promise(answer => input.question(question, said => answer(said.trim().toLowerCase())));

const first = pair(), second = pair();
const halves = `key    ${first.open}\nspare  ${second.open}`;
console.log(`Two keys for Zeros' packages. Nothing secret is shown here. Their public halves:\n\n${halves}\n`);

console.log(`1 of 2. The first key is on the clipboard now, on this Mac only.
   On GitHub: Settings, Environments, production, "Add environment secret".
   Name: ZEROS_PACKAGES_SIGNING_KEY. Paste the key as its value and save it.`);
do { try { copied = script(PUT, [], first.pem); } catch { stop("The clipboard doesn't work here. Nothing was kept."); } }
while (await ask("   Press Enter when it's saved. To copy it once more: c and Enter. ") === "c");
clear();

try {
  writeFileSync(FILE, second.pem, { flag: "wx", mode: 0o600 });
  if (publicHalf(readFileSync(FILE, "utf8")) !== second.open) throw Error();
} catch { stop(`\n${FILE} couldn't be written. Neither key counts: delete that file if it's there, and start again from the beginning.`); }
made = true;
// Out of Time Machine's backups for as long as it's here.
try { execFileSync("/usr/bin/tmutil", ["addexclusion", FILE], { stdio: "ignore" }); } catch { /* it stays only for a moment */ }
console.log(`
2 of 2. The second key is a file: ${FILE}
   Finder shows it. Put it into your password manager as a file, and look there once whether it's in.
   Does yours take no files? Then c and Enter copies it, and you paste it there as a note.`);
try { execFileSync("/usr/bin/open", ["-R", FILE], { stdio: "ignore" }); } catch { /* its place is named above */ }
for (let said; said !== "stored"; ) {
  said = await ask(`   Type "stored" and Enter when it's there. The file here is deleted then. `);
  if (said === "c") try { copied = script(PUT, [], second.pem); } catch { console.log("   The clipboard doesn't work here. Please use the file."); }
}
clear();
rmSync(FILE);
made = "done";
input.close();

execFileSync("/usr/bin/pbcopy", { input: halves + "\n" });
console.log(`\nDone. The two public halves are on the clipboard now. They aren't secret: paste them into the chat.`);
