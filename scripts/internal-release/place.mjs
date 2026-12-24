// The one place a released `zeros` signs in to (apps/desktop/src/cli-place.ts), built in like the app's. Null for a Dev
// package, which names a preview. Everything here is public.
const API = { alpha: "https://api-alpha.zeros.build" }, RELAY = { alpha: /^https:\/\/zeros-relay-alpha\.[a-z0-9-]+\.workers\.dev$/ };

export function builtPlace(env = process.env) {
  const channel = env.ZEROS_PACKAGE_CHANNEL ?? "";
  if (!channel) return null;
  if (!Object.hasOwn(API, channel)) throw Error("ZEROS_PACKAGE_CHANNEL can only be alpha.");
  const clientId = env.AUTH_DESKTOP_CLIENT_ID ?? "", { AUTH_ISSUER: issuer = "", AUTH_JWKS_URL: jwksUrl = "", AUTH_AUDIENCE: audience = "" } = env;
  const client = "client_[A-Za-z0-9_-]{1,240}", web = /[^/]*$/;
  // The issuer and its keys belong to the same sign-in application.
  if (env.VITE_CONTROL_PLANE_URL !== API[channel] || audience !== API[channel] || !new RegExp(`^${client}$`).test(clientId) ||
      !new RegExp(`^https://api\\.workos\\.com/user_management/${client}$`).test(issuer) || !new RegExp(`^https://api\\.workos\\.com/sso/jwks/${client}$`).test(jwksUrl) ||
      web.exec(issuer)[0] !== web.exec(jwksUrl)[0])
    throw Error("Supply the channel's own VITE_CONTROL_PLANE_URL, AUTH_DESKTOP_CLIENT_ID, AUTH_ISSUER, AUTH_JWKS_URL and AUTH_AUDIENCE, as for its app.");
  const relay = env.ZEROS_RELAY_ORIGIN ?? "";
  if (!RELAY[channel].test(relay)) throw Error("Supply ZEROS_RELAY_ORIGIN, the HTTPS origin of the channel's own Relay.");
  return { place: channel, title: "Zeros Alpha", api: API[channel], auth: { clientId, issuer, jwksUrl, audience }, relay };
}
