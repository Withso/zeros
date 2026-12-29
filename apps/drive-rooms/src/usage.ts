import { encode } from "./ticket";
export async function signedUsage(key: string, body: string) {
  const bytes = Uint8Array.from(atob(key.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  const mac = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return encode(
    new Uint8Array(await crypto.subtle.sign("HMAC", mac, new TextEncoder().encode("drive-usage-v1." + body))),
  );
}
