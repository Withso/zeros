import { ed25519 } from "@noble/curves/ed25519.js";

export interface Ticket {
  drives: string[];
  machine: string;
  write: boolean;
  organization: boolean;
  person: boolean;
  expires: number;
}
export function encode(input: Uint8Array) {
  return btoa(String.fromCharCode(...input))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
function decode(value: string) {
  const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  if (encode(bytes) !== value) throw Error("encoding");
  return bytes;
}
export function verify(key: string | undefined, value: string | null, drive: string, now: number): Ticket | undefined {
  if (!key || !value || value.length > 8192 || !/^[\w-]{1,128}$/.test(drive)) return;
  try {
    const [body, signature, ...extra] = value.split(".");
    if (
      extra.length ||
      !ed25519.verify(decode(signature), new TextEncoder().encode("drive-v1." + body), decode(key), { zip215: false })
    )
      return;
    const t = JSON.parse(new TextDecoder().decode(decode(body))) as Ticket;
    if (
      !Array.isArray(t.drives) ||
      !t.drives.includes(drive) ||
      typeof t.machine !== "string" ||
      !/^[\w-]{1,128}$/.test(t.machine) ||
      typeof t.write !== "boolean" ||
      typeof t.organization !== "boolean" ||
      typeof t.person !== "boolean" ||
      !Number.isSafeInteger(t.expires) ||
      t.expires <= now ||
      t.expires > now + 65 * 60000
    )
      return;
    return t;
  } catch {
    return;
  }
}
