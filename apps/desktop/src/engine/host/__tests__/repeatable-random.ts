// Alone in its file: what the mock of `node:crypto` loads is loaded before the mock is there.
type Crypto = typeof import("node:crypto");

/**
 * `node:crypto` whose ids, secrets and keys are the same in every run, so the digests and signatures made over them are real
 * ones and stay the same too. Each function that asks counts for itself: one more id elsewhere moves none of the recorded ones.
 * `Math.random` goes the same way in the test file that mocks with this: the ids of an agent's messages come from there.
 */
export function repeatable(actual: Crypto): Crypto & { default: Crypto } {
  const asked = new Map<string, number>();
  const bytes = (size: number, from: (...args: never[]) => unknown) => {
    const at = { stack: "" };
    Error.captureStackTrace(at, from);
    const line = at.stack.split("\n")[1] ?? "", file = /([^/\\(]+?\.[cm]?[jt]s)/.exec(line)?.[1];
    const caller = `${file} ${/at (?:async )?(?:new )?([\w.$<>]+) /.exec(line)?.[1]}`, count = (asked.get(caller) ?? 0) + 1;
    asked.set(caller, count);
    return Buffer.concat(Array.from({ length: Math.ceil(size / 32) }, (_, part) =>
      actual.createHash("sha256").update(`${caller} ${count} ${part}`).digest())).subarray(0, size);
  };
  const randomUUID = () => {
    const hex = bytes(16, randomUUID);
    hex[6] = hex[6]! & 0x0f | 0x40;
    hex[8] = hex[8]! & 0x3f | 0x80;
    return hex.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  };
  const randomBytes = (size: number, done?: (error: Error | null, value: Buffer) => void) =>
    done ? actual.randomBytes(size, done) : bytes(size, randomBytes);
  const generateKeyPairSync = (type: string, ...rest: unknown[]) => {
    if (type !== "ed25519" || rest.length) return (actual.generateKeyPairSync as (...args: unknown[]) => unknown)(type, ...rest);
    const privateKey = actual.createPrivateKey({
      key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), bytes(32, generateKeyPairSync)]), format: "der", type: "pkcs8",
    });
    return { privateKey, publicKey: actual.createPublicKey(privateKey) };
  };
  Math.random = function random() { return bytes(4, random).readUInt32BE() / 2 ** 32; };
  const changed = { ...actual, randomUUID, randomBytes, generateKeyPairSync } as unknown as Crypto;
  return { ...changed, default: changed };
}
