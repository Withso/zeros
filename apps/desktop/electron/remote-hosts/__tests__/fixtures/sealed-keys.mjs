// Brings agent keys to one test run without anyone on the way being able to
// read them. The run makes a key pair in its own memory; whoever holds the
// keys encrypts them for that run only. Once the run ends, or after five
// minutes, nobody can open the file any more.
//
//   node sealed-keys.mjs <public half> <its check> <file to write> <agent>=<its key variable> …
//
// The variables are given by name, as in claude=MY_KEY. Nothing here prints a key.
import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const SEALED_FOR_MS = 5 * 60_000;
const raw = key => Buffer.from(key.export({ format: "jwk" }).x, "base64url");
const from = bytes => createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "X25519", x: bytes.toString("base64url") } });
/** What two people compare, so the file is surely made for that run. */
export const checkOf = publicHalf => createHash("sha256").update(publicHalf).digest("hex").slice(0, 12);
const secret = (privateKey, publicKey, to, by) => Buffer.from(hkdfSync("sha256", diffieHellman({ privateKey, publicKey }), Buffer.concat([to, by]), "zeros.test.sealed-keys.v1", 32));

export function seal(publicHalf, check, values, now = Date.now()) {
  const to = Buffer.from(publicHalf, "base64url");
  if (to.length !== 32 || checkOf(to) !== check) throw new Error("This public half doesn't have that check.");
  const { publicKey, privateKey } = generateKeyPairSync("x25519"), by = raw(publicKey), nonce = randomBytes(12), until = Buffer.from(String(now + SEALED_FOR_MS));
  const cipher = createCipheriv("aes-256-gcm", secret(privateKey, from(to), to, by), nonce).setAAD(until);
  const box = Buffer.concat([cipher.update(JSON.stringify(values)), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify([1, until.toString(), by.toString("base64url"), nonce.toString("base64url"), box.toString("base64url")]);
}

/** `publicHalf` and `check` to pass on, and `open`, which works once and only in this process. */
export function sealedFor() {
  let { publicKey, privateKey } = generateKeyPairSync("x25519");
  const to = raw(publicKey);
  return {
    publicHalf: to.toString("base64url"), check: checkOf(to),
    open(file, now = Date.now()) {
      const mine = privateKey;
      privateKey = null;
      const [version, until, by, nonce, box] = JSON.parse(file);
      if (!mine || version !== 1 || !(Number(until) > now) || Number(until) > now + SEALED_FOR_MS + 60_000) throw new Error("This file can't be opened any more.");
      const sender = Buffer.from(by, "base64url"), bytes = Buffer.from(box, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", secret(mine, from(sender), to, sender), Buffer.from(nonce, "base64url")).setAAD(Buffer.from(until)).setAuthTag(bytes.subarray(-16));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString());
    },
  };
}

/** Waits for the file, takes it away at once and opens it. */
export async function receiveSealed(file, waiting, limit = SEALED_FOR_MS) {
  for (const end = Date.now() + limit; !existsSync(file); await sleep(250)) if (Date.now() > end) throw new Error("No encrypted file came in five minutes.");
  await sleep(300);
  const text = readFileSync(file, "utf8");
  rmSync(file);
  return waiting.open(text);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [publicHalf, check, file, ...names] = process.argv.slice(2), keys = Object.fromEntries(names.map(name => name.split("=")).map(([agent, variable]) => [agent, process.env[variable]]));
  if (!names.length || !Object.values(keys).every(Boolean)) throw new Error("Name each agent with a variable that holds its key.");
  writeFileSync(file, seal(publicHalf, check, keys), { flag: "wx", mode: 0o600 });
  console.log("Encrypted, for the next five minutes.");
}
