// The one place a released `zeros` signs in to (apps/desktop/src/cli-place.ts), built in like the app's. Null for a Dev
// package, which names a preview. Everything here is public.
import { readFileSync } from "node:fs";

/**
 * Where its packages are loaded from. Alpha's is the GitHub release itself, and its `install.sh` has the same address.
 * A first program asks this address for as long as it's installed, so Production's is one of ours, which sends on to where
 * they lie (apps/web/lib/packages.ts): the repository can move, get another name or stop being public.
 */
export const PACKAGES = {
  alpha: "https://github.com/Withso/zeros/releases/download/zeros-alpha/",
  production: "https://zeros.build/packages/",
};
const TITLE = { alpha: "Zeros Alpha", production: "Zeros" };
/** Where each one's accounts sign in. scripts/release-environment.ts asks for the same. */
export const SIGN_IN = { alpha: "https://api.workos.com", production: "https://auth-api.zeros.build" };
const API = { alpha: "https://api-alpha.zeros.build", production: "https://api.zeros.build" };
const RELAY = { alpha: /^https:\/\/zeros-relay-alpha\.[a-z0-9-]+\.workers\.dev$/, production: /^https:\/\/relay\.zeros\.build$/ };

/** The address that the workflow "Alpha Relay" or "Production Relay" puts it up at. That one stops if this names another. */
const relayOf = channel => JSON.parse(readFileSync(new URL(`../../apps/relay/deploy/${channel}.json`, import.meta.url), "utf8")).origin;

export function builtPlace(env = process.env, relay = undefined) {
  const channel = env.ZEROS_PACKAGE_CHANNEL ?? "";
  if (!channel) return null;
  if (!Object.hasOwn(API, channel)) throw Error("ZEROS_PACKAGE_CHANNEL can only be alpha or production.");
  relay ??= relayOf(channel);
  const clientId = env.AUTH_DESKTOP_CLIENT_ID ?? "", { AUTH_ISSUER: issuer = "", AUTH_JWKS_URL: jwksUrl = "", AUTH_AUDIENCE: audience = "" } = env;
  const client = "client_[A-Za-z0-9_-]{1,240}", web = /[^/]*$/, signIn = SIGN_IN[channel].replaceAll(".", "\\.");
  // The issuer and its keys belong to the same sign-in application.
  if (env.VITE_CONTROL_PLANE_URL !== API[channel] || audience !== API[channel] || !new RegExp(`^${client}$`).test(clientId) ||
      !new RegExp(`^${signIn}/user_management/${client}$`).test(issuer) || !new RegExp(`^${signIn}/sso/jwks/${client}$`).test(jwksUrl) ||
      web.exec(issuer)[0] !== web.exec(jwksUrl)[0])
    throw Error("Supply the channel's own VITE_CONTROL_PLANE_URL, AUTH_DESKTOP_CLIENT_ID, AUTH_ISSUER, AUTH_JWKS_URL and AUTH_AUDIENCE, as for its app.");
  if (!RELAY[channel].test(relay)) throw Error(`apps/relay/deploy/${channel}.json has no address of its Relay yet.`);
  return { place: channel, title: TITLE[channel], api: API[channel], auth: { clientId, issuer, jwksUrl, audience }, relay, packages: PACKAGES[channel] };
}

const packagesOn = () => JSON.parse(readFileSync(new URL("../packages/alpha.json", import.meta.url), "utf8")).enabled === true;

/**
 * What a released app has built in. Alpha's comes from the same two files as its packages: both are off, or both are on
 * with one address. Production's is there once its Relay has an address, before there are packages: an app can't be told of
 * it later. Only release.yml names Production; any other build of that channel has no place.
 */
export function appPlace(channel, env = process.env, on = undefined, relay = undefined) {
  if (channel === "alpha") return (on ?? packagesOn()) ? builtPlace({ ...env, ZEROS_PACKAGE_CHANNEL: "alpha" }, relay) : null;
  if ((channel || "stable") !== "stable" || env.RELEASE_CHANNEL !== "production") return null;
  relay ??= relayOf("production");
  return (on ?? !!relay) ? builtPlace({ ...env, ZEROS_PACKAGE_CHANNEL: "production" }, relay) : null;
}
