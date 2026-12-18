// Development driver only. The account login and provider logins are never
// part of the startup material. A missing platform key never mints a new one.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import {
  aesSealing, createKeychainKey, deleteKeychainKey, keychainKeyDigest, keychainSealing,
  newKeychainKey, systemSecurity,
} from "./sealing";

const sealed = z.base64().max(4096);
export const StartupKey = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("manual"), salt: z.hex().length(32), sealed }),
  z.strictObject({ kind: z.literal("dpapi"), sealed }),
  z.strictObject({ kind: z.literal("keychain"), account: z.uuid(), digest: z.hex().length(64), sealed }),
]);
type Entry = z.infer<typeof StartupKey>;
type Prompt = () => Promise<string>;

function unavailable(): never { throw new Error("startup-key-unavailable"); }

async function derive(password: Prompt | undefined, salt: string) {
  if (!password) throw new Error("unlock-required");
  const phrase = await password();
  if (phrase.length < 12 || phrase.length > 1024) unavailable();
  return scryptSync(phrase, Buffer.from(salt, "hex"), 32, { N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
}

// The only variable input to PowerShell is a bounded byte string on stdin.
function dpapi(method: "Protect" | "Unprotect", data: Buffer): Buffer {
  const root = process.env.SystemRoot;
  if (process.platform !== "win32" || !root || !/^[a-z]:\\Windows$/i.test(root)) unavailable();
  const bin = join(root, "System32");
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;" +
    "$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd());" +
    "$result=[Security.Cryptography.ProtectedData]::" + method + "($bytes,$null,'CurrentUser');" +
    "[Console]::Write([Convert]::ToBase64String($result))";
  try {
    const result = execFileSync(join(bin, "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-NoLogo", "-Command", script], {
        cwd: bin, windowsHide: true, timeout: 15_000, maxBuffer: 4096, encoding: "utf8",
        input: data.toString("base64"), env: { SystemRoot: root, WINDIR: root, PATH: bin },
        stdio: ["pipe", "pipe", "pipe"],
      });
    return Buffer.from(sealed.parse(result), "base64");
  } catch { return unavailable(); }
}

export async function protectStartupKey(key: Buffer, password?: Prompt, platform = process.platform): Promise<Entry> {
  if (key.length !== 32 || !["darwin", "linux", "win32"].includes(platform)) unavailable();
  if (platform === "win32") return { kind: "dpapi", sealed: dpapi("Protect", key).toString("base64") };
  const plain = key.toString("hex");
  if (platform === "linux") {
    const salt = randomBytes(16).toString("hex");
    const derived = await derive(password, salt);
    try {
      return { kind: "manual", salt, sealed: (await aesSealing(derived).seal(plain)).toString("base64") };
    } finally { derived.fill(0); }
  }
  if (process.platform !== "darwin") unavailable();
  const account = randomUUID();
  const hex = newKeychainKey();
  const digest = keychainKeyDigest(hex);
  let ours = false;
  try {
    createKeychainKey(account, hex, systemSecurity, ownership => { ours = ownership === "owned"; });
    const wrapped = await keychainSealing(account, digest).seal(plain);
    return { kind: "keychain", account, digest, sealed: wrapped.toString("base64") };
  } catch {
    if (ours) deleteKeychainKey(account, digest, systemSecurity, { madeNow: true });
    return unavailable();
  }
}

export async function unlockStartupKey(input: unknown, password?: Prompt, platform = process.platform): Promise<Buffer> {
  const entry = StartupKey.parse(input);
  const bytes = Buffer.from(entry.sealed, "base64");
  if (entry.kind === "dpapi" && platform === "win32") {
    const key = dpapi("Unprotect", bytes);
    if (key.length !== 32) unavailable();
    return key;
  }
  if (entry.kind === "manual" && platform === "linux") {
    const key = await derive(password, entry.salt);
    try {
      return decode((await aesSealing(key).unseal(bytes)).plainText);
    } finally { key.fill(0); }
  }
  if (entry.kind === "keychain" && platform === "darwin" && process.platform === "darwin")
    return decode((await keychainSealing(entry.account, entry.digest).unseal(bytes)).plainText);
  return unavailable();
}

function decode(value: string) {
  if (!/^[a-f0-9]{64}$/.test(value)) unavailable();
  return Buffer.from(value, "hex");
}
