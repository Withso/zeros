import { describe, expect, it, vi } from "vitest";
import { gate0DevTarget, gate0FanoutSamples, gate0LocalTarget, gate0LocalIdentity, gate0ModelsFromEnv, gate0SignIn } from "./gate0-cli.js";

const owner = "a".repeat(24);
describe("gate0 Dev identity and sign-in", () => {
  it("reads only explicit gate0 model overrides and keeps cheap defaults for empty placeholders", () => {
    expect(gate0ModelsFromEnv({ OPENAI_MODEL: "expensive-ambient-model", ZEROS_GATE0_CLAUDE_MODEL: "" })).toEqual({
      codex: "gpt-6-luna", claude: "claude-haiku-5-5", cursor: "default",
    });
    expect(gate0ModelsFromEnv({ ZEROS_GATE0_CODEX_MODEL: "fixture-codex", ZEROS_GATE0_CLAUDE_MODEL: "fixture-claude", ZEROS_GATE0_CURSOR_MODEL: "fixture-cursor" })).toEqual({
      codex: "fixture-codex", claude: "fixture-claude", cursor: "fixture-cursor",
    });
  });
  const local = { owner, runId: "11111111-1111-4111-8111-111111111111", apiPort: 23456 };
  it("binds local gate0 to the saved instance's tunnel or loopback port", () => {
    expect(gate0LocalTarget(undefined, "example.test", local)).toEqual({ origin: `https://api-dev-${owner}.example.test`, owner });
    for (const host of ["127.0.0.1", "localhost"]) {
      expect(gate0LocalTarget(`http://${host}:23456`, "example.test", local)).toEqual({ origin: `http://${host}:23456`, owner });
    }
    for (const target of ["https://api-alpha.example.test", "http://127.0.0.1:23457", "http://127.0.0.2:23456",
      `https://api-dev-${"b".repeat(24)}.example.test`, "http://localhost:23456/?ticket=private", "http://private@localhost:23456"]) {
      expect(() => gate0LocalTarget(target, "example.test", local)).toThrow("local_target");
    }
  });

  it("requires the saved local run ID and refuses a hosted generation before using credentials", () => {
    expect(() => gate0LocalIdentity({ ok: true, development: { owner, runId: local.runId } }, local)).not.toThrow();
    for (const health of [
      { ok: false, development: { owner, runId: local.runId } },
      { ok: true, development: { owner, runId: "22222222-2222-4222-8222-222222222222" } },
      { ok: true, development: { owner: "b".repeat(24), runId: local.runId } },
      { ok: true, development: { owner, runId: local.runId, generation: local.runId } },
    ]) expect(() => gate0LocalIdentity(health, local)).toThrow("local_identity");
  });

  it("accepts only the selected profile's workspace-specific Dev origin", () => {
    expect(gate0DevTarget(`https://api-dev-${owner}.example.test`, "example.test")).toEqual({ origin: `https://api-dev-${owner}.example.test`, owner });
    for (const target of ["https://api-alpha.example.test", "https://api.example.test", `http://api-dev-${owner}.example.test`,
      `https://api-dev-${owner}.foreign.test`, `https://api-dev-${owner}.example.test/?ticket=hidden`,
      `https://private@api-dev-${owner}.example.test`, `https://api-dev-${owner}.example.test:8443`]) {
      expect(() => gate0DevTarget(target, "example.test")).toThrow("dev_target");
    }
  });

  const input = { clientId: "client_fixture", apiKey: "synthetic-profile-key", email: "probe@example.test", password: "synthetic-test-password", subject: "user_fixture" };
  function grant(seconds = 600, subject = input.subject) {
    const token = [{ alg: "RS256" }, { sid: "session_fixture", exp: Math.floor(Date.now() / 1000) + seconds }, "signature"]
      .map(value => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url")).join(".");
    return { access_token: token, refresh_token: "synthetic-refresh-token", authentication_method: "Password", user: { id: subject, email: input.email, email_verified: true } };
  }

  it("signs in once, refreshes its own session, and revokes only that session", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(grant(30)))
      .mockResolvedValueOnce(Response.json(grant())).mockResolvedValueOnce(new Response(null, { status: 204 }));
    const session = await gate0SignIn(input, fetchImpl);
    expect(await session.accessToken()).toBeTypeOf("string");
    await session.close();
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.workos.com/user_management/authenticate", "https://api.workos.com/user_management/authenticate", "https://api.workos.com/user_management/sessions/revoke",
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body))).toMatchObject({ grant_type: "password", password: input.password });
    expect(JSON.parse(String(fetchImpl.mock.calls[1]![1]!.body))).toMatchObject({ grant_type: "refresh_token", refresh_token: "synthetic-refresh-token" });
    expect(JSON.parse(String(fetchImpl.mock.calls[2]![1]!.body))).toEqual({ session_id: "session_fixture" });
    expect(fetchImpl.mock.calls.every(([, options]) => options?.redirect === "error")).toBe(true);
  });

  it("revokes a login for the wrong test identity and keeps provider errors private", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(grant(600, "user_wrong")))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(gate0SignIn(input, fetchImpl)).rejects.toThrow("sign_in_identity");
    expect(String(fetchImpl.mock.calls[1]![0])).toContain("sessions/revoke");
    const failed = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: input.password }, { status: 401 }));
    // The status is reported; a body that echoes the password is not, even as an error name.
    await expect(gate0SignIn(input, failed)).rejects.toThrow(/^Cloud v2 gate0 failed: sign_in \(http_401\)$/);
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it("names the failed step with WorkOS's known error code, and a throttled grant as http_429", async () => {
    const reply = (body: unknown, status: number) => vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(body, { status }));
    await expect(gate0SignIn(input, reply({ code: "invalid_credentials", message: input.password }, 400)))
      .rejects.toMatchObject({ stage: "sign_in", cause: "http_400_invalid_credentials" });
    await expect(gate0SignIn(input, reply({ error: "rate_limit_exceeded" }, 429))).rejects.toMatchObject({ stage: "sign_in", cause: "http_429_rate_limit_exceeded" });
    await expect(gate0SignIn(input, reply({ code: "sso_required" }, 403))).rejects.toMatchObject({ stage: "sign_in", cause: "http_403_sso_required" });
    await expect(gate0SignIn(input, vi.fn<typeof fetch>().mockRejectedValueOnce(new Error(input.password)))).rejects.toMatchObject({ stage: "sign_in", cause: "network" });
    await expect(gate0SignIn(input, reply(grant(600, "user_wrong"), 200).mockResolvedValueOnce(new Response(null, { status: 204 }))))
      .rejects.toMatchObject({ stage: "sign_in_identity", cause: "user" });
  });

  it("lets the caller choose among the offered organizations when none is configured", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(selection())
      .mockResolvedValueOnce(Response.json({ ...grant(), organization_id: "org_fixture" })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    const offered: string[][] = [];
    const session = await gate0SignIn({ ...input, selectOrganization: ids => { offered.push([...ids]); return "org_fixture"; } }, fetchImpl);
    await session.close();
    expect(offered).toEqual([["org_other", "org_fixture"]]);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]![1]!.body))).toMatchObject({ organization_id: "org_fixture" });
    await expect(gate0SignIn({ ...input, selectOrganization: () => undefined }, vi.fn<typeof fetch>().mockResolvedValueOnce(selection())))
      .rejects.toMatchObject({ stage: "sign_in_organization", cause: "selection_required" });
    await expect(gate0SignIn({ ...input, selectOrganization: () => "org_elsewhere" }, vi.fn<typeof fetch>().mockResolvedValueOnce(selection())))
      .rejects.toMatchObject({ stage: "sign_in_organization", cause: "not_offered" });
  });

  const pending = "synthetic-pending-authentication-token";
  const selection = (user = { id: input.subject, email: input.email }) => Response.json({ code: "organization_selection_required",
    message: "The user must choose an organization.", pending_authentication_token: pending, user,
    organizations: [{ id: "org_other", name: "Other" }, { id: "org_fixture", name: "Fixture" }] }, { status: 403 });

  it("finishes a multi-organization password login inside the fixture's organization only", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(selection())
      .mockResolvedValueOnce(Response.json({ ...grant(), organization_id: "org_fixture" })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    const session = await gate0SignIn({ ...input, organizationId: "org_fixture" }, fetchImpl);
    await session.close();
    expect(JSON.parse(String(fetchImpl.mock.calls[1]![1]!.body))).toEqual({ client_id: input.clientId, client_secret: input.apiKey,
      grant_type: "urn:workos:oauth:grant-type:organization-selection", pending_authentication_token: pending, organization_id: "org_fixture" });
    expect(JSON.parse(String(fetchImpl.mock.calls[2]![1]!.body))).toEqual({ session_id: "session_fixture" });
  });

  it("never picks an organization for an unconfigured, unlisted or different login", async () => {
    for (const [organizationId, user, reason] of [[undefined, undefined, "sign_in_organization"], ["org_unlisted", undefined, "sign_in_organization"],
      ["org_fixture", { id: "user_wrong", email: input.email }, "sign_in_identity"]] as const) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(selection(user));
      const failure = await gate0SignIn({ ...input, ...(organizationId ? { organizationId } : {}) }, fetchImpl).catch((error: Error) => error);
      expect(String(failure)).toContain(reason);
      expect(String(failure)).not.toMatch(new RegExp(`${pending}|${input.password}`));
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
    // A selected session must belong to the requested organization.
    const switched = vi.fn<typeof fetch>().mockResolvedValueOnce(selection())
      .mockResolvedValueOnce(Response.json({ ...grant(), organization_id: "org_other" })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(gate0SignIn({ ...input, organizationId: "org_fixture" }, switched)).rejects.toThrow("sign_in_identity");
    expect(String(switched.mock.calls[2]![0])).toContain("sessions/revoke");
  });
});

it("accepts --fanout only as a whole number of samples from 1 to 50", () => {
  expect(gate0FanoutSamples("1")).toBe(1);
  expect(gate0FanoutSamples("50")).toBe(50);
  for (const value of ["0", "51", "-1", "2.5", "1e1", " 5", "", "100"]) expect(() => gate0FanoutSamples(value)).toThrow("fanout_configuration");
});
