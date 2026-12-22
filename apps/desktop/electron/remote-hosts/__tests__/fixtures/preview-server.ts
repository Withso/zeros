// A Dev preview and its device sign-in on loopback, for the installed CLI's
// real login, room reservation and removal. The issuer is the control plane's own.
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, SignJWT } from "jose";
import type { RelayIssuer } from "../../../../../control-plane/src/remote-hosts/relay-issuer";
import { PREVIEW_DESKTOP_CLIENT_ID, PREVIEW_WEB_CLIENT_ID } from "../../../dev-workos-auth-policy";

const CLAIMS = "https://zeros.build/";

export async function previewServer(issuer: RelayIssuer, lease: string) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...await exportJWK(publicKey), kid: "journey", alg: "RS256", use: "sig" };
  const account = randomUUID(), subject = "user_" + randomUUID(), email = "journey@example.invalid";
  const devices = new Map<string, { code: string; approved: boolean }>();
  const tokens = new Set<string>();
  const owner = issuer.owner(account);
  const ended: string[] = [];
  const letters = (length: number) => Array.from(randomBytes(length), byte => "BCDFGHJKLMNPQRSTVWXZ"[byte % 20]).join("");
  async function answer(method: string, path: string, bearer: string | undefined, body: string): Promise<[number, unknown?]> {
    if (path === `/workos/sso/jwks/${PREVIEW_WEB_CLIENT_ID}`) return [200, { keys: [jwk] }];
    if (path === "/workos/user_management/authorize/device") {
      const device = randomBytes(24).toString("base64url"), code = `${letters(4)}-${letters(4)}`;
      devices.set(device, { code, approved: false });
      return [200, { device_code: device, user_code: code, verification_uri: "https://journey.authkit.app/device", expires_in: 600, interval: 1 }];
    }
    if (path === "/workos/user_management/authenticate") {
      const device = devices.get(new URLSearchParams(body).get("device_code") ?? "");
      if (!device?.approved) return [400, { error: "authorization_pending" }];
      const token = await new SignJWT({ sid: "session_" + randomUUID(), client_id: PREVIEW_DESKTOP_CLIENT_ID,
        [CLAIMS + "email"]: email, [CLAIMS + "email_verified"]: true }).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).setSubject(subject)
        .setJti(randomUUID()).setIssuer(`https://api.workos.com/user_management/${PREVIEW_WEB_CLIENT_ID}`).setAudience("https://dev-api.zeros.build")
        .setIssuedAt().setExpirationTime("30m").sign(privateKey);
      tokens.add(token);
      return [200, { access_token: token, refresh_token: randomBytes(32).toString("base64url"), user: { id: subject, email, email_verified: true } }];
    }
    const at = `/preview/p/${lease}/v1/`;
    if (!path.startsWith(at)) return [404];
    if (!bearer || !tokens.has(bearer)) return [401, { error: { code: "unauthorized" } }];
    const route = path.slice(at.length);
    if (route === "me") return [200, { user: { id: account } }];
    if (route === "auth/sessions/end-current" && method === "POST") {
      tokens.delete(bearer);
      ended.push(bearer);
      return [204];
    }
    const input = JSON.parse(body || "{}") as { roomId: string; roomKey: string; slot: string; issuedAt: number };
    if (route === "remote-hosts/relay/reserve") return [200, { request: issuer.request("reserve", owner, input.roomId, input.roomKey) }];
    if (route === "remote-hosts/relay/ticket") return [200, { ticket: issuer.ticket(owner, input), expiresAt: input.issuedAt + 600_000 }];
    if (route === "remote-hosts/relay/remove") return [200, { request: issuer.request("remove", owner, input.roomId, input.slot) }];
    return [404];
  }
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const [status, value] = await answer(request.method!, request.url!, request.headers.authorization?.slice(7), Buffer.concat(chunks).toString());
      response.writeHead(status, { "content-type": "application/json" }).end(value === undefined ? undefined : JSON.stringify(value));
    })().catch(() => response.writeHead(500).end());
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** The staff member enters the code on the sign-in page. */
    approve(code: string) {
      for (const device of devices.values()) if (device.code === code) device.approved = true;
    },
    /** How many sign-ins the CLI ended itself. */
    signedOut: () => ended.length,
    close() { server.close(); server.closeAllConnections(); },
  };
}
