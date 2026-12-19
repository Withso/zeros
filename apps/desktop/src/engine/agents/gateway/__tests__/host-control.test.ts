import { describe, expect, it } from "vitest";
import { McpHostControl } from "../host-control";

const admission = { organizationId: "c7cfd908-52ac-49c1-b559-484388f8ff22", repository: "example/repo", runtimeId: "2cbe0ff4-037d-4bb8-8989-68c0a8333ac0" };
const setup = () => {
  const sent: Array<{ requestId: string; action: string; accountId?: string }> = [];
  const control = new McpHostControl(line => sent.push(JSON.parse(line)));
  const reply = (index: number, data: unknown) => control.accept({ type: "host.mcp.response", requestId: sent[index]!.requestId, data });
  return { control, sent, reply };
};
describe("private MCP host control", () => {
  it("binds authorization to the resolved account and rejects a different account reply", async () => {
    const { control, sent, reply } = setup();
    const resolved = control.resolve(admission);
    reply(0, { accountId: "one", servers: [] });
    await expect(resolved).resolves.toEqual({ accountId: "one", servers: [] });
    await expect(control.authorize(admission, admission.runtimeId, "two")).rejects.toThrow("MCP request could not complete.");
    const auth = control.authorize(admission, admission.runtimeId, "one");
    expect(sent[1]?.accountId).toBe("one");
    reply(1, { accountId: "two", headers: { Authorization: "private" } });
    await expect(auth).rejects.toThrow("MCP request could not complete.");
    control.close();
  });
  it("passes on the servers the person's choices left out (U6)", async () => {
    const { control, reply } = setup();
    const omitted = [{ id: admission.runtimeId, name: "Notion", reason: "excluded" }];
    const resolved = control.resolve(admission);
    reply(0, { accountId: "one", servers: [], omitted });
    await expect(resolved).resolves.toEqual({ accountId: "one", servers: [], omitted });
    control.close();
  });
  it("cancels all requests on account change and ignores late responses", async () => {
    const { control, reply } = setup();
    const old = control.resolve(admission);
    control.reset();
    await expect(old).rejects.toThrow();
    reply(0, { accountId: "old", servers: [] });
    const next = control.resolve(admission);
    reply(1, { accountId: "new", servers: [] });
    await expect(next).resolves.toMatchObject({ accountId: "new" });
    expect(control.isCurrent(0, "old")).toBe(false);
    expect(control.isCurrent(1, "new")).toBe(true);
    control.close();
  });
  it("bounds concurrent requests and strips malformed or private error details", async () => {
    const { control, reply } = setup();
    const flights = Array.from({ length: 8 }, () => control.resolve(admission).catch(error => error.message));
    await expect(control.resolve(admission)).rejects.toThrow("MCP request could not complete.");
    reply(0, { accountId: "one", servers: [{ transport: "stdio", env: { PRIVATE: "value" } }] });
    control.close();
    expect(await Promise.all(flights)).toEqual(Array(8).fill("MCP request could not complete."));
  });
  it("removes cancelled requests without retaining listeners or accepting late credentials", async () => {
    const { control, reply } = setup();
    const abort = new AbortController();
    const result = control.resolve(admission, abort.signal);
    abort.abort();
    await expect(result).rejects.toThrow();
    reply(0, { accountId: "cancelled", servers: [] });
    expect(control.isCurrent(0, "cancelled")).toBe(false);
    control.close();
  });
  it("passes on the servers the person may change, and saves Always allow only as the account that resolved them", async () => {
    const { control, sent, reply } = setup();
    const serverId = "0b5f1c43-5a8e-4c43-9a55-61f1f0a0e7d2";
    const resolved = control.resolve(admission);
    reply(0, { accountId: "one", servers: [], editable: [serverId] });
    await expect(resolved).resolves.toEqual({ accountId: "one", servers: [], editable: [serverId] });
    await expect(control.allowTool({ organizationId: admission.organizationId, serverId, tool: "create" }, "two")).rejects.toThrow("MCP request could not complete.");
    expect(sent).toHaveLength(1);
    const allowed = control.allowTool({ organizationId: admission.organizationId, serverId, tool: "create", readOnly: false }, "one");
    expect(sent[1]).toMatchObject({ action: "allow", accountId: "one", organizationId: admission.organizationId, serverId, tool: "create", readOnly: false });
    reply(1, { accountId: "one", ok: true });
    await expect(allowed).resolves.toBeUndefined();
    const refused = control.allowTool({ organizationId: admission.organizationId, serverId, tool: "create" }, "one");
    control.accept({ type: "host.mcp.response", requestId: sent[2]!.requestId, error: "MCP request could not complete." });
    await expect(refused).rejects.toThrow("MCP request could not complete.");
    control.close();
  });
  it("names a repository GitHub couldn't confirm access to by its code (B11)", async () => {
    const { control, sent } = setup();
    const pending = control.resolve(admission);
    control.accept({ type: "host.mcp.response", requestId: sent[0]!.requestId, error: "MCP request could not complete.", code: "github_access" });
    await expect(pending).rejects.toMatchObject({ code: "github_access", message: "GitHub couldn't confirm your access to this repository." });
  });

  it("creates and removes a Myself server, answering only refusals a person can act on", async () => {
    const { control, sent, reply } = setup();
    const serverId = "0b5f1c43-5a8e-4c43-9a55-61f1f0a0e7d2";
    const save = control.saveServer({ organizationId: admission.organizationId, serverId, config: { name: "docs" }, secrets: { env: { TOKEN: "fake" } } });
    expect(sent[0]).toMatchObject({ action: "put", organizationId: admission.organizationId, serverId, config: { name: "docs" } });
    reply(0, { accountId: "one", id: serverId, revision: 1 });
    await expect(save).resolves.toEqual({ id: serverId, revision: 1 });

    const other = control.saveServer({ organizationId: admission.organizationId, serverId, config: {}, secrets: {} });
    reply(1, { accountId: "one", id: admission.runtimeId, revision: 1 });
    await expect(other).rejects.toThrow("MCP request could not complete.");

    const taken = control.saveServer({ organizationId: admission.organizationId, serverId, config: {}, secrets: {} });
    control.accept({ type: "host.mcp.response", requestId: sent[2]!.requestId, error: "MCP request could not complete.", code: "mcp_name_conflict" });
    await expect(taken).rejects.toThrow("You already have a server with this name in Zeros.");
    const hidden = control.saveServer({ organizationId: admission.organizationId, serverId, config: {}, secrets: {} });
    control.accept({ type: "host.mcp.response", requestId: sent[3]!.requestId, error: "x", code: "internal_detail" });
    await expect(hidden).rejects.toThrow("MCP request could not complete.");

    const removal = control.removeServer({ organizationId: admission.organizationId, serverId, expectedRevision: 1 });
    expect(sent[4]).toMatchObject({ action: "delete", serverId, expectedRevision: 1 });
    reply(4, { accountId: "one", ok: true });
    await expect(removal).resolves.toBeUndefined();
    control.close();
  });
});
