import { describe, expect, it } from "vitest";

import {
  catalogForHost,
  faviconUrl,
  mcpLogoCandidates,
  mcpDisplayName,
  mcpLogoIdentity,
  packageName,
  stdioPackage,
} from "../customize/mcp-logo-catalog";
import { MCP_LOGO_MAX_CANDIDATES } from "../customize/mcp-logo-cache";

const remote = (url: string, name = "server") => ({ name, transport: "http", url });
const stdio = (command: string, args: string[], name = "server") => ({ name, transport: "stdio", command, args });

describe("MCP logo catalog", () => {
  it("matches a product's own host and subdomains, never a lookalike", () => {
    expect(catalogForHost("mcp.linear.app")?.id).toBe("linear");
    expect(catalogForHost("linear.app")?.id).toBe("linear");
    expect(catalogForHost("api.githubcopilot.com")?.id).toBe("github");
    expect(catalogForHost("MCP.Notion.com.")?.id).toBe("notion");
    expect(catalogForHost("notlinear.app")).toBeNull();
    expect(catalogForHost("linear.app.example.com")).toBeNull();
    expect(catalogForHost("someone.github.io")).toBeNull();
  });

  it("names the package a runner starts, without its version", () => {
    expect(stdioPackage(stdio("npx", ["-y", "@playwright/mcp@latest"]))).toBe("@playwright/mcp");
    expect(stdioPackage(stdio("/usr/local/bin/npx", ["--yes", "chrome-devtools-mcp@0.6.0", "--headless"]))).toBe("chrome-devtools-mcp");
    expect(stdioPackage(stdio("npx.cmd", ["-p", "@sentry/mcp-server", "sentry-mcp"]))).toBe("@sentry/mcp-server");
    expect(stdioPackage(stdio("pnpm", ["dlx", "@stripe/mcp", "--tools=all"]))).toBe("@stripe/mcp");
    expect(stdioPackage(stdio("uvx", ["mcp-server-fetch==1.0"]))).toBe("mcp-server-fetch");
    expect(stdioPackage(stdio("docker", ["run", "-i", "--rm", "-e", "TOKEN", "ghcr.io/github/github-mcp-server:latest"]))).toBe("ghcr.io/github/github-mcp-server");
    expect(stdioPackage(stdio("docker", ["run", "-i", "someone/other-image"]))).toBeNull();
    expect(stdioPackage(stdio("node", ["server.js"]))).toBeNull();
    expect(stdioPackage(stdio("pnpm", ["install"]))).toBeNull();
    expect(packageName("@scope/name@1.2.3")).toBe("@scope/name");
  });

  it("knows Postgres servers by their packages, with its name and logo (G4, Cust-MCP-Scope #2)", () => {
    for (const server of [stdio("uvx", ["mcp-postgres", "--readonly"], "postgres"), stdio("npx", ["-y", "@modelcontextprotocol/server-postgres", "postgres://x"], "postgres"),
      stdio("uvx", ["postgres-mcp", "--access-mode=restricted"], "postgres"), stdio("docker", ["run", "-i", "--rm", "mcp/postgres", "postgres://x"], "postgres")]) {
      expect(mcpLogoIdentity(server)).toMatchObject({ key: "catalog:postgres", catalog: { name: "Postgres", domain: "postgresql.org" } });
      expect(mcpDisplayName(server)).toBe("Postgres");
    }
    // A renamed server keeps its own name; a lookalike package is not Postgres.
    expect(mcpDisplayName(stdio("uvx", ["mcp-postgres"], "warehouse"))).toBe("warehouse");
    expect(mcpLogoIdentity(stdio("uvx", ["mcp-postgres-lookalike"], "postgres")).catalog).toBeNull();
  });

  it("keys a server by catalog product, host or package, never by owner", () => {
    expect(mcpLogoIdentity(remote("https://mcp.linear.app/mcp", "issues"))).toMatchObject({ key: "catalog:linear", host: "mcp.linear.app", letter: "I" });
    expect(mcpLogoIdentity(remote("https://mcp.example.com/mcp?token=secret"))).toMatchObject({ key: expect.stringMatching(/^host:https:\/\/mcp\.example\.com#[0-9a-z]+$/), catalog: null });
    expect(mcpLogoIdentity(remote("https://mcp.example.com/mcp?token=other")).key).toBe(mcpLogoIdentity(remote("https://mcp.example.com/mcp")).key);
  });

  it("keeps servers that share an unknown host apart, without keeping their path", () => {
    const one = mcpLogoIdentity(remote("https://server.example.net/one/mcp"));
    const two = mcpLogoIdentity(remote("https://server.example.net/s/abc123def456/mcp"));
    expect(one.key).not.toBe(two.key);
    expect(two.key).not.toContain("abc123def456");
    const port = (url: string) => mcpLogoIdentity(remote(url)).key;
    expect(port("http://localhost:3000/mcp")).not.toBe(port("http://localhost:3001/mcp"));
    expect(port("http://localhost:3000/mcp")).not.toBe(port("https://localhost:3000/mcp"));
    expect(port("https://Server.Example.net:443/one/mcp")).toBe(one.key);
    expect(port("https://user:secret@server.example.net/one/mcp")).toBe(one.key);
    expect(port("http://localhost:3000/mcp")).toMatch(/^host:http:\/\/localhost:3000#[0-9a-z]+$/);
    expect(mcpLogoIdentity(stdio("npx", ["-y", "@notionhq/notion-mcp-server"])).key).toBe("catalog:notion");
    expect(mcpLogoIdentity(stdio("npx", ["-y", "some-tool"])).key).toBe("pkg:some-tool");
    expect(mcpLogoIdentity(stdio("./run.sh", [], "  ")).key).toBeNull();
    expect(mcpLogoIdentity(stdio("./run.sh", [], "  ")).letter).toBe("?");
    expect(mcpLogoIdentity(remote("not a url", "émoji")).letter).toBe("É");
  });

  it("refuses favicons of local, private and malformed hosts", () => {
    expect(faviconUrl("linear.app")).toBe("https://linear.app/favicon.ico");
    for (const host of ["localhost", "127.0.0.1", "intranet", "svc.internal", "box.local", "[::1]"]) expect(faviconUrl(host)).toBeNull();
  });

  it("orders catalog, reported icons, then the host favicon", () => {
    const icons = [
      { src: "https://cdn.example.com/dark.png", theme: "dark" as const },
      { src: "https://cdn.example.com/any.png" },
      { src: "http://cdn.example.com/insecure.png" },
    ];
    expect(mcpLogoCandidates(mcpLogoIdentity(remote("https://mcp.linear.app/mcp")), { icons, fetchHost: true })).toEqual([
      "https://linear.app/favicon.ico", "https://cdn.example.com/any.png", "https://cdn.example.com/dark.png",
    ]);
    expect(mcpLogoCandidates(mcpLogoIdentity(remote("https://mcp.example.com/mcp")), { icons, fetchHost: true })).toEqual([
      "https://cdn.example.com/any.png", "https://cdn.example.com/dark.png", "https://mcp.example.com/favicon.ico",
    ]);
  });

  it("bounds the candidates and keeps the favicon", () => {
    const icons = Array.from({ length: 12 }, (_, index) => ({ src: `https://cdn.example.com/${index}.png` }));
    const catalog = mcpLogoCandidates(mcpLogoIdentity(remote("https://mcp.linear.app/mcp")), { icons, fetchHost: true });
    expect(catalog).toHaveLength(MCP_LOGO_MAX_CANDIDATES);
    expect(catalog[0]).toBe("https://linear.app/favicon.ico");
    const host = mcpLogoCandidates(mcpLogoIdentity(remote("https://mcp.example.com/mcp")), { icons, fetchHost: true });
    expect(host).toHaveLength(MCP_LOGO_MAX_CANDIDATES);
    expect(host.at(-1)).toBe("https://mcp.example.com/favicon.ico");
    expect(host.slice(0, 2)).toEqual(["https://cdn.example.com/0.png", "https://cdn.example.com/1.png"]);
  });

  it("contacts only catalog domains for servers found in other tools", () => {
    expect(mcpLogoCandidates(mcpLogoIdentity(remote("https://mcp.example.com/mcp")), { fetchHost: false })).toEqual([]);
    expect(mcpLogoCandidates(mcpLogoIdentity(remote("https://mcp.stripe.com")), { fetchHost: false })).toEqual(["https://stripe.com/favicon.ico"]);
    expect(mcpLogoCandidates(mcpLogoIdentity(remote("http://localhost:3845/mcp")), { fetchHost: true })).toEqual([]);
  });
});
