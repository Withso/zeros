import { generateKeyPairSync, sign } from "node:crypto";

const der = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts), n = body.length;
  return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : n < 256 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 255]), body]);
};
const hex = (text: string) => Buffer.from(text, "hex");

/** A certificate for `localhost` that signs itself, made at run time and valid for a day either way. */
export function testCertificate(): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const time = (day: number) => der(0x17, Buffer.from(new Date(Date.now() + day * 86_400_000).toISOString().replace(/[-:T]/g, "").slice(2, 14) + "Z"));
  const algorithm = der(0x30, hex("06082a8648ce3d040302")), name = der(0x30, der(0x31, der(0x30, hex("0603550403"), der(0x0c, Buffer.from("localhost")))));
  const extensions = der(0xa3, der(0x30,
    der(0x30, hex("0603551d11"), der(0x04, der(0x30, der(0x82, Buffer.from("localhost"))))),
    der(0x30, hex("0603551d13"), hex("0101ff"), der(0x04, der(0x30, hex("0101ff"))))));
  const contents = der(0x30, hex("a003020102"), hex("020101"), algorithm, name, der(0x30, time(-1), time(1)), name, publicKey.export({ type: "spki", format: "der" }), extensions);
  const signed = der(0x30, contents, algorithm, der(0x03, Buffer.from([0]), sign("sha256", contents, privateKey)));
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }) as string, cert: `-----BEGIN CERTIFICATE-----\n${signed.toString("base64").replace(/(.{64})/g, "$1\n")}\n-----END CERTIFICATE-----\n` };
}
