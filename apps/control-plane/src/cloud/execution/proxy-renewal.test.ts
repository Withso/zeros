import { describe, expect, it, vi } from "vitest";
import type { CloudAgentCredentialMaterial } from "../../agent-credentials/agent-credential-envelope.js";
import { HttpError } from "../../authz.js";
import { createCloudV2ProxyRoutes } from "../proxy.js";
import { CodexRenewalRefused } from "./errors.js";
import type { CloudExecutionContexts } from "./store.js";

const secret = (value: string) => value.padEnd(24, "x");
const stored = { kind: "codex-chatgpt" as const, accessToken: secret("rejected-access"), accountId: "acct_1", expiresAt: 2_000_000_000 };
const renewedLogin = { ...stored, accessToken: secret("renewed-access") };
const body = JSON.stringify({ model: "gpt", input: "hi" });
const rejected = () => Response.json({ error: { message: "private-upstream-detail" } }, { status: 401 });

function setup(login: CloudAgentCredentialMaterial, renew: () => Promise<CloudAgentCredentialMaterial>) {
  const check = vi.fn(async () => Date.now() + 60_000), renewal = vi.fn(renew), logger = { warn: vi.fn() };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("data: ok\n\n", { status: 200 }));
  const execution = { proxyAccess: vi.fn(async () => ({ login, check, checkedAt: performance.now(), renew: renewal,
    workspaceId: "0123456789abcdef-workspace" })) } as unknown as CloudExecutionContexts;
  const app = createCloudV2ProxyRoutes({ execution, store: { verifyProxyToken: async () => null }, logins: vi.fn(), fetch, logger } as never);
  const run = () => app.request("/v2/cloud/proxy/openai/responses", { method: "POST", body,
    headers: { authorization: `Bearer zw2q_${"a".repeat(43)}`, "content-type": "application/json" } });
  return { run, fetch, check, renewal, logger };
}
const sent = async (fetch: ReturnType<typeof setup>["fetch"]) => Promise.all(fetch.mock.calls.map(async ([, init]) => ({
  authorization: new Headers(init?.headers).get("authorization"), body: await new Response(init?.body).text() })));

describe("execution proxy renewal of a rejected ChatGPT login", () => {
  it("renews once and replays the same request, fenced before each upstream call", async () => {
    const env = setup(stored, async () => renewedLogin);
    env.fetch.mockImplementationOnce(async () => rejected());
    const response = await env.run();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("data: ok\n\n");
    expect(env.renewal).toHaveBeenCalledOnce();
    expect(await sent(env.fetch)).toEqual([
      { authorization: `Bearer ${stored.accessToken}`, body }, { authorization: `Bearer ${renewedLogin.accessToken}`, body }]);
    const before = env.check.mock.invocationCallOrder, replay = env.fetch.mock.invocationCallOrder[1]!;
    expect(before.some(order => order > env.renewal.mock.invocationCallOrder[0]! && order < replay)).toBe(true);
    expect(env.logger.warn).not.toHaveBeenCalled();
  });

  it("answers agent_login_expired when the renewal is refused or leaves the same or an expiring login", async () => {
    for (const renew of [
      async () => { throw new CodexRenewalRefused(); },
      async () => { throw new HttpError(409, "codex_auth_reconnect_required", "private-refresh-detail"); },
      async () => stored,
      async () => ({ ...renewedLogin, expiresAt: Math.floor(Date.now() / 1000) + 10 }),
    ]) {
      const env = setup(stored, renew);
      env.fetch.mockImplementation(async () => rejected());
      const response = await env.run();
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: { type: "zeros_proxy_error", code: "agent_login_expired" } });
      expect(env.fetch).toHaveBeenCalledOnce();
      expect(env.logger.warn).toHaveBeenCalledExactlyOnceWith("[cloud-v2] proxy reply status=401 code=agent_login_expired workspace=01234567");
    }
  });

  it("answers agent_credentials_unavailable, not a reconnect, when the vault fails transiently during the renewal", async () => {
    for (const renew of [
      async () => { throw new HttpError(503, "agent_credentials_unavailable", "private-refresh-detail"); },
      async () => { throw new Error("private-refresh-detail"); },
    ]) {
      const env = setup(stored, renew);
      env.fetch.mockImplementation(async () => rejected());
      const response = await env.run();
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { type: "zeros_proxy_error", code: "agent_credentials_unavailable" } });
      expect(env.fetch).toHaveBeenCalledOnce();
      expect(env.logger.warn).toHaveBeenCalledExactlyOnceWith("[cloud-v2] proxy reply status=503 code=agent_credentials_unavailable workspace=01234567");
    }
  });

  it("keeps a revocation during the renewal a revoked token, without a replay", async () => {
    const env = setup(stored, async () => { throw new HttpError(409, "actor_changed", "Execution authority changed"); });
    env.fetch.mockImplementation(async () => rejected());
    const response = await env.run();
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "proxy_token_invalid" } });
    expect(env.fetch).toHaveBeenCalledOnce();
  });

  it("passes a second rejection through once, and never renews an API key", async () => {
    const env = setup(stored, async () => renewedLogin);
    env.fetch.mockImplementation(async () => rejected());
    expect((await env.run()).status).toBe(401);
    expect(env.fetch).toHaveBeenCalledTimes(2);
    expect(env.logger.warn).toHaveBeenCalledExactlyOnceWith("[cloud-v2] proxy reply status=401 upstream workspace=01234567");
    const key = setup({ kind: "codex-api-key", apiKey: secret("key") }, async () => renewedLogin);
    key.fetch.mockImplementation(async () => rejected());
    expect((await key.run()).status).toBe(401);
    expect(key.renewal).not.toHaveBeenCalled();
    expect(key.fetch).toHaveBeenCalledOnce();
  });
});
