import { previewLease } from "./preview-environment.mjs";
import { fetchWorkOSRailway } from "./workos-railway.mjs";
import { esc, html, shell } from "./page.ts";
import { SCHEMES, deploymentAppLink } from "./schemes.mjs";

const TOKEN_PART = /^[A-Za-z0-9_-]{43}$/;
const MAX_CALLBACK_VALUE_LENGTH = 8_192;
const DEPLOYMENT_SCHEMES = {
  // Local source builds deliberately authenticate against disposable Alpha
  // data. Alpha is the ONLY hosted boundary allowed to return to zeros-dev://;
  // Production remains exact-channel so an installed release can never
  // lose its callback to a development bundle.
  alpha: new Set(["zeros-alpha", "zeros-dev"]),
  production: new Set(["zeros"]),
};

// Each phone app's state starts with its channel's name. Only iPhone's is also a scheme that its app opens.
const PHONE_SCHEMES = {
  ios: { alpha: "zeros-ios-alpha", production: "zeros-ios" },
  android: { alpha: "zeros-android-alpha", production: "zeros-android" },
};

function noStorePage(body, status, scriptNonce = null) {
  const response = html(body, status);
  response.headers.set("cache-control", "no-store");
  response.headers.set("pragma", "no-cache");
  response.headers.set("referrer-policy", "no-referrer");
  response.headers.set("x-content-type-options", "nosniff");
  response.headers.set("x-frame-options", "DENY");
  response.headers.set(
    "content-security-policy",
    `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'; script-src ${scriptNonce ? `'nonce-${scriptNonce}'` : "'none'"}`,
  );
  return response;
}

function desktopState(raw, env) {
  if (typeof raw !== "string" || raw.length > 256) return null;
  const separator = raw.indexOf(".");
  if (separator < 1 || raw.indexOf(".", separator + 1) !== -1) return null;
  const scheme = raw.slice(0, separator);
  const nonce = raw.slice(separator + 1);
  if (!SCHEMES.has(scheme) || !TOKEN_PART.test(nonce)) return null;
  const deployment = (env.ZEROS_DEPLOY_ENV || "").trim();
  // Unset (local/preview) and hosted Dev accept any listed scheme; a named
  // environment this code does not know accepts none.
  if (deployment === "" || deployment === "dev") return { value: raw, scheme };
  const allowed = Object.hasOwn(DEPLOYMENT_SCHEMES, deployment) ? DEPLOYMENT_SCHEMES[deployment] : null;
  if (!allowed || !allowed.has(scheme)) return null;
  return { value: raw, scheme };
}

function requestState(params, env, platform) {
  const raw = params.get("state");
  if (platform === "desktop") return desktopState(raw, env);
  if (params.getAll("state").length !== 1 || env.ZEROS_SURFACE === "ops" || previewLease(env)) return null;
  const schemes = PHONE_SCHEMES[platform];
  const scheme = Object.hasOwn(schemes, env.ZEROS_DEPLOY_ENV ?? "") ? schemes[env.ZEROS_DEPLOY_ENV] : null;
  if (!scheme || !raw?.startsWith(scheme + ".") || !TOKEN_PART.test(raw.slice(scheme.length + 1))) return null;
  return { value: raw, scheme };
}

function challenge(raw) {
  return typeof raw === "string" && TOKEN_PART.test(raw) ? raw : null;
}

function callbackValue(raw) {
  return typeof raw === "string" &&
    raw.length > 0 &&
    raw.length <= MAX_CALLBACK_VALUE_LENGTH
    ? raw
    : null;
}

function invalidPage(
  env,
  message = "This sign-in link expired. Start again from the Zeros app.",
  action = {
    label: "Open Zeros",
    href: deploymentAppLink((env.ZEROS_DEPLOY_ENV || "").trim()),
  },
  status = 400,
) {
  return noStorePage(
    shell(
      "Sign-in didn’t finish",
      `<div class="title">Sign-in didn’t finish</div>
          <div class="sub">${message}</div>${action.href ? `
          <div class="acts"><a class="btn" href="${esc(action.href)}">${action.label}</a></div>` : ""}`,
    ),
    status,
  );
}

export function renderWorkOSDesktopAuthorizationPage(
  request,
  env,
  options = {},
) {
  return beginWorkOSDesktopAuthorization(request, env, options);
}

export function beginWorkOSDesktopAuthorization(request, env, options = {}) {
  return beginAuthorization(request, env, options, "desktop");
}

export function beginWorkOSPhoneAuthorization(platform, request, env, options = {}) {
  return beginAuthorization(request, env, options, platform);
}

async function beginAuthorization(request, env, options, platform) {
  const url = new URL(request.url);
  const state = requestState(url.searchParams, env, platform);
  const codeChallenge = challenge(url.searchParams.get("code_challenge"));
  // Adding an account asks for a fresh sign-in; only the fixed flag passes on.
  const fresh = url.searchParams.getAll("fresh");
  if (
    !state ||
    !codeChallenge ||
    (platform !== "desktop" && url.searchParams.getAll("code_challenge").length !== 1) ||
    fresh.length > 1 ||
    (fresh.length === 1 && fresh[0] !== "1")
  ) {
    return invalidPage(env, undefined, platform === "desktop" ? undefined : { href: null });
  }
  const query = new URLSearchParams({
    state: state.value,
    code_challenge: codeChallenge,
  });
  if (fresh.length) query.set("fresh", "1");
  try {
    const response = await fetchWorkOSRailway(
      env,
      `/auth/${platform}/start?${query.toString()}`,
      { method: "GET" },
      options.fetch || fetch,
    );
    const headers = new Headers(response.headers);
    headers.set("cache-control", "no-store");
    headers.set("pragma", "no-cache");
    headers.set("referrer-policy", "no-referrer");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch {
    if (platform !== "desktop") return invalidPage(env, "Sign-in is unavailable right now. Try again shortly.", { href: null }, 503);
    return invalidPage(env, "Sign-in is unavailable right now. Try again shortly.", {
      label: "Try again",
      href: `${url.pathname}${url.search}`,
    });
  }
}

export function renderWorkOSDesktopCallback(request, env) {
  return renderCallback(request, env, "desktop");
}

export function renderWorkOSPhoneCallback(platform, request, env) {
  return renderCallback(request, env, platform);
}

function renderCallback(request, env, platform) {
  const url = new URL(request.url);
  const state = requestState(url.searchParams, env, platform);
  const code = callbackValue(url.searchParams.get("code"));
  const providerError = callbackValue(url.searchParams.get("error"));
  const ambiguous = platform !== "desktop" &&
    url.searchParams.getAll("code").length + url.searchParams.getAll("error").length !== 1;
  if (!state || ambiguous || (!code && !providerError) || (code && providerError)) {
    return invalidPage(env, undefined, platform === "desktop" ? undefined : { href: null });
  }

  const nonce = crypto.randomUUID().replaceAll("-", "");
  if (platform === "android") {
    // Any Android app can claim a scheme, but only the app verified for this address takes it over, before the page
    // loads. A page that does load therefore passes nothing on.
    return noStorePage(
      shell(
        "Sign-in wasn’t completed",
        `<div class="title">Sign-in wasn’t completed</div>
          <div class="sub">Return to Zeros and try signing in again.</div>
          <script nonce="${nonce}">history.replaceState(null, "", window.location.pathname);</script>`,
      ),
      200,
      nonce,
    );
  }
  const succeeded = Boolean(code);
  const script = `
    const SCHEME = ${JSON.stringify(state.scheme)};
    const SUCCEEDED = ${JSON.stringify(succeeded)};
    const params = new URLSearchParams(window.location.search);
    const state = params.get("state") || "";
    const code = params.get("code") || "";
    history.replaceState(null, "", window.location.pathname);
    const fragment = SUCCEEDED
      ? "code=" + encodeURIComponent(code) + "&state=" + encodeURIComponent(state)
      : "error=provider_error&state=" + encodeURIComponent(state);
    const target = SCHEME + "://auth/callback#" + fragment;
    const button = document.getElementById("open-zeros");
    button.href = target;
    if (SUCCEEDED) window.location.href = target;
  `;
  const title = succeeded ? "Opening Zeros…" : "Sign-in wasn’t completed";
  const detail = succeeded
    ? "Signed in. If Zeros doesn’t open, use the button below."
    : "Return to Zeros and try signing in again.";
  const inner = `<div class="title">${title}</div>
          <div class="sub">${detail}</div>
          <div class="acts"><a class="btn" id="open-zeros" href="#">Open Zeros</a></div>
          <script nonce="${nonce}">${script}</script>`;
  return noStorePage(shell(title, inner), 200, nonce);
}
