import { describe, expect, it } from "vitest";
import { McpConfigSchema, legacyRuntimeMcpServers, mcpBothRunNames, mcpOrganizationNameSuffix, mergeMcpSecrets, materializeMcp, selectMcpEntries, selectMcpEntriesByOwner, SECRET_REF, newOAuthBinding, sameOAuthIdentity,
  reconcileToolPermissions, toolPermissionsOf, unpromptedOffTools, withToolPermissions, TOO_MANY_MCP_TOOLS, assertMcpCommandRunsInCloud,
  foldMemberToolPermissions, memberToolPermissionsFrom, strictestToolPermissions, workerRuntimeMcpServers } from "./model.js";

describe("organization MCP configuration", () => {
  it("seals every new variable/header and retains only explicit same-row references", () => {
    const config = McpConfigSchema.parse({ name: "tool", transport: "http", url: "https://tools.example.test/mcp", auth: "header",
      env: { KEY: "fixture-value" }, headers: { Authorization: "Bearer fixture-token", "X-Context": "fixture-context" } });
    const saved = mergeMcpSecrets(config, {}, {});
    expect(JSON.stringify(saved.config)).not.toContain("fixture-");
    expect(saved.config.headers).toEqual({ Authorization: SECRET_REF, "X-Context": SECRET_REF });
    expect(materializeMcp(saved.config, saved.secrets)).toMatchObject({ headers: config.headers });
    expect(mergeMcpSecrets(saved.config, {}, saved.secrets).secrets).toEqual(saved.secrets);
    expect(() => mergeMcpSecrets(saved.config, { headers: { Authorization: null } }, saved.secrets)).toThrow();
    expect(() => mergeMcpSecrets(saved.config, {}, {})).toThrow();
  });

  it("refuses a command or working folder on one computer, keeping one saved so before (D19, D77)", () => {
    const stdio = (extra: Record<string, unknown>) => McpConfigSchema.parse({ name: "db", transport: "stdio", command: "npx", ...extra });
    for (const command of ["/Users/me/bin/db-mcp", "~/bin/db-mcp", "./db-mcp", "../db-mcp", "bin/db-mcp", "C:\\tools\\db.exe", "~", "."])
      expect(() => assertMcpCommandRunsInCloud(stdio({ command }), undefined)).toThrow(expect.objectContaining({ status: 422, code: "mcp_command_on_this_computer" }));
    expect(() => assertMcpCommandRunsInCloud(stdio({ cwd: "/Users/me/db" }), undefined)).toThrow(expect.objectContaining({ status: 422 }));
    for (const command of ["npx", "uvx", "node", "docker", "python"]) expect(() => assertMcpCommandRunsInCloud(stdio({ command }), undefined)).not.toThrow();
    expect(() => assertMcpCommandRunsInCloud(McpConfigSchema.parse({ name: "web", transport: "http", url: "https://example.test/mcp" }), undefined)).not.toThrow();
    // Saved before the rule: edits that keep its command and folder still save; changing them to another path doesn't.
    const saved = stdio({ command: "/opt/db-mcp", cwd: "/srv/db" });
    expect(() => assertMcpCommandRunsInCloud({ ...saved, enabled: false }, saved)).not.toThrow();
    expect(() => assertMcpCommandRunsInCloud({ ...saved, command: "/opt/other" }, saved)).toThrow();
  });

  it("requires loopback HTTP for a launched endpoint, preserving legacy SSE", () => {
    for (const listen_url of ["http://127.0.0.1:8123/mcp", "http://localhost:8123/mcp", "http://[::1]:8123/mcp"])
      expect(McpConfigSchema.safeParse({ name: "local", transport: "stdio", command: "server", listen_url }).success).toBe(true);
    for (const listen_url of ["https://example.test/mcp", "http://127.example.test:8/mcp", "http://169.254.169.254/mcp", "http://user@127.0.0.1:8/mcp"])
      expect(McpConfigSchema.safeParse({ name: "local", transport: "stdio", command: "server", listen_url }).success).toBe(false);
    expect(McpConfigSchema.safeParse({ name: "old", transport: "sse", url: "https://example.test/sse" }).success).toBe(true);
  });

  it("uses private/project precedence and disabled shadows without leaking another repository", () => {
    const base = { id: "id", ownerUserId: null, repository: null, config: { name: "tool", transport: "stdio" as const, command: "shared" } };
    const selected = selectMcpEntries([
      base,
      { ...base, id: "project", repository: "org/one", config: { ...base.config, command: "project" } },
      { ...base, id: "private", ownerUserId: "me", config: { ...base.config, command: "mine" } },
      { ...base, id: "foreign", ownerUserId: "other", config: { ...base.config, name: "other" } },
      { ...base, id: "foreign-repo", repository: "org/two", config: { ...base.config, name: "other-repo" } },
    ], "me", "org/one");
    expect(selected.map(row => row.id)).toEqual(["private"]);
    expect(selectMcpEntries([base, { ...base, id: "disabled", ownerUserId: "me", config: { ...base.config, enabled: false } }], "me", "org/one")).toEqual([]);
  });

  it("lets an own server and the organization's of the same name both run, claiming names within each owner (D2)", () => {
    const base = { id: "shared", ownerUserId: null, repository: null, config: { name: "tool", transport: "stdio" as const, command: "shared" } };
    const entries = [
      base,
      { ...base, id: "shared-project", repository: "org/one", config: { ...base.config, command: "project" } },
      { ...base, id: "private", ownerUserId: "me", config: { ...base.config, command: "mine" } },
      { ...base, id: "private-project", ownerUserId: "me", repository: "org/one", config: { ...base.config, command: "mine-project" } },
      { ...base, id: "foreign", ownerUserId: "other" },
      { ...base, id: "shared-two", repository: "org/two" },
    ];
    expect(selectMcpEntriesByOwner(entries, "me", "org/one")).toEqual({ entries: [entries[3], entries[1]], offByCopy: new Set() });
    expect(selectMcpEntriesByOwner(entries, "me", "org/two").entries.map(entry => entry.id)).toEqual(["private", "shared-two"]);
    // The previous rule is unchanged.
    expect(selectMcpEntries(entries, "me", "org/one").map(entry => entry.id)).toEqual(["private-project"]);
  });

  it("keeps an organization server off while the member's own copy of it is off (D57)", () => {
    const base = { id: "shared", ownerUserId: null, repository: null, config: { name: "tool", transport: "stdio" as const, command: "shared" } };
    const off = { ...base, id: "copy", ownerUserId: "me", config: { ...base.config, enabled: false } };
    expect(selectMcpEntriesByOwner([base, off], "me", "org/one")).toEqual({ entries: [base], offByCopy: new Set(["shared"]) });
    // Only in the repository the copy is for, and only for its owner.
    const projectOff = { ...off, repository: "org/one" };
    expect(selectMcpEntriesByOwner([base, projectOff], "me", "org/one").offByCopy).toEqual(new Set(["shared"]));
    expect(selectMcpEntriesByOwner([base, projectOff], "me", "org/two").offByCopy).toEqual(new Set());
    expect(selectMcpEntriesByOwner([base, { ...off, ownerUserId: "other" }], "me", "org/one").offByCopy).toEqual(new Set());
    // A copy that runs, or one of another name, does not.
    expect(selectMcpEntriesByOwner([base, { ...off, config: base.config }], "me", "org/one").offByCopy).toEqual(new Set());
    expect(selectMcpEntriesByOwner([base, { ...off, config: { ...off.config, name: "Tool" } }], "me", "org/one").offByCopy).toEqual(new Set());
    // An own repository server that is on keeps the name even when an own
    // every-repository copy is off, as it did before both run.
    const onProject = { ...base, id: "on", ownerUserId: "me", repository: "org/one" };
    expect(selectMcpEntriesByOwner([base, off, onProject], "me", "org/one")).toEqual({ entries: [onProject, base], offByCopy: new Set() });
  });

  it("names the organization's server by its owner only when an own server of that name also runs", () => {
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    expect(mcpBothRunNames([{ id: id(1), name: "Linear", owner: "user" }, { id: id(2), name: "Linear", owner: "organization" },
      { id: id(3), name: "GitHub", owner: "organization" }])).toEqual(new Map([[id(2), "Linear-org"]]));
    // A name another server's tool namespace already has gets the ID's first 8, then all of it.
    expect(mcpBothRunNames([{ id: id(1), name: "a b", owner: "user" }, { id: id(2), name: "a b", owner: "organization" },
      { id: id(3), name: "A_b-ORG", owner: "organization" }])).toEqual(new Map([[id(2), "a b-org-00000000"]]));
    expect(mcpBothRunNames([{ id: id(1), name: "a", owner: "user" }, { id: id(2), name: "a", owner: "organization" },
      { id: id(3), name: "a-org", owner: "user" }, { id: id(4), name: "a-org-00000000", owner: "user" }]).get(id(2)))
      .toBe("a-org-00000000000040008000000000000002");
    // Every candidate taken: count up after the whole ID instead of reusing a taken name.
    expect(mcpBothRunNames([{ id: id(1), name: "a", owner: "user" }, { id: id(2), name: "a", owner: "organization" },
      { id: id(3), name: "a-org", owner: "user" }, { id: id(4), name: "a-org-00000000", owner: "user" },
      { id: id(5), name: "a-org-00000000000040008000000000000002", owner: "user" }]).get(id(2)))
      .toBe("a-org-00000000000040008000000000000002-2");
    // Within 128 characters, never splitting a character.
    const long = `${"x".repeat(124)}\u{1F600}`;
    const named = mcpBothRunNames([{ id: id(1), name: long, owner: "user" }, { id: id(2), name: long, owner: "organization" }]).get(id(2))!;
    expect(named).toBe(`${"x".repeat(124)}-org`);
    expect(named.length).toBeLessThanOrEqual(128);
  });

  it("names the organization's server by its organization (D21), each candidate free of the other names", () => {
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    expect(mcpBothRunNames([{ id: id(1), name: "linear", owner: "user" }, { id: id(2), name: "linear", owner: "organization" }], "-acme"))
      .toEqual(new Map([[id(2), "linear-acme"]]));
    expect(mcpBothRunNames([{ id: id(1), name: "linear", owner: "user" }, { id: id(2), name: "linear", owner: "organization" },
      { id: id(3), name: "LINEAR-acme ", owner: "organization" }], "-acme").get(id(2))).toBe("linear-acme-00000000");
  });

  it("turns an organization's name into a tool-namespace suffix, -org when nothing of it survives", () => {
    expect(mcpOrganizationNameSuffix("Acme")).toBe("-acme");
    expect(mcpOrganizationNameSuffix("  Acme, Inc. ")).toBe("-acme-inc");
    expect(mcpOrganizationNameSuffix("Café Zürich")).toBe("-cafe-zurich");
    expect(mcpOrganizationNameSuffix("株式会社")).toBe("-org");
    expect(mcpOrganizationNameSuffix("")).toBe("-org");
    expect(mcpOrganizationNameSuffix(null)).toBe("-org");
    const long = mcpOrganizationNameSuffix(`${"a".repeat(31)} ${"b".repeat(40)}`);
    expect(long).toBe(`-${"a".repeat(31)}`);
    expect(long.length).toBeLessThanOrEqual(33);
  });

  it("compares the complete canonical OAuth identity without treating tool policy or names as credentials", () => {
    const config = McpConfigSchema.parse({ name: "a", transport: "http", auth: "oauth", url: "https://example.test/mcp",
      oauth_client_id: "https://client.example.test/metadata.json", oauth_scopes: ["b", "a"] });
    const identity = { config, secrets: { oauthClientSecret: "fixture-secret" } };
    for (const next of [{ ...config, oauth_scopes: ["a", "b", "a"] }, { ...config, oauth_client_mode: "custom" },
      { ...config, name: "renamed", enabled: false, credential_id: "different", disabled_tools: ["hidden"], env: { KEY: SECRET_REF }, headers: { "X-Context": SECRET_REF } }])
      expect(sameOAuthIdentity(identity, { config: McpConfigSchema.parse(next), secrets: { ...identity.secrets, env: { KEY: "fixture-env" }, headers: { "X-Context": "fixture-header" } } })).toBe(true);
    for (const next of [{ ...config, url: "https://example.test/other" }, { ...config, transport: "sse" }, { ...config, auth: "none" },
      ...["auto", "metadata", "dynamic"].map(oauth_client_mode => ({ ...config, oauth_client_mode })),
      { ...config, oauth_client_id: "other" }, { ...config, oauth_scopes: ["write"] }, { name: "a", transport: "stdio", command: "server" }])
      expect(sameOAuthIdentity(identity, { config: McpConfigSchema.parse(next), secrets: identity.secrets })).toBe(false);
    for (const oauthClientSecret of ["fixture-secreu", "short", "", undefined])
      expect(sameOAuthIdentity(identity, { config, secrets: { oauthClientSecret } })).toBe(false);
  });

  it("creates independent 32-byte opaque markers without identity or server-key input", () => {
    const bindings = Array.from({ length: 16 }, () => newOAuthBinding());
    for (const binding of bindings) expect(binding).toMatch(/^[a-f0-9]{64}$/);
    expect(new Set(bindings).size).toBe(bindings.length);
  });

  it("preserves normalized defaults and absent-secret identity semantics", () => {
    const config = McpConfigSchema.parse({ name: "a", transport: "http", url: "https://example.test/mcp" });
    expect(sameOAuthIdentity({ config, secrets: {} }, { config: McpConfigSchema.parse({ ...config, auth: "none", oauth_client_mode: "auto", oauth_scopes: [] }),
      secrets: { oauthClientSecret: "" } })).toBe(true);
    const oauth = McpConfigSchema.parse({ ...config, auth: "oauth" });
    expect(sameOAuthIdentity({ config: oauth, secrets: {} }, { config: McpConfigSchema.parse({ ...oauth, oauth_client_mode: "auto", oauth_scopes: [] }), secrets: {} })).toBe(true);
    expect(sameOAuthIdentity({ config, secrets: {} }, { config: oauth, secrets: {} })).toBe(false);
  });

  describe("tool permissions", () => {
    const remote = { name: "tool", transport: "http" as const, url: "https://example.test/mcp" };
    const parse = (value: unknown) => McpConfigSchema.parse(value);

    it("accepts strict Off, Ask and Allow permissions on every transport and configurations without them", () => {
      const tool_permissions = { v: 1, defaults: { read_only: "allow", changes: "ask" }, tools: { search: "allow", write: "ask", drop: "off" } };
      for (const config of [{ name: "s", transport: "stdio", command: "server" }, remote, { ...remote, transport: "sse" }]) {
        expect(McpConfigSchema.safeParse(config).success).toBe(true);
        expect(McpConfigSchema.safeParse({ ...config, tool_permissions }).success).toBe(true);
        for (const invalid of [{}, { v: 2 }, { v: 1, tools: { a: "deny" } }, { v: 1, tools: { "": "off" } }, { v: 1, extra: true },
          { v: 1, defaults: { writes: "ask" } }, { v: 1, tools: Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`t${i}`, "off"])) },
          { v: 1, tools: { ["x".repeat(257)]: "off" } }])
          expect(McpConfigSchema.safeParse({ ...config, tool_permissions: invalid }).success).toBe(false);
      }
    });

    it("converts stored disabled tools on read without granting or removing anything", () => {
      const legacy = parse({ ...remote, disabled_tools: ["write", "write", "drop"] });
      expect(toolPermissionsOf(legacy)).toEqual({ v: 1, tools: { write: "off", drop: "off" } });
      expect(withToolPermissions(legacy)).toEqual({ ...legacy, tool_permissions: { v: 1, tools: { write: "off", drop: "off" } } });
      expect(withToolPermissions(parse(remote))).toEqual({ ...remote, tool_permissions: { v: 1 } });
      expect(toolPermissionsOf(parse({ name: "s", transport: "stdio", command: "server" }))).toEqual({ v: 1 });
      expect(unpromptedOffTools({ v: 1, tools: { search: "allow", write: "ask", drop: "off" } })).toEqual(["write", "drop"]);
    });

    it("stores Ask as Off in disabled tools and writes tool permissions only when a tool is Ask", () => {
      // A plain save of a legacy row stores exactly what older releases stored.
      const legacy = parse({ ...remote, disabled_tools: ["drop"] });
      expect(reconcileToolPermissions(parse(withToolPermissions(legacy)), legacy)).toEqual(legacy);
      expect(reconcileToolPermissions(legacy, legacy)).toEqual(legacy);
      expect(reconcileToolPermissions(parse(remote))).toEqual(remote);
      // Allow is implicit and never stored.
      expect(reconcileToolPermissions(parse({ ...remote, tool_permissions: { v: 1, defaults: { read_only: "allow" }, tools: { a: "allow", drop: "off" } } })))
        .toEqual({ ...remote, disabled_tools: ["drop"] });
      // Ask is the only reason the key is written, and it stays listed as Off for older readers.
      expect(reconcileToolPermissions(parse({ ...remote, tool_permissions: { v: 1, tools: { write: "ask", drop: "off", read: "allow" } } })))
        .toEqual({ ...remote, tool_permissions: { v: 1, tools: { write: "ask", drop: "off" } }, disabled_tools: ["write", "drop"] });
    });

    it("keeps Off rules when a new writer sends tool permissions without disabled tools", () => {
      const stored = reconcileToolPermissions(parse({ ...remote, disabled_tools: ["drop", "old"] }));
      const next = reconcileToolPermissions(parse({ ...remote, tool_permissions: { v: 1, tools: { drop: "off", old: "off", write: "ask" } } }), stored);
      expect(next).toEqual({ ...remote, tool_permissions: { v: 1, tools: { drop: "off", old: "off", write: "ask" } }, disabled_tools: ["drop", "old", "write"] });
      // Changed permissions are authoritative: a stale disabled tools list cannot turn an Allow into Off, or drop an Off.
      expect(reconcileToolPermissions(parse({ ...remote, tool_permissions: { v: 1, tools: { drop: "off", write: "allow" } }, disabled_tools: ["write"] }), next))
        .toEqual({ ...remote, disabled_tools: ["drop"] });
    });

    it("treats a disabled tools edit from an older editor as Off changes", () => {
      const stored = reconcileToolPermissions(parse({ ...remote, tool_permissions: { v: 1, tools: { write: "ask", drop: "off" } } }));
      const view = withToolPermissions(stored);
      // Unchanged round-trip, carrying permissions forward or dropping them.
      expect(reconcileToolPermissions(parse(view), stored)).toEqual(stored);
      const { tool_permissions: _dropped, ...older } = view;
      expect(reconcileToolPermissions(parse(older), stored)).toEqual(stored);
      // Newly listed becomes Off; an Ask tool the editor shows as disabled and re-enables becomes Allow.
      expect(reconcileToolPermissions(parse({ ...view, disabled_tools: ["drop", "new"] }), stored)).toEqual({ ...remote, disabled_tools: ["drop", "new"] });
      expect(reconcileToolPermissions(parse({ ...view, disabled_tools: ["write", "drop", "new"] }), stored))
        .toEqual({ ...remote, tool_permissions: { v: 1, tools: { write: "ask", drop: "off", new: "off" } }, disabled_tools: ["write", "drop", "new"] });
      // An empty list is omitted by older editors.
      const { disabled_tools: _omitted, ...cleared } = view;
      expect(reconcileToolPermissions(parse(cleared), stored)).toEqual(remote);
    });

    it("stores group defaults and stdio tool rules now that runtimes enforce them (B16)", () => {
      const stdio = { name: "s", transport: "stdio" as const, command: "server" };
      expect(reconcileToolPermissions(parse({ ...remote, tool_permissions: { v: 1, defaults: { read_only: "allow", changes: "ask" } } })))
        .toEqual({ ...remote, tool_permissions: { v: 1, defaults: { changes: "ask" } } });
      // Under a default other than Allow, an Allow rule is an exception and is kept.
      expect(reconcileToolPermissions(parse({ ...remote, tool_permissions: { v: 1, defaults: { read_only: "off" }, tools: { a: "allow", drop: "off" } } })))
        .toEqual({ ...remote, tool_permissions: { v: 1, defaults: { read_only: "off" }, tools: { a: "allow", drop: "off" } }, disabled_tools: ["drop"] });
      for (const mode of ["ask", "off"] as const)
        expect(reconcileToolPermissions(parse({ ...stdio, tool_permissions: { v: 1, tools: { drop: mode, keep: "allow" } } })))
          .toEqual({ ...stdio, tool_permissions: { v: 1, tools: { drop: mode } } });
      expect(reconcileToolPermissions(parse({ ...stdio, tool_permissions: { v: 1, defaults: { changes: "ask" } } })))
        .toEqual({ ...stdio, tool_permissions: { v: 1, defaults: { changes: "ask" } } });
      expect(reconcileToolPermissions(parse({ ...stdio, tool_permissions: { v: 1, defaults: { changes: "allow" }, tools: { a: "allow" } } }))).toEqual(stdio);
    });

    it("keeps defaults and stdio rules through an older editor's save", () => {
      const stdio = { name: "s", transport: "stdio" as const, command: "server" };
      const stored = reconcileToolPermissions(parse({ ...remote, tool_permissions: { v: 1, defaults: { changes: "ask" }, tools: { drop: "off" } } }));
      expect(reconcileToolPermissions(parse({ ...remote, disabled_tools: ["drop", "new"] }), stored))
        .toEqual({ ...remote, tool_permissions: { v: 1, defaults: { changes: "ask" }, tools: { drop: "off", new: "off" } }, disabled_tools: ["drop", "new"] });
      const process = reconcileToolPermissions(parse({ ...stdio, tool_permissions: { v: 1, tools: { drop: "off" } } }));
      expect(reconcileToolPermissions(parse({ ...stdio, args: ["--fast"] }), process)).toEqual({ ...stdio, args: ["--fast"], tool_permissions: { v: 1, tools: { drop: "off" } } });
    });

    it("leaves out, for a consumer that cannot read tool permissions, every server whose rules disabled_tools cannot carry", () => {
      const id = "11111111-1111-4111-8111-111111111111";
      const servers = [
        { id, name: "plain", transport: "http" as const, url: "https://a.test/mcp", disabled_tools: ["write", "drop"], tool_permissions: { v: 1 as const, tools: { write: "ask" as const, drop: "off" as const } } },
        { id, name: "defaults", transport: "http" as const, url: "https://b.test/mcp", tool_permissions: { v: 1 as const, defaults: { changes: "ask" as const } } },
        { id, name: "process", transport: "stdio" as const, command: "server", tool_permissions: { v: 1 as const, tools: { drop: "off" as const } } },
        { id, name: "open-process", transport: "stdio" as const, command: "server", tool_permissions: { v: 1 as const } },
        { id, name: "legacy", transport: "sse" as const, url: "https://c.test/mcp" },
      ];
      expect(legacyRuntimeMcpServers(servers)).toEqual([
        { id, name: "plain", transport: "http", url: "https://a.test/mcp", disabled_tools: ["write", "drop"] },
        { id, name: "open-process", transport: "stdio", command: "server" },
        { id, name: "legacy", transport: "sse", url: "https://c.test/mcp" },
      ]);
    });

    it("drops a legacy __proto__ entry and names the tool limit", () => {
      const legacy = parse({ ...remote, disabled_tools: ["__proto__", "drop"] });
      expect(toolPermissionsOf(legacy)).toEqual({ v: 1, tools: { drop: "off" } });
      expect(reconcileToolPermissions(legacy, legacy)).toEqual({ ...remote, disabled_tools: ["drop"] });
      // Allow rules are never stored, so an older editor's merge stays within the limit.
      const many = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);
      const full = parse({ ...remote, tool_permissions: { v: 1, tools: Object.fromEntries(many("a", 1024).map(tool => [tool, "allow"])) } });
      expect(reconcileToolPermissions(parse({ ...remote, disabled_tools: many("b", 1024) }), full).disabled_tools).toHaveLength(1024);
      expect(McpConfigSchema.safeParse({ ...remote, disabled_tools: many("b", 1025) }).error?.issues[0]?.message).toBe(TOO_MANY_MCP_TOOLS);
    });
  });
});

describe("member tool rules (U9)", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  type Mode = "off" | "ask" | "allow";
  const remote = (tool_permissions: object, disabled_tools?: string[]) => ({ id, name: "linear", transport: "http" as const, url: "https://a.test/mcp",
    ...(disabled_tools ? { disabled_tools } : {}), tool_permissions: { v: 1 as const, ...tool_permissions } });

  it("keeps a member's rules in the stored form, dropping what adds nothing", () => {
    expect(memberToolPermissionsFrom({ v: 1, defaults: { read_only: "allow", changes: "ask" }, tools: { create: "allow", drop: "off" } }))
      .toEqual({ v: 1, defaults: { changes: "ask" }, tools: { create: "allow", drop: "off" } });
    // Allow is the member's default: an Allow rule without a stricter default of theirs says nothing.
    expect(memberToolPermissionsFrom({ v: 1, tools: { create: "allow" } })).toBeNull();
    expect(memberToolPermissionsFrom({ v: 1, defaults: { read_only: "allow" } })).toBeNull();
  });

  it("takes, for each group and tool, the stricter of the admin's and the member's mode", () => {
    const admin = { v: 1 as const, defaults: { changes: "ask" as Mode }, tools: { create: "allow" as Mode, search: "off" as Mode } };
    const member = { v: 1 as const, defaults: { read_only: "ask" as Mode }, tools: { create: "off" as Mode, list: "allow" as Mode } };
    expect(strictestToolPermissions(admin, member)).toEqual({ v: 1, defaults: { read_only: "ask", changes: "ask" },
      // create: Off from the member. search: Off from the admin. list: the member's Allow under
      // their own Ask default for reading still meets the admin's Ask for changing tools.
      tools: { create: "off", search: "off", list: "ask" } });
    // Nothing from the member: the admin's rules as they are.
    expect(strictestToolPermissions(admin, { v: 1 })).toEqual(admin);
  });

  it("is exact where the group does not matter and never looser where it does", () => {
    // The admin allows `fetch` by name; the member asks before changing tools. Unlisted,
    // `fetch` could be either group, so a consumer without the member's rules asks.
    const folded = strictestToolPermissions({ v: 1, defaults: { changes: "off" }, tools: { fetch: "allow" } }, { v: 1, defaults: { changes: "ask" } });
    expect(folded).toEqual({ v: 1, defaults: { changes: "off" }, tools: { fetch: "ask" } });
  });

  it("folds the member's rules in for a consumer that cannot apply them, listing Off (and Ask where it cannot ask) in disabled_tools", () => {
    const servers = [
      { ...remote({ tools: { write: "ask" } }, ["write"]), member_tool_permissions: { v: 1 as const, tools: { read: "off", write: "off" } } },
      remote({ tools: { drop: "off" } }, ["drop"]),
      { id, name: "process", transport: "stdio" as const, command: "server", member_tool_permissions: { v: 1 as const, defaults: { changes: "ask" as const } } },
    ];
    expect(foldMemberToolPermissions(servers, { prompts: false })).toEqual([
      remote({ tools: { write: "off", read: "off" } }, ["write", "read"]),
      remote({ tools: { drop: "off" } }, ["drop"]),
      { id, name: "process", transport: "stdio", command: "server", tool_permissions: { v: 1, defaults: { changes: "ask" } } },
    ]);
    const asks = { ...remote({}), member_tool_permissions: { v: 1 as const, tools: { write: "ask" as const } } };
    expect(foldMemberToolPermissions([asks], { prompts: true })).toEqual([remote({ tools: { write: "ask" } })]);
    expect(foldMemberToolPermissions([asks], { prompts: false })).toEqual([remote({ tools: { write: "ask" } }, ["write"])]);
    // Then a consumer that reads only disabled_tools leaves out what it can't carry, as for the admin's rules.
    expect(legacyRuntimeMcpServers(foldMemberToolPermissions(servers, { prompts: false })).map(server => server.name)).toEqual(["linear", "linear"]);
  });

  it("leaves out a server whose folded rules pass the tool limit rather than run its tools", () => {
    const many = Object.fromEntries(Array.from({ length: 1024 }, (_, i) => [`a${i}`, "off" as Mode]));
    const more = Object.fromEntries(Array.from({ length: 1024 }, (_, i) => [`b${i}`, "off" as Mode]));
    expect(foldMemberToolPermissions([{ ...remote({ tools: many }), member_tool_permissions: { v: 1, tools: more } }], { prompts: true })).toEqual([]);
  });
});

describe("workerRuntimeMcpServers account (mcp-tool-account-v1)", () => {
  const server = { id: "11111111-1111-4111-8111-111111111111", name: "linear", transport: "http" as const, url: "https://a.test/mcp",
    tool_permissions: { v: 1 as const }, account: "ada@acme.example" };
  it("sends the account's name only to a worker that reads it, whatever else it applies", () => {
    const { account: _account, ...unnamed } = server, { tool_permissions: _permissions, ...legacy } = unnamed;
    expect(workerRuntimeMcpServers([server], { toolPermissions: true, memberToolRules: true, account: true })).toEqual([server]);
    expect(workerRuntimeMcpServers([server], { toolPermissions: true, memberToolRules: true })).toEqual([unnamed]);
    expect(workerRuntimeMcpServers([server], { toolPermissions: true, memberToolRules: false })).toEqual([unnamed]);
    expect(workerRuntimeMcpServers([server], { toolPermissions: false, memberToolRules: false })).toEqual([legacy]);
  });
});
