import { createHash } from "node:crypto";

/** The browser tab an MCP sign-in returns to (D35, Cust-MCP-Signin-2 #3):
 * static HTML that names the server and says the tab can close, because Zeros
 * updates by itself. No script; the one inline style (system colors, light and
 * dark) is allowed by its hash. */
const STYLE = ":root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;"
  + "font:14px/1.5 -apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif;color:CanvasText;background:Canvas}"
  + "main{max-width:360px;padding:24px;text-align:center}h1{margin:0 0 4px;font-size:20px;line-height:28px;font-weight:600}p{margin:0;color:GrayText}"
  // The server's tile (Cust-MCP-Signin-2 #3): its first letter, as Zeros shows a server without a logo.
  + "main>div{width:32px;height:32px;margin:0 auto 12px;border-radius:8px;display:grid;place-items:center;"
  + "font-weight:600;background:color-mix(in srgb,CanvasText 8%,Canvas)}";

export const MCP_SIGN_IN_PAGE_CSP = `default-src 'none'; style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'; `
  + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" };
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => ENTITIES[char]!);

/** `name` is the server's name as saved, or undefined when the sign-in it
 * belonged to is unknown (an expired or replayed link). */
export function mcpSignInPage(outcome: { ok: boolean; name?: string }): string {
  const name = outcome.name?.trim() ? escapeHtml(outcome.name.trim().slice(0, 128)) : null;
  const letter = outcome.name?.trim() ? escapeHtml(Array.from(outcome.name.trim())[0]!.toUpperCase()) : null;
  const tile = letter ? `<div aria-hidden="true">${letter}</div>` : "";
  const [title, body] = outcome.ok
    ? [name ? `Signed in to ${name}` : "Signed in", "You can close this tab. Zeros has updated."]
    : [name ? `Couldn’t sign in to ${name}` : "Sign-in didn’t finish", "Go back to Zeros to try again. You can close this tab."];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="referrer" content="no-referrer"><title>${title} · Zeros</title><style>${STYLE}</style></head>`
    + `<body><main>${tile}<h1>${title}</h1><p>${body}</p></main></body></html>`;
}
