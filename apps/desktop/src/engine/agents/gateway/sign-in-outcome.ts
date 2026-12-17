// What a This computer MCP sign-in tells the person: why it can't work as
// configured (D33), and the browser tab the loopback callback serves (D35).
// The control plane says the same for Zeros-saved servers
// (apps/control-plane/src/mcp/oauth.ts, sign-in-page.ts).

import { createHash } from "node:crypto";

/** The last OAuth error an authorization server answered a POST with
 * (registration or token). Its description is only matched, never kept. */
export interface OAuthRejection { registration: boolean; status: number; error?: string; description?: string }

/** Reads an OAuth error body without consuming the response the SDK reads. */
export async function readOAuthRejection(method: string | undefined, requestContentType: string | null, response: Response): Promise<OAuthRejection | undefined> {
  if (response.ok || (method ?? "GET").toUpperCase() !== "POST") return undefined;
  const rejection: OAuthRejection = { registration: (requestContentType ?? "").includes("application/json"), status: response.status };
  if (!(response.headers.get("content-type") ?? "").includes("json")) return rejection;
  try {
    const body = JSON.parse((await response.clone().text()).slice(0, 16384)) as { error?: unknown; error_description?: unknown };
    if (typeof body.error === "string") rejection.error = body.error.slice(0, 64);
    if (typeof body.error_description === "string") rejection.description = body.error_description.slice(0, 512);
  } catch { /* Not an OAuth error body. */ }
  return rejection;
}

const REDIRECT_WORDS = /redirect|localhost|loopback|127\.0\.0\.1/i;

/** "client": the server takes neither Zeros' published identity nor
 * registration, or refuses the client; "redirect": it refuses this callback
 * address. On this computer both are fixed with the server's own OAuth app,
 * registered with the callback URL Zeros shows. */
export function oauthSignInProblem(error: unknown, rejection?: OAuthRejection, callbackError?: string | null): "client" | "redirect" | null {
  if (callbackError === "unauthorized_client") return "client";
  if (rejection) {
    if (rejection.error === "invalid_redirect_uri") return "redirect";
    if (rejection.description && REDIRECT_WORDS.test(rejection.description) &&
      ["invalid_client_metadata", "invalid_request", "invalid_client", "unauthorized_client"].includes(rejection.error ?? "")) return "redirect";
    if (rejection.error === "invalid_client" || rejection.error === "unauthorized_client") return "client";
    if (rejection.registration && rejection.status >= 400 && rejection.status < 500 && rejection.status !== 429) return "client";
  }
  const message = error instanceof Error ? error.message : "";
  return /does not support dynamic client registration|does not support Zeros’ published identity/.test(message) ? "client" : null;
}

const STYLE = ":root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;"
  + "font:14px/1.5 -apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif;color:CanvasText;background:Canvas}"
  + "main{max-width:360px;padding:24px;text-align:center}h1{margin:0 0 4px;font-size:20px;line-height:28px;font-weight:600}p{margin:0;color:GrayText}"
  // The server's tile (Cust-MCP-Signin-2 #3): its first letter, as Zeros shows a server without a logo.
  + "main>div{width:32px;height:32px;margin:0 auto 12px;border-radius:8px;display:grid;place-items:center;"
  + "font-weight:600;background:color-mix(in srgb,CanvasText 8%,Canvas)}";

/** No script; the one inline style is allowed by its hash. */
export const SIGN_IN_PAGE_CSP = `default-src 'none'; style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'; `
  + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" };
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ENTITIES[char]!);

/** The tab the browser lands on (Cust-MCP-Signin-2 #3). `ok` null: the
 * result isn't known yet, so Zeros shows it. */
export function signInPage(outcome: { ok: boolean | null; name?: string }): string {
  const name = outcome.name?.trim() ? escapeHtml(outcome.name.trim().slice(0, 128)) : null;
  const letter = outcome.name?.trim() ? escapeHtml(Array.from(outcome.name.trim())[0]!.toUpperCase()) : null;
  const tile = letter ? `<div aria-hidden="true">${letter}</div>` : "";
  const [title, body] = outcome.ok === true
    ? [name ? `Signed in to ${name}` : "Signed in", "You can close this tab. Zeros has updated."]
    : outcome.ok === false
      ? [name ? `Couldn’t sign in to ${name}` : "Sign-in didn’t finish", "Go back to Zeros to try again. You can close this tab."]
      : ["Return to Zeros", "Zeros shows the result. You can close this tab."];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="referrer" content="no-referrer"><title>${title} · Zeros</title><style>${STYLE}</style></head>`
    + `<body><main>${tile}<h1>${title}</h1><p>${body}</p></main></body></html>`;
}
