// Zeros' device sign-in, imitated on loopback: the code, whoever enters it,
// and the token the preview then knows. A sign-in with an end renews until
// then, each refresh token once.
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { exportJWK, SignJWT } from "jose";
import { PREVIEW_DESKTOP_CLIENT_ID, PREVIEW_WEB_CLIENT_ID } from "../../../dev-workos-auth-policy";

const CLAIMS = "https://zeros.build/";

type Person = { subject: string; email: string; sessionId?: string; endsAt?: number };

export function deviceSignIn<Who>(person: (who: Who) => Person | Promise<Person>, tokenSeconds = 30 * 60) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 }), kid = "live", alg = "RS256";
  const devices = new Map<string, { code: string; who?: Who }>(), tokens = new Map<string, Who>(), renewals = new Map<string, { who: Who; person: Person & { sessionId: string } }>();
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
      // The code is asked for as a form, a renewal as JSON.
      const form = new URLSearchParams(body.startsWith("{") ? JSON.parse(body) as Record<string, string> : body), refresh = form.get("refresh_token") ?? "", held = renewals.get(refresh);
      renewals.delete(refresh);
      if (form.get("grant_type") === "refresh_token" && !(held && Date.now() < (held.person.endsAt ?? 0))) return Response.json({ error: "invalid_grant" }, { status: 400 });
      const who = held ? held.who : devices.get(form.get("device_code") ?? "")?.who;
      if (who === undefined) return Response.json({ error: "authorization_pending" }, { status: 400 });
      const signedIn = held?.person ?? { sessionId: "session_" + randomUUID(), ...await person(who) }, { subject, email, sessionId } = signedIn, next = randomBytes(32).toString("base64url");
      const token = await new SignJWT({ sid: sessionId, client_id: PREVIEW_DESKTOP_CLIENT_ID, [CLAIMS + "email"]: email, [CLAIMS + "email_verified"]: true })
        .setProtectedHeader({ alg, kid }).setSubject(subject).setJti(randomUUID()).setIssuer(`https://api.workos.com/user_management/${PREVIEW_WEB_CLIENT_ID}`)
        .setAudience("https://dev-api.zeros.build").setIssuedAt().setExpirationTime(`${tokenSeconds}s`).sign(privateKey);
      tokens.set(token, who);
      if (signedIn.endsAt) renewals.set(next, { who, person: signedIn });
      return Response.json({ access_token: token, refresh_token: next, user: { id: subject, email, email_verified: true } });
    },
  };
}
