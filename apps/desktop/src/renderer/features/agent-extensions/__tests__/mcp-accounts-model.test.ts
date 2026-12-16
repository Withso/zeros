import { describe, expect, it } from "vitest";

import { mcpAccountRepositoryChoices, mcpAccountRows, onlyAccountText } from "../customize/mcp-accounts-model";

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
