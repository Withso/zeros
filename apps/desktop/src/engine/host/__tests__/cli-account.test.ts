import { mkdtempSync, readFileSync, realpathSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { it, expect, onTestFinished, vi } from "vitest";
import { runCliAccount } from "../../../cli-account";

const preview = "zd-1234abcd/12345678abcd";
function setup() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "cli-test-"));
  onTestFinished(() => rmSync(home, { force: true, recursive: true }));
  const lines: string[] = [];
  const times: number[] = [];
  let now = 100;
  const account = randomUUID();
  const session = { providerSubject: "fixture", email: "tester@example.invalid", sessionId: "synthetic",
    accessToken: randomUUID(), refreshToken: randomUUID(), expiresAt: 300000, name: null,
    clientKind: "desktop" as const, authenticationMethod: null };
  const grant = { device_code: randomUUID(), user_code: "ABCD-EFGH", verification_uri: "https://example.authkit.app/device", interval: 5, expires_in: 300 };
  const queue = [Response.json(grant), Response.json({ error: "authorization_pending" }, { status: 400 }),
    Response.json({ error: "slow_down" }, { status: 400 }), Response.json({ fixture: true })];
  const send = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
    if (url.endsWith("/auth/desktop-revoke")) return new Response(null, { status: 204 });
    return queue.shift()!;
  });
  const deps = {
    home, send, out: (line: string) => lines.push(line), secret: async () => "synthetic phrase for tests",
    now: () => now, wait: async (ms: number) => { times.push(ms); now += ms; },
    client: { verifyIssuedSession: vi.fn(async () => session),
      refresh: vi.fn(async () => ({ status: "active" as const, session: { ...session, expiresAt: 800000 } })) },
  };
  const run = (command: string, lease = preview) => runCliAccount([command, "--preview", lease], deps);
  return { home, lines, times, deps, run, queue, grant, session, account, setTime: (value: number) => { now = value; } };
}

it("polls Dev with backoff, verifies the Zeros account and revokes only that login", async () => {
  const { home, lines, times, deps, run, grant, session } = setup();
  expect(await run("login")).toBe(0);
  expect(times).toEqual([5000, 5000, 10000]);
  expect(lines.join(" ")).toContain(grant.user_code);
  expect(deps.client.verifyIssuedSession).toHaveBeenCalledOnce();
  expect(await run("whoami")).toBe(0);
  const file = readdirSync(home, { recursive: true, encoding: "utf8" }).find(f => f.endsWith(".sealed"))!;
  const stored = readFileSync(join(home, file), "utf8");
  for (const secret of [session.accessToken, session.refreshToken, grant.device_code]) {
    expect(stored).not.toContain(secret);
    expect(lines.join(" ")).not.toContain(secret);
  }
  expect(await run("login")).not.toBe(0);
  expect(await run("whoami", "zd-1234abcd/ffffffffffff")).not.toBe(0);
  expect(await run("logout")).toBe(0);
  expect(deps.send.mock.calls.at(-1)?.[1].body).toBe(JSON.stringify({ scope: "current" }));
  expect(await run("whoami")).not.toBe(0);
});

it("refuses an untrusted target, an unverified login, or a different account after refresh", async () => {
  const { run, deps, setTime } = setup();
  expect(await run("login", "https://foreign.invalid")).not.toBe(0);
  expect(deps.send).not.toHaveBeenCalled();
  expect(await run("login")).toBe(0);
  setTime(310000);
  deps.send.mockResolvedValueOnce(Response.json({ user: { id: randomUUID() } }));
  expect(await run("whoami")).not.toBe(0);
  expect(deps.client.refresh).toHaveBeenCalledOnce();
});

it("will not authenticate on the wrong passphrase or forward server errors", async () => {
  const { run, deps, lines } = setup();
  expect(await run("login")).toBe(0);
  deps.send.mockClear();
  deps.secret = async () => "a different test phrase";
  expect(await run("whoami")).not.toBe(0);
  expect(deps.send).not.toHaveBeenCalled();
  expect(lines.join(" ")).not.toContain("different");
});

it.each(["denied", "origin", "expired", "signature"])("never saves an incomplete device login (%s)", async kind => {
  const { run, deps, grant, queue, lines, home } = setup();
  if (kind === "origin") queue[0] = Response.json({ ...grant, verification_uri: "https://example.authkit.app.foreign.invalid/device" });
  if (kind === "expired") queue[0] = Response.json({ ...grant, expires_in: 5 });
  if (kind === "denied") queue[1] = Response.json({ error: "access_denied", error_description: "private detail" }, { status: 400 });
  if (kind === "signature") deps.client.verifyIssuedSession.mockRejectedValue(new Error("private detail"));
  expect(await run("login")).not.toBe(0);
  expect(lines.join(" ")).not.toMatch(/private detail|foreign.invalid/);
  expect(readdirSync(home, { recursive: true, encoding: "utf8" }).some(f => f.endsWith(".sealed"))).toBe(false);
  if (kind === "expired" || kind === "origin") expect(deps.send).toHaveBeenCalledOnce();
});

it("does not publish a login that expired in flight and cleans up the verified session", async () => {
  const { deps, run, setTime, session } = setup();
  deps.client.verifyIssuedSession.mockImplementation(async () => { setTime(301000); return session; });
  expect(await run("login")).not.toBe(0);
  expect(deps.send.mock.calls.at(-1)?.[0]).toMatch(/desktop-revoke$/);
  expect(await run("whoami")).not.toBe(0);
});

it("retains the local login on a failed logout and never follows redirects with a bearer", async () => {
  const { run, deps } = setup();
  expect(await run("login")).toBe(0);
  deps.send.mockResolvedValueOnce(Response.redirect("https://foreign.invalid"));
  expect(await run("logout")).not.toBe(0);
  expect(await run("whoami")).toBe(0);
  expect(await run("logout")).toBe(0);
});
