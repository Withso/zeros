// Zeros' device sign-in, imitated on loopback: the code, whoever enters it,
// and the token the preview then knows.
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { exportJWK, SignJWT } from "jose";
import { PREVIEW_DESKTOP_CLIENT_ID, PREVIEW_WEB_CLIENT_ID } from "../../../dev-workos-auth-policy";

const CLAIMS = "https://zeros.build/";

export function deviceSignIn<Who>(person: (who: Who) => { subject: string; email: string; sessionId?: string }) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 }), kid = "live", alg = "RS256";
  const devices = new Map<string, { code: string; who?: Who }>(), tokens = new Map<string, Who>();
  const letters = (length: number) => Array.from(randomBytes(length), byte => "BCDFGHJKLMNPQRSTVWXZ"[byte % 20]).join("");
  return {
    tokens,
    /** This person enters the code on the sign-in page. */
    approve(code: string, who: Who) { for (const device of devices.values()) if (device.code === code) device.who = who; },
    /** Null: not a path of the sign-in service. */
    async answer(path: string, body: string): Promise<Response | null> {
      if (path === `/workos/sso/jwks/${PREVIEW_WEB_CLIENT_ID}`) return Response.json({ keys: [{ ...await exportJWK(publicKey), kid, alg, use: "sig" }] });
      if (path === "/workos/user_management/authorize/device") {
        const device = randomBytes(24).toString("base64url"), code = `${letters(4)}-${letters(4)}`;
        devices.set(device, { code });
        return Response.json({ device_code: device, user_code: code, verification_uri: "https://live.authkit.app/device", expires_in: 600, interval: 1 });
      }
      if (path !== "/workos/user_management/authenticate") return null;
      const who = devices.get(new URLSearchParams(body).get("device_code") ?? "")?.who;
      if (who === undefined) return Response.json({ error: "authorization_pending" }, { status: 400 });
      const { subject, email, sessionId = "session_" + randomUUID() } = person(who);
      const token = await new SignJWT({ sid: sessionId, client_id: PREVIEW_DESKTOP_CLIENT_ID, [CLAIMS + "email"]: email, [CLAIMS + "email_verified"]: true })
        .setProtectedHeader({ alg, kid }).setSubject(subject).setJti(randomUUID()).setIssuer(`https://api.workos.com/user_management/${PREVIEW_WEB_CLIENT_ID}`)
        .setAudience("https://dev-api.zeros.build").setIssuedAt().setExpirationTime("30m").sign(privateKey);
      tokens.set(token, who);
      return Response.json({ access_token: token, refresh_token: randomBytes(32).toString("base64url"), user: { id: subject, email, email_verified: true } });
    },
  };
}
