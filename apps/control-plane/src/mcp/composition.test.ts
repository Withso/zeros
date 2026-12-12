import type pg from "pg";
import { describe, expect, it } from "vitest";
import type { Config } from "../config.js";
import { createMcpServices } from "./composition.js";
import { clientMetadataDocument } from "./oauth-provider.js";

const pool = {} as pg.Pool;
const config = (apiUrl: string) => ({ cloudAgentCredentials: { settingsSecretKeyV1: "synthetic-fixture-key" }, cloudV2: { apiUrl },
  auth: { audience: "https://audience.example.test" }, github: null } as unknown as Config);
const oauth = (apiUrl: string) => createMcpServices(pool, config(apiUrl))!.oauth;

describe("MCP sign-in addresses", () => {
  it.each([
    ["https://api.example.test", "https://api.example.test"],
    // A Zeros Dev preview is reached only through its router path.
    ["https://dev-api.example.test/p/zd-1/0123456789ab", "https://dev-api.example.test/p/zd-1/0123456789ab"],
  ])("publishes the callback and client identity under the API base %s", (apiUrl, expected) => {
    const signIn = (oauth(apiUrl) as unknown as { provider(material: unknown): { redirectUrl: string; clientMetadataUrl?: string } })
      .provider({ config: { name: "tool", transport: "http", url: "https://mcp.example.test/mcp", auth: "oauth" }, material: {}, state: "csrf-fixture", secrets: {} });
    expect(signIn.redirectUrl).toBe(`${expected}/mcp/oauth/callback`);
    expect(signIn.clientMetadataUrl).toBe(`${expected}/.well-known/mcp-client.json`);
    expect(clientMetadataDocument(oauth(apiUrl).origin))
      .toMatchObject({ client_id: `${expected}/.well-known/mcp-client.json`, redirect_uris: [`${expected}/mcp/oauth/callback`] });
    expect(clientMetadataDocument(oauth(apiUrl).origin, "http://127.0.0.1:4000/callback").client_id)
      .toBe(`${expected}/.well-known/mcp-client.json?redirect_uri=http%3A%2F%2F127.0.0.1%3A4000%2Fcallback`);
  });
});

describe("MCP both-run flag", () => {
  it("is off unless MCP_BOTH_RUN turned it on", () => {
    expect(createMcpServices(pool, config("https://api.example.test"))!.store.bothRun).toBe(false);
    expect(createMcpServices(pool, { ...config("https://api.example.test"), mcpBothRun: true })!.store.bothRun).toBe(true);
  });
});
