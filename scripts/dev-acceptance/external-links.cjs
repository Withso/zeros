"use strict";

// A preview's GitHub fixture broker starts the cloud GitHub connection with the
// Zeros Dev Testers App's public client ID, a `zgf_` state, an S256 PKCE
// challenge (unpadded base64url SHA-256) and this fixed callback. The preview
// completes the connection itself; its completion page carries no desktop handoff.
const DEV_TESTERS_CLIENT_ID = "Iv23li5iwHG6KPy64fvh";
const GITHUB_CALLBACK = "https://dev-api.zeros.build/v1/github/oauth/callback";

/** The broker's GitHub OAuth start, or null for any other link. */
function githubAuthorization(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.origin !== "https://github.com" || url.pathname !== "/login/oauth/authorize" ||
      url.username || url.password || url.hash) return null;
  const params = url.searchParams;
  return params.get("client_id") === DEV_TESTERS_CLIENT_ID &&
    /^zgf_[A-Za-z0-9_-]{43}$/.test(params.get("state") ?? "") &&
    params.get("redirect_uri") === GITHUB_CALLBACK &&
    /^[A-Za-z0-9_-]{43}$/.test(params.get("code_challenge") ?? "") &&
    params.get("code_challenge_method") === "S256" ? url.href : null;
}

module.exports = { githubAuthorization };
