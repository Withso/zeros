import { describe, expect, it } from "vitest";

import {
  NEW_SERVER_TOOL_RULES,
  askEnforced,
  editableToolRules,
  toolAccessEnforced,
  toolModeOf,
  toolRulesOf,
  withGroupMode,
  withToolMode,
  cloudSecretChanges,
  cloudSecretFieldId,
  cloudSecretFields,
  macOnlyUrl,
  mcpConfigurationText,
  mcpRowIds,
  mcpServerMetadata,
  moveConfirmText,
  repositoryAccountChoice,
  thisComputerOnly,
  toolsUpdatedText,
  usedInChoices,
  usedInSummary,
  type ThisComputerOnlyContext,
} from "../customize/mcp-drawer-model";

describe("the MCP drawer's metadata", () => {
  it("ends with source, transport, address, availability and identifier", () => {
    expect(mcpServerMetadata({ name: "docs", transport: "http", url: "https://docs.example/mcp" }, "Added by you")).toEqual([
      { label: "Source", value: "Added by you" },
      { label: "Transport", value: "Streamable HTTP" },
      { label: "URL", value: "docs.example/mcp", mono: true },
      { label: "Available to", value: "This computer" },
      { label: "Identifier", value: "docs", mono: true },
    ]);
  });

  it("shows a command for STDIO servers", () => {
    const facts = mcpServerMetadata({ name: "fs", command: "npx", args: ["server", "--root", "."] }, "Managed");
    expect(facts[1]).toEqual({ label: "Transport", value: "STDIO" });
    expect(facts[2]).toEqual({ label: "Command", value: "npx server --root .", mono: true });
  });
});

describe("MCP row ids", () => {
  it("are names, disambiguated by occurrence, so removal above keeps an open row", () => {
    expect(mcpRowIds([{ name: "a" }, { name: "b" }, { name: "a" }], "user")).toEqual(["user:a", "user:b", "user:a~1"]);
    expect(mcpRowIds([{ name: "b" }, { name: "a" }], "user")).toEqual(["user:b", "user:a"]);
  });
});

describe("This computer only", () => {
  const ready: ThisComputerOnlyContext = { localStore: true, signedIn: true, cloud: true, online: true, localEngine: true };
  const local = (server: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ storage: "local" as const, canEdit: true, server, ...extra });
  const mine = (server: Record<string, unknown>, secrets = { env: [] as string[], headers: [] as string[], oauthClientSecret: false }, extra: Record<string, unknown> = {}) =>
    ({ storage: "cloud" as const, owner: "user" as const, repository: null, canEdit: true, server, cloud: { secrets }, ...extra });
  const docs = { name: "docs", transport: "http", url: "https://docs.example/mcp" };

  it("is ticked for This computer servers and unticked for Myself, once the local store holds This computer", () => {
    expect(thisComputerOnly(local(docs), ready)).toEqual({ checked: true, lock: null });
    expect(thisComputerOnly(mine(docs), ready)).toEqual({ checked: false, lock: null });
    expect(thisComputerOnly(local(docs), { ...ready, localStore: false })).toBeNull();
    expect(thisComputerOnly(mine(docs), { ...ready, localStore: false })).toBeNull();
  });

  it("doesn't apply to organization, repository, read-only or other-tool servers", () => {
    expect(thisComputerOnly({ ...mine(docs), owner: "organization" }, ready)).toBeNull();
    expect(thisComputerOnly(mine(docs, undefined, { repository: "acme/app" }), ready)).toBeNull();
    expect(thisComputerOnly(local(docs, { repoRoot: "/Users/me/app", storage: "repo-local" }), ready)).toBeNull();
    expect(thisComputerOnly(local(docs, { repoRoot: "/Users/me/app" }), ready)).toBeNull();
    expect(thisComputerOnly(local(docs, { canEdit: false }), ready)).toBeNull();
    expect(thisComputerOnly({ ...local(docs), storage: "found" }, ready)).toBeNull();
  });

  it("keeps a server only this Mac can reach ticked, with the reason (D19)", () => {
    for (const url of ["http://localhost:3000/mcp", "http://127.0.0.1:8080", "https://192.168.1.4/mcp", "https://10.0.0.2", "https://printer.local/mcp", "http://[::1]:9/mcp", "https://172.20.0.1"])
      expect(thisComputerOnly(local({ ...docs, url }), ready)).toEqual({ checked: true, lock: "Its address only works on this Mac." });
    expect(thisComputerOnly(local({ ...docs, url: "http://docs.example/mcp", auth: "oauth" }), ready)?.lock).toBe("Sign-in in Zeros needs an HTTPS address.");
    expect(thisComputerOnly(local({ ...docs, url: "http://docs.example/mcp" }), ready)?.lock).toBeNull();
    expect(thisComputerOnly(local({ name: "fs", transport: "stdio", command: "npx" }), ready)?.lock).toBeNull();
    expect(macOnlyUrl("https://172.32.0.1")).toBe(false);
    expect(macOnlyUrl("https://100.64.0.1")).toBe(true);
    expect(macOnlyUrl("not a url")).toBe(true);
  });

  it("locks with one reason when Zeros or this Mac can't take it now", () => {
    expect(thisComputerOnly(local(docs), { ...ready, signedIn: false })?.lock).toBe("Sign in to Zeros to store it there.");
    expect(thisComputerOnly(local(docs), { ...ready, cloud: false })?.lock).toBe("This organization has no cloud.");
    expect(thisComputerOnly(local(docs), { ...ready, online: false })?.lock).toBe("Offline");
    expect(thisComputerOnly(mine({ ...docs, tool_permissions: { v: 1, tools: { write: "ask" } } }), ready)?.lock).toBe("Its tool permissions can’t move yet.");
    expect(thisComputerOnly(mine(docs), { ...ready, localEngine: false })?.lock).toBe("Connect to the local engine to move it.");
  });

  it("keeps a command server whose command is a file or that has a working folder ticked, with the reason (D77)", () => {
    const stdio = (server: Record<string, unknown>) => thisComputerOnly(local({ name: "fs", transport: "stdio", ...server }), ready);
    for (const command of ["/usr/local/bin/fs-mcp", "~/bin/fs-mcp", "./fs-mcp", "../tools/fs-mcp", "bin/fs-mcp", "C:\\tools\\fs.exe"])
      expect(stdio({ command })).toEqual({ checked: true, lock: "Its command is a file on this Mac." });
    expect(stdio({ command: "npx", cwd: "/Users/me/fs" })).toEqual({ checked: true, lock: "Its working folder is on this Mac." });
    for (const command of ["npx", "uvx", "node", "docker", "python"]) expect(stdio({ command })?.lock).toBeNull();
    // Even signed out, the reason it can never move comes first.
    expect(thisComputerOnly(local({ name: "fs", transport: "stdio", command: "./fs" }), { ...ready, signedIn: false })?.lock).toBe("Its command is a file on this Mac.");
  });

  it("lets a Myself server with stored keys move, asking for one field per key (D76)", () => {
    const keyed = mine(docs, { env: ["TOKEN"], headers: ["X-Key"], oauthClientSecret: true });
    expect(thisComputerOnly(keyed, ready)).toEqual({ checked: false, lock: null });
    const fields = cloudSecretFields(keyed);
    expect(fields).toEqual([
      { kind: "env", name: "TOKEN", label: "TOKEN" },
      { kind: "headers", name: "X-Key", label: "X-Key" },
      { kind: "oauthClientSecret", name: "", label: "Client secret" },
    ]);
    expect(cloudSecretFields(mine(docs))).toEqual([]);
    const values = { [cloudSecretFieldId(fields[0]!)]: "t", [cloudSecretFieldId(fields[1]!)]: "k" };
    expect(cloudSecretChanges(fields, values)).toBeNull();
    expect(cloudSecretChanges(fields, { ...values, [cloudSecretFieldId(fields[2]!)]: " " })).toBeNull();
    expect(cloudSecretChanges(fields, { ...values, [cloudSecretFieldId(fields[2]!)]: "s" })).toEqual({ env: { TOKEN: "t" }, headers: { "X-Key": "k" }, oauthClientSecret: "s" });
    expect(moveConfirmText(docs, true, true)).toEqual({
      title: "Keep on this computer only?",
      body: "docs will be removed from your Zeros account, your cloud chats and your other computers. This computer keeps it. Enter its keys and values again; Zeros never sends them back.",
      action: "Keep on this computer only",
    });
  });

  it("says where it goes when unticking, and that sign-in servers need a fresh sign-in (Cust-MCP-RunsIn #1, #2)", () => {
    expect(moveConfirmText(docs, false)).toEqual({
      title: "Move to Myself?",
      body: "docs will be saved to your Zeros account, encrypted, so cloud chats and your other computers can use it.",
      action: "Move to Myself",
    });
    expect(moveConfirmText({ ...docs, auth: "oauth" }, false).body).toContain("Your sign-in here isn’t uploaded, so you’ll sign in once more.");
    expect(moveConfirmText({ ...docs, auth: "oauth" }, true).body).toBe("docs will be removed from your Zeros account, your cloud chats and your other computers. This computer keeps it, and you’ll sign in again here.");
  });
});

describe("Used in and the account per repository", () => {
  it("lists the organization's repositories, each used unless excluded, then excluded ones it no longer lists", () => {
    expect(usedInChoices([{ value: "Acme/App", label: "Acme/App" }, { value: "acme/web", label: "acme/web" }, { value: "acme/app", label: "acme/app" }], ["acme/app", "acme/gone"])).toEqual([
      { repository: "acme/app", label: "Acme/App", used: false },
      { repository: "acme/web", label: "acme/web", used: true },
      { repository: "acme/gone", label: "acme/gone", used: false },
    ]);
    expect(usedInChoices([], [])).toEqual([]);
  });

  it("sums Used in up in one line", () => {
    expect(usedInSummary([])).toBe("All repositories");
    expect(usedInSummary(["acme/b", "Acme/A"])).toBe("All but acme/a and acme/b");
    expect(usedInSummary(["a/a", "a/b", "a/c"])).toBe("All but 3 repositories");
  });

  it("chooses a repository's account, otherwise the Default, and nothing before any account", () => {
    const accounts = [
      { id: "default", label: null, identity: "ada@example.test", isDefault: true, status: "connected" as const },
      { id: "work", label: "Work", identity: null, isDefault: false, status: "connected" as const },
    ];
    expect(repositoryAccountChoice({ accounts, accountRepositories: [{ repository: "Acme/App", accountId: "work" }] }, "acme/app")).toEqual({
      accounts: [{ id: "default", label: "ada@example.test · Default" }, { id: "work", label: "Work" }], selected: "work",
    });
    expect(repositoryAccountChoice({ accounts, accountRepositories: [] }, "acme/app")!.selected).toBe("default");
    // A choice naming a removed account falls back to the Default.
    expect(repositoryAccountChoice({ accounts, accountRepositories: [{ repository: "acme/app", accountId: "gone" }] }, "acme/app")!.selected).toBe("default");
    expect(repositoryAccountChoice({ accounts: [{ ...accounts[0]!, identity: null }] }, "acme/app")!.accounts).toEqual([{ id: "default", label: "Default" }]);
    expect(repositoryAccountChoice({}, "acme/app")).toBeNull();
    expect(repositoryAccountChoice(undefined, "acme/app")).toBeNull();
  });
});

describe("mcpConfigurationText", () => {
  it("copies a remote server as .mcp.json with header names but no values", () => {
    const text = mcpConfigurationText({ name: "crm", transport: "http", url: "https://crm.example/mcp", headers: { "X-Key": "secret-1" } });
    expect(JSON.parse(text)).toEqual({ mcpServers: { crm: { type: "http", url: "https://crm.example/mcp", headers: { "X-Key": "" } } } });
    expect(text).not.toContain("secret-1");
  });

  it("copies a command server with its arguments and env names only", () => {
    const text = mcpConfigurationText({ name: "fs", transport: "stdio", command: "npx", args: ["fs-mcp", "--root", "."], env: { TOKEN: "t0k3n" } });
    expect(JSON.parse(text)).toEqual({ mcpServers: { fs: { command: "npx", args: ["fs-mcp", "--root", "."], env: { TOKEN: "" } } } });
    expect(text).not.toContain("t0k3n");
  });
});

describe("the tools' read time (Cust-MCP-States #1)", () => {
  const now = new Date(2026, 11, 15, 15, 0, 0).getTime();
  it("says when the tools were read, in the day's words", () => {
    expect(toolsUpdatedText(now - 20_000, now)).toBe("Updated just now");
    expect(toolsUpdatedText(now - 5 * 60_000, now)).toBe("Updated 5 min ago");
    expect(toolsUpdatedText(new Date(2026, 11, 15, 9, 0).getTime(), now)).toBe("Updated today");
    expect(toolsUpdatedText(new Date(2026, 11, 14, 23, 0).getTime(), now)).toBe("Updated yesterday");
    expect(toolsUpdatedText(new Date(2026, 11, 11, 12, 0).getTime(), now)).toBe("Updated 4 days ago");
    // A clock that runs behind still reads "just now".
    expect(toolsUpdatedText(now + 60_000, now)).toBe("Updated just now");
  });

  it("is unknown before any read", () => {
    expect(toolsUpdatedText(0, now)).toBeNull();
    expect(toolsUpdatedText(undefined, now)).toBeNull();
    expect(toolsUpdatedText(null, now)).toBeNull();
  });
});

describe("tool rules: Off, Ask and Allow by group and by tool (B16)", () => {
  const remote = { name: "linear", transport: "http", url: "https://linear.example/mcp", auth: "oauth" };
  const rules = { v: 1 as const, defaults: { changes: "ask" as const }, tools: { delete_issue: "off" as const, create_comment: "allow" as const } };

  it("reads a tool's own rule, then its group's default, then Allow", () => {
    const server = { ...remote, tool_permissions: rules };
    expect(toolModeOf(server, "delete_issue", false)).toBe("off");
    expect(toolModeOf(server, "create_comment", false)).toBe("allow");
    expect(toolModeOf(server, "create_issue", false)).toBe("ask");
    expect(toolModeOf(server, "list_issues", true)).toBe("allow");
    // Older entries carry only disabled_tools.
    expect(toolModeOf({ ...remote, disabled_tools: ["drop"] }, "drop", false)).toBe("off");
    expect(toolRulesOf({ ...remote, disabled_tools: ["drop"] })).toBeNull();
  });

  it("sets one tool or one group and keeps every other rule", () => {
    expect(withToolMode(rules, "create_issue", "allow")).toEqual({ ...rules, tools: { ...rules.tools, create_issue: "allow" } });
    expect(withGroupMode(rules, "read_only", "off")).toEqual({ ...rules, defaults: { changes: "ask", read_only: "off" } });
    expect(withGroupMode(rules, "changes", "allow")).toEqual({ v: 1, tools: rules.tools });
    expect(withToolMode({ v: 1 }, "drop", "off")).toEqual({ v: 1, tools: { drop: "off" } });
  });

  it("offers Ask only where something asks: the gateway here, the gateway or the cloud worker for Zeros servers", () => {
    const local = (server: Record<string, unknown>) => ({ storage: "local" as const, server });
    expect(askEnforced(local({ ...remote, tool_permissions: { v: 1 } }))).toBe(true);
    // A settings file without Zeros' MCP store can't keep Ask.
    expect(askEnforced(local(remote))).toBe(false);
    expect(askEnforced(local({ ...remote, auth: "none", tool_permissions: { v: 1 } }))).toBe(false);
    expect(askEnforced(local({ name: "files", transport: "stdio", command: "npx", tool_permissions: { v: 1 } }))).toBe(false);
    expect(askEnforced({ storage: "cloud", server: { ...remote, auth: "none" } })).toBe(true);
    // A Zeros command server with rules would stop running in this Mac's chats until the gateway starts it.
    expect(askEnforced({ storage: "cloud", server: { name: "files", transport: "stdio", command: "npx" } })).toBe(false);
    expect(toolAccessEnforced({ storage: "cloud", server: { name: "files", transport: "stdio", command: "npx" } })).toBe(false);
  });

  it("edits a Zeros server that keeps only Off tools as rules, so Ask doesn't save as Allow", () => {
    const cloud = { ...remote, disabled_tools: ["drop"] };
    expect(editableToolRules({ storage: "cloud", server: cloud })).toEqual({ v: 1, tools: { drop: "off" } });
    expect(editableToolRules({ storage: "cloud", server: remote })).toEqual({ v: 1 });
    expect(editableToolRules({ storage: "cloud", server: { ...remote, tool_permissions: rules } })).toEqual(rules);
    // This computer entries without the store, and command servers, keep the Off list.
    expect(editableToolRules({ storage: "local", server: cloud })).toBeNull();
    expect(editableToolRules({ storage: "cloud", server: { name: "files", transport: "stdio", command: "npx" } })).toBeNull();
  });

  it("starts new servers with changing tools on Ask (D4)", () => {
    expect(NEW_SERVER_TOOL_RULES).toEqual({ v: 1, defaults: { changes: "ask" } });
  });
});
