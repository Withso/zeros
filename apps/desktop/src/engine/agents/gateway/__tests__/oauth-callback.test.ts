import http from "node:http";
import { describe, expect, it } from "vitest";
import { McpOAuthCallback } from "../oauth-callback";
import { McpGateway } from "../server";

describe("shared MCP OAuth callback", () => {
  it("keeps a single redirect address across project gateways and routes exact states", async () => {
    const callback = new McpOAuthCallback(0);
    const one = new McpGateway({ port: 0, callbackPort: 0, callback });
    const two = new McpGateway({ port: 0, callbackPort: 0, callback });
    try {
      await Promise.all([one.start([]), two.start([])]);
      const url = callback.url;
      const seen: string[] = [];
      const remove = callback.register(query => { if (query.get("state") !== "two") return false; seen.push(query.get("code")!); return { name: "two", done: Promise.resolve(true) }; });
      expect((await fetch(`${url}?state=wrong&code=a`)).status).toBe(400);
      const response = await fetch(`${url}?state=two&code=b`);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(seen).toEqual(["b"]);
      await one.stop();
      expect(callback.url).toBe(url);
      expect((await fetch(`${url}?state=two&code=c`)).status).toBe(200);
      remove();
      expect((await fetch(`${url}?state=two&code=d`)).status).toBe(400);
    } finally { await one.stop(); await two.stop(); await callback.stop(); }
  });
  it("rejects duplicate state, foreign Host and non-GET callbacks", async () => {
    const callback = new McpOAuthCallback(0);
    try {
      await callback.start();
      callback.register(() => ({ name: "a", done: Promise.resolve(true) }));
      expect((await fetch(`${callback.url}?state=a&state=b`)).status).toBe(400);
      expect((await fetch(`${callback.url}?state=a`, { method: "POST" })).status).toBe(400);
      const status = await new Promise<number | undefined>((resolve, reject) => {
        http.get(`${callback.url}?state=a`, { headers: { host: "foreign.example" } }, response => { response.resume(); resolve(response.statusCode); }).on("error", reject);
      });
      expect(status).toBe(400);
    } finally { await callback.stop(); }
  });
  it("serves a static page naming the server once its sign-in settles (D35)", async () => {
    const callback = new McpOAuthCallback(0);
    try {
      await callback.start();
      let settle!: (ok: boolean) => void;
      callback.register(query => query.get("state") === "ok"
        ? { name: "<b>linear</b>", done: new Promise<boolean>(resolve => { settle = resolve; }) }
        : query.get("state") === "denied" ? { name: "linear", done: Promise.resolve(false) } : false);
      const pending = fetch(`${callback.url}?state=ok&code=a`);
      await new Promise(resolve => setTimeout(resolve, 20));
      settle(true);
      const response = await pending;
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-security-policy")).toMatch(/^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$/);
      const page = await response.text();
      expect(page).toContain("<h1>Signed in to &lt;b&gt;linear&lt;/b&gt;</h1>");
      // The server's tile and a 20px title, as on the control plane (Cust-MCP-Signin-2 #3).
      expect(page).toContain(`<main><div aria-hidden="true">&lt;</div><h1>`);
      expect(page).toMatch(/h1\{[^}]*font-size:20px/);
      expect(page).toContain("You can close this tab. Zeros has updated.");
      expect(page).not.toMatch(/<script|<b>/i);
      const denied = await fetch(`${callback.url}?state=denied&error=access_denied`);
      expect(denied.status).toBe(400);
      expect(await denied.text()).toContain("<h1>Couldn’t sign in to linear</h1>");
      const unknown = await fetch(`${callback.url}?state=other&code=a`);
      expect(unknown.status).toBe(400);
      expect(await unknown.text()).toContain("<h1>Sign-in didn’t finish</h1>");
    } finally { await callback.stop(); }
  });
  it("says Zeros shows the result when the sign-in takes longer than the page waits", async () => {
    const callback = new McpOAuthCallback(0, 10);
    try {
      await callback.start();
      callback.register(() => ({ name: "linear", done: new Promise<boolean>(() => {}) }));
      const response = await fetch(`${callback.url}?state=a&code=b`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("<h1>Return to Zeros</h1>");
    } finally { await callback.stop(); }
  });
});
