import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MCP_SIGN_IN_PAGE_CSP, mcpSignInPage } from "./sign-in-page.js";

describe("MCP sign-in page (D35)", () => {
  it("names the server and says the tab can close, as Cust-MCP-Signin-2 #3", () => {
    const page = mcpSignInPage({ ok: true, name: "Linear" });
    expect(page).toContain("<h1>Signed in to Linear</h1>");
    expect(page).toContain("<p>You can close this tab. Zeros has updated.</p>");
  });
  it("leads with the server's tile and a 20px title, as Cust-MCP-Signin-2 #3", () => {
    const page = mcpSignInPage({ ok: true, name: "linear" });
    expect(page).toContain(`<main><div aria-hidden="true">L</div><h1>Signed in to linear</h1>`);
    expect(page).toMatch(/h1\{[^}]*font-size:20px/);
    // No known server: no tile.
    expect(mcpSignInPage({ ok: false })).not.toContain("<div");
    expect(mcpSignInPage({ ok: true, name: "<b>" })).toContain(`<div aria-hidden="true">&lt;</div>`);
  });
  it("has an error variant, with and without a known server", () => {
    expect(mcpSignInPage({ ok: false, name: "Linear" })).toContain("<h1>Couldn’t sign in to Linear</h1>");
    expect(mcpSignInPage({ ok: false })).toContain("<h1>Sign-in didn’t finish</h1>");
    expect(mcpSignInPage({ ok: false })).toContain("Go back to Zeros to try again. You can close this tab.");
  });
  it("escapes the name and runs no script", () => {
    const page = mcpSignInPage({ ok: true, name: `<img src=x onerror="a('1')">&` });
    expect(page).toContain("Signed in to &lt;img src=x onerror=&quot;a(&#39;1&#39;)&quot;&gt;&amp;");
    expect(page).not.toMatch(/<script|<img/i);
  });
  it("allows only its own inline style", () => {
    const style = /<style>(.*)<\/style>/.exec(mcpSignInPage({ ok: true }))![1]!;
    expect(MCP_SIGN_IN_PAGE_CSP).toContain(`style-src 'sha256-${createHash("sha256").update(style).digest("base64")}'`);
    expect(MCP_SIGN_IN_PAGE_CSP).toMatch(/^default-src 'none';/);
  });
});
