import { describe, expect, it } from "vitest";

import { mcpAccountRepositoryChoices, mcpAccountRows, onlyAccountText } from "../customize/mcp-accounts-model";
import { localAccountServerId, parseLocalMcpAccounts } from "../customize/mcp-local-accounts";

const account = (id: string, extra: Partial<{ label: string | null; identity: string | null; isDefault: boolean; status: "connected" | "needs-auth" }> = {}) =>
  ({ id, label: null, identity: null, isDefault: false, status: "connected" as const, ...extra });

describe("MCP account rows", () => {
  it("names each account by its label, address or number, Default first", () => {
    const rows = mcpAccountRows([account("b", { identity: "ada@example.test" }), account("a", { label: "Acme", identity: "ada@acme.example", isDefault: true }), account("c")]);
    expect(rows.map((row) => [row.id, row.name, row.initial, row.detail, row.isDefault])).toEqual([
      ["a", "Acme", "A", "ada@acme.example", true],
      ["b", "ada@example.test", "A", null, false],
      ["c", "Account 3", "A", null, false],
    ]);
    expect(mcpAccountRows([account("d", { isDefault: true, status: "needs-auth" })])[0]).toMatchObject({ name: "Default account", detail: "Not signed in", signedIn: false });
  });
  it("says which repositories chose an account, by name", () => {
    const [row] = mcpAccountRows([account("a", { label: "Personal", identity: "ada@example.test" })],
      [{ repository: "acme/zeros", accountId: "a" }, { repository: "acme/0kit", accountId: "a" }, { repository: "acme/other", accountId: "b" }]);
    expect(row!.detail).toBe("ada@example.test · used in 0kit, zeros");
    expect(row!.repositories).toEqual(["acme/0kit", "acme/zeros"]);
  });
  it("names the repositories that fall to the Default, those the server is used in that no other account chose (Cust-MCP-Drawer #1)", () => {
    const accounts = [account("a", { label: "Acme", identity: "ada@acme.example", isDefault: true }), account("b", { label: "Personal", identity: "ada@example.test" })];
    const usedIn = [{ value: "acme/zeros", label: "acme/zeros" }, { value: "acme/okit", label: "acme/okit" }, { value: "Acme/Todo", label: "acme/todo" }];
    const rows = mcpAccountRows(accounts, [{ repository: "acme/todo", accountId: "b" }], undefined, { usedIn });
    expect(rows.map((row) => row.detail)).toEqual(["ada@acme.example · used in zeros, okit", "ada@example.test · used in todo"]);
    // A repository the Default itself was chosen for is named once.
    expect(mcpAccountRows(accounts, [{ repository: "acme/zeros", accountId: "a" }], undefined, { usedIn: usedIn.slice(0, 2) })[0]!.detail)
      .toBe("ada@acme.example · used in zeros, okit");
    // Without Used in, only the repositories chosen for it.
    expect(mcpAccountRows(accounts, [])[0]!.detail).toBe("ada@acme.example");
    // A long list ends with how many more.
    const many = ["a", "b", "c", "d", "e"].map((name) => ({ value: `acme/${name}`, label: `acme/${name}` }));
    expect(mcpAccountRows(accounts, [], undefined, { usedIn: many })[0]!.detail).toBe("ada@acme.example · used in a, b and 3 more");
  });
  it("names no repositories on the only account, since that only repeats Used in (Cust-MCP-Roles #1, RunsIn #1)", () => {
    const usedIn = [{ value: "acme/app", label: "acme/app" }, { value: "acme/site", label: "acme/site" }];
    const only = [account("a", { identity: "ada@acme.example", isDefault: true })];
    expect(mcpAccountRows(only, [], undefined, { usedIn })[0]!.detail).toBeNull();
  });
});

describe("Use for repositories…", () => {
  it("ticks this account's repositories and names the account holding another", () => {
    const rows = mcpAccountRows([account("a", { label: "Acme", isDefault: true }), account("b", { label: "Personal" })]);
    const chosen = [{ repository: "Acme/Zeros", accountId: "a" }, { repository: "acme/todo", accountId: "b" }];
    expect(mcpAccountRepositoryChoices([
      { value: "acme/todo", label: "acme/todo" }, { value: "acme/zeros", label: "acme/zeros" }, { value: "acme/0colors", label: "acme/0colors" }, { value: "ACME/todo", label: "dup" },
    ], rows, chosen, "b")).toEqual([
      { repository: "acme/todo", label: "acme/todo", checked: true, other: null },
      { repository: "acme/zeros", label: "acme/zeros", checked: false, other: "Acme" },
      { repository: "acme/0colors", label: "acme/0colors", checked: false, other: null },
    ]);
  });
  it("words the only-account confirm as the frame does", () => {
    expect(onlyAccountText("Sentry")).toBe("This is Sentry’s only account. Agents lose its tools until you sign in again.");
  });
});

describe("This computer accounts from the local store", () => {
  it("keeps only well-formed accounts, choices and repositories from the engine's answer", () => {
    expect(parseLocalMcpAccounts({
      accounts: [{ id: "a", label: null, identity: "ada@example.test", isDefault: true, status: "connected" }, { label: "no id" }, "junk"],
      accountRepositories: [{ repository: "repo-1", accountId: "a" }, { repository: "repo-2" }],
      repositories: [{ value: "repo-1", label: "app" }, { value: 4 }],
    })).toEqual({
      accounts: [{ id: "a", label: null, identity: "ada@example.test", isDefault: true, status: "connected" }],
      accountRepositories: [{ repository: "repo-1", accountId: "a" }],
      repositories: [{ value: "repo-1", label: "app" }],
    });
    expect(parseLocalMcpAccounts(null)).toEqual({ accounts: [], accountRepositories: [], repositories: [] });
  });

  it("reads accounts only for a sign-in server kept in the local store", () => {
    const docs = { name: "docs", transport: "http", url: "https://docs.example/mcp", auth: "oauth", credential_id: "id-1" };
    expect(localAccountServerId(docs, true)).toBe("id-1");
    expect(localAccountServerId(docs, false)).toBeNull();
    expect(localAccountServerId({ ...docs, auth: "header" }, true)).toBeNull();
    expect(localAccountServerId({ name: "files", transport: "stdio", command: "files", credential_id: "id-2" }, true)).toBeNull();
    expect(localAccountServerId({ ...docs, credential_id: undefined }, true)).toBeNull();
  });

  it("names repositories chosen by id with this computer's labels", () => {
    const [row] = mcpAccountRows([{ id: "a", label: "Work", identity: null, isDefault: false, status: "connected" }],
      [{ repository: "repo-1", accountId: "a" }], new Map([["repo-1", "app"]]));
    expect(row!.detail).toBe("used in app");
  });
});
