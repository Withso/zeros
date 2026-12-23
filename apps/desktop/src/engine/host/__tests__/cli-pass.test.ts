// `zeros connect` and `zeros logout` on a paired computer whose sign-in ran out, against a Zeros that checks every signature.
import { createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { deviceMachineProofMessage } from "@zeros/protocol/device-commands";
import type { LocalCommandMacResult } from "@zeros/protocol/local-commands";
import { runCliAccount } from "../../../cli-account";
import { runMachineCli } from "../../../cli-device";
import { openMachineStore } from "../../../cli-machine-store";

const preview = "zd-1234abcd/12345678abcd", lease = "zd-1234abcd-12345678abcd", vault = ".zeros-cli-dev";
const onWindows = process.platform === "win32";
if (onWindows) vi.setConfig({ testTimeout: 120_000 });
const machineStore = onWindows
  ? { platform: "win32" as const, dpapi: (_method: "Protect" | "Unprotect", data: Buffer) => Buffer.from(data.map(byte => byte ^ 0x5a)) }
  : { platform: "linux" as const, exists: () => false };
const settle = (check: () => void) => vi.waitFor(check, { timeout: onWindows ? 90_000 : 10_000 });
const HOUR = 60 * 60_000, machineId = "66666666-6666-4666-8666-666666666666";
const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const REFUSED = "This CLI login ended. Run zeros login, then zeros connect again.";
const ENDED = /^This CLI login ended\. Linked workspaces can still run commands here until 2027-03-23\. To pair this computer again, run zeros login\.$/;

async function computer() {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "cli-pass-"));
  onTestFinished(() => rmSync(home, { force: true, recursive: true }));
  const account = randomUUID(), device = { deviceId: randomUUID(), registrationId: randomUUID(), instanceId: randomUUID() };
  let ahead = 0;
  const now = () => Date.now() + ahead, zerosNow = () => now() + zeros.clock;
  /** What Zeros and WorkOS hold. `ranOut`: nobody ended the sign-in, but its tokens count no more. */
  const zeros = { sessions: new Map([["session-1", "active"]]), ranOut: false, older: false, down: false, released: false, losing: false, clock: 0, silent: false, renewableUntil: "2027-03-23T10:00:00.000Z" };
  const tokens = new Map<string, string>(), passes = new Map<string, number>(), asked: string[] = [], calls: string[] = [], given: string[] = [];
  const results: Array<{ requestId: string; result: LocalCommandMacResult }> = [], requests = new Map<string, { state: string; notice: Record<string, unknown> }>();
  let publicKey = "", challenge = "", signedAt = 0, stream: { send(event: string, data: unknown): void; end(): void } | undefined;
  const refuse = (status: number, code: string) => Response.json({ error: { code } }, { status, headers: zeros.silent ? {} : { date: new Date(zerosNow()).toUTCString() } });
  const proven = (proof: Parameters<typeof deviceMachineProofMessage>[0], signature: unknown) => verify(null, deviceMachineProofMessage(proof),
    createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(publicKey, "base64url")]), format: "der", type: "spki" }), Buffer.from(String(signature), "base64url"));
  const send = async (url: string, init: RequestInit): Promise<Response> => {
    if (zeros.down) throw new TypeError("fetch failed");
    const path = new URL(url).pathname.replace(`/p/${preview}`, ""), body = init.body ? JSON.parse(String(init.body)) as Record<string, any> : {};
    if (path === "/v1/cloud-v2/machines/pass") {
      if (zeros.older) return refuse(401, "unauthorized");
      asked.push(body.action);
      expect(new Headers(init.headers).has("authorization")).toBe(false);
      if (body.machineId !== machineId || !proven({ action: body.action, machineId, sessionId: body.sessionId, at: body.at }, body.signature)) return refuse(403, "machine_proof_invalid");
      if (body.action === "end") { if (zeros.sessions.has(body.sessionId)) zeros.sessions.set(body.sessionId, "revoked"); return new Response(null, { status: 204 }); }
      if (zeros.released) return refuse(410, "machine_released");
      if (zeros.sessions.get(body.sessionId) !== "active") return refuse(403, "sign_in_required");
      if (Math.abs(Date.parse(body.at) - zerosNow()) > 300_000 || Date.parse(body.at) <= signedAt) return refuse(409, "machine_clock_wrong");
      signedAt = Date.parse(body.at);
      const pass = `zmp_${randomBytes(32).toString("base64url")}`;
      passes.set(pass, zerosNow() + HOUR); given.push(pass);
      if (zeros.losing) { zeros.losing = false; throw new TypeError("fetch failed"); }
      return Response.json({ pass, expiresAt: new Date(zerosNow() + HOUR).toISOString(), accountId: account, serverTime: new Date(zerosNow()).toISOString(), renewableUntil: zeros.renewableUntil });
    }
    const bearer = (new Headers(init.headers).get("authorization") ?? "").slice("Bearer ".length), pass = passes.get(bearer);
    const session = pass === undefined ? tokens.get(bearer) : "session-1";
    const live = session !== undefined && zeros.sessions.get(session) === "active" && (pass === undefined ? !zeros.ranOut || session !== "session-1" : pass > zerosNow());
    if (path === "/v1/auth/sessions/end-current") { if (!live) return refuse(401, "session_revoked"); zeros.sessions.set(session, "revoked"); return new Response(null, { status: 204 }); }
    if (!live) return refuse(401, "session_revoked");
    if (path === "/v1/me") return Response.json({ user: { id: account } });
    calls.push(`${pass === undefined ? "login" : "pass"} ${init.method} ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>")}`);
    if (path.endsWith("/approver-revocations")) return Response.json({ revoked: [] });
    if (path.endsWith("/challenge")) { challenge = randomBytes(32).toString("base64url"); return Response.json({ challenge, expiresAt: new Date(now() + 120_000).toISOString() }); }
    if (path.endsWith("/registration")) {
      if (!proven({ action: "register", userId: account, machineId, sessionId: "session-1", requestId: body.requestId, name: body.name, platform: body.platform,
        shell: body.shell, challenge }, body.signature)) return refuse(403, "machine_proof_invalid");
      return Response.json({ machineId, device: { ...device, name: body.name, capabilities: ["local-commands-v1", "local-commands-reason-v1", "device-liveness-v1"] },
        presence: { presenceRequired: true, reachableUntil: null }, heartbeatIntervalMs: 300_000 });
    }
    if (path.endsWith("/heartbeat")) return Response.json({ presenceRequired: true, reachableUntil: null });
    if (path.endsWith("/events")) return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      const own = { send: (event: string, data: unknown) => controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)),
        end() { if (stream === own) stream = undefined; try { controller.close(); } catch { /* closed */ } } };
      stream = own;
      own.send("ready", { deviceId: device.deviceId, heartbeatIntervalMs: 300_000, presence: { presenceRequired: true, reachableUntil: null } });
      init.signal?.addEventListener("abort", () => own.end(), { once: true });
    } }));
    const id = /requests\/([0-9a-f-]{36})/.exec(path)![1]!, request = requests.get(id)!;
    if (path.endsWith("/received")) return Response.json(request.notice);
    if (path.endsWith("/claim")) {
      if (!proven({ action: "claim", userId: account, machineId, sessionId: "session-1", ...device, requestId: id, decision: body.decision }, body.signature)) return refuse(403, "machine_proof_invalid");
      request.state = "claimed";
      return Response.json({ ...request.notice, state: "claimed", runDeadline: new Date(zerosNow() + 60_000).toISOString() });
    }
    if (path.endsWith("/result")) { results.push({ requestId: id, result: body.result }); request.state = "terminal"; return Response.json({ outcome: body.result.outcome }); }
    if (path.endsWith("/ack")) return new Response(null, { status: 204 });
    return Response.json({ requestId: id, state: "terminal", outcome: "cancelled" });
  };
  const fresh = (sessionId: string) => {
    const accessToken = randomUUID();
    tokens.set(accessToken, sessionId);
    return { providerSubject: "fixture", email: "tester@example.invalid", sessionId, accessToken, refreshToken: randomUUID(), expiresAt: now() + 5 * 60_000, name: null,
      clientKind: "desktop" as const, authenticationMethod: null };
  };
  const said: string[] = [], secret = vi.fn(async () => "synthetic phrase for tests");
  const signingIn = { sessionId: "session-1" };
  const deps = { home, secret, now, out: (line: string) => { said.push(line); }, wait: async () => undefined, machineStore, store: { platform: "linux" as const, exists: () => false },
    send: async (url: string, init: RequestInit) => url.endsWith("/authorize/device")
      ? Response.json({ device_code: randomUUID(), user_code: "ABCD-EFGH", verification_uri: "https://example.authkit.app/device", interval: 5, expires_in: 300 })
      : url.endsWith("/user_management/authenticate") ? Response.json({ fixture: true }) : send(url, init),
    client: { verifyIssuedSession: async () => fresh(signingIn.sessionId), refresh: async ({ expectedSessionId }: { expectedSessionId: string }) =>
      zeros.ranOut || zeros.sessions.get(expectedSessionId) !== "active" ? { status: "terminal" as const } : { status: "active" as const, session: fresh(expectedSessionId) } } };
  const cli = (command: string) => runCliAccount([command, "--preview", preview], deps as never);
  expect(await cli("login"), said.join("\n")).toBe(0);
  const store = openMachineStore(home, lease, machineStore);
  try {
    const created = await store.create();
    publicKey = created.record.publicKey;
    store.save({ ...created.record, machineId, boundSessionId: "session-1" });
  } finally { store.release(); }
  said.length = 0; secret.mockClear();

  const run = vi.fn<(input: { command: string }, signal: AbortSignal) => Promise<LocalCommandMacResult>>(async input =>
    ({ outcome: "completed", code: 0, stdout: `ran ${input.command}\n`, stderr: "" }));
  /** Runs `zeros connect` with a person at the terminal who says yes to everything. */
  const connect = () => {
    let type: ((chunk: string) => void) | undefined, stop!: () => void, clock = 0;
    const stopped = new Promise<void>(resolve => { stop = resolve; });
    const done = runMachineCli(["connect", "--preview", preview, "--name", "Build box"], { ...deps, platform: machineStore.platform, serve: { stopped, interrupt: () => stop(), run: run as never,
      terminal: { write: (text: string) => { if (text.startsWith("Run it?")) queueMicrotask(() => { clock += 300; type?.("y\r"); }); }, keys: (listener: (chunk: string) => void) => { type = listener; return () => { type = undefined; }; } },
      sleep: (ms: number) => new Promise(resolve => setTimeout(resolve, Math.min(ms, 20))), clock: () => clock } } as never);
    onTestFinished(async () => { stop(); await done; });
    return { done, stop };
  };
  const serving = (times = 1) => settle(() => expect(said.filter(line => line.startsWith("Serving commands on"))).toHaveLength(times));
  const ask = async (command: string) => {
    await settle(() => expect(stream).toBeDefined());
    const requestId = randomUUID(), notice = { requestId, state: "pending", workspace: { id: randomUUID(), name: "Payments", title: null }, chat: { id: "chat", title: "Fix login" },
      input: { command }, mac: "Build box", defaultMac: null, isDefaultTarget: false, createdAt: new Date(zerosNow()).toISOString(),
      approvalDeadline: new Date(zerosNow() + 120_000).toISOString(), runDeadline: null };
    requests.set(requestId, { state: "pending", notice });
    stream!.send("request", notice);
    return requestId;
  };
  /** What a server does with an open stream once its credential ended. */
  const cut = () => { stream?.send("revoked", { code: "session_revoked" }); stream?.end(); };
  return { home, zeros, said, secret, calls, asked, given, results, run, cli, connect, serving, ask, cut, signingIn, account, advance: (ms: number) => { ahead += ms; },
    /** The stored login alone goes away, as on a computer restored from a backup without it. */
    loseLogin() { for (const file of readdirSync(join(home, vault))) if (file.startsWith(lease) && !file.includes("machine") && !file.includes("commands")) renameSync(join(home, vault, file), join(home, file)); } };
}

it("goes on serving when the sign-in runs out, and finishes the command it was running once with its whole output", async () => {
  const c = await computer(), at = c.connect();
  await c.serving();
  let finish!: () => void;
  c.run.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ outcome: "completed", code: 0, stdout: "whole".repeat(1000), stderr: "" }); }));
  const first = await c.ask("make");
  await settle(() => expect(c.run).toHaveBeenCalledOnce());
  c.zeros.ranOut = true;
  c.cut();
  await settle(() => expect(c.said.filter(line => ENDED.test(line))).toHaveLength(1));
  finish();
  await settle(() => expect(c.results).toEqual([{ requestId: first, result: expect.objectContaining({ outcome: "completed", stdout: "whole".repeat(1000) }) }]));
  const second = await c.ask("make test");
  await settle(() => expect(c.results.map(entry => entry.requestId)).toEqual([first, second]));
  expect(c.run).toHaveBeenCalledTimes(2);
  // Not registered again: the workspaces' links and the running command hang on that registration.
  expect(c.calls.filter(call => call.endsWith("/registration"))).toEqual(["login PUT /v1/cloud-v2/machines/<id>/registration"]);
  expect(c.asked).toEqual(["pass"]);
  at.stop();
  expect(await at.done).toBe(0);
});

it.each(["ran out", "is gone from this computer"])("starts without a phrase or a person when the CLI login %s", async how => {
  const c = await computer();
  c.zeros.ranOut = true;
  if (how === "ran out") c.advance(HOUR); else c.loseLogin();
  const at = c.connect();
  await c.serving();
  const id = await c.ask("make test");
  await settle(() => expect(c.results).toEqual([{ requestId: id, result: expect.objectContaining({ stdout: "ran make test\n" }) }]));
  expect(c.secret).toHaveBeenCalledTimes(how === "ran out" ? 1 : 0);
  expect(c.said.filter(line => ENDED.test(line))).toHaveLength(1);
  expect(c.calls.every(call => call.startsWith("pass "))).toBe(true);
  at.stop();
  expect(await at.done).toBe(0);
});

it("asks for the next pass before one ends, keeps the old one while Zeros can't be reached, and asks again after a lost answer", async () => {
  const c = await computer();
  c.loseLogin();
  const at = c.connect();
  await c.serving();
  c.advance(HOUR - 30_000);
  c.zeros.losing = true;
  await c.ask("make");
  await settle(() => expect(c.results).toHaveLength(1));
  expect(c.given.length).toBeGreaterThanOrEqual(3);
  expect(c.said.filter(line => ENDED.test(line))).toHaveLength(1);
  // Past its hour with Zeros away: nothing ends, and it goes on once Zeros is back.
  c.zeros.down = true;
  c.advance(2 * HOUR);
  c.cut();
  await new Promise(resolve => setTimeout(resolve, 100));
  c.zeros.down = false;
  const again = await c.ask("make test");
  await settle(() => expect(c.results.at(-1)?.requestId).toBe(again));
  at.stop();
  expect(await at.done).toBe(0);
});

it.each([
  ["the person signed it out elsewhere", (c: Awaited<ReturnType<typeof computer>>) => { c.zeros.sessions.set("session-1", "revoked"); }, REFUSED],
  ["the pairing was removed", (c: Awaited<ReturnType<typeof computer>>) => { c.zeros.released = true; }, "This computer's pairing was removed in Zeros. Pair it again from a Cloud chat with a new code."],
  ["Zeros is older", (c: Awaited<ReturnType<typeof computer>>) => { c.zeros.older = true; }, REFUSED],
])("stops, and says what helps, when %s", async (_name, end, words) => {
  const c = await computer(), at = c.connect();
  await c.serving();
  c.zeros.ranOut = true;
  end(c);
  c.cut();
  expect(await at.done).toBe(1);
  expect(c.said.slice(-2)).toEqual([words, "Stopped serving commands."]);
  c.said.length = 0;
  expect(await c.connect().done).toBe(1);
  expect(c.said).toEqual([words]);
  expect(c.said.some(line => ENDED.test(line))).toBe(false);
});

it.each([-3, 3])("serves on a computer whose clock is %s hours wrong, also when that is corrected meanwhile", async hours => {
  const c = await computer();
  c.loseLogin();
  c.zeros.clock = -hours * HOUR;
  const at = c.connect();
  await c.serving();
  const first = await c.ask("make");
  await settle(() => expect(c.results.map(entry => entry.requestId)).toEqual([first]));
  // The clock is set right, and the pass runs out.
  c.zeros.clock = 0;
  c.advance(-hours * HOUR + HOUR);
  c.cut();
  const next = await c.ask("make test");
  await settle(() => expect(c.results.map(entry => entry.requestId)).toEqual([first, next]));
  expect(c.said.some(line => line.includes("clock"))).toBe(false);
  at.stop();
  expect(await at.done).toBe(0);
});

it("says that the clock is wrong, or that Zeros is away, and starts nothing", async () => {
  const c = await computer();
  c.loseLogin();
  c.zeros.down = true;
  expect(await c.connect().done).toBe(1);
  c.zeros.down = false;
  c.zeros.clock = HOUR;
  c.zeros.silent = true;
  expect(await c.connect().done).toBe(1);
  expect(c.said).toEqual(["Zeros sign-in is temporarily unavailable. Retry shortly.", "This computer's clock is wrong. Correct it, then try again."]);
});

it("says to sign in on a computer that was never paired", async () => {
  const c = await computer();
  c.loseLogin();
  const store = openMachineStore(c.home, lease, machineStore);
  try { store.forget(); } finally { store.release(); }
  expect(await c.connect().done).toBe(1);
  expect(c.said).toEqual(["Signed out. Run zeros login first."]);
  expect(c.asked).toEqual([]);
});

it("ends the pairing's sign-in at zeros logout: after it ran out, and with another one signed in", async () => {
  for (const how of ["still there", "gone", "another"]) {
    const c = await computer();
    c.zeros.ranOut = true;
    if (how !== "still there") c.loseLogin();
    if (how === "another") {
      c.zeros.sessions.set("session-2", "active");
      c.signingIn.sessionId = "session-2";
      expect(await c.cli("login")).toBe(0);
      c.said.length = 0;
    }
    c.advance(how === "still there" ? HOUR : 0);
    expect([how, await c.cli("logout"), c.said]).toEqual([how, 0, ["Signed out of Zeros Dev."]]);
    expect([...c.zeros.sessions.values()].every(state => state === "revoked")).toBe(true);
    c.said.length = 0;
    expect(await c.connect().done).toBe(1);
    expect(c.said).toEqual([REFUSED]);
  }
}, onWindows ? 240_000 : 20_000);

it("keeps the CLI login when Zeros can't confirm that the pairing's sign-in ended", async () => {
  const c = await computer();
  c.zeros.down = true;
  expect(await c.cli("logout")).toBe(1);
  expect(c.said).toEqual(["Could not confirm sign-out. Retry logout."]);
  c.zeros.down = false;
  c.said.length = 0;
  expect(await c.cli("whoami")).toBe(0);
  expect(await c.cli("logout")).toBe(0);
  c.loseLogin();
  c.zeros.down = true;
  expect(await c.cli("logout")).toBe(1);
  expect(c.said.at(-1)).toBe("Could not confirm sign-out. Retry logout.");
});

it("signs out of an older Zeros as before", async () => {
  const c = await computer();
  c.zeros.older = true;
  expect(await c.cli("logout")).toBe(0);
  expect(c.zeros.sessions.get("session-1")).toBe("revoked");
});

it("stops zeros connect at once when somebody runs zeros logout beside it", async () => {
  const c = await computer();
  c.loseLogin();
  const at = c.connect();
  await c.serving();
  expect(await c.cli("logout")).toBe(0);
  c.cut();
  expect(await at.done).toBe(1);
  expect(c.said.slice(-2)).toEqual([REFUSED, "Stopped serving commands."]);
});
