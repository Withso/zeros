// Production's install.sh and install.ps1, which the website serves, from Alpha's: `node scripts/packages/installers.mjs` writes them
// anew. They differ in their words, in where they load from and in the key. The key stays the one that Production's install.sh has.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PACKAGES } from "../internal-release/place.mjs";
import { CHANNELS } from "./packages.mjs";

export const INSTALLERS = ["install.sh", "install.ps1"];
const at = (channel, file) => fileURLToPath(new URL(`../../${CHANNELS[channel].scripts}${file}`, import.meta.url));

/** Each word has to be there, or the two would drift apart without anybody noticing. */
function swapped(text, pairs) {
  for (const [from, to] of pairs) {
    if (!text.includes(from)) throw Error(`Alpha's script no longer says ${from}`);
    text = text.replaceAll(from, to);
  }
  return text;
}

/** `keys`: Production's own `key` and `spare`, as its install.sh writes them. */
export function production(file, alpha, keys) {
  const text = swapped(alpha, [[CHANNELS.alpha.from, CHANNELS.production.from], [PACKAGES.alpha.slice(0, -1), PACKAGES.production.slice(0, -1)], ["Zeros Alpha", "Zeros"], [".local-zeros-alpha", ".local-zeros"], [" Alpha has none.", ""]]);
  const [line, quote] = file === "install.sh" ? [name => new RegExp(`^( {2}${name}=)[^ \\n]*`, "m"), ""] : [name => new RegExp(`^( {2}\\$${name} = )'[^'\\n]*'`, "m"), "'"];
  return Object.entries(keys).reduce((done, [name, value]) => done.replace(line(name), (_, before) => `${before}${quote}${value}${quote}`), text);
}
export const keyLines = text => Object.fromEntries(["key", "spare"].map(name => [name, new RegExp(`^ {2}${name}=([A-Za-z0-9+/]*)`, "m").exec(text)?.[1] ?? ""]));

/** Both files as they should be. */
export function installers(read = (channel, file) => readFileSync(at(channel, file), "utf8")) {
  let keys = { key: "", spare: "" };
  try { keys = keyLines(read("production", "install.sh")); } catch (error) { if (error.code !== "ENOENT") throw error; }
  return INSTALLERS.map(file => [file, production(file, read("alpha", file), keys)]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) for (const [file, text] of installers()) writeFileSync(at("production", file), text);
