import { mkdtempSync, readFileSync, realpathSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { it, expect, onTestFinished, vi } from "vitest";
import { CliLoginEnded, runCliAccount } from "../../../cli-account";

const preview = "zd-1234abcd/12345678abcd";
// The real Windows vault inspects each ACL in a separate PowerShell process.
if (process.platform === "win32") vi.setConfig({ testTimeout: 120_000 });

function setup() {
  // Windows TEMP can be an 8.3 alias. Give the CLI the physical path it requires.
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "cli-test-"));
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
    if (url.endsWith("/v1/auth/sessions/end-current")) return new Response(null, { status: 204 });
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
  expect(lines.join(" ")).toContain("Enter it only if you started this sign-in yourself.");
  expect(lines.join(" ")).not.toContain("Keep the code private.");
  expect(deps.client.verifyIssuedSession).toHaveBeenCalledOnce();
  expect(await run("whoami")).toBe(0);
  const notices = deps.send.mock.calls.filter(([url]) => url.endsWith("/v1/me")).map(([, options]) => new Headers(options.headers).has("x-zeros-computer-name"));
  expect(notices).toEqual([true, false]);
  expect(readFileSync(join(home, ".zeros-cli-dev", "last-preview"), "utf8")).toBe("zd-1234abcd/12345678abcd\n");
  const file = readdirSync(home, { recursive: true, encoding: "utf8" }).find(f => f.endsWith(".sealed"))!;
  const stored = readFileSync(join(home, file), "utf8");
  for (const secret of [session.accessToken, session.refreshToken, grant.device_code]) {
    expect(stored).not.toContain(secret);
    expect(lines.join(" ")).not.toContain(secret);
  }
  expect(await run("login")).not.toBe(0);
  expect(await run("whoami", "zd-1234abcd/ffffffffffff")).not.toBe(0);
  expect(await run("logout")).toBe(0);
  expect(deps.send.mock.calls.at(-1)?.[1].body).toBeUndefined();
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
  expect(readdirSync(home, { recursive: true, encoding: "utf8" }).some(f => f.endsWith(".sealed") || f.endsWith("last-preview"))).toBe(false);
  if (kind === "expired" || kind === "origin") expect(deps.send).toHaveBeenCalledOnce();
});

it("does not publish a login that expired in flight and cleans up the verified session", async () => {
  const { deps, run, setTime, session } = setup();
  deps.client.verifyIssuedSession.mockImplementation(async () => { setTime(301000); return session; });
  expect(await run("login")).not.toBe(0);
  expect(deps.send.mock.calls.at(-1)?.[0]).toMatch(/end-current$/);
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

it.each(["login", "whoami"])("leaves the login unlocked while %s waits for its phrase", async command => {
  const { run, deps, home } = setup();
  const { accountVault } = await import("../../../cli-vault");
  if (command === "whoami") expect(await run("login")).toBe(0);
  let prompts = 0;
  deps.secret = async () => {
    prompts++;
    // Another zeros command, such as a running mirror's renewal, takes the lock meanwhile.
    accountVault(home, preview.replace("/", "-")).release();
    return "synthetic phrase for tests";
  };
  expect(await run(command)).toBe(0);
  expect(prompts).toBe(command === "login" ? 2 : 1);
});

it.each(["released", "held"])("waits briefly for a login another command is using (%s)", async kind => {
  const { run, deps, home, lines, times } = setup();
  const { accountVault } = await import("../../../cli-vault");
  expect(await run("login")).toBe(0);
  times.length = 0;
  const held = accountVault(home, preview.replace("/", "-"));
  onTestFinished(() => { try { held.release(); } catch { /* released by the test */ } });
  const wait = deps.wait;
  deps.wait = async ms => {
    await wait(ms);
    if (kind === "released" && times.length === 3) held.release();
  };
  expect(await run("whoami")).toBe(kind === "held" ? 1 : 0);
  expect(times).toEqual(Array(kind === "held" ? 19 : 3).fill(250));
  expect(lines.at(-1)).toEqual(kind === "held" ? "Another zeros command is using this CLI login. Wait for it to finish, then try again."
    : expect.stringMatching(/^Zeros Dev account /));
});

/** The control plane's id for a sign-in's mirror of a workspace (cli-mirror.integration.test.ts pins it). */
function mirrorDevice(account: string, sessionId: string, workspace: string) {
  const hex = createHash("sha256").update(JSON.stringify(["zeros.cli-mirror.v1", account, sessionId, workspace])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function mirrorFixture() {
  const { run, deps, lines, home, account, session, setTime } = setup();
  expect(await run("login")).toBe(0);
  const { runCloudCli } = await import("../../../cli-cloud");
  const { EventEmitter } = await import("node:events");
  const workspace = randomUUID(), folder = join(home, "copy");
  const device = { deviceId: mirrorDevice(account, session.sessionId, workspace), registrationId: randomUUID(), instanceId: randomUUID() };
  const grant = { url: "https://worker.example.test/", portAuth: "synthetic-auth-value", grant: "v1.payload.signature", expiresAt: new Date(60000).toISOString() };
  const text = "synthetic host contents";
  const stop = new AbortController();
  let round = 0;
  const requests: string[] = [];
  const dial = vi.fn(() => {
    const bytes = Buffer.from(text + ++round);
    const entry = { path: "readme.txt", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), mode: 420, mtimeMs: 1 };
    const events = new EventEmitter();
    queueMicrotask(() => events.emit("open"));
    return Object.assign(events, {
      readyState: 1, close: () => { events.emit("close"); }, terminate: () => { events.emit("close"); },
      send: (raw: string) => {
        const req = JSON.parse(raw);
        requests.push(req.op);
        const result = req.op === "sync.snapshot" ? { full: [entry], seq: 1, epoch: randomUUID() }
          : { bytes: bytes.length, base64: bytes.toString("base64") };
        events.emit("message", JSON.stringify({ type: "WORKSPACE_RESPONSE", requestId: req.id, source: "engine", result }), false);
      },
    });
  });
  deps.send.mockClear();
  deps.send.mockImplementation(async (url, init) => {
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + session.accessToken);
    if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
    expect(url).toContain("/p/" + preview + "/v1/cloud-v2/workspaces/" + workspace + "/sync/");
    if (url.endsWith("/device")) return Response.json(device);
    if (url.endsWith("/grant")) {
      expect(new Headers(init.headers).get("x-zeros-device-id")).toBe(device.deviceId);
      return Response.json(grant);
    }
    if (url.endsWith("/disconnect")) return new Response(null, { status: 204 });
    throw new Error("unexpected network call");
  });
  const args = ["connect", "--cloud", workspace, "--preview", preview, "--folder", folder, "--once"];
  return { args, account, deps, workspace, folder, runCloudCli, requests, dial, stop, round: () => round, text, grant, session, lines, device, home, setTime };
}

it.each(["once", "continuous"])("connects one explicitly named Cloud workspace and releases its passive device (%s)", async mode => {
  const { args, deps, workspace, folder, runCloudCli, requests, dial, stop, round, text, grant, session, lines } = await mirrorFixture();
  for (const bad of [[...args, "--once"], [...args.slice(0, 2), "../escape", ...args.slice(3)], ["connect", "--cloud", workspace, "--preview", preview]])
    expect(await runCloudCli(bad, { ...deps, dial })).toBe(2);
  expect(deps.send).not.toHaveBeenCalled();
  const once = mode === "once";
  const file = join(folder, "readme.txt");
  expect(await runCloudCli(once ? args : args.slice(0, -1), { ...deps, dial, signal: stop.signal, wait: async () => {
    expect(readFileSync(file, "utf8")).toBe(text + round());
    if (round() >= 2) stop.abort();
  } })).toBe(0);
  expect(requests).toEqual(once ? ["sync.snapshot", "sync.read"] : ["sync.snapshot", "sync.read", "sync.snapshot", "sync.read"]);
  expect(readFileSync(file, "utf8")).toBe(text + (once ? 1 : 2));
  const calls = deps.send.mock.calls;
  expect(calls.map(([url]) => url.split("/").at(-1))).toEqual(["me", "device", "grant", ...(once ? [] : ["grant"]), "disconnect"]);
  expect(JSON.parse(String(calls.at(-1)![1].body))).toEqual({ requestId: JSON.parse(String(calls[1]![1].body)).requestId });
  expect(lines.join(" ")).not.toContain(grant.portAuth);
  expect(lines.join(" ")).not.toContain(text);
  expect(lines.join(" ")).not.toContain(session.accessToken);
  expect(await runCloudCli(["disconnect", "--cloud", workspace, "--preview", preview], deps)).toBe(0);
  expect(deps.send.mock.calls.at(-1)![1].body).toBe("{}");
});

it.each(["denied", "expired", "malformed", "abort", "lost-ack", "busy"])("releases only its own mirror on %s, with no local checkout", async kind => {
  const { run, deps, home, account, lines } = setup();
  expect(await run("login")).toBe(0);
  const { runCloudCli } = await import("../../../cli-cloud");
  const { existsSync } = await import("node:fs");
  const output = join(home, "new-folder");
  const stop = new AbortController();
  const dial = vi.fn(() => { throw new Error("unexpected socket"); });
  const calls: string[] = [];
  deps.send.mockImplementation(async url => {
    const path = url.split("/").at(-1)!;
    calls.push(path);
    if (path === "me") return Response.json({ user: { id: account } });
    if (path === "disconnect") return new Response(null, { status: 204 });
    if (path === "device") {
      if (kind === "busy") return Response.json({}, { status: 409 });
      if (kind === "lost-ack") throw new Error("private details");
      if (kind === "abort") stop.abort();
      return Response.json({ deviceId: randomUUID(), registrationId: randomUUID(), instanceId: randomUUID() });
    }
    if (kind === "denied") return Response.json({ message: "private details" }, { status: 403 });
    return Response.json({ url: kind === "malformed" ? "https://example.test/path" : "https://example.test/",
      portAuth: "synthetic-auth-value", grant: "v1.payload.signature", expiresAt: new Date(kind === "expired" ? 1 : 60000).toISOString() });
  });
  const code = await runCloudCli(["connect", "--cloud", randomUUID(), "--preview", preview, "--folder", output, "--once"],
    { ...deps, dial, signal: stop.signal });
  expect(code).toBe(kind === "abort" ? 0 : 1);
  expect(calls).toContain("device");
  expect(calls.filter(step => step === "disconnect")).toHaveLength(kind === "busy" ? 0 : 1);
  expect(existsSync(output)).toBe(false);
  expect(dial).not.toHaveBeenCalled();
  expect(lines.join(" ")).not.toMatch(/private details|synthetic-auth/);
});

it("never adopts an existing folder or guesses another signed-in user's workspace", async () => {
  const { run, home, deps } = setup();
  expect(await run("login")).toBe(0);
  const { runCloudCli } = await import("../../../cli-cloud");
  deps.send.mockClear();
  const args = ["connect", "--cloud", randomUUID(), "--preview", preview, "--folder"];
  expect(await runCloudCli([...args, home], deps)).toBe(1);
  deps.send.mockImplementationOnce(async () => Response.json({ user: { id: randomUUID() } }));
  expect(await runCloudCli([...args, join(home, "empty")], deps)).toBe(1);
  expect(deps.send.mock.calls.every(([url]) => url.endsWith("/v1/me"))).toBe(true);
});

it.each(["recover", "mid-read", "two-files", "proxy", "git-change", "revoke", "replace", "stop", "exhaust", "once", "policy", "change", "offline",
  "sleep", "expired-asleep", "asleep", "throttled"])(
  "keeps a passive registration bounded across a failed pull (%s)", async scenario => {
    const { run, deps, home, account, setTime, lines } = setup();
    expect(await run("login")).toBe(0);
    const { runCloudCli } = await import("../../../cli-cloud");
    const { EventEmitter } = await import("node:events");
    const { mkdirSync, renameSync } = await import("node:fs");
    const folder = join(home, "receiver");
    const stop = new AbortController();
    const calls: string[] = [], grants: string[] = [];
    const delays: number[] = [];
    let issued = 0;
    deps.send.mockImplementation(async url => {
      const op = url.split("/").at(-1)!;
      calls.push(op);
      if (op === "me") return Response.json({ user: { id: account } });
      if (op === "device") return Response.json({ deviceId: randomUUID(), registrationId: randomUUID(), instanceId: randomUUID() });
      if (op === "disconnect") return new Response(null, { status: 204 });
      if (op !== "grant") throw Error();
      issued++;
      if (scenario === "revoke" && issued > 1) return Response.json({}, { status: 403 });
      if (scenario === "proxy" && issued === 1) return new Response("<html>temporarily down</html>", { status: 503 });
      if (scenario === "offline" && issued === 1) throw new TypeError("fetch failed", { cause: { code: "ENETUNREACH" } });
      if (scenario === "asleep" && issued === 1)
        return Response.json({ error: { code: "cloud_workspace_not_running", message: "The cloud workspace is not running" } }, { status: 409 });
      if (scenario === "throttled" && issued === 1) return Response.json({ error: { code: "rate_limited", message: "Slow down" } }, { status: 429 });
      return Response.json({ url: "https://worker.example.test/", portAuth: "synthetic-auth-value",
        grant: "v1.payload" + issued + ".signature", expiresAt: new Date(1_000_000).toISOString() });
    });
    const result = await runCloudCli(["connect", "--cloud", randomUUID(), "--preview", preview, "--folder", folder,
      ...(scenario === "once" ? ["--once"] : [])], {
      ...deps, signal: stop.signal,
      wait: async ms => {
        delays.push(ms);
        if (scenario === "exhaust" ? delays.length === 7 : ms === 30000 || scenario === "stop" || delays.length > 4) stop.abort();
        if (scenario === "sleep") setTime(295000);
        if (scenario === "expired-asleep") setTime(400000);
        if (scenario === "replace") { renameSync(folder, folder + "-aside"); mkdirSync(folder); }
      },
      dial: (_url, _protocol, headers) => {
        grants.push(headers["X-Zeros-Worker-Auth"]!);
        const events = new EventEmitter();
        queueMicrotask(() => events.emit("open"));
        return Object.assign(events, {
          readyState: 1, close() { events.emit("close", 1000); }, terminate() { events.emit("close", 1006); },
          send(raw: string) {
            const { id, op, params } = JSON.parse(raw);
            if (scenario === "git-change" && issued === 1 && op === "sync.snapshot") {
              events.emit("message", JSON.stringify({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: id,
                result: { full: [], seq: 1, epoch: randomUUID(), head: { branch: "main", sha: "a".repeat(40) } } }), false);
            } else if ((scenario === "mid-read" || scenario === "two-files") && op === "sync.snapshot") {
              const full = [{ path: "text", size: 1, sha256: "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb", mode: 420, mtimeMs: 1 }];
              if (scenario === "two-files") full.push({ ...full[0]!, path: "next" });
              events.emit("message", JSON.stringify({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: id,
                result: { full, seq: 1, epoch: randomUUID() } }), false);
            } else if (scenario === "two-files" && issued === 1 && params.path === "next") {
              void vi.waitFor(() => expect(readFileSync(join(folder, "text"), "utf8")).toBe("a"))
                .then(() => events.emit("close", 1006), () => events.emit("close", 1008));
            } else if ((scenario === "mid-read" && issued > 1 || scenario === "two-files") && op === "sync.read") {
              events.emit("message", JSON.stringify({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: id,
                result: { bytes: 1, base64: "YQ==" } }), false);
            } else if ((scenario === "change" || scenario === "git-change" && op === "sync.bootstrap") && issued === 1) {
              events.emit("message", JSON.stringify({ type: "WORKSPACE_ERROR", source: "engine", requestId: id, code: "SYNC_CHANGED" }), false);
            } else if (issued === 1 || scenario === "exhaust") events.emit("close", scenario === "policy" ? 1008 : 1006);
            else events.emit("message", JSON.stringify({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: id,
              result: { full: [], seq: 1, epoch: randomUUID() } }), false);
          },
        });
      },
    });
    const recovered = ["recover", "mid-read", "two-files", "proxy", "git-change", "change", "offline", "sleep", "expired-asleep", "asleep", "throttled"]
      .includes(scenario);
    const retries = scenario === "exhaust" ? [1000, 3000, 10000, 30000, 60000, 60000, 60000]
      : ["asleep", "throttled"].includes(scenario) ? [60000] : ["once", "policy"].includes(scenario) ? [] : [1000];
    expect(delays).toEqual(recovered ? [...retries, 30000] : retries);
    expect(result).toBe(recovered || scenario === "stop" || scenario === "exhaust" ? 0 : 1);
    expect(calls.filter(op => op === "device")).toHaveLength(1);
    expect(calls.filter(op => op === "disconnect")).toHaveLength(1);
    expect(calls.at(-1)).toBe("disconnect");
    // A lapsed login renews in place. The fixture refresh keeps the same token.
    expect(deps.client.refresh).toHaveBeenCalledTimes(["sleep", "expired-asleep"].includes(scenario) ? 1 : 0);
    const notice = scenario === "asleep" ? "Cloud workspace is not running. Waiting for it to start." : "Cloud mirror interrupted. Retrying.";
    expect(lines.filter(line => line === notice)).toHaveLength(["once", "policy"].includes(scenario) ? 0 : 1);
    expect(issued).toBe(scenario === "exhaust" ? 7 : recovered || scenario === "revoke" ? 2 : 1);
    expect(grants).toEqual(Array.from({ length: issued }, (_, i) => "v1.payload" + (i + 1) + ".signature")
      .filter((_, i) => !(["offline", "proxy", "asleep", "throttled"].includes(scenario) && !i || scenario === "revoke" && i)));
    if (scenario === "replace") expect(readdirSync(folder)).toEqual([]);
    if (scenario === "two-files") expect(readFileSync(join(folder, "next"), "utf8")).toBe("a");
    if (scenario === "mid-read" || scenario === "two-files") expect(readFileSync(join(folder, "text"), "utf8")).toBe("a");
  });

it.each(["renew", "adopt", "ended", "ended-remembered", "ended-service", "logout"])("renews a continuous mirror's login under the vault lock (%s)", async scenario => {
  const kind = scenario.split("-")[0]!, flag = { "ended-remembered": "--remember", "ended-service": "--service" }[scenario];
  const { run, deps, home, account, session, setTime, lines } = setup();
  expect(await run("login")).toBe(0);
  const { runCloudCli } = await import("../../../cli-cloud");
  const { accountVault } = await import("../../../cli-vault");
  const { EventEmitter } = await import("node:events");
  const phrase = "synthetic phrase for tests";
  const vault = () => accountVault(home, preview.replace("/", "-"));
  const renewed = { ...session, accessToken: randomUUID(), refreshToken: randomUUID(), expiresAt: 900000 };
  deps.client.refresh.mockImplementation((async () => kind === "ended" ? { status: "terminal", reason: "invalid_grant" }
    : { status: "active", session: renewed }) as never);
  const calls: string[] = [];
  deps.send.mockImplementation(async (url, init) => {
    const op = url.split("/").at(-1)!;
    calls.push(op + " " + new Headers(init.headers).get("authorization"));
    if (op === "me") return Response.json({ user: { id: account } });
    if (op === "end-current" || op === "disconnect") return new Response(null, { status: 204 });
    if (op === "device") return Response.json({ deviceId: randomUUID(), registrationId: randomUUID(), instanceId: randomUUID() });
    return Response.json({ url: "https://worker.example.test/", portAuth: "synthetic-auth-value", grant: "v1.payload.signature",
      expiresAt: new Date(1_000_000).toISOString() });
  });
  const stop = new AbortController();
  const delays: number[] = [];
  const code = await runCloudCli(["connect", "--cloud", randomUUID(), "--preview", preview, "--folder", join(home, "receiver"), ...flag ? [flag] : []], {
    ...deps, signal: stop.signal,
    wait: async ms => {
      delays.push(ms);
      if (delays.length > 1) return stop.abort();
      if (kind === "adopt") {
        const store = vault();
        try { store.save(phrase, { account, session: renewed }); } finally { store.release(); }
      }
      if (kind === "logout") expect(await run("logout")).toBe(0);
      // Renewal starts a minute early. An ended login must not retry after the token lapsed.
      setTime(kind === "renew" || kind === "adopt" ? 280000 : 400000);
    },
    dial: () => {
      const events = new EventEmitter();
      queueMicrotask(() => events.emit("open"));
      return Object.assign(events, {
        readyState: 1, close() { events.emit("close", 1000); }, terminate() { events.emit("close", 1006); },
        send(raw: string) {
          events.emit("message", JSON.stringify({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: JSON.parse(raw).id,
            result: { full: [], seq: 1, epoch: randomUUID() } }), false);
        },
      });
    },
  });
  const first = "Bearer " + session.accessToken, next = "Bearer " + renewed.accessToken;
  if (kind === "renew" || kind === "adopt") {
    expect(code).toBe(0);
    expect(delays).toEqual([30000, 30000]);
    expect(calls).toEqual(["me " + first, "device " + first, "grant " + first, "grant " + next, "disconnect " + next]);
    const store = vault();
    try { expect(store.open(phrase)).toMatchObject({ account, session: { refreshToken: renewed.refreshToken } }); } finally { store.release(); }
  } else {
    expect(code).toBe(scenario === "ended-service" ? 5 : 1);
    expect(delays).toEqual([30000]);
    expect(calls.filter(call => !call.startsWith("end-current"))).toEqual(["me " + first, "device " + first, "grant " + first]);
    expect(lines.at(-1)).toBe(kind === "logout" ? "Signed out. Run zeros login again. Then run zeros disconnect --cloud for this workspace."
      : "This computer's sign-in ran out. Run zeros login" + { ended: " to go on copying. Then run this command again with a new folder.",
        "ended-remembered": " to go on copying. Then run this command again with --resume.",
        "ended-service": ", then start this mirror's service again." }[scenario]);
    expect(await run("whoami")).toBe(1);
    expect(lines.at(-1)).toBe("Signed out. Run zeros login first.");
  }
  if (kind === "renew" || kind === "ended")
    expect(deps.client.refresh).toHaveBeenCalledExactlyOnceWith({ refreshToken: session.refreshToken, expectedSubject: "fixture",
      expectedSessionId: "synthetic" });
  else expect(deps.client.refresh).not.toHaveBeenCalled();
  expect(lines.join(" ")).not.toContain(renewed.accessToken);
});

it("resumes a pull cut short by a lapsed login once renewal succeeds", async () => {
  const { run, deps, home, account, session, setTime, lines } = setup();
  expect(await run("login")).toBe(0);
  const { runCloudCli } = await import("../../../cli-cloud");
  const { EventEmitter } = await import("node:events");
  const renewed = { ...session, accessToken: randomUUID(), refreshToken: randomUUID(), expiresAt: 900000 };
  deps.client.refresh.mockResolvedValueOnce({ status: "transient", reason: "network" } as never)
    .mockResolvedValueOnce({ status: "active", session: renewed } as never);
  const calls: string[] = [];
  deps.send.mockImplementation(async (url, init) => {
    const op = url.split("/").at(-1)!;
    calls.push(op + " " + new Headers(init.headers).get("authorization"));
    if (op === "me") return Response.json({ user: { id: account } });
    if (op === "disconnect") return new Response(null, { status: 204 });
    if (op === "device") return Response.json({ deviceId: randomUUID(), registrationId: randomUUID(), instanceId: randomUUID() });
    return Response.json({ url: "https://worker.example.test/", portAuth: "synthetic-auth-value", grant: "v1.payload.signature",
      expiresAt: new Date(1_000_000).toISOString() });
  });
  const stop = new AbortController();
  const delays: number[] = [];
  let lapsed = false;
  const code = await runCloudCli(["connect", "--cloud", randomUUID(), "--preview", preview, "--folder", join(home, "receiver")], {
    ...deps, signal: stop.signal,
    wait: async ms => { delays.push(ms); if (ms === 30000) stop.abort(); },
    dial: () => {
      const events = new EventEmitter();
      queueMicrotask(() => events.emit("open"));
      return Object.assign(events, {
        readyState: 1, close() { events.emit("close", 1000); }, terminate() { events.emit("close", 1006); },
        send(raw: string) {
          if (!lapsed) { lapsed = true; setTime(400000); }
          events.emit("message", JSON.stringify({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: JSON.parse(raw).id,
            result: { full: [], seq: 1, epoch: randomUUID() } }), false);
        },
      });
    },
  });
  expect(code).toBe(0);
  expect(delays).toEqual([1000, 3000, 30000]);
  expect(deps.client.refresh).toHaveBeenCalledTimes(2);
  const first = "Bearer " + session.accessToken, next = "Bearer " + renewed.accessToken;
  expect(calls).toEqual(["me " + first, "device " + first, "grant " + first, "grant " + next, "disconnect " + next]);
  expect(lines.filter(line => line.startsWith("Cloud mirror"))).toEqual(["Cloud mirror interrupted. Retrying.",
    "Cloud mirror connected. Press Ctrl+C to stop.", "Cloud mirror stopped."]);
});

it("mirrors only matching Cloud text files and stops on another writer or change of owner", async () => {
  const { deps, run, account, lines } = setup();
  expect(await run("login")).toBe(0);
  const { runCloudCli } = await import("../../../cli-cloud");
  const { EventEmitter } = await import("node:events");
  const org = randomUUID(), a = randomUUID(), b = randomUUID();
  let source = "initial", destination = "initial", writes = 0, foreign = false, loseReply = false;
  let dropSource = false, changedOwner = false;
  const clone = ["connect", "--cloud", a, "--preview", preview, "--to-cloud", b, "--file", "src/test.txt", "--once"];
  deps.send.mockImplementation(async (url, init) => {
    expect(new Headers(init.headers).get("authorization")).toBeDefined();
    const item = url.includes(a) ? a : b;
    if (url.endsWith("/me")) return Response.json({ user: { id: account } });
    if (url.endsWith(item)) return Response.json({ workspace: {
      id: item, creatorUserId: account, organizationId: item === b && foreign ? randomUUID() : org,
      state: "running", archivedAt: null, repository: "org/repository",
    } });
    expect(url.endsWith("/connect?wakePolicy=explicit")).toBe(true);
    expect(init.body).toBe(JSON.stringify({ wake: false }));
    return Response.json({
      url: "wss://dev-api.zeros.build/p/" + preview + "/v2/cloud/workspaces/" + item + "/bridge",
      protocols: ["zeros.cloud.v2", "ticket.synthetic"], expiresAt: new Date(60000).toISOString(),
    });
  });
  let concurrent = false;
  const openEditor = vi.fn((url: string) => {
    const events = new EventEmitter();
    const reply = (frame: unknown) => queueMicrotask(() => events.emit("message", JSON.stringify(frame), false));
    reply({ type: "ENGINE_READY", protocolVersion: 1 });
    return Object.assign(events, {
      terminate: () => events.emit("close"),
      send: (text: string) => {
        const frame = JSON.parse(text);
        if (frame.type === "CONNECTED") return;
        expect(frame.params.path).toBe("src/test.txt");
        let result: unknown;
        if (frame.op === "file.write") {
          expect(url).toContain(b);
          expect(frame.params.expectedContent).toBe(destination);
          destination = frame.params.mirrorText;
          writes++;
          if (loseReply) return queueMicrotask(() => events.emit("close"));
          result = { kind: "success", path: frame.params.path, bytes: destination.length };
        } else {
          expect(frame.op).toBe("file.read");
          if (url.includes(a) && concurrent) destination = "new edit";
          if (url.includes(a) && changedOwner) foreign = true;
          if (url.includes(a) && dropSource) queueMicrotask(() => queueMicrotask(() => events.emit("close")));
          const content = url.includes(a) ? source : destination;
          result = { kind: "text", exactUtf8: true, path: frame.params.path, content, bytes: Buffer.byteLength(content) };
        }
        reply({ type: "WORKSPACE_RESPONSE", requestId: frame.id, result });
      },
    });
  });
  const sync = (args = clone) => runCloudCli(args, { ...deps, openEditor });
  expect(await sync(clone.map(word => word === b ? a : word))).toBe(2);
  expect(await sync(clone.map(word => word === "src/test.txt" ? ".env" : word))).toBe(2);
  expect(await sync()).toBe(0);
  concurrent = true;
  expect(await sync()).toBe(1);
  expect(writes).toBe(0);
  concurrent = false;
  destination = source;
  source = "private file content";
  changedOwner = true;
  expect(await sync()).toBe(1);
  expect(writes).toBe(0);
  changedOwner = false;
  foreign = false;
  const original = destination;
  destination = source;
  source = "someone changed this";
  expect(await sync()).toBe(1);
  expect(writes).toBe(0);
  destination = original;
  source = "private file content";
  dropSource = true;
  expect(await sync()).toBe(1);
  expect(writes).toBe(0);
  dropSource = false;
  loseReply = true;
  expect(await sync()).toBe(1);
  expect(destination).toBe(source);
  expect(writes).toBe(1);
  loseReply = false;
  expect(await sync()).toBe(0);
  expect(writes).toBe(1);
  source = "next";
  expect(await sync()).toBe(0);
  expect(destination).toBe(source);
  destination = "edited separately";
  source = "new revision";
  expect(await sync()).toBe(1);
  expect(destination).toBe("edited separately");
  expect(writes).toBe(2);
  foreign = true;
  openEditor.mockClear();
  expect(await sync()).toBe(1);
  expect(openEditor).not.toHaveBeenCalled();
  expect(lines.join(" ")).not.toContain("private file content");
}, process.platform === "win32" ? 240_000 : 60_000);

it("keeps a continuous Cloud file copy signed in past the first access token", async () => {
  const { deps, run, account, session, setTime, lines } = setup();
  expect(await run("login")).toBe(0);
  const { runCloudCli } = await import("../../../cli-cloud");
  const { EventEmitter } = await import("node:events");
  const org = randomUUID(), a = randomUUID(), b = randomUUID();
  const renewed = { ...session, accessToken: randomUUID(), refreshToken: randomUUID(), expiresAt: 900000 };
  deps.client.refresh.mockResolvedValue({ status: "active", session: renewed } as never);
  let source = "first", destination = "first";
  const tokens: string[] = [];
  deps.send.mockImplementation(async (url, init) => {
    tokens.push(new Headers(init.headers).get("authorization")!);
    if (url.endsWith("/me")) return Response.json({ user: { id: account } });
    const item = url.includes(a) ? a : b;
    if (url.endsWith(item)) return Response.json({ workspace: { id: item, creatorUserId: account, organizationId: org,
      state: "running", archivedAt: null, repository: "org/repository" } });
    return Response.json({ url: "wss://dev-api.zeros.build/p/" + preview + "/v2/cloud/workspaces/" + item + "/bridge",
      protocols: ["zeros.cloud.v2", "ticket.synthetic"], expiresAt: new Date(1_000_000).toISOString() });
  });
  const openEditor = vi.fn((url: string) => {
    const events = new EventEmitter();
    const reply = (frame: unknown) => queueMicrotask(() => events.emit("message", JSON.stringify(frame), false));
    reply({ type: "ENGINE_READY", protocolVersion: 1 });
    return Object.assign(events, {
      terminate: () => events.emit("close"),
      send: (text: string) => {
        const frame = JSON.parse(text);
        if (frame.type === "CONNECTED") return;
        if (frame.op === "file.write") {
          destination = frame.params.mirrorText;
          return reply({ type: "WORKSPACE_RESPONSE", requestId: frame.id, result: { kind: "success", path: frame.params.path, bytes: destination.length } });
        }
        const content = url.includes(a) ? source : destination;
        reply({ type: "WORKSPACE_RESPONSE", requestId: frame.id,
          result: { kind: "text", exactUtf8: true, path: frame.params.path, content, bytes: Buffer.byteLength(content) } });
      },
    });
  });
  const stop = new AbortController();
  let cycles = 0;
  const code = await runCloudCli(["connect", "--cloud", a, "--preview", preview, "--to-cloud", b, "--file", "src/test.txt"], {
    ...deps, openEditor, signal: stop.signal,
    wait: async () => {
      if (++cycles === 2) return stop.abort();
      source = "second";
      setTime(400000);
    },
  });
  expect(code).toBe(0);
  expect(destination).toBe("second");
  expect(openEditor).toHaveBeenCalledTimes(2);
  expect(deps.client.refresh).toHaveBeenCalledOnce();
  expect(tokens.at(-1)).toBe("Bearer " + renewed.accessToken);
  expect(lines).toContain("Cloud file synchronized. Watching for changes until Ctrl+C.");
});

it.each(["drop", "asleep", "unavailable", "throttled", "lost", "owner", "archived", "conflict", "worker-error"])(
  "reconnects a continuous Cloud file copy only after a transient failure (%s)", async scenario => {
    const { deps, run, account, lines } = setup();
    expect(await run("login")).toBe(0);
    const { runCloudCli } = await import("../../../cli-cloud");
    const { EventEmitter } = await import("node:events");
    const org = randomUUID(), a = randomUUID(), b = randomUUID();
    let source = "first", destination = "first", writes = 0, phase = 1, injected = false;
    const inject = () => phase === 2 && !injected && (injected = true);
    deps.send.mockImplementation(async url => {
      if (url.endsWith("/me")) return Response.json({ user: { id: account } });
      const item = url.includes(a) ? a : b;
      if (url.endsWith(item)) {
        if (item === a && ["unavailable", "throttled"].includes(scenario) && inject())
          return Response.json({ error: { code: "unavailable", message: "Try again" } }, { status: scenario === "throttled" ? 429 : 503 });
        const changed = item === b && ["asleep", "owner", "archived"].includes(scenario) && inject();
        return Response.json({ workspace: { id: item, creatorUserId: account, organizationId: changed && scenario === "owner" ? randomUUID() : org,
          state: changed && scenario === "asleep" ? "stopped" : "running", archivedAt: changed && scenario === "archived" ? new Date(0).toISOString() : null,
          repository: "org/repository" } });
      }
      return Response.json({ url: "wss://dev-api.zeros.build/p/" + preview + "/v2/cloud/workspaces/" + item + "/bridge",
        protocols: ["zeros.cloud.v2", "ticket.synthetic"], expiresAt: new Date(1_000_000).toISOString() });
    });
    const openEditor = vi.fn((url: string) => {
      const events = new EventEmitter();
      const reply = (frame: unknown) => queueMicrotask(() => events.emit("message", JSON.stringify(frame), false));
      reply({ type: "ENGINE_READY", protocolVersion: 1 });
      return Object.assign(events, {
        terminate: () => events.emit("close"),
        send: (text: string) => {
          const frame = JSON.parse(text);
          if (frame.type === "CONNECTED") return;
          if (frame.op === "file.write") {
            destination = frame.params.mirrorText;
            writes++;
            if (scenario === "lost" && inject()) return queueMicrotask(() => events.emit("close"));
            return reply({ type: "WORKSPACE_RESPONSE", requestId: frame.id, result: { kind: "success", path: frame.params.path, bytes: destination.length } });
          }
          if (url.includes(a) && scenario === "worker-error" && inject())
            return reply({ type: "WORKSPACE_RESPONSE", requestId: frame.id, error: { code: "NOT_FOUND" } });
          if (url.includes(a) && scenario === "drop" && inject()) queueMicrotask(() => queueMicrotask(() => events.emit("close")));
          const content = url.includes(a) ? source : destination;
          reply({ type: "WORKSPACE_RESPONSE", requestId: frame.id,
            result: { kind: "text", exactUtf8: true, path: frame.params.path, content, bytes: Buffer.byteLength(content) } });
        },
      });
    });
    const stop = new AbortController();
    const delays: number[] = [];
    const code = await runCloudCli(["connect", "--cloud", a, "--preview", preview, "--to-cloud", b, "--file", "src/test.txt"], {
      ...deps, openEditor, signal: stop.signal,
      wait: async ms => {
        delays.push(ms);
        if (ms !== 30000) return;
        if (++phase === 3) return stop.abort();
        source = "next";
        if (scenario === "conflict") destination = "edited separately";
      },
    });
    const recovers = ["drop", "asleep", "unavailable", "throttled", "lost"].includes(scenario);
    expect(code).toBe(recovers ? 0 : 1);
    expect(delays).toEqual(recovers ? [30000, ["asleep", "throttled"].includes(scenario) ? 60000 : 1000, 30000] : [30000]);
    expect(writes).toBe(recovers ? 1 : 0);
    expect(destination).toBe(recovers ? "next" : scenario === "conflict" ? "edited separately" : "first");
    expect(openEditor).toHaveBeenCalledTimes(recovers ? 4 : 2);
    if (recovers) {
      expect(lines).toContain(scenario === "asleep" ? "A Cloud workspace is not running. Waiting for it to start." : "Cloud file sync interrupted. Retrying.");
      expect(lines.at(-2)).toBe("Cloud file sync resumed.");
      expect(lines.at(-1)).toBe("Cloud file sync stopped.");
    } else {
      expect(lines.at(-1)).toBe(scenario === "conflict" ? "Cloud file differs on the destination. Resolve it before continuing."
        : "Cloud file sync interrupted. Check both workspaces and access before reconnecting.");
    }
  });

it.each(["resume", "copied", "metadata", "unregistered"])("validates a saved mirror before connecting (%s)", async scenario => {
  const { cpSync, renameSync, writeFileSync } = await import("node:fs");
  const { args, deps, folder, runCloudCli, dial, text } = await mirrorFixture();
  const file = join(folder, "readme.txt");
  expect(await runCloudCli(scenario === "unregistered" ? args : [...args, "--remember"], { ...deps, dial })).toBe(0);
  if (scenario === "copied") {
    renameSync(folder, folder + "-saved");
    cpSync(folder + "-saved", folder, { recursive: true });
  }
  if (scenario === "metadata") writeFileSync(join(folder, ".zeros-sync", "state.json"), "{}");
  const ok = scenario === "resume";
  expect(await runCloudCli([...args, "--resume"], { ...deps, dial })).toBe(ok ? 0 : 1);
  expect(dial).toHaveBeenCalledTimes(ok ? 2 : 1);
  expect(readFileSync(file, "utf8")).toBe(text + (ok ? 2 : 1));
});

it("resumes only engine-authored metadata if the last pull stops before vault confirmation", async () => {
  const { SyncEngine } = await import("../../../../electron/workspace-sync/engine");
  const { args, deps, folder, runCloudCli, dial, text } = await mirrorFixture();
  const pull = SyncEngine.prototype.pull;
  const interrupted = vi.spyOn(SyncEngine.prototype, "pull").mockImplementationOnce(async function(this: typeof SyncEngine.prototype, ...input) {
    await pull.apply(this, input);
    throw new Error("interrupted after state publication");
  });
  try {
    expect(await runCloudCli([...args, "--remember"], { ...deps, dial })).toBe(1);
    expect(readFileSync(join(folder, "readme.txt"), "utf8")).toBe(text + 1);
    expect(await runCloudCli([...args, "--resume"], { ...deps, dial })).toBe(0);
    expect(readFileSync(join(folder, "readme.txt"), "utf8")).toBe(text + 2);
  } finally { interrupted.mockRestore(); }
}, process.platform === "win32" ? 240_000 : 60_000);

it("uses an explicit Cloud consent and sends signed text only through the current CLI login", async () => {
  const { grantCloudText } = await import("../cloud-text");
  const { generateDeviceKey } = await import("../device-keys");
  const { deps, run, session, account } = setup();
  expect(await run("login")).toBe(0);
  const { signer } = generateDeviceKey();
  const scope = { hostId: randomUUID(), profileId: randomUUID(), controllerId: randomUUID(), grantEpoch: 3, repositoryId: "repo" };
  const choice = { consent: "remote-provider-text", organizationId: randomUUID(), credentialId: randomUUID(),
    credentialRevision: 1, connectionRevision: 1, hostKey: signer.publicKey, scope, provider: "claude", model: "claude-haiku-4-5" };
  const calls: string[] = [];
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization") === "Bearer " + session.accessToken).toBe(true);
    calls.push(url.split("/").at(-1)!);
    if (url.endsWith("/approve")) return Response.json({ id: randomUUID(), consentId: randomUUID(), expiresAt: 50000 });
    return Response.json(url.endsWith("/turn") ? { ok: true, text: "done" } : { ok: true });
  });
  const code = await runCliAccount(["whoami", "--preview", preview], deps, async identity => {
    await expect(grantCloudText(identity, { ...choice, consent: "remote-text" }, () => 100)).rejects.toThrow();
    const consent = await grantCloudText(identity, choice, () => 100);
    expect(JSON.stringify(consent.grant)).not.toContain(session.accessToken);
    expect(JSON.stringify(consent.grant)).not.toContain(choice.credentialId);
    const request = { ...scope, grantId: consent.grant.grantId, provider: "claude", model: choice.model,
      turnId: randomUUID(), prompt: "test", signature: signer.sign(Buffer.from("synthetic")) };
    const signal = AbortSignal.timeout(10000);
    await expect(consent.turn({ ...request, controllerId: randomUUID() }, signal)).rejects.toThrow();
    expect(await consent.turn(request, signal)).toEqual({ ok: true, text: "done" });
    await consent.revoke();
    await expect(consent.turn(request, signal)).rejects.toThrow();
    return 0;
  });
  expect(code).toBe(0);
  expect(calls).toEqual(["approve", "turn", "revoke"]);
});

it("renews only a remembered login and recovers a lost response without repeating approval or a turn", async () => {
  const { grantCloudText } = await import("../cloud-text");
  const { generateDeviceKey } = await import("../device-keys");
  const { deps, run, account } = setup();
  expect(await run("login")).toBe(0);
  const { signer } = generateDeviceKey();
  const scope = { hostId: randomUUID(), profileId: randomUUID(), controllerId: randomUUID(), grantEpoch: 3, repositoryId: "repo" };
  const choice = { consent: "remote-provider-text", organizationId: randomUUID(), credentialId: randomUUID(),
    credentialRevision: 1, connectionRevision: 1, hostKey: signer.publicKey, scope, provider: "claude", model: "claude-haiku-4-5" };
  const first = { id: randomUUID(), consentId: randomUUID(), expiresAt: 50000 };
  const renewed = { id: randomUUID(), consentId: first.consentId, expiresAt: 100000 };
  const calls: string[] = [];
  let now = 100;
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
    const action = url.split("/").at(-1)!;
    calls.push(action);
    const input = JSON.parse(String(init.body));
    if (action === "approve") return Response.json(first);
    if (action === "renew") {
      expect(input).toEqual({ grantId: first.id, consentId: first.consentId });
      throw new Error("lost response");
    }
    if (action === "current") {
      expect(input).toEqual({ consentId: first.consentId });
      return Response.json(renewed);
    }
    return Response.json(action === "turn" ? { ok: true, text: "done" } : { ok: true });
  });
  const code = await runCliAccount(["whoami", "--preview", preview], deps, async identity => {
    const once = await grantCloudText(identity, choice, () => now);
    await expect(once.renew()).rejects.toThrow();
    const consent = await grantCloudText(identity, { ...choice, remember: true }, () => now);
    const request = { ...scope, grantId: first.id, provider: choice.provider, model: choice.model,
      turnId: randomUUID(), prompt: "test", signature: signer.sign(Buffer.from("synthetic")) };
    const signal = AbortSignal.timeout(10000);
    await consent.turn(request, signal);
    now = first.expiresAt;
    const pending = consent.renew();
    await expect(consent.renew()).rejects.toThrow();
    const next = await pending;
    expect(next).toMatchObject({ grantId: renewed.id, scope, expiresAt: renewed.expiresAt });
    expect(JSON.stringify(next)).not.toContain(first.consentId);
    await expect(consent.turn({ ...request, turnId: randomUUID() }, signal)).rejects.toThrow();
    await expect(consent.turn({ ...request, grantId: next.grantId }, signal)).rejects.toThrow();
    await consent.turn({ ...request, grantId: next.grantId, turnId: randomUUID() }, signal);
    await consent.revoke();
    await expect(consent.renew()).rejects.toThrow();
    return 0;
  });
  expect(code).toBe(0);
  expect(calls).toEqual(["approve", "approve", "turn", "renew", "current", "turn", "revoke"]);
});

it.each([
  ["approve", "session_revoked"], ["renew", "invalid_grant"], ["current", "session_revoked"],
  ["turn", "session_revoked"], ["turn", "refreshed"],
])("checks the verified CLI login while a Cloud text reply is pending (%s, %s)", async (held, outcome) => {
  const { grantCloudText } = await import("../cloud-text");
  const { generateDeviceKey } = await import("../device-keys");
  const { deps, run, account, session } = setup();
  expect(await run("login")).toBe(0);
  const { signer } = generateDeviceKey();
  const scope = { hostId: randomUUID(), profileId: randomUUID(), controllerId: randomUUID(), grantEpoch: 3, repositoryId: "repo" };
  const choice = { consent: "remote-provider-text", remember: true, organizationId: randomUUID(), credentialId: randomUUID(),
    credentialRevision: 1, connectionRevision: 1, hostKey: signer.publicKey, scope, provider: "codex", model: "test-model" };
  const first = { id: randomUUID(), consentId: randomUUID(), expiresAt: 50000 };
  const renewed = { ...first, id: randomUUID(), expiresAt: 100000 };
  const fresh = { ...session, accessToken: randomUUID(), expiresAt: 800000 };
  const refresh = vi.fn(async () => outcome === "invalid_grant"
    ? { status: "terminal", reason: "invalid_grant" } as const : { status: "active", session: fresh } as const);
  const client = { ...deps.client, refresh };
  let now = 100;
  let reading!: (signal: AbortSignal) => void, release!: () => void;
  const pending = new Promise<AbortSignal>(resolve => { reading = resolve; });
  deps.send.mockImplementation(async (url, init) => {
    const action = url.split("/").at(-1)!;
    if (action === "me") return Response.json({ user: { id: account } });
    if (action === "machines") {
      if (new Headers(init.headers).get("authorization") !== "Bearer " + fresh.accessToken) return new Response(null, { status: 401 });
      if (outcome === "refreshed") return Response.json([]);
      return Response.json({ error: { code: "session_revoked" } }, { status: 401 });
    }
    if (held === "current" && action === "renew") throw new Error("lost response");
    const reply = action === "approve" ? first : action === "turn" ? { ok: true, text: "answer" } : renewed;
    if (action !== held) return Response.json(reply);
    // Headers arrived. Hold the body open even if the transport is cancelled.
    return new Response(new ReadableStream({
      pull(controller) {
        release = () => { controller.enqueue(Buffer.from(JSON.stringify(reply))); controller.close(); };
        reading(init.signal!);
      },
    }, { highWaterMark: 0 }));
  });
  const code = await runCliAccount(["whoami", "--preview", preview], { ...deps, client }, async identity => {
    const requests = vi.spyOn(identity, "agentRequest");
    const approval = grantCloudText(identity, choice, () => now);
    const consent = held === "approve" ? undefined : await approval;
    const turn = () => consent!.turn({ ...scope, grantId: first.id, turnId: randomUUID(), provider: choice.provider,
      model: choice.model, signature: signer.sign(Buffer.from("test")), prompt: "test" }, new AbortController().signal);
    const renewing = held === "renew" || held === "current";
    if (renewing) now = first.expiresAt;
    const result = !consent ? approval : renewing ? consent.renew() : turn();
    const signal = await pending;
    const concurrent = identity.deviceRequest("GET", "/v1/cloud-v2/machines");
    if (outcome === "refreshed") await expect(concurrent).resolves.toMatchObject({ status: 200 });
    else await expect(concurrent).rejects.toThrow(CliLoginEnded);
    expect(refresh).toHaveBeenCalledOnce();
    expect(identity.sessionId).toBe(session.sessionId);
    expect(identity.loginSignal?.aborted).toBe(outcome !== "refreshed");
    expect(signal.aborted).toBe(outcome !== "refreshed");
    release();
    if (outcome === "refreshed") {
      await expect(result).resolves.toEqual({ ok: true, text: "answer" });
      expect(consent!.grant.grantId).toBe(first.id);
    } else {
      await expect(result).rejects.toThrow();
      if (consent) {
        expect(() => consent.grant).toThrow();
        await expect(turn()).rejects.toThrow();
        now = first.expiresAt;
        await expect(consent.renew()).rejects.toThrow();
      }
      await expect(grantCloudText(identity, choice, () => now)).rejects.toThrow();
    }
    const actions = held === "approve" ? [] : held === "current" ? ["renew", "current"] : [held];
    expect(requests.mock.calls.map(([action]) => action)).toEqual(["approve", ...actions]);
    return 0;
  });
  expect(code).toBe(0);
});

it("drops late provider replies and renewals after an owner session change or withdrawal", async () => {
  const { grantCloudText } = await import("../cloud-text");
  const { generateDeviceKey } = await import("../device-keys");
  const { deps, run } = setup();
  expect(await run("login")).toBe(0);
  const { signer } = generateDeviceKey();
  const scope = { hostId: randomUUID(), profileId: randomUUID(), controllerId: randomUUID(), grantEpoch: 3, repositoryId: "repo" };
  const choice = { consent: "remote-provider-text", remember: true, organizationId: randomUUID(), credentialId: randomUUID(),
    credentialRevision: 1, connectionRevision: 1, hostKey: signer.publicKey, scope, provider: "codex", model: "test-model" };
  const initial = { id: randomUUID(), consentId: randomUUID(), expiresAt: 50000 };
  let now = 100;
  const code = await runCliAccount(["whoami", "--preview", preview], deps, async identity => {
    let finish!: (reply: unknown) => void;
    let allowRenewal = false;
    const account = { ...identity, agentRequest: vi.fn(async (action: string) => {
      if (action === "approve") return initial;
      if (action === "revoke") return { ok: true };
      if (action === "renew" && !allowRenewal) return { ...initial, id: randomUUID(), expiresAt: 100000 };
      return new Promise(resolve => { finish = resolve; });
    }) };
    const selected = await grantCloudText(account, choice, () => now);
    const turn = selected.turn({ ...scope, grantId: initial.id, turnId: randomUUID(), provider: choice.provider,
      model: choice.model, signature: signer.sign(Buffer.from("synthetic")), prompt: "test" }, AbortSignal.timeout(5000));
    account.sessionId = "different-session";
    finish({ ok: true, text: "late" });
    await expect(turn).rejects.toThrow();
    now = initial.expiresAt;
    await expect(selected.renew()).rejects.toThrow();
    account.sessionId = identity.sessionId;
    await expect(selected.renew()).rejects.toThrow();
    now = 100;
    const next = await grantCloudText(account, choice, () => now);
    now = initial.expiresAt;
    allowRenewal = true;
    const pending = next.renew();
    await next.revoke();
    finish({ ...initial, id: randomUUID(), expiresAt: 100000 });
    await expect(pending).rejects.toThrow();
    await expect(next.renew()).rejects.toThrow();
    expect(account.agentRequest.mock.calls.map(([action]) => action)).toEqual(["approve", "turn", "approve", "renew", "revoke"]);
    return 0;
  });
  expect(code).toBe(0);
});

it("keeps a continuous mirror's registration sealed and proves it to replace a crashed run", async () => {
  const { args, deps, runCloudCli, dial, home, device, lines } = await mirrorFixture();
  const continuous = args.slice(0, -1), bodies: Array<Record<string, unknown>> = [];
  const send = deps.send.getMockImplementation()!;
  let disconnect = 503;
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/device")) bodies.push(JSON.parse(String(init.body)));
    if (url.endsWith("/disconnect")) return new Response(null, { status: disconnect });
    return send(url, init);
  });
  const run = (extra: string[]) => {
    const stop = new AbortController();
    return runCloudCli([...continuous, ...extra], { ...deps, dial, signal: stop.signal, wait: async () => stop.abort() });
  };
  // A run whose disconnect never lands leaves its registration live, as a crash does.
  expect(await run([])).toBe(1);
  expect(readdirSync(home, { recursive: true, encoding: "utf8" }).some(name => name.includes(".mirror-") && name.endsWith(".sealed"))).toBe(true);
  expect(bodies[0]).not.toHaveProperty("takeover");
  disconnect = 204;
  expect(await run(["--resume"])).toBe(0);
  expect(bodies[1]).toEqual({ platform: process.platform, requestId: expect.any(String),
    takeover: { registrationId: device.registrationId, instanceId: device.instanceId } });
  expect(bodies[1]!.requestId).not.toBe(bodies[0]!.requestId);
  expect(lines.join(" ")).not.toContain(device.instanceId);
});

it.each(["lost", "cleaned", "refused"] as const)("replays a resumed enrollment only while it may have landed (%s)", async outcome => {
  const { args, deps, runCloudCli, dial } = await mirrorFixture();
  const continuous = args.slice(0, -1), bodies: Array<{ requestId: string }> = [];
  const send = deps.send.getMockImplementation()!;
  let fail = false;
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/device")) {
      bodies.push(JSON.parse(String(init.body)));
      if (fail) {
        if (outcome !== "refused") throw new Error("connection reset");
        return Response.json({ error: { code: "device_registration_changed" } }, { status: 409 });
      }
    }
    // A crash never sends the cleanup; a cleaned attempt ended whatever landed.
    if (url.endsWith("/disconnect") && fail && outcome === "lost") return new Response(null, { status: 503 });
    return send(url, init);
  });
  const run = (extra: string[]) => {
    const stop = new AbortController();
    return runCloudCli([...continuous, ...extra], { ...deps, dial, signal: stop.signal, wait: async () => stop.abort() });
  };
  expect(await run([])).toBe(0);
  fail = true;
  expect(await run(["--resume"])).toBe(1);
  fail = false;
  expect(await run(["--resume"])).toBe(0);
  expect(bodies).toHaveLength(3);
  expect(bodies[2]!.requestId === bodies[1]!.requestId).toBe(outcome === "lost");
});

it("names the exact disconnect command when the mirror is in use, and stops without disconnecting once replaced", async () => {
  const { args, deps, runCloudCli, dial, lines, workspace } = await mirrorFixture();
  const send = deps.send.getMockImplementation()!;
  let refuse: "device" | "grant" = "device";
  deps.send.mockImplementation(async (url, init) => {
    if (refuse === "device" && url.endsWith("/device")) return Response.json({ error: { code: "mirror_in_use" } }, { status: 409 });
    if (refuse === "grant" && url.endsWith("/grant")) return Response.json({ error: { code: "device_registration_changed" } }, { status: 409 });
    return send(url, init);
  });
  expect(await runCloudCli(args, { ...deps, dial })).toBe(1);
  expect(lines.at(-1)).toBe(`Another mirror of this workspace may be running with this CLI login. Stop it, or run zeros disconnect --cloud ${workspace} --preview ${preview} first.`);
  refuse = "grant";
  deps.send.mockClear();
  expect(await runCloudCli(args, { ...deps, dial })).toBe(1);
  expect(lines.at(-1)).toBe("This mirror was disconnected or replaced by another zeros connect.");
  expect(deps.send.mock.calls.map(([url]) => url.split("/").at(-1))).toEqual(["me", "device", "grant"]);
});

it.each(["lapsed", "ended", "disconnected"] as const)("relinks a running mirror only when its link lapsed (%s)", async scenario => {
  const { args, deps, runCloudCli, dial, lines, device } = await mirrorFixture();
  const send = deps.send.getMockImplementation()!;
  const renewed = { deviceId: device.deviceId, registrationId: randomUUID(), instanceId: randomUUID() };
  const bodies: Array<Record<string, unknown>> = [], grants: string[] = [];
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/device")) {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      if (body.relink) return scenario === "ended" ? Response.json({ error: { code: "mirror_ended" } }, { status: 409 }) : Response.json(renewed);
    }
    if (url.endsWith("/grant")) {
      grants.push(new Headers(init.headers).get("x-zeros-device-registration")!);
      if (grants.length === 1) return Response.json({ error: { code: scenario === "disconnected" ? "mac_not_connected" : "sync_link_lapsed" } }, { status: 403 });
    }
    return send(url, init);
  });
  const code = await runCloudCli(args, { ...deps, dial });
  if (scenario === "lapsed") {
    expect(code).toBe(0);
    expect(bodies[1]).toEqual({ platform: process.platform, requestId: expect.any(String), relink: true,
      takeover: { registrationId: device.registrationId, instanceId: device.instanceId } });
    expect(grants).toEqual([device.registrationId, renewed.registrationId]);
    expect(lines).toContain("Cloud mirror link renewed.");
    const disconnect = deps.send.mock.calls.filter(([url]) => url.endsWith("/disconnect"));
    expect(disconnect.map(([, init]) => JSON.parse(String(init.body)).requestId)).toEqual([bodies[1]!.requestId]);
  } else {
    expect(code).toBe(1);
    expect(bodies).toHaveLength(scenario === "ended" ? 2 : 1);
    expect(lines.at(-1)).toBe(scenario === "ended" ? "This mirror was disconnected or replaced by another zeros connect."
      : "Cloud sync access unavailable. Check workspace status and access.");
    expect(deps.send.mock.calls.filter(([url]) => url.endsWith("/disconnect"))).toHaveLength(scenario === "ended" ? 0 : 1);
  }
});

it("carries on with a relink the server committed when its reply was lost", async () => {
  const { args, deps, runCloudCli, dial, lines, device } = await mirrorFixture();
  const send = deps.send.getMockImplementation()!;
  // The server's current registration and the request that set it.
  let current = device, request: string | undefined, dropped = false;
  const bodies: Array<Record<string, unknown>> = [], grants: string[] = [];
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/device")) {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      if (body.requestId === request) return Response.json(current);
      request = body.requestId;
      if (!body.relink) return Response.json(current);
      current = { deviceId: device.deviceId, registrationId: randomUUID(), instanceId: randomUUID() };
      if (!dropped) { dropped = true; throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }); }
      return Response.json(current);
    }
    if (url.endsWith("/grant")) {
      const presented = new Headers(init.headers).get("x-zeros-device-registration")!;
      grants.push(presented);
      if (presented !== current.registrationId) return Response.json({ error: { code: "device_registration_changed" } }, { status: 409 });
      if (grants.length === 1) return Response.json({ error: { code: "sync_link_lapsed" } }, { status: 403 });
    }
    return send(url, init);
  });
  const stop = new AbortController();
  const waits: number[] = [];
  const code = await runCloudCli(args.slice(0, -1), { ...deps, dial, signal: stop.signal,
    wait: async ms => { waits.push(ms); if (ms === 30_000) stop.abort(); } });
  expect(code).toBe(0);
  expect(bodies.map(body => !!body.relink)).toEqual([false, true, true]);
  expect(bodies[2]!.requestId).toBe(bodies[1]!.requestId);
  expect(grants).toEqual([device.registrationId, device.registrationId, current.registrationId]);
  expect(lines).not.toContain("This mirror was disconnected or replaced by another zeros connect.");
  expect(lines).toContain("Cloud mirror link renewed.");
  expect(waits).toEqual([1_000, 30_000]);
  // Only the person's stop ends the mirror, and it ends the relinked registration.
  const disconnect = deps.send.mock.calls.filter(([url]) => url.endsWith("/disconnect"));
  expect(disconnect.map(([, init]) => JSON.parse(String(init.body)).requestId)).toEqual([bodies[1]!.requestId]);
});

it.each([[], ["--resume"]])("proves a registration a crashed run left before its new folder existed (%s)", async (...extra: string[]) => {
  const { args, deps, runCloudCli, dial, device, folder } = await mirrorFixture();
  const { existsSync } = await import("node:fs");
  const send = deps.send.getMockImplementation()!;
  const bodies: Array<Record<string, unknown>> = [];
  let crash = true;
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/device")) bodies.push(JSON.parse(String(init.body)));
    // A run that stops before its folder exists, and whose cleanup never lands, as a crash does.
    if (crash && url.endsWith("/grant")) return Response.json({ error: { code: "mac_not_connected" } }, { status: 403 });
    if (crash && url.endsWith("/disconnect")) return new Response(null, { status: 503 });
    return send(url, init);
  });
  const continuous = args.slice(0, -1);
  expect(await runCloudCli(continuous, { ...deps, dial })).toBe(1);
  expect(existsSync(folder)).toBe(false);
  crash = false;
  const stop = new AbortController();
  expect(await runCloudCli([...continuous, ...extra], { ...deps, dial, signal: stop.signal, wait: async () => stop.abort() })).toBe(0);
  expect(bodies[1]).toEqual({ platform: process.platform, requestId: expect.any(String),
    takeover: { registrationId: device.registrationId, instanceId: device.instanceId } });
});

it("runs a mirror as a service: a stop keeps its registration, and a start proves it under the strict rule", async () => {
  const { args, deps, runCloudCli, dial, device, lines } = await mirrorFixture();
  const service = [...args.slice(0, -1), "--service"];
  for (const extra of [["--once"], ["--resume"], ["--remember"]]) expect(await runCloudCli([...service, ...extra], { ...deps, dial })).toBe(2);
  const send = deps.send.getMockImplementation()!;
  const bodies: Array<Record<string, unknown>> = [];
  let ended = false;
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/device")) {
      bodies.push(JSON.parse(String(init.body)));
      if (ended) return Response.json({ error: { code: "mirror_ended" } }, { status: 409 });
    }
    return send(url, init);
  });
  const run = () => {
    const stop = new AbortController();
    return runCloudCli(service, { ...deps, dial, signal: stop.signal, wait: async () => stop.abort() });
  };
  // The first start has no record yet and enrolls a new folder; a stop, as at shutdown, leaves the registration open.
  expect(await run()).toBe(0);
  expect(bodies[0]).not.toHaveProperty("relink");
  expect(lines).toContain("Cloud mirror connected.");
  expect(lines.at(-1)).toBe("Cloud mirror stopped. It stays connected for its next start.");
  // The next start proves the sealed registration and may only renew it, never enroll afresh.
  expect(await run()).toBe(0);
  expect(bodies[1]).toEqual({ platform: process.platform, requestId: expect.any(String), relink: true,
    takeover: { registrationId: device.registrationId, instanceId: device.instanceId } });
  // A Disconnect from the app or the CLI is never undone by a restart.
  ended = true;
  const dials = dial.mock.calls.length;
  expect(await run()).toBe(6);
  expect(lines.at(-1)).toBe("This mirror was disconnected or replaced by another zeros connect.");
  expect(bodies).toHaveLength(3);
  expect(bodies[2]).toMatchObject({ relink: true });
  expect(dial).toHaveBeenCalledTimes(dials);
  expect(deps.send.mock.calls.filter(([url]) => url.endsWith("/disconnect"))).toHaveLength(0);
});

it.each([
  ["login ended", 401, "session_revoked", 5, "Zeros ended this CLI login. Run zeros logout, then zeros login."],
  ["lost access", 403, "member_access_revoked", 6, "Cloud sync access unavailable. Check workspace status and access."],
  ["server error", 500, "internal", 75, "Cloud sync access unavailable. Check workspace status and access."],
  // A control plane without the repository list (sync-repositories-v1 off) cannot mirror one.
  ["several repositories", 409, "sync_unsupported", 8, "Mirroring a workspace of several repositories isn't available yet."],
  ["runtime update", 409, "worker_update_required", 75, "Cloud sync access unavailable. Check workspace status and access."],
] as const)("gives a service exit code a service manager can act on (%s)", async (_name, status, code, exit, message) => {
  const { args, deps, runCloudCli, dial, lines } = await mirrorFixture();
  const send = deps.send.getMockImplementation()!;
  deps.send.mockImplementation(async (url, init) => url.endsWith("/grant") ? Response.json({ error: { code } }, { status })
    : url.endsWith("/repositories") ? Response.json({ error: { code: "not_found" } }, { status: 404 }) : send(url, init));
  const continuous = args.slice(0, -1);
  expect(await runCloudCli([...continuous, "--service"], { ...deps, dial })).toBe(exit);
  expect(lines.at(-1)).toBe(message);
  expect(deps.send.mock.calls.filter(([url]) => url.endsWith("/disconnect"))).toHaveLength(0);
  // Without --service the codes stay as they were.
  expect(await runCloudCli(continuous, { ...deps, dial })).toBe(1);
});

it("asks for the owner when a service's folder was replaced, and when its login is gone", async () => {
  const { args, deps, runCloudCli, dial, folder, lines, home } = await mirrorFixture();
  const { mkdirSync, renameSync } = await import("node:fs");
  const service = [...args.slice(0, -1), "--service"];
  const stop = new AbortController();
  expect(await runCloudCli(service, { ...deps, dial, signal: stop.signal, wait: async () => stop.abort() })).toBe(0);
  renameSync(folder, folder + "-moved");
  mkdirSync(folder, { mode: 0o700 });
  expect(await runCloudCli(service, { ...deps, dial })).toBe(8);
  expect(lines.at(-1)).toBe("Cloud mirror folder or metadata changed. Choose a new folder.");
  rmSync(join(home, ".zeros-cli-dev"), { recursive: true, force: true });
  expect(await runCloudCli(service, { ...deps, dial })).toBe(5);
  expect(lines.at(-1)).toBe("Signed out. Run zeros login first.");
});

it("names a second mirror of the same folder, and a service retries it later", async () => {
  const { args, deps, runCloudCli, dial, lines } = await mirrorFixture();
  const continuous = args.slice(0, -1);
  const stop = new AbortController();
  const second: number[] = [];
  expect(await runCloudCli(continuous, { ...deps, dial, signal: stop.signal, wait: async () => {
    second.push(await runCloudCli(continuous, { ...deps, dial }), await runCloudCli([...continuous, "--service"], { ...deps, dial }));
    stop.abort();
  } })).toBe(0);
  expect(second).toEqual([1, 75]);
  expect(lines).toContain(`This mirror is already running in process ${process.pid}. Stop it first.`);
});

/** Another process holding a mirror's run lock, as a second `zeros connect` (or a service child) would. */
async function holdMirrorLock(home: string, account: string, workspace: string, folder: string) {
  const { spawn } = await import("node:child_process");
  const { canonicalHostPath } = await import("../profile");
  const root = join(canonicalHostPath(home), ".zeros-cli-dev");
  const key = createHash("sha256").update(JSON.stringify([account, workspace, folder])).digest("hex");
  const file = join(root, preview.replace("/", "-") + ".mirror-" + key + ".lock");
  const lockModule = new URL("../../../../../../scripts/exclusive-file-lock.mjs", import.meta.url).href;
  const script = `import { acquireExclusiveLock } from ${JSON.stringify(lockModule)};
acquireExclusiveLock({ file: process.argv[1], record: { kind: "zeros-host", bootId: crypto.randomUUID(), profileRoot: process.argv[2] }, classify: () => "live" });
process.stdout.write("held\\n"); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, file, root], { stdio: ["ignore", "pipe", "inherit"] });
  onTestFinished(() => { child.kill("SIGKILL"); });
  await new Promise<void>((done, fail) => {
    child.stdout!.on("data", (chunk: Buffer) => { if (chunk.toString().includes("held")) done(); });
    child.once("exit", code => fail(new Error(`lock holder exited ${code}`)));
  });
  const killed = async () => {
    const exited = new Promise(done => child.once("exit", done));
    child.kill("SIGKILL");
    await exited;
  };
  return { pid: child.pid!, file, killed };
}

it("refuses every run of a mirror another process is running, naming it, and never enrolls or takes it over", async () => {
  const { args, deps, runCloudCli, dial, lines, home, account, workspace, folder, device } = await mirrorFixture();
  const { mirrorRunLock } = await import("../../../cli-cloud");
  const service = [...args.slice(0, -1), "--service"], bodies: Array<Record<string, unknown>> = [];
  const send = deps.send.getMockImplementation()!;
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/device")) bodies.push(JSON.parse(String(init.body)));
    return send(url, init);
  });
  // A service run that stops keeps its registration sealed, as a crashed run leaves it.
  const stopped = new AbortController();
  expect(await runCloudCli(service, { ...deps, dial, signal: stopped.signal, wait: async () => stopped.abort() })).toBe(0);
  expect(bodies).toHaveLength(1);
  expect(mirrorRunLock(home, preview, account, workspace.toUpperCase(), folder)).toBeNull();
  const held = await holdMirrorLock(home, account, workspace, folder);
  expect(mirrorRunLock(home, preview, account, workspace, folder)).toEqual({ pid: held.pid });
  const busy = `This mirror is already running in process ${held.pid}. Stop it first.`;
  expect(await runCloudCli(args.slice(0, -1), { ...deps, dial })).toBe(1);
  expect(lines.at(-1)).toBe(busy);
  // A service waits for the other run to end.
  expect(await runCloudCli(service, { ...deps, dial })).toBe(75);
  expect(lines.at(-1)).toBe(busy);
  // A one-time snapshot of a folder that run is still creating waits for it too.
  const fresh = join(home, "fresh"), other = await holdMirrorLock(home, account, workspace, fresh);
  expect(await runCloudCli([...args.slice(0, 6), fresh, "--once"], { ...deps, dial })).toBe(1);
  expect(lines.at(-1)).toBe(`This mirror is already running in process ${other.pid}. Stop it first.`);
  expect(bodies).toHaveLength(1);
  // Disconnect is the server's, and takes no lock.
  expect(await runCloudCli(["disconnect", "--cloud", workspace, "--preview", preview], deps)).toBe(0);
  expect(deps.send.mock.calls.filter(([url]) => url.endsWith("/device/disconnect"))).toHaveLength(1);
  // The holder's crash retires its lock, and the next start replaces the registration it left.
  await held.killed();
  expect(mirrorRunLock(home, preview, account, workspace, folder)).toBeNull();
  const resumed = new AbortController();
  expect(await runCloudCli(service, { ...deps, dial, signal: resumed.signal, wait: async () => resumed.abort() })).toBe(0);
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toMatchObject({ takeover: { registrationId: device.registrationId, instanceId: device.instanceId } });
});

it("ends a running mirror that is disconnected while it holds its lock", async () => {
  const { args, deps, runCloudCli, dial, lines, workspace } = await mirrorFixture();
  const send = deps.send.getMockImplementation()!;
  let disconnected = false;
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/device/disconnect")) disconnected = true;
    if (url.endsWith("/grant") && disconnected) return Response.json({ error: { code: "mac_not_connected" } }, { status: 403 });
    return send(url, init);
  });
  const service = [...args.slice(0, -1), "--service"];
  let waits = 0;
  expect(await runCloudCli(service, { ...deps, dial, wait: async () => {
    if (waits++) return;
    expect(await runCloudCli(["disconnect", "--cloud", workspace, "--preview", preview], deps)).toBe(0);
  } })).toBe(6);
  expect(disconnected).toBe(true);
  expect(lines).toContain("Cloud mirror disconnected.");
});

// The user-only file needs no Keychain or systemd-creds. Windows keeps no POSIX file modes, so there the key is
// stored as a Windows host stores it, with a stand-in for DPAPI and the access-list check.
const onWindows = process.platform === "win32";
const xorDpapi = (_method: "Protect" | "Unprotect", data: Buffer) => Buffer.from(data.map(byte => byte ^ 0x5a));
const keyStore = onWindows ? { platform: "win32" as const, dpapi: xorDpapi, windowsStorage: () => {} }
  : { platform: "linux" as const, exists: () => false };
const keyStorage = onWindows ? "dpapi" : "user-file";
const unlockKey = (deps: Parameters<typeof runCliAccount>[1], verb: string, ...extra: string[]) =>
  runCliAccount(["login", "unlock-key", verb, "--preview", preview, ...extra], deps);

it("stores, reports and removes a CLI login key, and a stored key opens the login without a prompt", async () => {
  const { run, deps, lines } = setup();
  expect(await run("login")).toBe(0);
  const keyed = { ...deps, store: keyStore };
  for (const bad of [["bogus"], ["status", "--without-phrase"], ["store", "--stored-unlock"]])
    expect(await runCliAccount(["login", "unlock-key", ...bad, "--preview", preview], keyed)).toBe(2);
  expect(await unlockKey(keyed, "status")).toBe(0);
  expect(lines.at(-1)).toBe("No CLI login key is stored for this CLI login.");
  expect(await unlockKey({ ...keyed, secret: async () => "a different phrase entirely" }, "store")).toBe(1);
  expect(lines.at(-1)).toBe("That is not this CLI login's unlock phrase.");
  expect(await unlockKey(keyed, "store")).toBe(0);
  expect(lines.at(-1)).toMatch(onWindows ? /^Stored the CLI login key: dpapi\. The CLI login key is sealed by Windows for your account/
    : /^Stored the CLI login key: user-file\. The CLI login key is kept in a file only your account can read/);
  expect(await unlockKey(keyed, "status")).toBe(0);
  expect(lines.at(-1)).toMatch(new RegExp(`^CLI login key stored: ${keyStorage}\\. `));
  const prompts: string[] = [];
  const unattended = { ...keyed, secret: async (label: string) => { prompts.push(label); throw new Error("no terminal"); } };
  expect(await runCliAccount(["whoami", "--preview", preview, "--stored-unlock"], unattended)).toBe(0);
  expect(lines.at(-1)).toMatch(/^Zeros Dev account /);
  expect(prompts).toEqual([]);
  expect(await unlockKey(keyed, "remove")).toBe(0);
  expect(lines.at(-1)).toBe("Removed the stored CLI login key. This CLI login needs its unlock phrase again.");
  expect(await runCliAccount(["whoami", "--preview", preview, "--stored-unlock"], unattended)).toBe(1);
  expect(lines.at(-1)).toBe("No CLI login key is stored for this CLI login. Run zeros login unlock-key store first.");
  // Without the phrase, as when a service is turned off, only the key goes.
  expect(await unlockKey(keyed, "store")).toBe(0);
  expect(await unlockKey(unattended, "remove", "--without-phrase")).toBe(0);
  expect(lines.at(-1)).toBe("Removed the stored CLI login key. Run zeros login unlock-key remove with the phrase to also re-seal this login's records.");
  expect(prompts).toEqual([]);
  expect(await run("whoami")).toBe(0);
});

it("never reads the terminal under --service --stored-unlock, and exits with a service code in every state", async () => {
  const { args, deps, runCloudCli, dial, lines, folder, home } = await mirrorFixture();
  const { accountVault } = await import("../../../cli-vault");
  const { DpapiTimeoutError } = await import("../platform-secrets");
  const { mkdirSync, renameSync } = await import("node:fs");
  // A fake systemd-creds, or on Windows DPAPI: sealing is the identity, and the store may not be ready yet.
  let socket = true;
  const creds = onWindows ? { ...keyStore, dpapi: (method: "Protect" | "Unprotect", data: Buffer) => {
    if (!socket) throw new DpapiTimeoutError();
    return xorDpapi(method, data);
  } } : { platform: "linux" as const, exists: (file: string) => file.endsWith("systemd-creds") || socket,
    run: (_file: string, _args: readonly string[], input: Buffer) => ({ status: 0, stdout: Buffer.from(input) }) };
  const prompts: string[] = [];
  const stdin = [vi.spyOn(process.stdin, "on"), vi.spyOn(process.stdin, "read"), vi.spyOn(process.stdin, "resume")];
  const unattended = { ...deps, dial, store: creds, secret: async (label: string) => { prompts.push(label); throw new Error("stdin closed"); } };
  const command = [...args.slice(0, -1), "--service", "--stored-unlock"];
  const start = (signal?: AbortSignal) => runCloudCli(command, { ...unattended, ...(signal && { signal }) });
  const codes: Record<string, number> = {};
  codes.noKey = await start();
  expect(await unlockKey({ ...deps, store: creds }, "store")).toBe(0);
  socket = false;
  codes.storeNotReady = await start();
  socket = true;
  const stop = new AbortController();
  codes.running = await runCloudCli(command, { ...unattended, signal: stop.signal, wait: async () => stop.abort() });
  const held = accountVault(home, preview.replace("/", "-"));
  try { codes.busy = await start(); } finally { held.release(); }
  renameSync(folder, folder + "-moved");
  mkdirSync(folder, { mode: 0o700 });
  codes.folderChanged = await start();
  rmSync(join(home, ".zeros-cli-dev"), { recursive: true, force: true });
  codes.signedOut = await start();
  expect(codes).toEqual({ noKey: 7, storeNotReady: 75, running: 0, busy: 75, folderChanged: 8, signedOut: 5 });
  expect(prompts).toEqual([]);
  for (const spy of stdin) expect(spy).not.toHaveBeenCalled();
  expect(lines).toEqual(expect.arrayContaining([
    "No CLI login key is stored for this CLI login. Run zeros login unlock-key store first.",
    onWindows ? "Windows did not answer in time while opening the stored CLI login key. Retry shortly."
      : "systemd's credentials service is not running yet. Retry shortly.",
    "Another zeros command is using this CLI login. Wait for it to finish, then try again.",
    "Cloud mirror folder or metadata changed. Choose a new folder.",
  ]));
});

it("forgets the stored CLI login key at logout, so a later login starts without one", async () => {
  const { run, deps, lines, queue, grant } = setup();
  expect(await run("login")).toBe(0);
  const keyed = { ...deps, store: keyStore };
  expect(await unlockKey(keyed, "store")).toBe(0);
  expect(await runCliAccount(["logout", "--preview", preview], keyed)).toBe(0);
  expect(lines.slice(-2)).toEqual(["Removed the stored CLI login key.", "Signed out of Zeros Dev."]);
  expect(await unlockKey(keyed, "status")).toBe(0);
  expect(lines.at(-1)).toBe("No CLI login key is stored for this CLI login.");
  queue.push(Response.json(grant), Response.json({ fixture: true }));
  expect(await run("login")).toBe(0);
  expect(await unlockKey(keyed, "status")).toBe(0);
  expect(lines.at(-1)).toBe("No CLI login key is stored for this CLI login.");
  expect(await runCliAccount(["whoami", "--preview", preview, "--stored-unlock"], keyed)).toBe(1);
});

it("refuses a stored CLI login key that belongs to another login", async () => {
  const { run, deps, lines, home, queue, grant } = setup();
  const { copyFileSync } = await import("node:fs");
  const other = "zd-1234abcd/ffffffffffff";
  expect(await run("login")).toBe(0);
  queue.push(Response.json(grant), Response.json({ fixture: true }));
  expect(await run("login", other)).toBe(0);
  const keyed = { ...deps, store: keyStore };
  expect(await unlockKey(keyed, "store")).toBe(0);
  const folder = join(home, ".zeros-cli-dev");
  copyFileSync(join(folder, preview.replace("/", "-") + ".key"), join(folder, other.replace("/", "-") + ".key"));
  const unattended = { ...keyed, secret: async () => { throw new Error("no terminal"); } };
  expect(await runCliAccount(["whoami", "--preview", other, "--stored-unlock"], unattended)).toBe(1);
  expect(lines.at(-1)).toBe("The stored CLI login key belongs to another CLI login. Remove it and store it again.");
  expect(await runCliAccount(["whoami", "--preview", other], unattended, async () => 0, { service: true, storedUnlock: true })).toBe(7);
  expect(await runCliAccount(["whoami", "--preview", preview, "--stored-unlock"], unattended)).toBe(0);
});

it("stops a supervised service mirror when its stdin closes, keeping the registration, and ignores stdin otherwise", async () => {
  const { args, deps, runCloudCli, dial, lines } = await mirrorFixture();
  const { PassThrough } = await import("node:stream");
  const { MIRROR_CONNECTED, STOP_ON_STDIN_CLOSE } = await import("../../../cli-cloud");
  const keyed = { ...deps, store: keyStore };
  expect(await unlockKey(keyed, "store")).toBe(0);
  const prompts: string[] = [];
  const unattended = { ...keyed, dial, secret: async (label: string) => { prompts.push(label); throw new Error("no terminal"); } };
  const service = [...args.slice(0, -1), "--service"];
  // Only a supervised service with the stored key takes the flag, so it can never prompt on the supervisor's pipe.
  for (const bad of [[...args.slice(0, -1), STOP_ON_STDIN_CLOSE, "--stored-unlock"], [...service, STOP_ON_STDIN_CLOSE],
    [...service, "--stored-unlock", STOP_ON_STDIN_CLOSE]]) expect(await runCloudCli(bad, unattended)).toBe(2);
  const supervised = [...service, STOP_ON_STDIN_CLOSE, "--stored-unlock"];
  const disconnects = () => deps.send.mock.calls.filter(([url]) => url.endsWith("/disconnect")).length;
  // The supervisor closes the pipe, or dies: the run stops as on SIGTERM, with exit 0 and its registration open.
  let stdin = new PassThrough(), pulls = 0;
  expect(await runCloudCli(supervised, { ...unattended, stdin, wait: async () => {
    if (++pulls > 3) throw new Error("kept running");
    stdin.end();
    await new Promise(resolve => setTimeout(resolve, 20));
  } })).toBe(0);
  expect(pulls).toBe(1);
  expect(lines).toContain(MIRROR_CONNECTED);
  expect(lines.at(-1)).toBe("Cloud mirror stopped. It stays connected for its next start.");
  expect(disconnects()).toBe(0);
  expect(stdin.listenerCount("end") + stdin.listenerCount("close")).toBe(0);
  // Without the flag a service ignores stdin, even one already at its end, such as /dev/null.
  stdin = new PassThrough();
  stdin.end();
  const stop = new AbortController();
  pulls = 0;
  expect(await runCloudCli([...service, "--stored-unlock"], { ...unattended, stdin, signal: stop.signal, wait: async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    if (++pulls === 3) stop.abort();
  } })).toBe(0);
  expect(pulls).toBe(3);
  expect(disconnects()).toBe(0);
  expect(prompts).toEqual([]);
}, onWindows ? 240_000 : undefined);

it("starts a service mirror from the stored CLI login key, and stops for good without one", async () => {
  const { args, deps, runCloudCli, dial, lines, device } = await mirrorFixture();
  const keyed = { ...deps, store: keyStore };
  expect(await unlockKey(keyed, "store")).toBe(0);
  const prompts: string[] = [];
  const unattended = { ...keyed, dial, secret: async (label: string) => { prompts.push(label); throw new Error("no terminal"); } };
  const service = [...args.slice(0, -1), "--service", "--stored-unlock"];
  const send = deps.send.getMockImplementation()!;
  const bodies: Array<Record<string, unknown>> = [];
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/device")) bodies.push(JSON.parse(String(init.body)));
    return send(url, init);
  });
  const start = () => {
    const stop = new AbortController();
    return runCloudCli(service, { ...unattended, signal: stop.signal, wait: async () => stop.abort() });
  };
  expect(await start()).toBe(0);
  // The record sealed under the key proves the registration at the next unattended start.
  expect(await start()).toBe(0);
  expect(bodies[1]).toMatchObject({ relink: true, takeover: { registrationId: device.registrationId, instanceId: device.instanceId } });
  expect(prompts).toEqual([]);
  // A running mirror holds its record, so the key cannot be stored or replaced meanwhile.
  expect(await unlockKey(unattended, "remove", "--without-phrase")).toBe(0);
  const stop = new AbortController();
  let busy = -1;
  expect(await runCloudCli([...args.slice(0, -1), "--resume"], { ...deps, dial, signal: stop.signal, wait: async () => {
    busy = await unlockKey(keyed, "store");
    stop.abort();
  } })).toBe(0);
  expect(busy).toBe(1);
  expect(lines).toContain("A Cloud mirror is running with this CLI login. Stop the running Cloud mirrors for this login, then run the command again.");
  expect(await start()).toBe(7);
  expect(lines.at(-1)).toBe("No CLI login key is stored for this CLI login. Run zeros login unlock-key store first.");
  expect(await runCloudCli(service.filter(flag => flag !== "--service"), unattended)).toBe(1);
  expect(prompts).toEqual([]);
}, onWindows ? 240_000 : undefined);

it.each(["phrase", "stored key", "stored key and another phrase", "older Zeros", "signed out elsewhere"] as const)(
  "goes on with a service mirror after a new sign-in, or names what works (%s)", async how => {
    const { args, account, deps, runCloudCli, dial, lines, folder, home, setTime, session, grant, text, round } = await mirrorFixture();
    // As the control plane does (cli-mirror.integration.test.ts): a mirror belongs to a sign-in, and goes over to the next one only by its proof.
    type Row = { registrationId: string; instanceId: string; ended?: true };
    const held = new Map<string, Row>(), older = how === "older Zeros", elsewhere = how === "signed out elsewhere", codes = [
      { device_code: randomUUID(), user_code: "ABCD-EFGH", verification_uri: "https://example.authkit.app/device", interval: 5, expires_in: 300 }, { fixture: true }];
    const mirrorId = () => mirrorDevice(account, session.sessionId, args[2]!);
    deps.send.mockImplementation(async (url, init) => {
      if (url.endsWith("/v1/me")) return Response.json({ user: { id: account }, session: { expiresAt: elsewhere ? null : new Date(session.sessionId === "second" ? 9_000_000 : 390_000).toISOString() } });
      if (url.endsWith("/grant")) return Response.json({ ...grant, expiresAt: new Date(10_000_000).toISOString() });
      if (!url.includes("/sync/")) return Response.json(codes.shift());
      const own = held.get(mirrorId());
      if (url.endsWith("/disconnect")) { if (own) own.ended = true; return new Response(null, { status: 204 }); }
      const { relink, takeover } = JSON.parse(String(init.body));
      const from = own ?? (older ? undefined : [...held.values()].find(row => row.registrationId === takeover?.registrationId && row.instanceId === takeover.instanceId));
      if (relink && (!from || from.ended || takeover.registrationId !== from.registrationId)) return Response.json({ error: { code: "mirror_ended", message: "ended" } }, { status: 409 });
      if (relink) from!.ended = true;
      const row: Row = { registrationId: randomUUID(), instanceId: randomUUID() };
      held.set(mirrorId(), row);
      return Response.json({ deviceId: mirrorId(), registrationId: row.registrationId, instanceId: row.instanceId });
    });
    const stored = how !== "phrase", keyed = { ...deps, store: keyStore };
    const mirror = (flag: string, waited: () => boolean | void = () => true, to = folder) => {
      const stop = new AbortController(), base = args.slice(0, -1).map(value => value === folder ? to : value);
      return runCloudCli([...base, flag, ...stored && flag === "--service" ? ["--stored-unlock"] : []], { ...keyed, dial, signal: stop.signal, wait: async () => { if (waited()) stop.abort(); } });
    };
    const copies = async (to = folder) => {
      const before = round();
      expect(await mirror("--service", undefined, to)).toBe(0);
      expect(round()).toBeGreaterThan(before);
      expect(readFileSync(join(to, "readme.txt"), "utf8")).toBe(text + round());
    };
    if (stored) expect(await unlockKey(keyed, "store")).toBe(0);
    deps.client.refresh.mockImplementation((async () => ({ status: "terminal", reason: "invalid_grant" })) as never);
    expect(await mirror("--service", () => setTime(400_000))).toBe(5);
    expect(lines.at(-1)).toBe("This computer's sign-in ran out. Run zeros login, then " + (elsewhere ? "zeros connect with a new folder to go on copying." : "start this mirror's service again."));
    expect(await mirror("--service")).toBe(5);
    Object.assign(session, { sessionId: "second", accessToken: randomUUID(), refreshToken: randomUUID(), expiresAt: 9_000_000 });
    const other = { secret: async () => "quite another phrase" };
    expect(await runCliAccount(["login", "--preview", preview], { ...keyed, home, ...how === "stored key and another phrase" && other })).toBe(0);
    if (!older && !elsewhere) {
      await copies();
      // The kept keys are the new login's now.
      expect(readdirSync(join(home, ".zeros-cli-dev")).filter(name => name.endsWith(".kept"))).toEqual([]);
      return;
    }
    if (older) {
      expect(await mirror("--service")).toBe(6);
      expect(lines.at(-1)).toBe("This mirror can't go on after the new sign-in. Run zeros connect with a new folder and --service, stop it, then enable its service.");
    } else {
      expect(await mirror("--service")).toBe(7);
      expect(await mirror("--resume")).toBe(1);
      // The old folder's record stays closed; it must not keep the new one from having a service.
      expect(await unlockKey(keyed, "store")).toBe(0);
    }
    await copies(folder + "-new");
    await copies(folder + "-new");
    if (elsewhere) expect(await unlockKey(keyed, "remove")).toBe(0);
  }, onWindows ? 240_000 : undefined);

const unavailable = (seconds: number) => new Response(JSON.stringify({ error: { code: "authentication_temporarily_unavailable" } }),
  { status: 503, headers: { "content-type": "application/json", "retry-after": String(seconds) } });

it.each([["me", 3600, 300_000], ["device", 7, 7_000], ["grant", 120, 120_000]] as const)(
  "waits out a 503 from Zeros as its Retry-After says, at most five minutes, then keeps mirroring (%s)", async (step, seconds, waited) => {
  const { args, deps, runCloudCli, dial, lines, folder } = await mirrorFixture();
  const send = deps.send.getMockImplementation()!;
  const bodies: string[] = [];
  let refused = false;
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/device")) bodies.push(JSON.parse(String(init.body)).requestId);
    if (!refused && url.endsWith("/" + step)) { refused = true; return unavailable(seconds); }
    return send(url, init);
  });
  const waits: number[] = [];
  for (const service of [false, true]) {
    const stop = new AbortController();
    refused = false;
    waits.length = 0;
    const code = await runCloudCli([...args.slice(0, -1), ...service ? ["--service"] : []], { ...deps, dial, signal: stop.signal,
      wait: async ms => { waits.push(ms); if (ms === 30_000) stop.abort(); } });
    expect(code).toBe(0);
    expect(waits).toEqual([waited, 30_000]);
    expect(readFileSync(join(folder, "readme.txt"), "utf8")).toMatch(/^synthetic host contents/);
  }
  expect(lines).toContain(step === "me" ? "Zeros sign-in is temporarily unavailable. Retrying." : "Cloud mirror interrupted. Retrying.");
  // A lost enrollment is replayed, never sent as a new one.
  if (step === "device") expect(bodies[1]).toBe(bodies[0]);
});

it("renews the login while it waits out a 503 from Zeros longer than the token lasts", async () => {
  const { args, deps, runCloudCli, dial, folder, session, setTime, grant } = await mirrorFixture();
  const send = deps.send.getMockImplementation()!;
  let clock = 100;
  const fresh = randomUUID(), presented: string[] = [];
  deps.now = () => clock;
  deps.client.refresh.mockImplementation(async () => ({ status: "active", session: { ...session, accessToken: fresh, expiresAt: clock + 300_000 } }));
  deps.send.mockImplementation(async (url, init) => {
    const bearer = new Headers(init.headers).get("authorization")!.slice("Bearer ".length);
    // Zeros refuses a token past its expiry, as Dev does after about five minutes.
    if (bearer === session.accessToken ? clock >= session.expiresAt : bearer !== fresh) return new Response(null, { status: 401 });
    if (url.endsWith("/v1/me")) {
      presented.push(bearer);
      if (clock < 900_000) return unavailable(300);
    }
    if (url.endsWith("/grant")) return Response.json({ ...grant, expiresAt: new Date(clock + 60_000).toISOString() });
    return send(url, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), authorization: "Bearer " + session.accessToken } });
  });
  const stop = new AbortController(), waits: number[] = [];
  expect(await runCloudCli(args.slice(0, -1), { ...deps, dial, signal: stop.signal,
    wait: async ms => { waits.push(ms); clock += ms; setTime(clock); if (ms === 30_000) stop.abort(); } })).toBe(0);
  expect(waits.slice(0, 3)).toEqual([300_000, 300_000, 300_000]);
  expect(presented.at(-1)).toBe(fresh);
  expect(presented.slice(0, 2)).toEqual([session.accessToken, fresh]);
  expect(readFileSync(join(folder, "readme.txt"), "utf8")).toMatch(/^synthetic host contents/);
});

it("keeps an open sync connection syncing while a grant renewal waits out a 503", async () => {
  const { args, deps, runCloudCli, folder, lines, grant, text } = await mirrorFixture();
  const { EventEmitter } = await import("node:events");
  const send = deps.send.getMockImplementation()!;
  let grants = 0, release!: () => void;
  const renewed = new Promise<void>(resolve => { release = resolve; });
  deps.send.mockImplementation(async (url, init) => {
    if (!url.endsWith("/grant")) return send(url, init);
    // The first renewal finds Zeros unavailable; the next one succeeds.
    if (++grants === 2) return unavailable(30);
    if (grants === 3) release();
    return Response.json(grant);
  });
  const frames: unknown[] = [];
  const bytes = Buffer.from(text), entry = { path: "readme.txt", size: bytes.length, mode: 420, mtimeMs: 1,
    sha256: createHash("sha256").update(bytes).digest("hex") };
  const dial = vi.fn(() => {
    const events = new EventEmitter();
    queueMicrotask(() => events.emit("open"));
    return Object.assign(events, {
      readyState: 1, close: () => { events.emit("close", 1000); }, terminate: () => { events.emit("close", 1006); },
      send: (raw: string) => {
        const req = JSON.parse(raw);
        if (req.t === "renew") return void frames.push(req);
        const reply = (result: unknown) => events.emit("message", JSON.stringify({ type: "WORKSPACE_RESPONSE", requestId: req.id, source: "engine", result }), false);
        if (req.op === "sync.snapshot") return reply({ full: [entry], seq: 1, epoch: randomUUID() });
        // The read answers only after both renewals, so the pull spans them on one socket.
        void renewed.then(() => reply({ bytes: bytes.length, base64: bytes.toString("base64") }));
      },
    });
  });
  const stop = new AbortController();
  expect(await runCloudCli(args.slice(0, -1), { ...deps, dial: dial as never, renewMs: 5, signal: stop.signal,
    wait: async () => stop.abort() })).toBe(0);
  expect(readFileSync(join(folder, "readme.txt"), "utf8")).toBe(text);
  expect(dial).toHaveBeenCalledOnce();
  expect(frames).toContainEqual({ t: "renew", grant: grant.grant });
  expect(lines).not.toContain("Cloud mirror interrupted. Retrying.");
});

it("waits out a 503 from the sync connection as its Retry-After says, then keeps mirroring", async () => {
  const { args, deps, runCloudCli, dial, folder } = await mirrorFixture();
  const { EventEmitter } = await import("node:events");
  let refused = false;
  const flaky = vi.fn((...input: Parameters<typeof dial>) => {
    if (refused) return dial(...input);
    refused = true;
    const events = new EventEmitter();
    queueMicrotask(() => events.emit("unexpected-response", {}, { statusCode: 503, headers: { "retry-after": "45" } }));
    return Object.assign(events, { readyState: 0, close() {}, terminate() {}, send() {} });
  });
  const stop = new AbortController(), waits: number[] = [];
  expect(await runCloudCli(args.slice(0, -1), { ...deps, dial: flaky as never, signal: stop.signal,
    wait: async ms => { waits.push(ms); if (ms === 30_000) stop.abort(); } })).toBe(0);
  expect(waits).toEqual([45_000, 30_000]);
  expect(readFileSync(join(folder, "readme.txt"), "utf8")).toMatch(/^synthetic host contents/);
});

it("warns from 14 days before the CLI login's sign-in ends, and not otherwise", async () => {
  const { run, deps, lines, account } = setup();
  expect(await run("login")).toBe(0);
  const day = 24 * 60 * 60_000;
  for (const [expiresAt, warned] of [[100 + 3 * day, true], [100 + 15 * day, false], [null, false], ["soon", false], [undefined, false]] as const) {
    deps.send.mockImplementation(async () => Response.json({ user: { id: account },
      ...expiresAt !== undefined && { session: { expiresAt: typeof expiresAt === "number" ? new Date(expiresAt).toISOString() : expiresAt } } }));
    lines.length = 0;
    expect(await run("whoami")).toBe(0);
    expect(lines).toEqual(["Zeros Dev account " + account,
      ...warned ? ["This CLI login ends on 1970-01-04 00:00 UTC. Mirrors using it stop then until you sign in again. Hosts keep running; registering a Relay room again needs a new sign-in."] : []]);
  }
});

it("names the login's end at each mirror start, and once a day while a service mirror runs", async () => {
  const { args, deps, runCloudCli, dial, lines, account, setTime, session, grant } = await mirrorFixture();
  const send = deps.send.getMockImplementation()!, day = 24 * 60 * 60_000;
  let clock = 100;
  // Tokens and grants last minutes, so each is renewed as the days pass.
  deps.client.refresh.mockImplementation(async () => ({ status: "active", session: { ...session, expiresAt: clock + 300_000 } }));
  deps.send.mockImplementation(async (url, init) => url.endsWith("/v1/me")
    ? Response.json({ user: { id: account }, session: { expiresAt: new Date(100 + 10 * day).toISOString() } })
    : url.endsWith("/grant") ? Response.json({ ...grant, expiresAt: new Date(clock + 60_000).toISOString() }) : send(url, init));
  const notice = "This CLI login ends on 1970-01-11 00:00 UTC. Mirrors using it stop then until you sign in again. Hosts keep running; registering a Relay room again needs a new sign-in.";
  for (const [extra, expected] of [[[], 1], [["--service"], 3]] as const) {
    let cycles = 0;
    setTime(clock = 100);
    lines.length = 0;
    const stop = new AbortController();
    // Each cycle passes 12 hours: a run of five cycles spans more than two days.
    expect(await runCloudCli([...args.slice(0, -1), ...extra], { ...deps, dial, signal: stop.signal, wait: async () => {
      setTime(clock += 12 * 60 * 60_000);
      if (++cycles === 5) stop.abort();
    } })).toBe(0);
    expect(lines.filter(line => line === notice)).toHaveLength(expected);
  }
}, onWindows ? 240_000 : 60_000);

it("says when Zeros sign-in is briefly unavailable to a one-time command", async () => {
  const { run, deps, lines } = setup();
  expect(await run("login")).toBe(0);
  deps.send.mockImplementation(async () => unavailable(30));
  expect(await run("whoami")).toBe(1);
  expect(lines.at(-1)).toBe("Zeros sign-in is temporarily unavailable. Retry shortly.");
  expect(await runCliAccount(["whoami", "--preview", preview], deps, async () => 0, { service: true })).toBe(75);
});

it.each([["--service"], ["--resume"]])("resumes a new folder a run created but stopped in before its first state was saved (%s)", async flag => {
  const { args, deps, runCloudCli, dial, folder, lines, device } = await mirrorFixture();
  const { existsSync, writeFileSync } = await import("node:fs");
  const { SyncEngine } = await import("../../../../electron/workspace-sync/engine");
  const send = deps.send.getMockImplementation()!;
  const bodies: Array<Record<string, unknown>> = [];
  let crashed = true;
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/device")) bodies.push(JSON.parse(String(init.body)));
    // The first run's cleanup never lands, as after a crash or a reboot.
    if (crashed && url.endsWith("/disconnect")) return new Response(null, { status: 503 });
    return send(url, init);
  });
  // The run stops right after it creates the folder, before the engine saves any state there.
  const open = vi.spyOn(SyncEngine, "open").mockRejectedValueOnce(new Error("killed"));
  const continuous = args.slice(0, -1);
  expect(await runCloudCli([...continuous, ...flag === "--service" ? ["--service"] : []], { ...deps, dial })).toBe(1);
  expect(existsSync(folder)).toBe(true);
  const stop = new AbortController();
  crashed = false;
  expect(await runCloudCli([...continuous, flag], { ...deps, dial, signal: stop.signal, wait: async () => stop.abort() })).toBe(0);
  open.mockRestore();
  expect(readFileSync(join(folder, "readme.txt"), "utf8")).toMatch(/^synthetic host contents/);
  expect(bodies[1]).toMatchObject({ takeover: { registrationId: device.registrationId, instanceId: device.instanceId } });
  expect(lines).not.toContain("Choose a new folder under an existing physical directory.");
  // A folder someone filled meanwhile is never adopted.
  const other = await mirrorFixture();
  const otherOpen = vi.spyOn(SyncEngine, "open").mockRejectedValueOnce(new Error("killed"));
  expect(await other.runCloudCli([...other.args.slice(0, -1), "--service"], { ...other.deps, dial: other.dial })).toBe(1);
  otherOpen.mockRestore();
  writeFileSync(join(other.folder, "planted.txt"), "not ours");
  expect(await other.runCloudCli([...other.args.slice(0, -1), "--service"], { ...other.deps, dial: other.dial })).toBe(8);
  expect(other.lines.at(-1)).toBe("Cloud mirror folder changed. Choose a new folder.");
}, onWindows ? 240_000 : undefined);

it.each([["the folder", ""], ["its metadata", ".zeros-sync"], ["an entry", "sub"]])(
  "never downloads into, forgets a file in or reseals a mirror when %s cannot be read", async (_, part) => {
  const { args, deps, runCloudCli, folder, lines, home } = await mirrorFixture();
  const { EventEmitter } = await import("node:events");
  const { chmodSync, existsSync } = await import("node:fs");
  let round = 0, dropped = false;
  const ops = new Set<string>();
  const dial = vi.fn(() => {
    const text = "synthetic contents " + ++round, bytes = Buffer.from(text);
    const file = (path: string) => ({ path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), mode: 420, mtimeMs: 1 });
    const events = new EventEmitter();
    queueMicrotask(() => events.emit("open"));
    return Object.assign(events, {
      readyState: 1, close: () => { events.emit("close", 1000); }, terminate: () => { events.emit("close", 1006); },
      send: (raw: string) => {
        const req = JSON.parse(raw);
        ops.add(req.op);
        // After the first run the cloud drops sub/a.txt, which the mirror must still delete once it can.
        const result = req.op === "sync.snapshot" ? { full: dropped ? [file("readme.txt")] : [file("readme.txt"), file("sub/a.txt")], seq: round, epoch: randomUUID() }
          : { bytes: bytes.length, base64: bytes.toString("base64") };
        events.emit("message", JSON.stringify({ type: "WORKSPACE_RESPONSE", requestId: req.id, source: "engine", result }), false);
      },
    });
  });
  const service = [...args.slice(0, -1), "--service"];
  const run = (pulls = 1) => {
    const stop = new AbortController();
    let done = 0;
    return runCloudCli(service, { ...deps, dial: dial as never, signal: stop.signal, wait: async () => { if (++done >= pulls) stop.abort(); } });
  };
  expect(await run()).toBe(0);
  const records = () => readdirSync(home, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".sealed"))
    .map(name => name + ":" + readFileSync(join(home, name), "base64")).sort();
  const sealed = records(), readme = readFileSync(join(folder, "readme.txt"), "utf8");
  const state = () => JSON.parse(readFileSync(join(folder, ".zeros-sync", "state.json"), "utf8")).files;
  const owned = Object.keys(state()).sort();
  dropped = true;
  const blocked = join(folder, part);
  chmodSync(blocked, 0);
  onTestFinished(() => { if (existsSync(blocked)) chmodSync(blocked, 0o700); });
  try { readdirSync(blocked); return; } catch { /* Permissions apply: this run has no capability that bypasses them. */ }
  const dials = dial.mock.calls.length;
  if (part === "sub") {
    // One entry it may not reach is skipped, named once, and kept; the rest keeps syncing.
    expect(await run(2)).toBe(0);
    expect(readFileSync(join(folder, "readme.txt"), "utf8")).toBe("synthetic contents " + round);
    expect(lines.filter(line => line === 'Not mirrored: "sub/a.txt", not readable or writable by this user.')).toHaveLength(1);
  } else {
    // The folder or its metadata unreadable stops the mirror for the owner, before it enrolls or reads anything.
    expect(await run()).toBe(8);
    expect(lines.at(-1)).toMatch(/^Permission denied for "(.+)"\. Give this user read and write access to it, or choose another folder\.$/);
    expect(JSON.parse(lines.at(-1)!.slice("Permission denied for ".length).split(". Give")[0]!).startsWith(blocked)).toBe(true);
    expect(dial.mock.calls.length).toBe(dials);
  }
  chmodSync(blocked, 0o700);
  if (part !== "sub") expect(records()).toEqual(sealed);
  if (part !== "sub") expect(readFileSync(join(folder, "readme.txt"), "utf8")).toBe(readme);
  expect(Object.keys(state()).sort()).toEqual(owned);
  expect(lines.join("\n")).not.toContain("metadata changed");
  // Readable again, the same folder resumes and the file the mirror still owns is deleted as the cloud asks.
  expect(existsSync(join(folder, "sub", "a.txt"))).toBe(true);
  expect(await run()).toBe(0);
  expect(existsSync(join(folder, "sub", "a.txt"))).toBe(false);
  expect(readFileSync(join(folder, "readme.txt"), "utf8")).toBe("synthetic contents " + round);
  // A mirror only reads from the cloud: nothing it finds locally ever reaches the workspace.
  expect([...ops].every(op => ["sync.snapshot", "sync.read", "sync.readBatch", "sync.bootstrap"].includes(op))).toBe(true);
});

it("prints the exported status lines a supervisor matches, each once per change of state", async () => {
  const { args, deps, runCloudCli, dial, lines } = await mirrorFixture();
  const { MIRROR_CONNECTED, MIRROR_INTERRUPTED, MIRROR_WAITING, MIRROR_RESUMED, MIRROR_SYNCING } = await import("../../../cli-cloud");
  const send = deps.send.getMockImplementation()!;
  const asleep = () => Response.json({ error: { code: "cloud_workspace_not_running" } }, { status: 409 });
  // Per grant after the first: the workspace stops twice, comes back, then the network fails twice and recovers.
  const replies: Array<(() => Response) | undefined> = [undefined, asleep, asleep, undefined, () => new Response(null, { status: 503 }),
    () => new Response(null, { status: 503 }), undefined];
  let grants = 0;
  deps.send.mockImplementation(async (url, init) => {
    const reply = url.endsWith("/grant") ? replies[grants++] : undefined;
    return reply ? reply() : send(url, init);
  });
  const stop = new AbortController();
  expect(await runCloudCli([...args.slice(0, -1), "--service"], { ...deps, dial, signal: stop.signal,
    wait: async () => { if (grants >= replies.length) stop.abort(); } })).toBe(0);
  const status = new Set([MIRROR_SYNCING, MIRROR_CONNECTED, MIRROR_INTERRUPTED, MIRROR_WAITING, MIRROR_RESUMED]);
  // Syncing once, as the first pull starts.
  expect(lines.filter(line => status.has(line)))
    .toEqual([MIRROR_SYNCING, MIRROR_CONNECTED, MIRROR_WAITING, MIRROR_RESUMED, MIRROR_INTERRUPTED, MIRROR_RESUMED]);
  // The exported values are the documented lines.
  expect([MIRROR_CONNECTED, MIRROR_INTERRUPTED, MIRROR_WAITING, MIRROR_RESUMED, MIRROR_SYNCING]).toEqual(["Cloud mirror connected.",
    "Cloud mirror interrupted. Retrying.", "Cloud workspace is not running. Waiting for it to start.", "Cloud mirror resumed.",
    "Cloud mirror syncing."]);
});

it("resumes a service mirror stopped between its first seal and the engine's first state write", async () => {
  const { args, deps, runCloudCli, dial, folder, device } = await mirrorFixture();
  const { existsSync } = await import("node:fs");
  const { SyncEngine } = await import("../../../../electron/workspace-sync/engine");
  const open = SyncEngine.open.bind(SyncEngine);
  // The checkpoint is sealed, then the power goes before state.json is written.
  const cut = vi.spyOn(SyncEngine, "open").mockImplementationOnce((root, identity, options = {}) => open(root, identity, { ...options,
    beforeStatePublish: text => { options.beforeStatePublish?.(text); throw new Error("power lost"); } }));
  const send = deps.send.getMockImplementation()!;
  const bodies: Array<Record<string, unknown>> = [];
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/device")) bodies.push(JSON.parse(String(init.body)));
    return send(url, init);
  });
  const service = [...args.slice(0, -1), "--service"];
  expect(await runCloudCli(service, { ...deps, dial })).toBe(1);
  cut.mockRestore();
  expect(existsSync(join(folder, ".zeros-sync", "root.json"))).toBe(true);
  expect(existsSync(join(folder, ".zeros-sync", "state.json"))).toBe(false);
  const stop = new AbortController();
  expect(await runCloudCli(service, { ...deps, dial, signal: stop.signal, wait: async () => stop.abort() })).toBe(0);
  expect(readFileSync(join(folder, "readme.txt"), "utf8")).toMatch(/^synthetic host contents/);
  expect(bodies[1]).toMatchObject({ relink: true, takeover: { registrationId: device.registrationId, instanceId: device.instanceId } });
});

it("keeps a continuous mirror running past skipped files and a failed Git update, reporting each once", async () => {
  const { args, deps, runCloudCli, lines } = await mirrorFixture();
  const { EventEmitter } = await import("node:events");
  const stop = new AbortController();
  const bytes = Buffer.from("a"), sha256 = createHash("sha256").update(bytes).digest("hex");
  const file = (path: string) => ({ path, size: 1, sha256, mode: 420, mtimeMs: 1 });
  let pulls = 0, bootstraps = 0;
  const dial = vi.fn(() => {
    pulls++;
    const events = new EventEmitter();
    queueMicrotask(() => events.emit("open"));
    return Object.assign(events, {
      readyState: 1, close: () => { events.emit("close", 1000); }, terminate: () => { events.emit("close", 1006); },
      send: (raw: string) => {
        const { id, op } = JSON.parse(raw);
        const reply = (result: unknown) => events.emit("message", JSON.stringify({ type: "WORKSPACE_RESPONSE", requestId: id, source: "engine", result }), false);
        if (op === "sync.snapshot") return reply({ full: [file("kept.txt"), file("Case.txt"), file("case.txt")], seq: pulls, epoch: "0b6f2a43-3c5f-4c39-9d43-3f0e1d2c4b5a",
          head: { branch: "main", sha: "a".repeat(40) },
          skipped: [{ path: "big.bin", reason: pulls < 3 ? "too_large" : "unsupported" }, { path: "\u001b[2Jodd", reason: "unsupported" },
            { path: "\u009b2J", reason: "unsupported" }, { path: "\u202egnp.txt", reason: "unsupported" }, { path: "tag\u{e0041}", reason: "unsupported" }] });
        if (op === "sync.read") return reply({ bytes: 1, base64: bytes.toString("base64") });
        if (op === "sync.bootstrap") bootstraps++;
        events.emit("message", JSON.stringify({ type: "WORKSPACE_ERROR", source: "engine", requestId: id, code: "SYNC_FAILED" }), false);
      },
    });
  });
  const waits: number[] = [];
  const code = await runCloudCli(args.slice(0, -1), { ...deps, dial, signal: stop.signal,
    wait: async ms => { waits.push(ms); if (waits.length === 3) stop.abort(); } });
  expect(code).toBe(0);
  expect(waits).toEqual([30_000, 30_000, 30_000]);
  const notes = lines.filter(line => /^Not mirrored|Git/.test(line));
  expect(notes).toEqual([
    'Not mirrored: "big.bin", over the file size limit.',
    'Not mirrored: "\\u001b[2Jodd", not a file, folder or link.',
    'Not mirrored: "\\u009b2J", not a file, folder or link.',
    'Not mirrored: "\\u202egnp.txt", not a file, folder or link.',
    'Not mirrored: "tag\\udb40\\udc41", not a file, folder or link.',
    'Not mirrored: "case.txt", differs from another path only in case.',
    expect.stringMatching(/^Could not update the Git checkout\. Files keep syncing, and Git is retried at \d\d:\d\d\.$/),
    'Not mirrored: "big.bin", not a file, folder or link.',
  ]);
  expect(lines.filter(line => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line))).toEqual([]);
  expect(lines).not.toContain("Cloud mirror incomplete. Check workspace limits, Git and unsupported files.");
  // The failed Git update waits for its retry time instead of starting again on each pull.
  expect(bootstraps).toBe(1);
});

it.each(["post", "editor"] as const)("renews once and retries once when Zeros refuses the token (%s)", async kind => {
  const { run, deps, account, session } = setup();
  const { runCliAccount, CliRequestRefused } = await import("../../../cli-account");
  expect(await run("login")).toBe(0);
  const renewed = { ...session, accessToken: randomUUID(), refreshToken: randomUUID(), expiresAt: 900000 };
  deps.client.refresh.mockImplementation((async () => ({ status: "active", session: renewed })) as never);
  const bearers: string[] = [];
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
    const bearer = new Headers(init.headers).get("authorization")!;
    bearers.push(bearer);
    if (bearer === "Bearer " + session.accessToken) return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
    return Response.json(kind === "editor" ? { ok: true } : { url: "https://worker.example.test/" });
  });
  const workspace = randomUUID();
  const outcome = await runCliAccount(["whoami", "--preview", preview], deps, async verified => {
    if (kind === "editor") return verified.editor(workspace, false).then(() => 0, error => error instanceof CliRequestRefused ? error.status : -1);
    return (await verified.post("/v1/cloud-v2/workspaces/" + workspace + "/sync/grant", {})).status;
  });
  expect(outcome).toBe(kind === "editor" ? 0 : 200);
  expect(deps.client.refresh).toHaveBeenCalledTimes(1);
  expect(bearers).toEqual(["Bearer " + session.accessToken, "Bearer " + renewed.accessToken]);
});

it("judges a renewed token by its lifetime as received, not by this computer's slow clock", async () => {
  const { run, deps, account, session, setTime } = setup();
  const { runCliAccount } = await import("../../../cli-account");
  expect(await run("login")).toBe(0);
  // This clock runs two minutes behind the issuer's. The renewed token was issued at 400 s by the issuer's clock.
  const jwt = ["e30", Buffer.from(JSON.stringify({ iat: 400, exp: 700 })).toString("base64url"), "c2ln"].join(".");
  deps.client.refresh.mockImplementation((async () => ({ status: "active", session: { ...session, accessToken: jwt, expiresAt: 700000 } })) as never);
  deps.send.mockImplementation(async () => Response.json({ user: { id: account } }));
  setTime(280000);
  expect(await runCliAccount(["whoami", "--preview", preview], deps, async verified => verified.expiresAt)).toBe(580000);
});

it("binds a renewal ticket to its editor instance under a newer login token", async () => {
  const { run, deps, account, session } = setup();
  const { runCliAccount } = await import("../../../cli-account");
  expect(await run("login")).toBe(0);
  const renewed = { ...session, accessToken: randomUUID(), refreshToken: randomUUID(), expiresAt: 900000 };
  deps.client.refresh.mockImplementation((async () => ({ status: "active", session: renewed })) as never);
  const sent: Headers[] = [];
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
    sent.push(new Headers(init.headers));
    return Response.json({ ok: true });
  });
  const instance = randomUUID(), presented: number[] = [];
  expect(await runCliAccount(["whoami", "--preview", preview], deps, async verified => {
    await verified.editor(randomUUID(), true, undefined, { instance, presented: value => presented.push(value) });
    await verified.editor(randomUUID(), true, undefined, { instance, notExpiringBefore: session.expiresAt + 1_000, presented: value => presented.push(value) });
    return 0;
  })).toBe(0);
  expect(deps.client.refresh).toHaveBeenCalledTimes(1);
  expect(sent.map(headers => [headers.get("authorization"), headers.get("x-zeros-client-features"), headers.get("x-zeros-client-instance")])).toEqual([
    ["Bearer " + session.accessToken, "client-token-rollover-v1", instance], ["Bearer " + renewed.accessToken, "client-token-rollover-v1", instance]]);
  expect(presented).toEqual([session.expiresAt, renewed.expiresAt]);
});

it.each(["unauthorized", "session_revoked"] as const)("retries a fresh token Zeros refuses, and ends only a login Zeros ended (%s)", async code => {
  const { run, deps, account, session, lines } = setup();
  const { runCliAccount, CliLoginEnded, CliLoginPending } = await import("../../../cli-account");
  expect(await run("login")).toBe(0);
  const renewed = { ...session, accessToken: randomUUID(), refreshToken: randomUUID(), expiresAt: 900000 };
  deps.client.refresh.mockImplementation((async () => ({ status: "active", session: renewed })) as never);
  let refusals = 0;
  deps.send.mockImplementation(async url => {
    if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
    if (code === "session_revoked" || ++refusals <= 3) return Response.json({ error: { code } }, { status: 401 });
    return Response.json({});
  });
  const grant = "/v1/cloud-v2/workspaces/" + randomUUID() + "/sync/grant";
  const outcomes = await runCliAccount(["whoami", "--preview", preview], deps, async verified => {
    const results: string[] = [];
    for (let i = 0; i < 3; i++) results.push(await verified.post(grant, {}).then(reply => String(reply.status),
      error => error instanceof CliLoginEnded ? "ended" : error instanceof CliLoginPending ? "pending" : "other"));
    return results as never;
  }) as unknown as string[];
  expect(outcomes).toEqual(code === "unauthorized" ? ["pending", "pending", "200"] : ["ended", "ended", "ended"]);
  expect(deps.client.refresh).toHaveBeenCalledTimes(1);
  expect(lines.filter(line => line === "Zeros refused a fresh sign-in token. Retrying.")).toHaveLength(code === "unauthorized" ? 1 : 0);
  if (code === "session_revoked") {
    // The login Zeros ended signs out without a revocation it cannot confirm.
    expect(await run("logout")).toBe(0);
    expect(await run("whoami")).toBe(1);
    expect(lines.at(-1)).toBe("Signed out. Run zeros login first.");
  }
});

it("keeps a continuous mirror running through fresh-token refusals", async () => {
  const { args, deps, runCloudCli, dial, lines } = await mirrorFixture();
  const send = deps.send.getMockImplementation()!;
  let grants = 0;
  deps.send.mockImplementation(async (url, init) => url.endsWith("/grant") && ++grants <= 2
    ? Response.json({ error: { code: "unauthorized" } }, { status: 401 }) : send(url, init));
  const stop = new AbortController(), waits: number[] = [];
  const code = await runCloudCli(args.slice(0, -1), { ...deps, dial, signal: stop.signal,
    wait: async ms => { await deps.wait(ms); waits.push(ms); if (ms === 30_000) stop.abort(); } });
  expect(code).toBe(0);
  expect(waits).toEqual([1_000, 3_000, 30_000]);
  expect(lines.filter(line => line === "Zeros refused a fresh sign-in token. Retrying.")).toHaveLength(1);
  expect(lines).toContain("Cloud mirror connected. Press Ctrl+C to stop.");
});

it("names the device limit when a mirror enrollment is refused for it", async () => {
  const { args, deps, runCloudCli, dial, lines } = await mirrorFixture();
  const send = deps.send.getMockImplementation()!;
  deps.send.mockImplementation(async (url, init) => url.endsWith("/device")
    ? Response.json({ error: { code: "local_commands_limited" } }, { status: 429 }) : send(url, init));
  expect(await runCloudCli(args, { ...deps, dial })).toBe(1);
  expect(lines.at(-1)).toBe("This account already has 20 connected devices and mirrors. Disconnect ones you no longer use, in the Zeros app or with zeros disconnect --cloud, then try again.");
  // Only the person can free a slot, so a service stops until then.
  expect(await runCloudCli([...args.slice(0, -1), "--service"], { ...deps, dial })).toBe(8);
  expect(dial).not.toHaveBeenCalled();
});

it("reaches a paired machine's device routes only for the registration they name, with its three headers and nothing else", async () => {
  const { run, deps, account } = setup();
  const { runCliAccount } = await import("../../../cli-account");
  expect(await run("login")).toBe(0);
  const device = { deviceId: randomUUID(), registrationId: randomUUID(), instanceId: randomUUID() }, request = randomUUID(), machine = randomUUID();
  const sent: Array<{ method: string; path: string; headers: Record<string, string> }> = [];
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
    const path = new URL(url).pathname.replace(/^\/p\/[^/]+\/[^/]+/, "");
    sent.push({ method: init.method ?? "GET", path, headers: Object.fromEntries(Object.entries(init.headers as Record<string, string>)
      .filter(([name]) => name.startsWith("x-") || name === "accept")) });
    if (path.endsWith("/events")) return new Response("event: ready\ndata: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    if (path.endsWith("/challenge")) return Response.json({ challenge: "c" });
    return Response.json({ ok: true });
  });
  const refused: string[] = [];
  const outcome = await runCliAccount(["whoami", "--preview", preview], deps, async verified => {
    await verified.deviceRequest("POST", `/v1/cloud-v2/machines/${machine}/challenge`, {});
    for (const [method, suffix] of [["POST", "/heartbeat"], ["GET", `/requests/${request}`], ["POST", `/requests/${request}/received`],
      ["POST", `/requests/${request}/claim`], ["POST", `/requests/${request}/result`], ["POST", `/requests/${request}/ack`], ["DELETE", ""]] as const)
      await verified.deviceRequest(method, `/v1/cloud-v2/devices/${device.deviceId}${suffix}`, method === "POST" ? {} : undefined, device);
    const stream = await verified.deviceEvents(device, new AbortController().signal);
    expect(await new Response(stream).text()).toBe("event: ready\ndata: {}\n\n");
    const other = randomUUID();
    for (const attempt of [
      // A device route without its registration, a registration for another device's path, or one on a non-device route.
      () => verified.deviceRequest("POST", `/v1/cloud-v2/devices/${device.deviceId}/heartbeat`, {}),
      () => verified.deviceRequest("POST", `/v1/cloud-v2/devices/${other}/heartbeat`, {}, device),
      () => verified.deviceRequest("GET", "/v1/cloud-v2/machines", undefined, device),
      // Ids that are not lowercase UUIDs never become a header or a path segment.
      () => verified.deviceRequest("POST", `/v1/cloud-v2/devices/${device.deviceId}/heartbeat`, {}, { ...device, instanceId: "x\r\nx-zeros-extra: 1" }),
      () => verified.deviceRequest("POST", `/v1/cloud-v2/devices/${device.deviceId}/heartbeat`, {}, { ...device, registrationId: device.registrationId.toUpperCase() }),
      () => verified.deviceEvents({ ...device, deviceId: `${device.deviceId}/../x` }, new AbortController().signal),
      () => verified.deviceRequest("POST", `/v1/cloud-v2/devices/${device.deviceId}/requests/${request}/run`, {}, device),
      () => verified.deviceRequest("PUT", `/v1/cloud-v2/devices/${device.deviceId}`, {}, device),
    ]) await attempt().then(() => refused.push("sent"), () => refused.push("refused"));
    return 0;
  });
  expect(outcome).toBe(0);
  expect(refused).toEqual(Array(8).fill("refused"));
  const bound = { "x-zeros-device-id": device.deviceId, "x-zeros-device-registration": device.registrationId, "x-zeros-device-instance": device.instanceId };
  const routes = sent.filter(entry => entry.path !== "/v1/me");
  expect(routes.map(entry => `${entry.method} ${entry.path}`)).toEqual([`POST /v1/cloud-v2/machines/${machine}/challenge`,
    ...["/heartbeat", `/requests/${request}`, `/requests/${request}/received`, `/requests/${request}/claim`, `/requests/${request}/result`,
      `/requests/${request}/ack`, "", "/events"].map((suffix, index) => `${["POST", "GET", "POST", "POST", "POST", "POST", "DELETE", "GET"][index]} /v1/cloud-v2/devices/${device.deviceId}${suffix}`)]);
  expect(routes[0]!.headers).toEqual({});
  for (const entry of routes.slice(1, -1)) expect(entry.headers).toEqual(bound);
  expect(routes.at(-1)!.headers).toEqual({ ...bound, accept: "text/event-stream" });
});

it("lets a paired machine read the approver keys revoked for it at exactly that path, and nothing near it", async () => {
  const { run, deps, account } = setup();
  const { runCliAccount } = await import("../../../cli-account");
  expect(await run("login")).toBe(0);
  const machine = randomUUID(), path = `/v1/cloud-v2/machines/${machine}/approver-revocations`, sent: string[] = [];
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
    const parsed = new URL(url);
    sent.push(`${init.method ?? "GET"} ${parsed.pathname.replace(/^\/p\/[^/]+\/[^/]+/, "")}${parsed.search}`);
    return Response.json({ revoked: [] });
  });
  const refused: string[] = [];
  expect(await runCliAccount(["whoami", "--preview", preview], deps, async verified => {
    expect(await verified.deviceRequest("GET", path)).toMatchObject({ status: 200, data: { revoked: [] } });
    for (const attempt of [`${path}/`, `${path}/all`, `/v1/cloud-v2/machines/${machine}/../${machine}/approver-revocations`,
      `/v1/cloud-v2/machines/${machine}%2Fapprover-revocations`, `${path}?all=1`, `/v1/cloud-v2/machines/${machine.toUpperCase()}/approver-revocations`,
      `/v1/cloud-v2/machines/x/approver-revocations`])
      await verified.deviceRequest("GET", attempt).then(() => refused.push(attempt), () => {});
    // Only a GET, and never with a command registration.
    await verified.deviceRequest("POST", path, {}).then(() => refused.push("POST"), () => {});
    await verified.deviceRequest("GET", path, undefined, { deviceId: machine, registrationId: randomUUID(), instanceId: randomUUID() })
      .then(() => refused.push("bound"), () => {});
    return 0;
  })).toBe(0);
  expect(refused).toEqual([]);
  expect(sent.filter(entry => !entry.endsWith("/v1/me"))).toEqual([`GET ${path}`]);
});

it("lets the Dev approver reach only its own routes, with its registration's headers, and keeps each side off the other's", async () => {
  const { run, deps, account } = setup();
  const { runCliAccount } = await import("../../../cli-account");
  expect(await run("login")).toBe(0);
  const workspace = randomUUID(), pairing = randomUUID(), request = randomUUID(), key = "ab".repeat(32);
  const device = { deviceId: randomUUID(), registrationId: randomUUID(), instanceId: randomUUID() };
  const bound = { "x-zeros-device-id": device.deviceId, "x-zeros-device-registration": device.registrationId, "x-zeros-device-instance": device.instanceId };
  const sent: { route: string; headers: Record<string, string> }[] = [];
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
    const parsed = new URL(url), headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)
      .filter(([name]) => name.startsWith("x-zeros-")));
    sent.push({ route: `${init.method ?? "GET"} ${parsed.pathname.replace(/^\/p\/[^/]+\/[^/]+/, "")}${parsed.search}`, headers });
    return Response.json({});
  });
  const pairings = `/v1/cloud-v2/workspaces/${workspace}/device-pairings`;
  const allowed: [method: "GET" | "PUT" | "POST" | "DELETE", path: string][] = [
    ["PUT", `/v1/cloud-v2/devices/${device.deviceId}`], ["DELETE", `/v1/cloud-v2/devices/${device.deviceId}`],
    ["POST", pairings], ["GET", `${pairings}/${pairing}`], ["POST", `${pairings}/${pairing}/nonce`], ["POST", `${pairings}/${pairing}/confirm`],
    ["DELETE", `${pairings}/${pairing}`], ["GET", "/v1/cloud-v2/device-approvals"],
    ["POST", `/v1/cloud-v2/workspaces/${workspace}/device-approvals/${request}`], ["DELETE", `/v1/cloud-v2/device-approvers/${key}`],
  ];
  const refused: string[] = [];
  expect(await runCliAccount(["whoami", "--preview", preview], deps, async verified => {
    for (const [method, path] of allowed)
      expect(await verified.approverRequest!(method, path, method === "PUT" || method === "POST" ? {} : undefined, method === "PUT" ? undefined : device))
        .toMatchObject({ status: 200 });
    const near = [`${pairings}/${pairing}/`, `${pairings}/${pairing}/nonce/x`, `${pairings}/../${pairing}`, `${pairings}%2F${pairing}`,
      `${pairings}/${pairing}?x=1`, `${pairings}/${pairing.toUpperCase()}`, `${pairings}/x`, "/v1/cloud-v2/device-approvals/", `/v1/cloud-v2/device-approvers/${key}0`,
      `/v1/cloud-v2/device-approvers/${key.toUpperCase()}`];
    for (const path of near) for (const method of ["GET", "POST", "DELETE"] as const)
      await verified.approverRequest!(method, path, {}, device).then(() => refused.push(`${method} ${path}`), () => {});
    // Wrong methods for a real route, a PUT that carries a registration, any other route without one, and another
    // device's registration route.
    for (const [method, path, binding] of [["DELETE", "/v1/cloud-v2/device-approvals", device], ["PUT", `/v1/cloud-v2/devices/${device.deviceId}`, device],
      ["GET", "/v1/cloud-v2/device-approvals", undefined], ["DELETE", `/v1/cloud-v2/devices/${randomUUID()}`, device]] as const)
      await verified.approverRequest!(method, path, undefined, binding).then(() => refused.push(`${method} ${path}`), () => {});
    // Neither side reaches the other's routes.
    for (const [method, path] of [["GET", "/v1/cloud-v2/machines"], ["POST", `/v1/cloud-v2/devices/${device.deviceId}/heartbeat`],
      ["POST", `/v1/cloud-v2/devices/${device.deviceId}/requests/${request}/claim`], ["POST", "/v1/cloud-v2/device-pairings/redeem"]] as const)
      await verified.approverRequest!(method, path, {}, device).then(() => refused.push(`approver ${path}`), () => {});
    // Unregistering (DELETE /devices/<own id>) is the one route both have: a paired machine leaves the same way.
    for (const [method, path, binding] of allowed.slice(0, 1).concat(allowed.slice(2)).map(([method, path]) => [method, path, method === "PUT" ? undefined : device] as const))
      await verified.deviceRequest(method, path, {}, binding).then(() => refused.push(`device ${method} ${path}`), () => {});
    return 0;
  })).toBe(0);
  expect(refused).toEqual([]);
  const requests = sent.filter(entry => !entry.route.endsWith("/v1/me"));
  expect(requests.map(entry => entry.route)).toEqual(allowed.map(([method, path]) => `${method} ${path}`));
  expect(requests.map(entry => entry.headers)).toEqual(allowed.map(([method]) => method === "PUT" ? {} : bound));
});

it("lets file links reach only their own routes, without device headers, and keeps the device and approver routes apart", async () => {
  const { run, deps, account } = setup();
  const { runCliAccount } = await import("../../../cli-account");
  expect(await run("login")).toBe(0);
  const link = randomUUID(), workspace = randomUUID(), root = "/v1/cloud-v2/file-links", one = `${root}/${link}`;
  const device = { deviceId: randomUUID(), registrationId: randomUUID(), instanceId: randomUUID() };
  const sent: { route: string; body?: string; headers: Record<string, string> }[] = [];
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
    const parsed = new URL(url), headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)
      .filter(([name]) => name.startsWith("x-zeros-") || name === "content-type"));
    sent.push({ route: `${init.method ?? "GET"} ${parsed.pathname.replace(/^\/p\/[^/]+\/[^/]+/, "")}${parsed.search}`,
      ...(typeof init.body === "string" && { body: init.body }), headers });
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    if (parsed.pathname.endsWith("/pause")) return Response.json({ error: { code: "file_link_stopped" } }, { status: 409, headers: { "retry-after": "5" } });
    return Response.json({ ok: true });
  });
  const allowed: [method: "GET" | "POST" | "DELETE", path: string][] = [
    ["GET", root], ["POST", root], ["GET", one], ["POST", `${one}/pause`], ["POST", `${one}/resume`], ["POST", `${one}/paths`], ["DELETE", one],
  ];
  const refused: string[] = [];
  expect(await runCliAccount(["whoami", "--preview", preview], deps, async verified => {
    const replies = [];
    for (const [method, path] of allowed) replies.push(await verified.fileLinkRequest!(method, path, method === "POST" && path === root ? { paths: ["a.md"] } : undefined));
    expect(replies.map(reply => reply.status)).toEqual([200, 200, 200, 409, 200, 200, 204]);
    expect(replies[3]).toEqual({ status: 409, data: null, code: "file_link_stopped", retryAfter: 5_000 });
    expect(replies[6]).toEqual({ status: 204, data: null });
    const near = [`${root}/`, `${one}/`, `${one}/pause/x`, `${one}/x`, `${root}/../${link}`, `${root}%2F${link}`, `${one}%2Fpause`, `${root}?all=1`,
      `${one}?x=1`, `${root}/${link.toUpperCase()}`, `${root}/x`, `${root}/${link}/${link}`, "/v1/cloud-v2/file-link", "/v1/cloud-v2/file-linksx",
      `/v1/cloud-v2/workspaces/${workspace}/file-links`];
    for (const path of near) for (const method of ["GET", "POST", "DELETE"] as const)
      await verified.fileLinkRequest!(method, path, {}).then(() => refused.push(`${method} ${path}`), () => {});
    // Real routes with the wrong method, and methods the table has no entry for.
    for (const [method, path] of [["DELETE", root], ["GET", `${one}/pause`], ["DELETE", `${one}/paths`], ["PUT", one], ["PATCH", one],
      ["toString", root], ["__proto__", root]] as const)
      await verified.fileLinkRequest!(method as "GET", path, {}).then(() => refused.push(`${method} ${path}`), () => {});
    // The device and approver routes stay out of reach, and neither reaches the file links.
    for (const [method, path] of [["GET", "/v1/cloud-v2/machines"], ["GET", "/v1/cloud-v2/device-approvals"], ["PUT", `/v1/cloud-v2/devices/${device.deviceId}`],
      ["POST", `/v1/cloud-v2/devices/${device.deviceId}/heartbeat`], ["POST", "/v1/cloud-v2/device-pairings/redeem"],
      ["POST", `/v1/cloud-v2/workspaces/${workspace}/device-pairings`], ["DELETE", `/v1/cloud-v2/devices/${device.deviceId}`]] as const)
      await verified.fileLinkRequest!(method as "GET", path, {}).then(() => refused.push(`link ${method} ${path}`), () => {});
    for (const [method, path] of allowed) {
      await verified.deviceRequest(method, path, {}).then(() => refused.push(`device ${method} ${path}`), () => {});
      await verified.deviceRequest(method, path, {}, device).then(() => refused.push(`bound device ${method} ${path}`), () => {});
      await verified.approverRequest!(method, path, {}, device).then(() => refused.push(`approver ${method} ${path}`), () => {});
    }
    return 0;
  })).toBe(0);
  expect(refused).toEqual([]);
  const requests = sent.filter(entry => !entry.route.endsWith("/v1/me"));
  expect(requests.map(entry => entry.route)).toEqual(allowed.map(([method, path]) => `${method} ${path}`));
  // No registration headers ever; a POST sends JSON (`{}` when it has no body), a GET or DELETE sends nothing.
  expect(requests.map(entry => entry.headers)).toEqual(allowed.map(([method]) => ({ "x-zeros-client-features": "file-link-status-v1",
    ...(method === "POST" && { "content-type": "application/json" }) })));
  expect(requests.map(entry => entry.body)).toEqual(allowed.map(([method, path]) =>
    method !== "POST" ? undefined : path === root ? JSON.stringify({ paths: ["a.md"] }) : "{}"));
});

it("ends a device event stream that went silent, not one that keeps beating", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { run, deps, account } = setup();
    const { runCliAccount } = await import("../../../cli-account");
    expect(await run("login")).toBe(0);
    let push: ((text: string) => void) | undefined, aborted: AbortSignal | undefined;
    deps.send.mockImplementation(async (url, init) => {
      if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
      aborted = init.signal ?? undefined;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        push = text => controller.enqueue(new TextEncoder().encode(text));
        init.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
      } }), { status: 200 });
    });
    const device = { deviceId: randomUUID(), registrationId: randomUUID(), instanceId: randomUUID() };
    expect(await runCliAccount(["whoami", "--preview", preview], deps, async verified => {
      const reader = (await verified.deviceEvents(device, new AbortController().signal)).getReader();
      // Well past the 15 s opening bound: a beating stream stays open.
      for (let beat = 0; beat < 8; beat++) {
        const read = reader.read();
        push!(": beat\n\n");
        expect((await read).done).toBe(false);
        await vi.advanceTimersByTimeAsync(25_000);
      }
      expect(aborted!.aborted).toBe(false);
      const silent = expect(reader.read()).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(90_000);
      await silent;
      expect(aborted!.aborted).toBe(true);
      return 0;
    })).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("reaches only the paired-machine routes, with post()'s reply contract, the shared Retry-After and the login's session id", async () => {
  const { run, deps, account, session } = setup();
  const { runCliAccount } = await import("../../../cli-account");
  expect(await run("login")).toBe(0);
  const machine = randomUUID(), pairing = randomUUID();
  const sent: Array<[string, string, unknown]> = [];
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
    const path = new URL(url).pathname.replace(/^\/p\/[^/]+\/[^/]+/, ""), method = init.method ?? "GET";
    sent.push([method, path, init.body === undefined ? undefined : JSON.parse(String(init.body))]);
    if (path.endsWith("/redeem")) return Response.json({ pairing: true });
    if (path.endsWith("/session")) return Response.json({ error: { code: "rate_limited" } }, { status: 429, headers: { "retry-after": "60" } });
    if (path.endsWith("/registration")) return Response.json({ created: true }, { status: 201 });
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (path.endsWith("/confirm")) return new Response("<html>", { status: 502 });
    return Response.json({ machines: [] });
  });
  const replies: unknown[] = [];
  const refused: string[] = [];
  const outcome = await runCliAccount(["whoami", "--preview", preview], deps, async verified => {
    expect(verified.sessionId).toBe(session.sessionId);
    replies.push(await verified.deviceRequest("POST", "/v1/cloud-v2/device-pairings/redeem", { code: "zc-x" }));
    replies.push(await verified.deviceRequest("GET", `/v1/cloud-v2/device-pairings/${pairing}`));
    replies.push(await verified.deviceRequest("POST", `/v1/cloud-v2/device-pairings/${pairing}/nonce`, { nonce: "n" }));
    replies.push(await verified.deviceRequest("POST", `/v1/cloud-v2/device-pairings/${pairing}/confirm`, { signature: "s" }));
    replies.push(await verified.deviceRequest("DELETE", `/v1/cloud-v2/device-pairings/${pairing}`));
    replies.push(await verified.deviceRequest("GET", "/v1/cloud-v2/machines"));
    replies.push(await verified.deviceRequest("PUT", `/v1/cloud-v2/machines/${machine}/registration`, { requestId: machine }));
    replies.push(await verified.deviceRequest("POST", `/v1/cloud-v2/machines/${machine}/session`, { from: "a" }));
    replies.push(await verified.deviceRequest("DELETE", `/v1/cloud-v2/machines/${machine}`));
    for (const [method, path] of [["GET", "/v1/cloud-v2/device-pairings/redeem"], ["POST", "/v1/cloud-v2/machines"],
      ["DELETE", `/v1/cloud-v2/machines/${machine.toUpperCase()}`], ["GET", `/v1/cloud-v2/machines/${machine}/../../workspaces`],
      ["POST", `/v1/cloud-v2/device-pairings/${pairing}/confirm?x=1`], ["PUT", `/v1/cloud-v2/device-pairings/${pairing}/nonce`], ["PATCH", `/v1/cloud-v2/machines/${machine}`],
      ["GET", `/v1/cloud-v2/workspaces/${machine}/sync/grant`]] as const)
      await verified.deviceRequest(method as "GET", path).then(() => refused.push("sent " + path), () => refused.push("refused"));
    return 0;
  });
  expect(outcome).toBe(0);
  expect(refused.every(entry => entry === "refused")).toBe(true);
  expect(sent.map(([method, path]) => `${method} ${path}`)).toEqual([
    "POST /v1/cloud-v2/device-pairings/redeem", `GET /v1/cloud-v2/device-pairings/${pairing}`, `POST /v1/cloud-v2/device-pairings/${pairing}/nonce`,
    `POST /v1/cloud-v2/device-pairings/${pairing}/confirm`,
    `DELETE /v1/cloud-v2/device-pairings/${pairing}`, "GET /v1/cloud-v2/machines", `PUT /v1/cloud-v2/machines/${machine}/registration`,
    `POST /v1/cloud-v2/machines/${machine}/session`, `DELETE /v1/cloud-v2/machines/${machine}`]);
  // A body travels only with PUT and POST.
  expect(sent.filter(([method]) => method === "GET" || method === "DELETE").every(([, , body]) => body === undefined)).toBe(true);
  expect(replies).toEqual([
    { status: 200, data: { pairing: true } }, { status: 200, data: { machines: [] } }, { status: 200, data: { machines: [] } }, { status: 502, data: null },
    { status: 204, data: null }, { status: 200, data: { machines: [] } }, { status: 201, data: { created: true } },
    { status: 429, data: null, code: "rate_limited", retryAfter: 60_000 }, { status: 204, data: null }]);
});

it("lets host enrollment reach only its own routes, and no other request reach those", async () => {
  const { run, deps, account } = setup();
  const { runCliAccount } = await import("../../../cli-account");
  expect(await run("login")).toBe(0);
  const root = "/v1/remote-hosts/machines", one = `${root}/${randomUUID()}`, person = `${one}/people/${randomUUID()}`, sent: string[] = [];
  deps.send.mockImplementation(async (url, init) => {
    if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
    sent.push(`${init.method} ${new URL(url).pathname.replace(/^\/p\/[^/]+\/[^/]+/, "")} ${typeof init.body === "string" ? init.body : ""}`.trim());
    return init.method === "PUT" ? Response.json({ error: { code: "machine_trust_off" } }, { status: 409 })
      : init.method === "GET" || init.method === "POST" ? Response.json({ ok: true }, { status: init.method === "POST" ? 201 : 200 }) : new Response(null, { status: 204 });
  });
  const allowed = [["GET", one], ["POST", root], ["POST", `${one}/projects`], ["PUT", person], ["PATCH", one], ["DELETE", one], ["DELETE", person]] as const;
  const refused: string[] = [];
  expect(await runCliAccount(["whoami", "--preview", preview], deps, async verified => {
    const replies = [];
    for (const [method, path] of allowed) replies.push(await verified.machineRequest!(method, path, method === "GET" || method === "DELETE" ? undefined : { a: 1 }));
    expect(replies.map(reply => [reply.status, reply.code])).toEqual([[200, undefined], [201, undefined], [201, undefined], [409, "machine_trust_off"], [204, undefined], [204, undefined], [204, undefined]]);
    for (const [method, path] of [["GET", root], ["PUT", root], ["DELETE", root], ["POST", one], ["PUT", one], ["GET", person], ["PATCH", person], ["GET", `${one}/projects`],
      ["POST", `${one}/devices`], ["GET", `${one}/`], ["GET", `${one}?x=1`], ["DELETE", `${one}/people`], ["POST", "/v1/remote-hosts/directory"], ["GET", "/v1/cloud-v2/file-links"], ["toString", one]] as const)
      await verified.machineRequest!(method as "GET", path, {}).then(() => refused.push(`${method} ${path}`), () => {});
    for (const [method, path] of allowed) {
      await verified.fileLinkRequest!(method as "GET", path, {}).then(() => refused.push(`link ${path}`), () => {});
      await verified.deviceRequest(method as "GET", path, {}).then(() => refused.push(`device ${path}`), () => {});
    }
    return 0;
  })).toBe(0);
  expect(refused).toEqual([]);
  expect(sent).toEqual(allowed.map(([method, path]) => `${method} ${path}${method === "GET" || method === "DELETE" ? "" : ' {"a":1}'}`));
});
