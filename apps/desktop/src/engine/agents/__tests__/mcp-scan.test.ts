import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  codexPluginMcpServerNames,
  scanCodexPluginMcp,
  scanNativeMcpConfigs,
} from "../mcp-scan";

let home: string;
// $CODEX_HOME wins over the scanned home dir in production, which is correct
// there and would make these fixtures read the developer's real plugin cache
// here. Clear it for the duration.
const realCodexHome = process.env.CODEX_HOME;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "zeros-mcp-scan-"));
  delete process.env.CODEX_HOME;
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  if (realCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = realCodexHome;
});

function write(rel: string, content: string) {
  const p = path.join(home, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, content);
}

const bySource = (out: ReturnType<typeof scanNativeMcpConfigs>, source: string) =>
  out.find((s) => s.source === source)!;

describe("scanNativeMcpConfigs", () => {
  it("imports native cwd and public OAuth metadata without exposing client secrets", () => {
    write(".cursor/mcp.json", JSON.stringify({ mcpServers: {
      remote: { url: "https://example.test/mcp", auth: { CLIENT_ID: "registered", CLIENT_SECRET: "fixture-private-client", scopes: ["read"] } },
      local: { command: "node", cwd: "tools/mcp" },
    } }));
    const result = bySource(scanNativeMcpConfigs(home), "cursor");
    expect(result.servers).toEqual([
      { name: "remote", transport: "http", url: "https://example.test/mcp", oauth: { clientId: "registered", scopes: ["read"], requiresClientSecret: true } },
      { name: "local", transport: "stdio", command: "node", cwd: "tools/mcp" },
    ]);
    expect(result.warning).toMatch(/client secret/i);
    expect(JSON.stringify(result)).not.toContain("fixture-private-client");
  });
  it("preserves explicit SSE, defaults untyped URLs to HTTP, and skips unsupported transports", () => {
    write(".cursor/mcp.json", JSON.stringify({ mcpServers: {
      events: { type: "sse", url: "https://example.test/events", headers: { "X-Version": "1" } },
      untyped: { url: "https://example.test/sse" },
      invalid: { type: "websocket", url: "https://example.test/ws" },
    } }));
    expect(bySource(scanNativeMcpConfigs(home), "cursor").servers).toEqual([
      { name: "events", transport: "sse", url: "https://example.test/events", headers: { "X-Version": "1" } },
      { name: "untyped", transport: "http", url: "https://example.test/sse" },
    ]);
  });

  it("offers Codex project declarations for import", () => {
    const repo = path.join(home, "repo");
    write("repo/.codex/config.toml", '[mcp_servers.project_notes]\ncommand = "notes-server"\n');
    expect(bySource(scanNativeMcpConfigs(home, [repo]), `codex-project:${repo}`)?.servers)
      .toEqual([{ name: "project_notes", transport: "stdio", command: "notes-server" }]);
  });

  it("scans the active CODEX_HOME for both configuration and plugins", () => {
    process.env.CODEX_HOME = path.join(home, "custom-codex");
    write("custom-codex/config.toml", '[mcp_servers.custom_notes]\nurl = "https://notes.example/mcp"\n');
    expect(bySource(scanNativeMcpConfigs(home), "codex").servers)
      .toEqual([{ name: "custom_notes", transport: "http", url: "https://notes.example/mcp" }]);
  });

  it("returns an entry per known home source; all absent when home is empty", () => {
    const out = scanNativeMcpConfigs(home);
    expect(out.map((s) => s.source).sort()).toEqual([
      "claude",
      "claude-desktop",
      "codex",
      "cursor",
      "factory",
    ]);
    expect(out.every((s) => !s.exists && s.servers.length === 0)).toBe(true);
  });

  it("scans per-repo .cursor/mcp.json + .mcp.json for given repo roots (only existing ones)", () => {
    const repo = mkdtempSync(path.join(tmpdir(), "zeros-mcp-repo-"));
    mkdirSync(path.join(repo, ".cursor"), { recursive: true });
    writeFileSync(
      path.join(repo, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { proj: { command: "p-cmd" } } }),
    );
    try {
      const out = scanNativeMcpConfigs(home, [repo]);
      const cursorProj = out.find((s) => s.source === `cursor-project:${repo}`)!;
      expect(cursorProj.exists).toBe(true);
      expect(cursorProj.servers).toEqual([{ name: "proj", transport: "stdio", command: "p-cmd" }]);
      // .mcp.json wasn't created → not surfaced
      expect(out.some((s) => s.source === `project:${repo}`)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("lists a repository's tracked .zeros/settings.toml servers, never an untracked one (D1)", () => {
    const tracked = mkdtempSync(path.join(tmpdir(), "zeros-mcp-tracked-"));
    const untracked = mkdtempSync(path.join(tmpdir(), "zeros-mcp-untracked-"));
    const settings = [
      "[[mcp.servers]]", 'name = "zeros-docs"', 'transport = "http"', 'url = "https://docs.example/mcp"', 'auth = "oauth"', 'oauth_client_id = "docs-client"',
      "", "[[mcp.servers]]", 'name = "lint"', 'transport = "stdio"', 'command = "npx"', 'args = ["-y", "lint-mcp"]',
      "", "[[mcp.servers]]", 'name = "broken"', 'transport = "carrier-pigeon"',
    ].join("\n");
    try {
      for (const repo of [tracked, untracked]) {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        mkdirSync(path.join(repo, ".zeros"), { recursive: true });
        writeFileSync(path.join(repo, ".zeros", "settings.toml"), settings);
      }
      execFileSync("git", ["add", ".zeros/settings.toml"], { cwd: tracked });
      const out = scanNativeMcpConfigs(home, [tracked, untracked]);
      const found = out.find((s) => s.source === `zeros-repo:${tracked}`)!;
      expect(found.label).toBe(`.zeros/settings.toml · ${path.basename(tracked)}`);
      expect(found.servers).toEqual([
        { name: "zeros-docs", transport: "http", url: "https://docs.example/mcp", oauth: { clientId: "docs-client" } },
        { name: "lint", transport: "stdio", command: "npx", args: ["-y", "lint-mcp"] },
      ]);
      expect(out.some((s) => s.source === `zeros-repo:${untracked}`)).toBe(false);
    } finally {
      rmSync(tracked, { recursive: true, force: true });
      rmSync(untracked, { recursive: true, force: true });
    }
  });

  it("parses Cursor mcp.json (stdio + http)", () => {
    write(
      ".cursor/mcp.json",
      JSON.stringify({
        mcpServers: {
          fabric: { url: "https://mcp.api.fabric.so/mcp" },
          fs: { command: "npx", args: ["-y", "fs-mcp"], env: { ROOT: "/tmp" } },
        },
      }),
    );
    const cursor = bySource(scanNativeMcpConfigs(home), "cursor");
    expect(cursor.exists).toBe(true);
    expect(cursor.servers).toEqual([
      { name: "fabric", transport: "http", url: "https://mcp.api.fabric.so/mcp" },
      { name: "fs", transport: "stdio", command: "npx", args: ["-y", "fs-mcp"], env: { ROOT: "/tmp" } },
    ]);
  });

  it("parses Codex config.toml (stdio with env, http with http_headers)", () => {
    write(
      ".codex/config.toml",
      [
        "[mcp_servers.ctx7]",
        'command = "npx"',
        'args = ["-y", "@upstash/context7-mcp"]',
        "[mcp_servers.ctx7.env]",
        'LOG = "debug"',
        "",
        "[mcp_servers.tracker]",
        'url = "https://mcp.tracker.example/mcp"',
        "[mcp_servers.tracker.http_headers]",
        'Authorization = "Bearer x"',
        "",
      ].join("\n"),
    );
    const codex = bySource(scanNativeMcpConfigs(home), "codex");
    expect(codex.servers).toEqual([
      { name: "ctx7", transport: "stdio", command: "npx", args: ["-y", "@upstash/context7-mcp"], env: { LOG: "debug" } },
      { name: "tracker", transport: "http", url: "https://mcp.tracker.example/mcp", headers: { Authorization: "Bearer x" } },
    ]);
  });

  it("parses Claude ~/.claude.json and Factory ~/.factory/mcp.json (mcpServers map)", () => {
    write(".claude.json", JSON.stringify({ mcpServers: { a: { command: "a-cmd" } }, projects: {} }));
    write(".factory/mcp.json", JSON.stringify({ mcpServers: { "Fabric-MCP": { url: "https://mcp.api.fabric.so/mcp" } } }));
    const out = scanNativeMcpConfigs(home);
    expect(bySource(out, "claude").servers).toEqual([{ name: "a", transport: "stdio", command: "a-cmd" }]);
    expect(bySource(out, "factory").servers).toEqual([
      { name: "Fabric-MCP", transport: "http", url: "https://mcp.api.fabric.so/mcp" },
    ]);
  });

  it("keeps Claude Code project declarations separate from the home configuration", () => {
    write(
      ".claude.json",
      JSON.stringify({
        mcpServers: { top: { command: "top-cmd" } },
        projects: {
          "/Users/x/repoA": { mcpServers: { local: { url: "https://local/mcp" }, top: { command: "shadowed" } } },
          "/Users/x/repoB": { mcpServers: { another: { command: "b-cmd" } } },
        },
      }),
    );
    const sources = scanNativeMcpConfigs(home);
    expect(bySource(sources, "claude").servers).toEqual([{ name: "top", transport: "stdio", command: "top-cmd" }]);
    expect(bySource(sources, "claude-project:/Users/x/repoA")).toMatchObject({
      label: "Claude Code (project) · /Users/x/repoA",
      path: path.join(home, ".claude.json"),
      exists: true,
      servers: [
        { name: "local", transport: "http", url: "https://local/mcp" },
        { name: "top", transport: "stdio", command: "shadowed" },
      ],
    });
    expect(bySource(sources, "claude-project:/Users/x/repoB").servers).toEqual([{ name: "another", transport: "stdio", command: "b-cmd" }]);
  });

  it("offers same-named Claude project servers with distinct source identities and project labels", () => {
    write(".claude.json", JSON.stringify({ projects: {
      "/personal/repo": { mcpServers: { database: { url: "https://personal.invalid/mcp" } } },
      "/organization/repo": { mcpServers: { database: { url: "https://organization.invalid/mcp", auth: { CLIENT_ID: "public", CLIENT_SECRET: "fixture-private" } } } },
    } }));
    const sources = scanNativeMcpConfigs(home, ["/organization/repo"]);
    const projects = sources.filter(source => source.source.startsWith("claude-project:"));
    expect(projects).toHaveLength(2);
    expect(new Set(projects.map(source => `${source.source}::${source.servers[0].name}`)).size).toBe(2);
    expect(projects.map(source => source.label)).toEqual([
      "Claude Code (project) · /personal/repo", "Claude Code (project) · /organization/repo",
    ]);
    expect(projects.map(source => source.servers[0])).toMatchObject([
      { name: "database", url: "https://personal.invalid/mcp" },
      { name: "database", url: "https://organization.invalid/mcp" },
    ]);
    expect(projects[1].warning).toMatch(/client secret/i);
    expect(JSON.stringify(sources)).not.toContain("fixture-private");
  });

  it("drops a server with neither command nor url; tolerates a missing mcpServers key", () => {
    write(".cursor/mcp.json", JSON.stringify({ mcpServers: { bad: { foo: "bar" }, ok: { command: "x" } } }));
    write(".factory/mcp.json", JSON.stringify({ somethingElse: true }));
    const out = scanNativeMcpConfigs(home);
    expect(bySource(out, "cursor").servers).toEqual([{ name: "ok", transport: "stdio", command: "x" }]);
    expect(bySource(out, "factory").servers).toEqual([]);
  });

  it("warns (never throws) on malformed JSON / TOML", () => {
    write(".cursor/mcp.json", "{ not json");
    write(".codex/config.toml", "this is [not toml");
    const out = scanNativeMcpConfigs(home);
    expect(bySource(out, "cursor").exists).toBe(true);
    expect(bySource(out, "cursor").warning).toMatch(/parse/i);
    expect(bySource(out, "codex").warning).toMatch(/parse/i);
  });
});

describe("scanCodexPluginMcp — connectors installed from the Codex sidebar", () => {
  const pluginManifest = (rel: string, servers: unknown) =>
    write(
      path.join(".codex/plugins/cache", rel, ".mcp.json"),
      JSON.stringify({ mcpServers: servers }),
    );

  it("finds a server a plugin declares but config.toml never mentions", () => {
    // This is the whole reason the source exists: `cloudflare-api` lives in the
    // plugin bundle, so a config.toml-only scan reports nothing and the user is
    // left with no way to adopt a server they are actively using.
    pluginManifest("openai-curated-remote/cloudflare/0.1.2", {
      "cloudflare-api": { type: "http", url: "https://mcp.cloudflare.com/mcp" },
    });

    const found = scanCodexPluginMcp(home);
    expect(found.exists).toBe(true);
    expect(found.servers).toEqual([
      {
        name: "cloudflare-api",
        transport: "http",
        url: "https://mcp.cloudflare.com/mcp",
      },
    ]);
  });

  it("skips a launcher whose command resolves against the plugin directory", () => {
    // A relative command needs the manifest's `cwd`, which a Zeros
    // registration cannot carry — importing it would create a server that
    // cannot start.
    pluginManifest("openai-bundled/computer-use/1.0.1", {
      "computer-use": { command: "./bin/launcher", args: ["mcp"], cwd: "." },
      absolute: { command: "/usr/local/bin/real" },
    });

    expect(scanCodexPluginMcp(home).servers.map((s) => s.name)).toEqual([
      "absolute",
    ]);
  });

  it("reads one version per plugin, not every cached copy", () => {
    pluginManifest("m/dup/1.0.0", { dup: { type: "http", url: "https://a" } });
    pluginManifest("m/dup/2.0.0", { dup: { type: "http", url: "https://b" } });

    expect(scanCodexPluginMcp(home).servers).toHaveLength(1);
  });

  it("is absent, not an error, when no plugin cache exists", () => {
    const found = scanCodexPluginMcp(home);
    expect(found.exists).toBe(false);
    expect(found.servers).toEqual([]);
    expect(found.warning).toBeUndefined();
    // An empty plugin cache must not add a noise row to the import dialog.
    expect(
      scanNativeMcpConfigs(home).some((s) => s.source === "codex-plugins"),
    ).toBe(false);
  });

  it("joins the import list once it has something to offer", () => {
    pluginManifest("openai-curated-remote/linear/5.0.1", {
      linear: { type: "http", url: "https://mcp.linear.app/mcp" },
    });

    const source = scanNativeMcpConfigs(home).find(
      (s) => s.source === "codex-plugins",
    );
    expect(source?.label).toBe("Codex plugins");
    expect(source?.servers.map((s) => s.name)).toEqual(["linear"]);
  });
});

describe("codexPluginMcpServerNames — the disable list", () => {
  it("includes launchers the import scan deliberately drops", () => {
    write(
      ".codex/plugins/cache/openai-bundled/computer-use/1.0.1/.mcp.json",
      JSON.stringify({
        mcpServers: {
          "computer-use": { command: "./bin/launcher", cwd: "." },
          "cloudflare-api": { type: "http", url: "https://mcp.cloudflare.com" },
        },
      }),
    );

    // Importing wants a server that can start, so a relative launcher is not
    // offered. Disabling only needs the name — skipping it would leave the
    // server running, which is the opposite of the point.
    expect(scanCodexPluginMcp(home).servers.map((s) => s.name)).toEqual([
      "cloudflare-api",
    ]);
    expect(codexPluginMcpServerNames(home).sort()).toEqual([
      "cloudflare-api",
      "computer-use",
    ]);
  });

  it("is empty, not an error, without a plugin cache", () => {
    expect(codexPluginMcpServerNames(home)).toEqual([]);
  });
});
