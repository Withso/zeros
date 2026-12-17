import { describe, expect, it } from "vitest";

import {
  NEW_SERVER_TOOL_RULES,
  askEnforced,
  cloudMcpCallbackUrl,
  editableToolRules,
  toolAccessEnforced,
  toolModeOf,
  toolRulesOf,
  withGroupMode,
  withToolMode,
  memberToolRulesOf,
  withMemberGroupMode,
  withMemberToolMode,
  stricterMode,
  cappedToolOptions,
  cloudSecretChanges,
  cloudSecretFieldId,
  cloudSecretFields,
  connectionSteps,
  commandFacts,
  localUsedInChoices,
  macOnlyUrl,
  mcpConfigurationText,
  mcpRowIds,
  mcpServerMetadata,
  mcpSourceText,
  moveConfirmText,
  moveNameError,
  movedSecretNames,
  repositoryAccountChoice,
  suggestedMoveName,
  thisComputerOnly,
  toolsUpdatedText,
  usedInChoices,
  usedInChoicesSummary,
  usedInSummary,
  type ThisComputerOnlyContext,
} from "../customize/mcp-drawer-model";
import { MCP_SECRET_SENTINEL } from "../mcp-server-model";

describe("the MCP drawer's Source line", () => {
  const now = new Date(2026, 11, 16, 15, 0).getTime();
  const at = (month: number, day: number, hour = 9, year = 2026) => new Date(year, month, day, hour).toISOString();
  it("names who added a server and when (Cust-MCP-Drawer, Roles #1)", () => {
    expect(mcpSourceText("added", { you: true, name: "Ada" }, at(11, 2), now)).toBe("Added by you · 2 Dec");
    expect(mcpSourceText("shared", { you: false, name: "Ravi" }, at(11, 3), now)).toBe("Shared by Ravi (admin) · 3 Dec");
    expect(mcpSourceText("shared", { you: true, name: "Ravi" }, at(11, 3), now)).toBe("Shared by you · 3 Dec");
    // An admin without a display name, or one whose account is gone.
    expect(mcpSourceText("shared", { you: false, name: null }, at(11, 3), now)).toBe("Shared by an admin · 3 Dec");
    expect(mcpSourceText("added", { you: true, name: null }, at(11, 16, 14), now)).toBe("Added by you · today");
    expect(mcpSourceText("added", { you: true, name: null }, at(10, 20, 9, 2025), now)).toBe("Added by you · 20 Nov 2025");
  });
  it("says who removed a server, just now (Roles #3)", () => {
    expect(mcpSourceText("removed", { you: false, name: "Ravi" }, new Date(now - 20_000).toISOString(), now)).toBe("Removed by Ravi (admin) · just now");
    expect(mcpSourceText("removed", { you: false, name: "Ravi" }, new Date(now - 5 * 60_000).toISOString(), now)).toBe("Removed by Ravi (admin) · 5 min ago");
    expect(mcpSourceText("removed", null, undefined, now)).toBe("Removed by an admin");
  });
  it("falls back to today's words without an author or a date", () => {
    expect(mcpSourceText("added", undefined, undefined, now)).toBe("Added by you");
    expect(mcpSourceText("shared", null, at(11, 3), now)).toBe("Shared by organization · 3 Dec");
    expect(mcpSourceText("shared", undefined, "not a date", now)).toBe("Shared by organization");
  });
});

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

describe("the connection steps (Cust-MCP-Signin #4, Cust-MCP-Add-flows #3)", () => {
  const steps = (input: Parameters<typeof connectionSteps>[0]) => connectionSteps(input)?.map((step) => [step.label, step.state]) ?? null;

  it("names the failing step in its place, with the steps after it still to come", () => {
    expect(steps({ oauth: false, signingIn: false, result: { status: "failed", stages: [
      { stage: "validation", status: "passed" }, { stage: "transport", status: "passed" }, { stage: "initialize", status: "failed" },
    ] } })).toEqual([
      ["Details saved", "done"], ["Server reached", "done"], ["The server didn’t accept the MCP connection", "failed"], ["Load tools", "pending"],
    ]);
    expect(steps({ oauth: true, signingIn: false, result: { status: "failed", stages: [{ stage: "validation", status: "passed" }, { stage: "transport", status: "failed" }] } })).toEqual([
      ["Details saved", "done"], ["Couldn’t reach the server", "failed"], ["MCP connection", "pending"], ["Sign-in", "pending"], ["Load tools", "pending"],
    ]);
    expect(steps({ oauth: false, signingIn: false, result: { status: "failed", stages: [{ stage: "validation", status: "failed" }] } })?.[0]).toEqual(["Check the server details", "failed"]);
    expect(steps({ oauth: false, signingIn: false, result: { status: "failed", stages: [
      { stage: "validation", status: "passed" }, { stage: "transport", status: "passed" }, { stage: "initialize", status: "passed" }, { stage: "tools", status: "failed" },
    ] } })?.at(-1)).toEqual(["Connected, but tools didn’t load", "failed"]);
  });

  it("waits on the sign-in step while signing in, after what the last check reached", () => {
    expect(steps({ oauth: true, signingIn: true, result: { status: "needs-auth", stages: [
      { stage: "validation", status: "passed" }, { stage: "transport", status: "passed" }, { stage: "initialize", status: "needs-auth" },
    ] } })).toEqual([
      ["Details saved", "done"], ["Server reached", "done"], ["MCP connection", "done"], ["Waiting for your browser sign-in…", "active"], ["Load tools", "pending"],
    ]);
    // Without a check yet, only the saved details are known.
    expect(steps({ oauth: true, signingIn: true, waitingForCode: true })).toEqual([
      ["Details saved", "done"], ["Server reached", "pending"], ["MCP connection", "pending"], ["Waiting for the code…", "active"], ["Load tools", "pending"],
    ]);
  });

  it("shows nothing when connected, never checked, or only waiting for a sign-in", () => {
    expect(steps({ oauth: false, signingIn: false })).toBeNull();
    expect(steps({ oauth: false, signingIn: false, result: { status: "connected", stages: [{ stage: "validation", status: "passed" }] } })).toBeNull();
    expect(steps({ oauth: true, signingIn: false, result: { status: "needs-auth", stages: [{ stage: "initialize", status: "needs-auth" }] } })).toBeNull();
  });
});

describe("the Command card (Cust-MCP-Repos #2, Cust-MCP-RunsIn #3)", () => {
  it("shows the whole command, its variables by name and the working directory", () => {
    expect(commandFacts({ name: "postgres", transport: "stdio", command: "uvx", args: ["mcp-postgres", "--readonly"], env: { DATABASE_URL: MCP_SECRET_SENTINEL, MODE: MCP_SECRET_SENTINEL } })).toEqual([
      { label: "Command", value: "uvx mcp-postgres --readonly", mono: true },
      { label: "Environment", value: "DATABASE_URL, MODE", mono: true, hint: "2 variables · Keychain" },
      { label: "Working directory", value: "Workspace folder" },
    ]);
    // A variable that only refers to another one (kept by import) has no value in the Keychain.
    expect(commandFacts({ name: "db", command: "uvx", env: { MODE: "${MODE}" } })![1]).toEqual(
      { label: "Environment", value: "MODE", mono: true, hint: "1 variable" });
    expect(commandFacts({ name: "db", command: "uvx", env: { DATABASE_URL: MCP_SECRET_SENTINEL, MODE: "${MODE}" } })![1]).toEqual(
      { label: "Environment", value: "DATABASE_URL, MODE", mono: true, hint: "2 variables · 1 in Keychain" });
    // A Zeros server keeps the values on Zeros.
    expect(commandFacts({ name: "db", command: "uvx", env: { DATABASE_URL: "secret" } }, "cloud")![1]).toEqual(
      { label: "Environment", value: "DATABASE_URL", mono: true, hint: "1 variable · Zeros" });
    expect(commandFacts({ name: "docs", command: "node", args: ["./tools/docs-mcp.js"], cwd: "/Users/me/0kit" })).toEqual([
      { label: "Command", value: "node ./tools/docs-mcp.js", mono: true },
      { label: "Working directory", value: "/Users/me/0kit", mono: true },
    ]);
    expect(commandFacts({ name: "docs", transport: "http", url: "https://docs.example/mcp" })).toBeNull();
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
      expect(thisComputerOnly(local({ ...docs, url }), ready)).toEqual({ checked: true, lock: "Its address only works on this Mac.", fixed: true });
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
      expect(stdio({ command })).toEqual({ checked: true, lock: "Its command is a file on this Mac.", fixed: true });
    expect(stdio({ command: "npx", cwd: "/Users/me/fs" })).toEqual({ checked: true, lock: "Its working folder is on this Mac.", fixed: true });
    for (const command of ["npx", "uvx", "node", "docker", "python"]) expect(stdio({ command })?.lock).toBeNull();
    // Even signed out, the reason it can never move comes first.
    expect(thisComputerOnly(local({ name: "fs", transport: "stdio", command: "./fs" }), { ...ready, signedIn: false })?.lock).toBe("Its command is a file on this Mac.");
  });

  it("keeps a command whose arguments need this computer, locked for good (Cust-MCP-Repos #2, Cust-MCP-States #4)", () => {
    const stdio = (command: string, args: string[]) => thisComputerOnly(local({ name: "x", transport: "stdio", command, args }), ready);
    expect(stdio("node", ["./tools/docs-mcp.js"])).toEqual({ checked: true, lock: "Its command uses a file in this repository", fixed: true });
    expect(stdio("node", ["../docs-mcp.js"])?.lock).toBe("Its command uses a file in this repository");
    expect(stdio("npx", ["-y", "@playwright/mcp"])).toEqual({ checked: true, lock: "Its command needs a browser on this computer", fixed: true });
    expect(stdio("npx", ["-y", "@playwright/mcp@latest"])?.lock).toBe("Its command needs a browser on this computer");
    expect(stdio("npx", ["chrome-devtools-mcp"])?.lock).toBe("Its command needs a browser on this computer");
    expect(stdio("python", ["/Users/me/server.py"])?.lock).toBe("Its command uses a file on this Mac");
    expect(stdio("python", ["~/server.py"])?.lock).toBe("Its command uses a file on this Mac");
    // The inline package option names the same package.
    expect(stdio("npx", ["--package=@playwright/mcp", "playwright-mcp"])?.lock).toBe("Its command needs a browser on this computer");
    // A container's paths are inside the container; only a mounted host path stays here.
    expect(stdio("docker", ["run", "--rm", "-i", "--workdir", "/app", "ghcr.io/github/github-mcp-server"])).toEqual({ checked: true, lock: null });
    expect(stdio("docker", ["run", "-i", "-w=/app", "img", "/app/server", "./run.sh"])?.fixed).toBeUndefined();
    expect(stdio("docker", ["run", "-i", "-v", "/Users/me/data:/data", "img"])?.lock).toBe("Its command uses a file on this Mac");
    expect(stdio("podman", ["run", "-i", "--volume=./data:/data", "img"])?.lock).toBe("Its command uses a file in this repository");
    expect(stdio("docker", ["run", "-i", "--env-file", "/Users/me/.env", "img"])?.lock).toBe("Its command uses a file on this Mac");
    // A package name with a slash is not a file.
    expect(stdio("npx", ["-y", "@modelcontextprotocol/server-filesystem"])).toEqual({ checked: true, lock: null });
    expect(stdio("uvx", ["mcp-server-fetch"])?.fixed).toBeUndefined();
    // Even signed out, the reason it can never move comes first.
    expect(thisComputerOnly(local({ name: "x", transport: "stdio", command: "node", args: ["./x.js"] }), { ...ready, signedIn: false })?.lock)
      .toBe("Its command uses a file in this repository");
    expect(thisComputerOnly(local(docs), { ...ready, signedIn: false })?.fixed).toBeUndefined();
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
    expect(moveConfirmText(docs, true, { secrets: fields.map((field) => field.label) })).toEqual({
      title: "Keep on this computer only?",
      body: "docs will be removed from your Zeros account, your cloud chats and your other computers. This computer keeps it. Enter TOKEN, X-Key and its client secret again; Zeros never sends them back.",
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
    expect(moveConfirmText(docs, true, { secrets: ["X-Key"] }).body).toContain("Enter X-Key again; Zeros never sends it back.");
  });

  it("names the keys that move to Myself with it (D20)", () => {
    const postgres = { name: "postgres", transport: "stdio", command: "uvx", args: ["mcp-postgres"], env: { DATABASE_URL: "${zeros.secret}", MODE: "readonly" } };
    expect(movedSecretNames(postgres)).toEqual(["DATABASE_URL"]);
    expect(moveConfirmText(postgres, false).body).toBe("postgres and its DATABASE_URL will be saved to your Zeros account, encrypted, so cloud chats and your other computers can use it.");
    const keyed = { ...docs, auth: "header", header_names: ["X-Key", "X-Team"], headers: { "X-Team": "${zeros.secret}" }, env: { TENANT: "${zeros.secret}" } };
    expect(movedSecretNames(keyed)).toEqual(["TENANT", "X-Team", "X-Key"]);
    expect(moveConfirmText(keyed, false).body).toBe("docs and its TENANT, X-Team and X-Key will be saved to your Zeros account, encrypted, so cloud chats and your other computers can use it.");
    expect(movedSecretNames({ ...docs, auth: "header", header_name: "Authorization" })).toEqual(["Authorization"]);
    expect(movedSecretNames(docs)).toEqual([]);
  });

  it("asks for a new name when the other place has one by that name (D29)", () => {
    const github = { name: "github", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] };
    expect(moveConfirmText(github, false, { rename: { place: "Myself", taken: "GitHub" } })).toEqual({
      title: "Rename and move?",
      body: "Myself already has a server named GitHub. Give this one a new name to move it.",
      action: "Rename and move",
    });
    expect(moveConfirmText({ ...github, env: { GITHUB_TOKEN: "${zeros.secret}" } }, false, { rename: { place: "Myself", taken: "GitHub" } }).body)
      .toBe("Myself already has a server named GitHub. Give this one a new name to move it. Its GITHUB_TOKEN will be saved to your Zeros account, encrypted.");
    expect(moveConfirmText({ name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" }, true, { rename: { place: "This computer", taken: "Linear" } }).body)
      .toBe("This computer already has a server named Linear. Give this one a new name to move it.");
    const taken = ["GitHub", "github-local"];
    expect(suggestedMoveName("github", false, taken)).toBe("github-local-2");
    expect(suggestedMoveName("linear", true, ["Linear"])).toBe("linear-personal");
    // Case and the product name both count as the same name.
    expect(moveNameError("github", taken)).toBe("Another server is already named “github”.");
    expect(moveNameError("GITHUB-LOCAL", taken)).toBe("Another server is already named “GITHUB-LOCAL”.");
    expect(moveNameError("  ", taken)).toBe("Name is required.");
    expect(moveNameError("zeros-gateway", taken)).toBe("That server name is reserved. Choose another name.");
    expect(moveNameError("github-mac", taken)).toBeNull();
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

  it("with New repositories off, uses only the repositories it names, and lists a named one the catalog lost", () => {
    const listed = [{ value: "acme/app", label: "acme/app" }, { value: "acme/web", label: "acme/web" }, { value: "acme/new", label: "acme/new" }];
    expect(usedInChoices(listed, ["acme/web"], ["Acme/App", "acme/web", "acme/gone"])).toEqual([
      { repository: "acme/app", label: "acme/app", used: true },
      { repository: "acme/web", label: "acme/web", used: false },
      { repository: "acme/new", label: "acme/new", used: false },
      { repository: "acme/gone", label: "acme/gone", used: true },
    ]);
    expect(usedInSummary(["acme/web"], ["acme/app", "acme/web"])).toBe("acme/app");
    expect(usedInSummary([], ["a/b", "a/a"])).toBe("a/a and a/b");
    expect(usedInSummary([], ["a/a", "a/b", "a/c"])).toBe("3 repositories");
    expect(usedInSummary([], [])).toBe("No repositories");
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

describe("a member's own stricter tool rules (U9)", () => {
  it("reads them only from a control plane that keeps them", () => {
    expect(memberToolRulesOf({ memberToolPermissions: { v: 1, tools: { search: "off" } } })).toEqual({ v: 1, tools: { search: "off" } });
    expect(memberToolRulesOf({ memberToolPermissions: null })).toBeNull();
    expect(memberToolRulesOf({})).toBeUndefined();
    expect(memberToolRulesOf(undefined)).toBeUndefined();
  });

  it("orders the modes Off, Ask, Allow and never offers a looser one than the admins'", () => {
    expect(stricterMode("allow", "ask")).toBe("ask");
    expect(stricterMode("off", "ask")).toBe("off");
    const options = [{ value: "off", label: "Off" }, { value: "ask", label: "Ask" }, { value: "allow", label: "Allow" }] as const;
    expect(cappedToolOptions(options, "allow")).toEqual(options);
    expect(cappedToolOptions(options, "ask")).toEqual([options[0], options[1], { ...options[2], disabled: true, disabledReason: "Admins allow Ask at most" }]);
    expect(cappedToolOptions(options, "off").filter((option) => "disabled" in option).map((option) => [option.value, option.disabledReason]))
      .toEqual([["ask", "Admins turned this off"], ["allow", "Admins turned this off"]]);
  });

  it("keeps a group's rule only while it is stricter than the admins'", () => {
    expect(withMemberGroupMode(null, "changes", "off", "ask")).toEqual({ v: 1, defaults: { changes: "off" } });
    expect(withMemberGroupMode({ v: 1, defaults: { changes: "off" } }, "changes", "ask", "ask")).toBeNull();
    expect(withMemberGroupMode({ v: 1, defaults: { changes: "off" }, tools: { drop: "off" } }, "read_only", "ask", "allow"))
      .toEqual({ v: 1, defaults: { changes: "off", read_only: "ask" }, tools: { drop: "off" } });
  });

  it("keeps a tool's rule only where it differs from what the tool gets without it", () => {
    // Without a rule of the member's, `create` runs at the admins' Allow.
    expect(withMemberToolMode(null, "create", false, "off", "allow")).toEqual({ v: 1, tools: { create: "off" } });
    expect(withMemberToolMode({ v: 1, tools: { create: "off" } }, "create", false, "allow", "allow")).toBeNull();
    // Under the member's own Ask for changing tools, Allow (as far as admins allow) is kept as an exception.
    expect(withMemberToolMode({ v: 1, defaults: { changes: "ask" } }, "create", false, "allow", "allow"))
      .toEqual({ v: 1, defaults: { changes: "ask" }, tools: { create: "allow" } });
    expect(withMemberToolMode({ v: 1, defaults: { changes: "ask" }, tools: { create: "allow" } }, "create", false, "ask", "allow"))
      .toEqual({ v: 1, defaults: { changes: "ask" } });
  });
});

describe("the callback URL a server's own OAuth app allows (D33)", () => {
  it("is the control plane's, under its base path", () => {
    expect(cloudMcpCallbackUrl("https://api.zeros.build")).toBe("https://api.zeros.build/mcp/oauth/callback");
    expect(cloudMcpCallbackUrl("https://dev-api.example.test/p/zd-1")).toBe("https://dev-api.example.test/p/zd-1/mcp/oauth/callback");
    expect(cloudMcpCallbackUrl(null)).toBeNull();
  });
});

describe("Used in for a This computer server (D45, D85)", () => {
  const projects = [{ repoRoot: "/Users/me/app", name: "app" }, { repoRoot: "/Users/me/web", name: "web" }, { repoRoot: "/Users/me/app", name: "app" }];

  it("lists each repository on this Mac once, used unless the server is off there", () => {
    const off = new Map([["/Users/me/web", new Set(["postgres"])]]);
    expect(localUsedInChoices("Postgres", projects, off)).toEqual([
      { repository: "/Users/me/app", label: "app", used: true },
      { repository: "/Users/me/web", label: "web", used: false },
    ]);
  });

  it("sums the choices up by the names it shows", () => {
    const choice = (label: string, used: boolean) => ({ repository: `/r/${label}`, label, used });
    expect(usedInChoicesSummary([choice("app", true)])).toBe("All repositories");
    expect(usedInChoicesSummary([choice("To-do app", false), choice("web", false)])).toBe("All but To-do app and web");
    expect(usedInChoicesSummary([choice("a", false), choice("b", false), choice("c", false)])).toBe("All but 3 repositories");
  });

  it("names the repositories it is used in while New repositories is off", () => {
    const choice = (label: string, used: boolean) => ({ repository: `/r/${label}`, label, used });
    expect(usedInChoicesSummary([choice("0kit", true), choice("web", false)], false)).toBe("0kit");
    expect(usedInChoicesSummary([choice("a", true), choice("b", true), choice("c", true)], false)).toBe("3 repositories");
    expect(usedInChoicesSummary([choice("a", false)], false)).toBe("No repositories");
  });
});
