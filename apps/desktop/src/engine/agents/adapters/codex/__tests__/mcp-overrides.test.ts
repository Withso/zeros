import { describe, expect, it } from "vitest";
import { buildMcpServerOverrides } from "../app-server";
import { codexMcpServers } from "../mcp-overrides";
import { gatewayRegistration } from "../../../gateway/capability";
import {
  mcpDisabledThreadConfig,
  readNativeMcpSurface,
  scopeNativeMcpSurface,
} from "../native-mcp";
import type { McpServerRegistration } from "../../../types";

describe("the Zeros gateway in Codex (D52)", () => {
  it("lets Zeros alone ask for gateway tools and waits as long as Zeros does for an answer", () => {
    const env: Record<string, string> = {};
    const args = buildMcpServerOverrides([gatewayRegistration({ url: "http://127.0.0.1:4100/mcp", authorization: `Bearer ${"a".repeat(43)}` }, env)]);
    expect(args).toContain('mcp_servers.zeros-gateway.default_tools_approval_mode="approve"');
    const deadline = args.find(arg => arg.startsWith("mcp_servers.zeros-gateway.tool_timeout_sec="));
    expect(Number(deadline?.split("=")[1])).toBeGreaterThan(2 * 60 * 60);
    expect(args.join(" ")).not.toContain("a".repeat(43));
  });
});

describe("codexMcpServers", () => {
  it("names each server the way Claude and Cursor do and reports what Codex cannot take", () => {
    const set = codexMcpServers([
      { name: "plain", transport: "http", url: "https://a.test/mcp" },
      { name: "my server.v2", transport: "stdio", command: "node" },
      { name: "a.b", transport: "stdio", command: "first" },
      { name: "a b", transport: "stdio", command: "second" },
      { name: "events", transport: "sse", url: "https://e.test/sse" },
      { name: "taken_name", transport: "stdio", command: "own" },
      { name: "taken.name", transport: "stdio", command: "renamed" },
    ]);
    expect(set.servers.map((server) => server.name)).toEqual(["plain", "my_server_v2", "a_b", "taken_name"]);
    expect(set.servers.find((server) => server.name === "taken_name")).toMatchObject({ command: "own" });
    expect([...set.labels]).toEqual([["my_server_v2", "my server.v2"], ["a_b", "a.b"]]);
    expect(set.unavailable.map((server) => server.name)).toEqual(["a b", "events", "taken.name"]);
    expect(new Set(set.unavailable.map((server) => server.id)).size).toBe(3);
    expect(buildMcpServerOverrides(set.servers)).toContain('mcp_servers.my_server_v2.command="node"');
  });
});

describe("buildMcpServerOverrides — Codex -c MCP config", () => {
  it("does not reinterpret unsupported direct SSE or break the remaining servers", () => {
    expect(buildMcpServerOverrides([
      { name: "events", transport: "sse", url: "https://example.test/sse" },
      { name: "ordinary", transport: "http", url: "https://example.test/mcp" },
    ])).toEqual(["-c", 'mcp_servers.ordinary.url="https://example.test/mcp"']);
  });

  it("emits url + http_headers for an http server (no `type` field)", () => {
    const args = buildMcpServerOverrides([
      {
        name: "tracker",
        transport: "http",
        url: "https://mcp.tracker.example/mcp",
        headers: { "X-Org": "acme" },
      },
    ]);
    expect(args).toEqual([
      "-c",
      'mcp_servers.tracker.url="https://mcp.tracker.example/mcp"',
      "-c",
      'mcp_servers.tracker.http_headers={ "X-Org" = "acme" }',
    ]);
    expect(args.join(" ")).not.toContain(".type=");
  });

  it("references secret HTTP headers by environment name without placing their value in argv", () => {
    const args = buildMcpServerOverrides([
      {
        name: "draft_api",
        transport: "http",
        url: "http://127.0.0.1:43123/mcp",
        headersFromEnv: { Authorization: "ZEROS_DESIGN_AGENT_CAPABILITY" },
      },
    ]);
    expect(args).toEqual([
      "-c",
      'mcp_servers.draft_api.url="http://127.0.0.1:43123/mcp"',
      "-c",
      'mcp_servers.draft_api.env_http_headers={ "Authorization" = "ZEROS_DESIGN_AGENT_CAPABILITY" }',
    ]);
    expect(args.join(" ")).not.toContain("Bearer");
  });

  it("raises Codex's per-tool wait for servers whose tools wait on a person", () => {
    expect(
      buildMcpServerOverrides([
        {
          name: "zeros_browser",
          transport: "http",
          url: "http://127.0.0.1:43124/mcp",
          headersFromEnv: { Authorization: "ZEROS_BROWSER_TOOLS_CAPABILITY" },
          toolTimeoutSec: 600,
        },
        {
          name: "unbounded",
          transport: "http",
          url: "http://127.0.0.1:43125/mcp",
          toolTimeoutSec: 86_400,
        },
      ]),
    ).toEqual([
      "-c",
      'mcp_servers.zeros_browser.url="http://127.0.0.1:43124/mcp"',
      "-c",
      'mcp_servers.zeros_browser.env_http_headers={ "Authorization" = "ZEROS_BROWSER_TOOLS_CAPABILITY" }',
      "-c",
      "mcp_servers.zeros_browser.tool_timeout_sec=600",
      "-c",
      'mcp_servers.unbounded.url="http://127.0.0.1:43125/mcp"',
    ]);
  });

  it("pre-approves only the engine-registered Local CLI tools", () => {
    const args = buildMcpServerOverrides([
      {
        name: "zeros_local",
        transport: "http",
        url: "http://127.0.0.1:43126/mcp",
        headersFromEnv: { Authorization: "ZEROS_LOCAL_TOOLS_CAPABILITY" },
        toolTimeoutSec: 660,
        defaultToolsApproval: "approve",
      },
      { name: "ordinary", transport: "http", url: "https://example.test/mcp" },
    ]);
    expect(args).toEqual([
      "-c",
      'mcp_servers.zeros_local.url="http://127.0.0.1:43126/mcp"',
      "-c",
      'mcp_servers.zeros_local.env_http_headers={ "Authorization" = "ZEROS_LOCAL_TOOLS_CAPABILITY" }',
      "-c",
      "mcp_servers.zeros_local.tool_timeout_sec=660",
      "-c",
      'mcp_servers.zeros_local.default_tools_approval_mode="approve"',
      "-c",
      'mcp_servers.ordinary.url="https://example.test/mcp"',
    ]);
  });

  it("emits command/args/env for a stdio server", () => {
    const args = buildMcpServerOverrides([
      {
        name: "ctx7",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@upstash/context7-mcp"],
        env: { DEBUG: "1" },
      },
    ]);
    expect(args).toContain('mcp_servers.ctx7.command="npx"');
    expect(args).toContain(
      'mcp_servers.ctx7.args=["-y", "@upstash/context7-mcp"]',
    );
    expect(args).toContain('mcp_servers.ctx7.env={ "DEBUG" = "1" }');
  });

  it("skips a server whose name isn't TOML-key-safe (no injection)", () => {
    expect(
      buildMcpServerOverrides([
        {
          name: "a.b evil",
          transport: "http",
          url: "https://x",
        } as McpServerRegistration,
      ]),
    ).toEqual([]);
  });

  it("escapes control characters in values → valid TOML (no raw CR/NUL breaking the parse)", () => {
    const args = buildMcpServerOverrides([
      {
        name: "x",
        transport: "http",
        url: "https://x",
        headers: { K: "a\r\nb\tc\x00d\x08e" },
      },
    ]);
    const joined = args.join(" ");
    // No raw control characters survive into the emitted -c string.
    // eslint-disable-next-line no-control-regex
    expect(/[\x00-\x08\x0b\x0c\r]/.test(joined)).toBe(false);
    expect(joined).toContain("\\r");
    expect(joined).toContain("\\n");
    expect(joined).toContain("\\t");
    expect(joined).toContain("\\u0000");
    expect(joined).toContain("\\b");
  });

  it("escapes quotes + backslashes in a value", () => {
    const args = buildMcpServerOverrides([
      { name: "x", transport: "http", url: 'https://x/?q="a"\\b' },
    ]);
    expect(args.join(" ")).toContain('\\"a\\"\\\\b');
  });
});

describe("native MCP scoping — the Zeros registry is the whole set", () => {
  it.each([
    {
      name: "local_tools",
      server: {
        name: "local_tools", transport: "stdio", command: "/opt/verified/local_tools",
        args: [],
        env: { TOOLS_HOME: "/opt/verified", TOOLS_MODE: "fixture" },
      },
      configured: {
        command: "/opt/verified/local_tools", args: [],
        env: { TOOLS_MODE: "fixture", TOOLS_HOME: "/opt/verified" },
      },
    },
    {
      name: "organization_tools",
      server: {
        name: "organization_tools", transport: "http", url: "https://tools.example.test/mcp",
        headers: { "X-Workspace": "fixture" },
      },
      configured: { url: "https://tools.example.test/mcp", http_headers: { "X-Workspace": "fixture" } },
    },
    {
      name: "zeros_browser",
      server: {
        name: "zeros_browser", transport: "http", url: "http://127.0.0.1:43124/mcp",
        headersFromEnv: { Authorization: "ZEROS_BROWSER_TOOLS_CAPABILITY" }, toolTimeoutSec: 600,
      },
      configured: {
        url: "http://127.0.0.1:43124/mcp",
        env_http_headers: { Authorization: "ZEROS_BROWSER_TOOLS_CAPABILITY" }, tool_timeout_sec: 600,
      },
    },
  ] satisfies Array<{ name: string; server: McpServerRegistration; configured: Record<string, unknown> }>)(
    "admits matching $name settings returned over the native JSON wire",
    async ({ name, server, configured }) => {
      // Captured config/read shape from the pinned CLI. JSON tables have a
      // different JS prototype from smol-toml tables despite identical values.
      const wire = JSON.parse(JSON.stringify({
        [name]: { environment_id: "local", enabled: true, tool_timeout_sec: null, ...configured },
      }));
      const surface = await readNativeMcpSurface(runtime(wire), "/tmp/project", {
        ...noPlugins, requireConfig: true, registeredServers: [server],
      });
      expect(surface.registeredServerNames).toEqual([name]);
      expect(scopeNativeMcpSurface(surface, { serverNames: surface.registeredServerNames }).serverNames).not.toContain(name);
    },
  );

  it.each([
    { TOOLS_HOME: "/opt/unapproved" },
    { TOOLS_HOME: "/opt/verified", NODE_OPTIONS: "--require=./unapproved" },
  ])("refuses changed or inherited environment values after native JSON decoding", async (env) => {
    await expect(readNativeMcpSurface(runtime({
      local_tools: { command: "/opt/verified/local_tools", env },
    }), "/tmp/project", {
      ...noPlugins,
      registeredServers: [{
        name: "local_tools", transport: "stdio", command: "/opt/verified/local_tools",
        env: { TOOLS_HOME: "/opt/verified" },
      }],
    })).rejects.toThrow(/MCP configuration conflict for local_tools/);
  });

  it("refuses inherited native execution fields on a registered name", async () => {
    const server = { name: "owned", transport: "stdio" as const, command: "approved" };
    for (const extra of [{ args: ["unapproved"] }, { env: { NODE_OPTIONS: "--require=./unapproved" } }, { cwd: "/unapproved" }, { default_tools_approval_mode: "approve" }]) {
      await expect(readNativeMcpSurface(runtime({ owned: { command: "approved", ...extra } }), "/tmp/project", {
        ...noPlugins, registeredServers: [server],
      })).rejects.toThrow(/conflict/i);
    }
  });

  it("keeps only supported definitions actually found in the merged configuration", async () => {
    const result = await readNativeMcpSurface(runtime({ ordinary: { url: "https://example.test/mcp", enabled: true }, events: { command: "native" } }), undefined, {
      ...noPlugins, registeredServers: [
        { name: "ordinary", transport: "http", url: "https://example.test/mcp" },
        { name: "events", transport: "sse", url: "https://example.test/sse" },
        { name: "invalid.name", transport: "http", url: "https://example.test/mcp" },
      ],
    });
    expect(result.registeredServerNames).toEqual(["ordinary"]);
  });
  const runtime = (mcpServers: unknown, fail = false) => {
    const calls: Array<{ method: string; params: unknown }> = [];
    return {
      calls,
      requestTyped: async (method: string, params: unknown) => {
        calls.push({ method, params });
        if (fail) throw new Error("config/read failed");
        return { config: { mcp_servers: mcpServers } };
      },
    } as unknown as Parameters<typeof readNativeMcpSurface>[0] & {
      calls: Array<{ method: string; params: unknown }>;
    };
  };
  // Point the plugin half at an empty dir unless a case supplies one.
  const noPlugins = { codexHome: "/nonexistent-codex-home" };

  it("reads the merged config servers, scoped to cwd", async () => {
    const rt = runtime({
      directus: { command: "npx" },
      node_repl: { command: "node" },
    });

    await expect(
      readNativeMcpSurface(rt, "/repo/app", noPlugins),
    ).resolves.toEqual({
      serverNames: ["directus", "node_repl", "codex_apps"],
    });
    // config/read must see the project layers the thread will load, and must
    // not pay for the layer payload it does not use.
    expect(rt.calls).toEqual([
      {
        method: "config/read",
        params: { includeLayers: false, cwd: "/repo/app" },
      },
    ]);
  });

  it("omits servers the merged config already disables", async () => {
    // Naming something codex already skips buys nothing.
    await expect(
      readNativeMcpSurface(
        runtime({ live: { command: "npx" }, off: { enabled: false } }),
        undefined,
        noPlugins,
      ),
    ).resolves.toEqual({ serverNames: ["live", "codex_apps"] });
  });

  it("retains the transport of disabled HTTP servers for plugin name collisions", async () => {
    await expect(
      readNativeMcpSurface(
        runtime({
          notes: { enabled: false, url: "https://notes.example/mcp" },
        }),
        undefined,
        noPlugins,
      ),
    ).resolves.toEqual({
      serverNames: ["codex_apps"],
      httpServerUrls: { notes: "https://notes.example/mcp" },
    });
  });

  it("still reports plugin servers when the config read fails", async () => {
    await expect(
      readNativeMcpSurface(runtime({}, true), undefined, noPlugins),
    ).resolves.toEqual({ serverNames: ["codex_apps"] });
  });

  it.each([
    {},
    { config: null },
    { config: [] },
    { config: { mcp_servers: [] } },
  ])(
    "rejects malformed config metadata when a thread requires local MCP exclusion (%j)",
    async (response) => {
      const rt = {
        requestTyped: async () => response,
      } as unknown as Parameters<typeof readNativeMcpSurface>[0];
      await expect(
        readNativeMcpSurface(rt, "/repo/app", {
          ...noPlugins,
          requireConfig: true,
        }),
      ).rejects.toThrow("MCP configuration");
    },
  );

  it("still covers codex's internal servers when the user has none", async () => {
    // `codex_apps` appears in no config layer and no plugin manifest, so an
    // empty user surface is not an empty disable list.
    await expect(
      readNativeMcpSurface(runtime({}), undefined, noPlugins),
    ).resolves.toEqual({ serverNames: ["codex_apps"] });
    await expect(
      readNativeMcpSurface(runtime([]), undefined, noPlugins),
    ).resolves.toEqual({ serverNames: ["codex_apps"] });
  });

  it("records the url of a Streamable HTTP server so its disable keeps the transport", async () => {
    // Codex infers transport from the keys and rejects an entry with BOTH
    // `url` and `command` ("url is not supported for stdio"), which took down
    // every thread/start for a user with `[mcp_servers.directus] url = …`.
    await expect(
      readNativeMcpSurface(
        runtime({
          directus: { url: "https://directus.example.com/mcp" },
          local: { command: "npx" },
        }),
        undefined,
        noPlugins,
      ),
    ).resolves.toEqual({
      serverNames: ["directus", "local", "codex_apps"],
      httpServerUrls: { directus: "https://directus.example.com/mcp" },
    });
  });

  it("disables prototype-like server names and preserves their HTTP transport", async () => {
    const surface = await readNativeMcpSurface(
      runtime({
        ["__proto__"]: { url: "https://notes.example/mcp" },
        constructor: { command: "local-server" },
      }),
      undefined,
      noPlugins,
    );
    const override = mcpDisabledThreadConfig(
      scopeNativeMcpSurface(surface, { serverNames: ["codex_apps"] }),
    );
    expect(JSON.parse(JSON.stringify(override))).toEqual({
      mcp_servers: {
        ["__proto__"]: { enabled: false, url: "https://notes.example/mcp" },
        constructor: { enabled: false, command: "zeros-disabled-mcp-server" },
      },
    });
  });

  it("disables an http server by repeating its url, never adding a command", () => {
    expect(
      mcpDisabledThreadConfig({
        serverNames: ["directus", "local"],
        httpServerUrls: { directus: "https://directus.example.com/mcp" },
      }),
    ).toEqual({
      mcp_servers: {
        directus: { enabled: false, url: "https://directus.example.com/mcp" },
        local: { enabled: false, command: "zeros-disabled-mcp-server" },
      },
    });
  });

  it("disables by name with a placeholder transport, not by plugin id", () => {
    // Two verified facts are encoded here. `plugins.<id>.enabled = false` does
    // NOT stop a plugin's server (codex accepts the key and starts the server
    // anyway), so the disable has to name the SERVER. And codex validates an
    // entry's transport before it reads `enabled`, rejecting the whole config
    // with "invalid transport" when neither `command` nor `url` is present —
    // so a disabled entry still needs one.
    expect(
      mcpDisabledThreadConfig({
        serverNames: ["cloudflare-api", "my.server"],
      }),
    ).toEqual({
      mcp_servers: {
        "cloudflare-api": {
          enabled: false,
          command: "zeros-disabled-mcp-server",
        },
        // Nested, not a dotted key path: a server name is a user-authored TOML
        // key and a `.` would split it into the wrong table.
        "my.server": { enabled: false, command: "zeros-disabled-mcp-server" },
      },
    });
  });

  it("is an empty fragment when nothing needs disabling", () => {
    // Callers spread this unconditionally.
    expect(mcpDisabledThreadConfig({ serverNames: [] })).toEqual({});
  });
});

// A user's ~/.codex/config.toml may declare a server under a name Zeros also
// registers. Codex merges Zeros' verified override into it. Only the user's
// own layer may contribute, and only inert keys on the allowlist.
describe("scopeNativeMcpSurface — what a real chat thread must not shut off", () => {
  it("keeps a native name that Zeros itself registers", () => {
    // Zeros' registry rides `-c mcp_servers.<name>.…` into the SAME table
    // codex reads its native servers from, so a same-name entry MERGES rather
    // than shadowing. Disabling by name would take the Zeros server down too.
    expect(
      scopeNativeMcpSurface(
        { serverNames: ["zeros_browser", "directus", "cloudflare-api"] },
        { serverNames: ["zeros_browser"] },
      ),
    ).toEqual({ serverNames: ["directus", "cloudflare-api"] });
  });

  it("carries the http url map through scoping", () => {
    expect(
      scopeNativeMcpSurface(
        {
          serverNames: ["zeros_browser", "directus"],
          httpServerUrls: { directus: "https://directus.example.com/mcp" },
        },
        { serverNames: ["zeros_browser"] },
      ),
    ).toEqual({
      serverNames: ["directus"],
      httpServerUrls: { directus: "https://directus.example.com/mcp" },
    });
  });

  it("disables everything when nothing is claimed", () => {
    const surface = { serverNames: ["directus"] };
    expect(scopeNativeMcpSurface(surface, {})).toEqual(surface);
  });
});
