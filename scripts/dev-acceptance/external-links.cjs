"use strict";

// A preview's GitHub fixture broker (Zeros-Internal dev-github-broker.ts) starts
// the cloud GitHub connection with the Dev Testers App's PKCE request, a
// `zgf_` state and this fixed callback. The preview completes the connection
// itself; its completion page carries no desktop handoff.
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
  return /^[A-Za-z0-9]{1,64}$/.test(params.get("client_id") ?? "") &&
    /^zgf_[A-Za-z0-9_-]{43}$/.test(params.get("state") ?? "") &&
    params.get("redirect_uri") === GITHUB_CALLBACK &&
    params.get("code_challenge_method") === "S256" ? url.href : null;
}

module.exports = { githubAuthorization };
