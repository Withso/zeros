import { describe, expect, it, vi } from "vitest";
import { mcpDraftError, saveMcpDraft, savedLocalServer } from "../mcp-form-save";
import { MCP_SECRET_SENTINEL, secureDraftFromServer } from "../mcp-server-model";

describe("MCP submit", () => {
  it("refuses a command or working folder on this Mac for Myself or an organization, unless it was already saved so (D19, D77)", async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    const db = { name: "db", transport: "stdio", command: "/Users/me/bin/db-mcp" };
    await expect(saveMcpDraft({ draft: secureDraftFromServer(db), initial: null, takenNames: new Set(), cloud: true, persist }))
      .rejects.toThrow("Its command is a file on this Mac. Cloud chats can’t start it.");
    const folder = { name: "db", transport: "stdio", command: "npx", cwd: "~/db" };
    await expect(saveMcpDraft({ draft: secureDraftFromServer(folder), initial: { ...folder, cwd: "~/other" }, takenNames: new Set(), cloud: true, persist }))
      .rejects.toThrow("Its working folder is on this Mac. Cloud chats can’t start it.");
    expect(persist).not.toHaveBeenCalled();
    // This computer keeps it; a server saved so before the rule can still be edited.
    await saveMcpDraft({ draft: secureDraftFromServer(db), initial: null, takenNames: new Set(), persist });
    await saveMcpDraft({ draft: { ...secureDraftFromServer(db), args: ["--readonly"] }, initial: db, takenNames: new Set(), cloud: true, persist });
    expect(persist).toHaveBeenCalledTimes(2);
    expect(mcpDraftError(secureDraftFromServer({ name: "db", transport: "stdio", command: "uvx", args: ["db-mcp"] }), new Set(), { cloud: true })).toBeNull();
  });
  it("validates before any persistence side effect", async () => {
    const persist = vi.fn();
    await expect(saveMcpDraft({ draft: secureDraftFromServer(null), initial: null, takenNames: new Set(), persist })).rejects.toThrow("Name is required");
    expect(persist).not.toHaveBeenCalled();
  });
  it("rejects an empty new API key before persistence", async () => {
    const persist = vi.fn();
    const draft = secureDraftFromServer({ name: "api", transport: "http", url: "https://example.test/mcp", auth: "header" });
    draft.headers = [{ id: 1, key: "Authorization", value: "", stored: false, secret: true }];
    await expect(saveMcpDraft({ draft, initial: null, takenNames: new Set(), persist })).rejects.toThrow("Enter a value for the Authorization header.");
    expect(persist).not.toHaveBeenCalled();
  });
  it("separates all variable and header values from configuration", async () => {
    for (const raw of [
      { name: "local", transport: "stdio", command: "node", env: { LOG_LEVEL: "debug", TOKEN: "fixture" } },
      { name: "remote", transport: "http", url: "https://example.test/mcp", headers: { Authorization: "fixture", "X-Account": "one" } },
    ]) {
      const persist = vi.fn().mockResolvedValue(undefined);
      await saveMcpDraft({ draft: secureDraftFromServer(raw), initial: null, takenNames: new Set(), persist });
      const [config, secrets] = persist.mock.calls[0];
      expect(JSON.stringify(config)).not.toContain("fixture");
      expect(Object.values(config.env ?? config.headers)).toEqual([MCP_SECRET_SENTINEL, MCP_SECRET_SENTINEL]);
      expect(raw.transport === "stdio" ? secrets.env : secrets.headers).toEqual(raw.env ?? raw.headers);
    }
  });
  it("propagates storage failure so the form cannot report success or close", async () => {
    const persist = vi.fn().mockRejectedValue(new Error("Secret storage unavailable"));
    await expect(saveMcpDraft({ draft: secureDraftFromServer({ name: "local", transport: "stdio", command: "node", env: { A: "value" } }), initial: null, takenNames: new Set(), persist })).rejects.toThrow("Secret storage unavailable");
  });
  it("seals OAuth supplemental headers and HTTP variables instead of exposing hidden draft values", async () => {
    const raw = { name: "oauth", transport: "http", url: "https://example.test/mcp", auth: "oauth", headers: { "X-Workspace": "private-value" }, env: { REGION: "private-region" } };
    const persist = vi.fn().mockResolvedValue(undefined);
    await saveMcpDraft({ draft: secureDraftFromServer(raw), initial: raw, takenNames: new Set(), persist });
    const [config, secrets] = persist.mock.calls[0];
    expect(config.headers).toEqual({ "X-Workspace": MCP_SECRET_SENTINEL });
    expect(config.env).toEqual({ REGION: MCP_SECRET_SENTINEL });
    expect(secrets).toMatchObject({ headers: raw.headers, env: raw.env });
  });
  it("keeps stored values, represents an explicitly empty variable, and rejects renaming a masked value", async () => {
    const initial = { name: "local", transport: "stdio", command: "node", env: { SAVED: MCP_SECRET_SENTINEL, EMPTY: "" } };
    const draft = secureDraftFromServer(initial);
    const persist = vi.fn().mockResolvedValue(undefined);
    await saveMcpDraft({ draft, initial, takenNames: new Set(), persist });
    expect(persist.mock.calls[0][1]).toEqual({ env: { EMPTY: "" } });
    draft.env[0].key = "RENAMED";
    await expect(saveMcpDraft({ draft, initial, takenNames: new Set(), persist })).rejects.toThrow(/renaming/);
    expect(persist).toHaveBeenCalledTimes(1);
  });
});

describe("a local save's result", () => {
  const server = { name: "files", transport: "stdio", command: "files-mcp" };
  const doc = (credential_id: string) => ({ mcp: { servers: [{ ...server, credential_id, enabled: false }] } });

  it("edits by the id the engine kept, so the next save from the same editor finds its server", () => {
    expect(savedLocalServer({ doc: doc("kept-id"), savedId: "kept-id" }, "minted-id", server))
      .toEqual({ id: "kept-id", saved: { ...server, credential_id: "kept-id", enabled: false } });
  });

  it("keeps the sent id when the engine reports none, as a settings-file save does", () => {
    expect(savedLocalServer({ doc: doc("minted-id") }, "minted-id", server))
      .toEqual({ id: "minted-id", saved: { ...server, credential_id: "minted-id", enabled: false } });
    expect(savedLocalServer({ doc: {} }, "minted-id", server)).toEqual({ id: "minted-id", saved: { ...server, credential_id: "minted-id" } });
  });
});
