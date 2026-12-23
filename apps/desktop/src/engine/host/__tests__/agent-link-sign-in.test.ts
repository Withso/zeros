// A link sign-in runs the provider's own login on the host with no terminal:
// the login gives a link and code a controller shows, and the host checks for
// an account once it ends. These drive a stand-in Codex app-server speaking
// its JSON-RPC, and the real pinned Codex against a synthetic issuer; no
// request reaches a provider.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RemoteAgentSignInStateSchema, type RemoteAgentSignIn, type RemoteAgentSignInOutcome, type RemoteAgentSignInState, type RemoteAgentsList,
} from "@zeros/protocol/remote-agents";
import { resolveCodexBinary } from "../../agents/adapters/codex/binary-resolver";
import type { HostSignInTarget } from "../agent-inventory";
import { codexDeviceCode, cursorSdkLogin, type LinkDriver } from "../agent-link-sign-in";
import { HostSignIns, type SignInInventory, type SignInPty } from "../agent-sign-in";
import type { HostLinkSignInProvider } from "../operation-params";
import type { HostTerminalScope } from "../terminals";

const scope = (controllerId: string): HostTerminalScope => ({ controllerId, grantEpoch: 1, workspaceId: "ws-1", bindingGeneration: 1 });
const ME = scope("controller-me");
const OTHER = scope("controller-other");
const CODEX_LINK = { provider: "codex", url: "https://auth.openai.com/codex/device", code: "ABCD-1234" } as const;

/** A Codex app-server that answers a device-code login, finishing once `approve` appears in its CODEX_HOME. */
const FAKE_APP_SERVER = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const home = process.env.CODEX_HOME;
const mode = process.env.FAKE_CODEX_MODE;
const log = line => fs.appendFileSync(path.join(home, "calls.log"), line + "\n");
log("argv " + process.argv.slice(2).join(" "));
log("cwd " + process.cwd());
log("env " + Object.keys(process.env).sort().join(","));
const send = message => process.stdout.write(JSON.stringify(message) + "\n");
const LOGIN = "11111111-2222-4333-8444-555555555555";
process.on("SIGTERM", () => { log("terminated"); process.exit(0); });
let buffer = "";
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
    const message = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    log("method " + message.method);
    if (message.method === "initialize") send({ id: message.id, result: {} });
    if (message.method === "account/login/cancel") send({ id: message.id, result: { status: "canceled" } });
    if (message.method !== "account/login/start") continue;
    if (mode === "refuse") {
      send({ id: message.id, error: { code: -32600, message: "device code login is not enabled for this Codex server. Use the browser login or verify the server URL." } });
      continue;
    }
    if (mode === "exit") process.exit(3);
    if (mode === "early") send({ method: "account/login/completed", params: { loginId: LOGIN, success: false, error: "device auth failed with status 403 Forbidden" } });
    const verificationUrl = mode === "elsewhere" ? "https://example.invalid/codex/device" : "https://auth.openai.com/codex/device";
    send({ id: message.id, result: { type: "chatgptDeviceCode", loginId: LOGIN, verificationUrl, userCode: "ABCD-1234" } });
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(home, "approve"))) return;
      clearInterval(timer);
      fs.writeFileSync(path.join(home, "auth.json"), "{}");
      send({ method: "account/login/completed", params: { loginId: LOGIN, success: true, error: null } });
    }, 20);
  }
});
`;

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function folder(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An inventory whose Codex is signed in once its CODEX_HOME holds a login, and whose Cursor once its SDK store does. */
function inventory(target: HostSignInTarget) {
  const recorded: Array<{ provider: string; outcome: RemoteAgentSignInOutcome }> = [];
  const { provider } = target.runtime;
  const login = provider === "cursor" ? join(target.homes.HOME!, ".cursor", "sdk", "auth.json") : join(target.homes.CODEX_HOME!, "auth.json");
  const value: SignInInventory = {
    list: async () => ({
      checkedAt: 0,
      agents: [{
        provider, installed: null, runtime: null, allowed: true, unavailable: [],
        signIn: (existsSync(login) ? provider === "cursor" ? "configured" : "signed-in" : provider === "cursor" ? "not-configured" : "signed-out") as RemoteAgentSignIn,
      }],
    }) as RemoteAgentsList,
    signInTarget: wanted => wanted === provider ? target : undefined,
    invalidate: () => {},
    recordSignIn: (provider, outcome) => { recorded.push({ provider, outcome }); },
  };
  return { value, recorded };
}

function fakeCodex(mode = "ok") {
  const bin = folder("zeros-link-bin-");
  const home = folder("zeros-link-home-");
  const script = join(bin, "codex.js");
  writeFileSync(script, FAKE_APP_SERVER);
  const target: HostSignInTarget = {
    runtime: { provider: "codex", source: "installed", executable: script, sha256: "0".repeat(64), version: "0.175.0",
      interpreter: { executable: process.execPath, sha256: "1".repeat(64) } },
    path: "/usr/bin:/bin", homes: { HOME: home, CODEX_HOME: home, FAKE_CODEX_MODE: mode },
  };
  const calls = () => existsSync(join(home, "calls.log")) ? readFileSync(join(home, "calls.log"), "utf8").trim().split("\n") : [];
  return { target, home, calls, approve: () => writeFileSync(join(home, "approve"), "") };
}

function registry(target: HostSignInTarget, options: { platform?: NodeJS.Platform; links?: Partial<Record<HostLinkSignInProvider, LinkDriver>>;
  verify?: (file: { executable: string; sha256: string }) => void; spawn?: () => SignInPty } = {}) {
  const fake = inventory(target);
  const log: string[] = [];
  const signIns = new HostSignIns(fake.value, {
    platform: options.platform ?? "linux", verify: options.verify ?? (() => {}), links: options.links, now: () => 1_000,
    log: line => log.push(line), ...(options.spawn ? { spawn: options.spawn } : {}),
  });
  cleanups.push(() => { void signIns.stop(); });
  return { signIns, log, recorded: fake.recorded };
}

async function until(state: () => RemoteAgentSignInState, wanted: RemoteAgentSignInState["state"], ms = 10_000): Promise<RemoteAgentSignInState> {
  const deadline = Date.now() + ms;
  for (;;) {
    const current = state();
    if (current.state === wanted) return current;
    if (Date.now() > deadline) throw new Error(`still ${JSON.stringify(current)}, not ${wanted}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

const started = (value: Awaited<ReturnType<HostSignIns["openLink"]>>) => {
  if (!value || value === "busy") throw new Error(`not started: ${String(value)}`);
  return value;
};

describe("link sign-ins", () => {
  it("gives the person Codex's own link and code, then reports the account the host's check finds", async () => {
    vi.stubEnv("ZEROS_TEST_PRIVATE_VALUE", "ambient");
    const codex = fakeCodex();
    const { signIns, recorded, log } = registry(codex.target);
    const { signInId, expiresAt } = started(await signIns.openLink(ME, "codex", () => true));
    expect(expiresAt).toBe(1_000 + 10 * 60_000);
    const state = () => signIns.linkState(ME, signInId);
    const waiting = await until(state, "waiting");
    expect(waiting).toEqual({ state: "waiting", expiresAt, link: CODEX_LINK });
    expect(RemoteAgentSignInStateSchema.parse(waiting)).toEqual(waiting);
    // Another controller is told nothing of it.
    expect(signIns.linkState(OTHER, signInId)).toEqual({ state: "ended", outcome: null });

    codex.approve();
    expect(await until(state, "ended")).toEqual({ state: "ended", outcome: "signed-in" });
    expect(recorded).toEqual([{ provider: "codex", outcome: "signed-in" }]);
    // The provider's app-server, in a private folder, with the sign-in environment alone.
    const calls = codex.calls();
    expect(calls).toContain("argv app-server");
    expect(calls).toEqual(expect.arrayContaining(["method initialize", "method initialized", "method account/login/start"]));
    const cwd = calls.find(line => line.startsWith("cwd "))!.slice(4);
    expect(cwd).toMatch(/[\\/]private[\\/]sign-in-/);
    expect(existsSync(cwd)).toBe(false);
    const env = calls.find(line => line.startsWith("env "))!.slice(4).split(",");
    expect(env).toContain("BROWSER");
    expect(env).not.toContain("ZEROS_TEST_PRIVATE_VALUE");
    // The host log names the provider, the controller and the outcome; never the code.
    expect(log).toEqual(["Host sign-in started: codex, controller controller-me, link", "Host sign-in ended: codex, controller controller-me, signed-in"]);
    expect(log.join("\n")).not.toContain("ABCD-1234");
  }, 30_000);

  it("names Codex's refusal of device-code sign-in, and never shows a link it didn't pin", async () => {
    for (const [mode, outcome] of [["refuse", "device-code-unavailable"], ["early", "device-code-unavailable"], ["elsewhere", "signed-out"], ["exit", "signed-out"]] as const) {
      const codex = fakeCodex(mode);
      const { signIns, recorded } = registry(codex.target);
      const { signInId } = started(await signIns.openLink(ME, "codex", () => true));
      const seen: string[] = [];
      const state = () => {
        const current = signIns.linkState(ME, signInId);
        seen.push(current.state);
        return current;
      };
      expect(await until(state, "ended"), mode).toEqual({ state: "ended", outcome });
      expect(seen, mode).not.toContain("waiting");
      expect(recorded, mode).toEqual([{ provider: "codex", outcome }]);
    }
  }, 60_000);

  it("is the controller's own to cancel, and asks Codex to retire its login first", async () => {
    const codex = fakeCodex();
    const { signIns, recorded } = registry(codex.target);
    const { signInId } = started(await signIns.openLink(ME, "codex", () => true));
    const state = () => signIns.linkState(ME, signInId);
    await until(state, "waiting");
    expect(signIns.cancelLink(OTHER, signInId)).toBe(false);
    expect(signIns.cancelLink(ME, "00000000-0000-4000-8000-000000000000")).toBe(false);
    expect(signIns.cancelLink(ME, signInId)).toBe(true);
    expect(await until(state, "ended")).toEqual({ state: "ended", outcome: "signed-out" });
    expect(codex.calls()).toContain("method account/login/cancel");
    expect(signIns.cancelLink(ME, signInId)).toBe(false);
    expect(recorded).toEqual([{ provider: "codex", outcome: "signed-out" }]);
  }, 30_000);

  it("starts a new one for the same controller while the one it cancelled is still ending", async () => {
    const codex = fakeCodex();
    const { signIns, recorded } = registry(codex.target);
    const first = started(await signIns.openLink(ME, "codex", () => true));
    await until(() => signIns.linkState(ME, first.signInId), "waiting");
    expect(signIns.cancelLink(ME, first.signInId)).toBe(true);
    // Its code is gone at once, and nobody is told it still runs.
    expect(signIns.linkState(ME, first.signInId)).toEqual({ state: "checking" });
    expect(signIns.runningFor(ME, "codex")).toBeNull();
    const [next, elsewhere] = await Promise.all([signIns.openLink(ME, "codex", () => true), signIns.openLink(OTHER, "codex", () => true)]);
    expect(elsewhere).toBe("busy");
    expect(started(next).signInId).not.toBe(first.signInId);
    await until(() => signIns.linkState(ME, started(next).signInId), "waiting");
    codex.approve();
    expect(await until(() => signIns.linkState(ME, started(next).signInId), "ended")).toEqual({ state: "ended", outcome: "signed-in" });
    expect(recorded.map(({ outcome }) => outcome)).toEqual(["signed-out", "signed-in"]);
  }, 30_000);

  it("starts a new one after one that was closed before it had an id", async () => {
    const codex = fakeCodex();
    const { signIns } = registry(codex.target);
    const first = signIns.openLink(ME, "codex", () => true), next = signIns.openLink(ME, "codex", () => true);
    expect(await signIns.openLink(OTHER, "codex", () => true)).toBe("busy");
    expect(signIns.cancelLink(ME, started(await first).signInId)).toBe(true);
    const { signInId } = started(await next);
    await until(() => signIns.linkState(ME, signInId), "waiting");
  }, 30_000);

  it("runs one sign-in per provider, a terminal or a link, and gives its controller the same one again", async () => {
    const codex = fakeCodex();
    const pty: SignInPty = { write() {}, resize() {}, kill() {}, onData() {}, onExit() {} };
    const { signIns } = registry(codex.target, { spawn: () => pty });
    const first = started(await signIns.openLink(ME, "codex", () => true));
    expect(await signIns.openLink(ME, "codex", () => true)).toEqual(first);
    expect(await signIns.openLink(OTHER, "codex", () => true)).toBe("busy");
    expect(await signIns.open(ME, "codex", { cols: 80, rows: 24 }, () => true)).toBe("busy");
    expect(signIns.cancelLink(ME, first.signInId)).toBe(true);
    await until(() => signIns.linkState(ME, first.signInId), "ended");
    const second = started(await signIns.openLink(OTHER, "codex", () => true));
    expect(second.signInId).not.toBe(first.signInId);
    // The ended one still answers its own controller.
    expect(signIns.linkState(ME, first.signInId)).toEqual({ state: "ended", outcome: "signed-out" });
  }, 30_000);

  it("ends when the controller's access does, and when the host stops", async () => {
    const codex = fakeCodex();
    const { signIns } = registry(codex.target);
    let allowed = true;
    const one = started(await signIns.openLink(ME, "codex", () => allowed));
    await until(() => signIns.linkState(ME, one.signInId), "waiting");
    allowed = false;
    expect(await until(() => signIns.linkState(ME, one.signInId), "ended")).toEqual({ state: "ended", outcome: "signed-out" });

    const two = started(await signIns.openLink(ME, "codex", () => true));
    await until(() => signIns.linkState(ME, two.signInId), "waiting");
    await signIns.stop();
    expect(signIns.linkState(ME, two.signInId)).toEqual({ state: "ended", outcome: null });
    // Windows ends a program without telling it first.
    if (process.platform !== "win32") expect(codex.calls().filter(line => line === "terminated")).toHaveLength(2);
    expect(await signIns.openLink(ME, "codex", () => true)).toBeNull();
  }, 30_000);

  it("starts nothing without access, on Windows, or when the runtime fails its check", async () => {
    const codex = fakeCodex();
    expect(await registry(codex.target).signIns.openLink(ME, "codex", () => false)).toBeNull();
    expect(await registry(codex.target, { platform: "win32" }).signIns.openLink(ME, "codex", () => true)).toBeNull();
    const refused = registry(codex.target, { verify: () => { throw new Error("changed"); } });
    expect(await refused.signIns.openLink(ME, "codex", () => true)).toBeNull();
    expect(codex.calls()).toEqual([]);
    // The provider is free for the next one.
    const ok = registry(codex.target);
    expect(started(await ok.signIns.openLink(ME, "codex", () => true)).signInId).toMatch(/^[0-9a-f-]{36}$/);
  }, 30_000);
});

const CHALLENGE = "Zc0-_Zc0-_Zc0-_Zc0-_Zc0-_Zc0-_Zc0-_Zc0-_Zc0";
const LOGIN_ID = "0b6f3a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const CURSOR_LINK = { provider: "cursor", url: `https://cursor.com/loginDeepControl?challenge=${CHALLENGE}&uuid=${LOGIN_ID}&mode=login&redirectTarget=sdk` } as const;

/**
 * A Cursor SDK entry whose `Cursor.auth.login` gives a link at the website it
 * is pointed at, and saves a login as the SDK does once `approve` appears in
 * its HOME. It also prints the link to stderr, which the host must not read.
 */
const FAKE_CURSOR_SDK = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const home = process.env.HOME;
const mode = process.env.FAKE_CURSOR_MODE;
const log = line => fs.appendFileSync(path.join(home, "calls.log"), line + "\n");
log("argv " + process.argv.slice(1).join(" "));
log("execArgv " + process.execArgv.filter(arg => arg !== "-e" && !arg.includes("Cursor.auth.login")).join(" "));
log("cwd " + process.cwd());
log("env " + Object.keys(process.env).sort().join(","));
exports.Cursor = { auth: { login: options => new Promise((resolve, reject) => {
  log("options " + JSON.stringify({ ...options, signal: !!options.signal, onLoginUrl: typeof options.onLoginUrl }));
  const site = process.env.CURSOR_WEBSITE_URL || "https://cursor.com";
  const link = mode === "elsewhere" ? "https://example.invalid/loginDeepControl?challenge=${CHALLENGE}&uuid=${LOGIN_ID}&mode=login&redirectTarget=sdk"
    : site + "/loginDeepControl?challenge=${CHALLENGE}&uuid=${LOGIN_ID}&mode=login&redirectTarget=" + (mode === "cli" ? "cli" : "sdk") + (mode === "extra" ? "&next=x" : "");
  if (mode === "exit") process.exit(3);
  process.stderr.write("Open " + link + "\n");
  if (mode === "long") process.stdout.write("x".repeat(5000));
  else options.onLoginUrl(link);
  options.signal.addEventListener("abort", () => { log("aborted"); reject(new Error("Login was cancelled.")); });
  const timer = setInterval(() => {
    if (!fs.existsSync(path.join(home, "approve"))) return;
    clearInterval(timer);
    fs.mkdirSync(path.join(home, ".cursor", "sdk"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cursor", "sdk", "auth.json"), JSON.stringify({ version: 1, backendUrl: "https://api2.cursor.sh", apiKey: "synthetic-test-only", createdAtMs: 1 }));
    resolve({ apiKey: "synthetic-test-only", apiKeyExpiresAtMs: 2 });
  }, 20);
}) } };
`;

function fakeCursor(mode = "ok") {
  const pkg = folder("zeros-link-cursor-pkg-");
  const home = folder("zeros-link-cursor-home-");
  const entry = join(pkg, "cursor.cjs");
  writeFileSync(entry, FAKE_CURSOR_SDK);
  const target: HostSignInTarget = {
    runtime: { provider: "cursor", source: "packaged", executable: entry, sha256: "2".repeat(64), version: null },
    path: "/usr/bin:/bin", homes: { HOME: home, FAKE_CURSOR_MODE: mode },
  };
  const calls = () => existsSync(join(home, "calls.log")) ? readFileSync(join(home, "calls.log"), "utf8").trim().split("\n") : [];
  return { target, home, entry, calls, approve: () => writeFileSync(join(home, "approve"), "") };
}

describe.skipIf(process.platform === "win32")("Cursor link sign-ins", () => {
  it("gives the person Cursor's own link alone, keeps it out of every log line, and reports the login its SDK saved", async () => {
    vi.stubEnv("ZEROS_TEST_PRIVATE_VALUE", "ambient");
    vi.stubEnv("CURSOR_API_KEY", "must-not-be-inherited");
    const cursor = fakeCursor();
    const verified: string[] = [];
    const { signIns, recorded, log } = registry(cursor.target, { verify: file => { verified.push(file.executable); } });
    const { signInId } = started(await signIns.openLink(ME, "cursor", () => true));
    const state = () => signIns.linkState(ME, signInId);
    const waiting = await until(state, "waiting");
    expect(waiting).toEqual({ state: "waiting", expiresAt: 1_000 + 10 * 60_000, link: CURSOR_LINK });
    expect(RemoteAgentSignInStateSchema.parse(waiting)).toEqual(waiting);
    expect(signIns.linkState(OTHER, signInId)).toEqual({ state: "ended", outcome: null });
    // The pinned SDK entry, checked again just before it ran.
    expect(verified).toEqual([cursor.entry]);

    cursor.approve();
    expect(await until(state, "ended")).toEqual({ state: "ended", outcome: "signed-in" });
    expect(recorded).toEqual([{ provider: "cursor", outcome: "signed-in" }]);
    const calls = cursor.calls();
    // The SDK's own login under the host's Node, kept out of the account's global modules, with no browser here.
    expect(calls).toContain(`argv ${cursor.entry}`);
    expect(calls).toContain("execArgv --no-global-search-paths");
    expect(JSON.parse(calls.find(line => line.startsWith("options "))!.slice(8)))
      .toEqual({ openBrowser: false, signal: true, apiKeyName: "Zeros host", onLoginUrl: "function" });
    const cwd = calls.find(line => line.startsWith("cwd "))!.slice(4);
    expect(cwd).toMatch(/[\\/]private[\\/]sign-in-/);
    expect(existsSync(cwd)).toBe(false);
    const env = calls.find(line => line.startsWith("env "))!.slice(4).split(",");
    expect(env).toEqual(expect.arrayContaining(["HOME", "PATH", "BROWSER"]));
    for (const name of ["ZEROS_TEST_PRIVATE_VALUE", "CURSOR_API_KEY", "CURSOR_WEBSITE_URL", "CURSOR_BACKEND_URL"]) expect(env).not.toContain(name);
    // The link is the secret: its challenge and id reach no log line, and it is dropped once the login is over.
    expect(log).toEqual(["Host sign-in started: cursor, controller controller-me, link", "Host sign-in ended: cursor, controller controller-me, signed-in"]);
    for (const secret of [CHALLENGE, LOGIN_ID]) expect(log.join("\n")).not.toContain(secret);
    expect(JSON.stringify(state())).not.toContain(CHALLENGE);
  }, 30_000);

  it("never shows a link that isn't Cursor's own, and ends that login", async () => {
    for (const mode of ["elsewhere", "extra", "cli", "long", "exit"]) {
      const cursor = fakeCursor(mode);
      const { signIns, recorded, log } = registry(cursor.target);
      const { signInId } = started(await signIns.openLink(ME, "cursor", () => true));
      const seen: string[] = [];
      const state = () => {
        const current = signIns.linkState(ME, signInId);
        seen.push(current.state);
        return current;
      };
      expect(await until(state, "ended"), mode).toEqual({ state: "ended", outcome: "signed-out" });
      expect(seen, mode).not.toContain("waiting");
      expect(recorded, mode).toEqual([{ provider: "cursor", outcome: "signed-out" }]);
      if (mode !== "long" && mode !== "exit") expect(cursor.calls(), mode).toContain("aborted");
      for (const secret of [CHALLENGE, LOGIN_ID]) expect(log.join("\n"), mode).not.toContain(secret);
    }
  }, 60_000);

  it("is the controller's own to cancel, which gives the SDK's login up and saves nothing", async () => {
    const cursor = fakeCursor();
    const { signIns, recorded } = registry(cursor.target);
    const { signInId } = started(await signIns.openLink(ME, "cursor", () => true));
    const state = () => signIns.linkState(ME, signInId);
    await until(state, "waiting");
    expect(signIns.cancelLink(OTHER, signInId)).toBe(false);
    expect(signIns.cancelLink(ME, signInId)).toBe(true);
    expect(await until(state, "ended")).toEqual({ state: "ended", outcome: "signed-out" });
    expect(cursor.calls()).toContain("aborted");
    expect(existsSync(join(cursor.home, ".cursor"))).toBe(false);
    expect(recorded).toEqual([{ provider: "cursor", outcome: "signed-out" }]);
  }, 30_000);

  it("starts nothing when its SDK entry fails its check", async () => {
    const cursor = fakeCursor();
    const refused = registry(cursor.target, { verify: () => { throw new Error("changed"); } });
    expect(await refused.signIns.openLink(ME, "cursor", () => true)).toBeNull();
    expect(cursor.calls()).toEqual([]);
  });
});

const cursorSdk = (() => { try { return require.resolve("@cursor/sdk"); } catch { return null; } })();

/** A synthetic Cursor backend whose login is never finished: it answers every poll with "not yet". */
async function cursorBackend(): Promise<{ url: string; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url?.split("?")[0]}`);
    request.resume();
    response.statusCode = 404;
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

describe.skipIf(!cursorSdk || process.platform === "win32")("link sign-ins with the installed Cursor SDK", () => {
  it("answers its login as Cursor's own link, and gives the login up on cancel", async () => {
    const backend = await cursorBackend();
    const home = folder("zeros-link-cursor-sdk-");
    const target: HostSignInTarget = {
      runtime: { provider: "cursor", source: "packaged", executable: cursorSdk!, sha256: "2".repeat(64), version: null },
      path: "/usr/bin:/bin", homes: { HOME: home, HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1" },
    };
    const { signIns, recorded, log } = registry(target, { links: { cursor: cursorSdkLogin({ website: "http://127.0.0.1:9", backend: backend.url }) } });
    const { signInId } = started(await signIns.openLink(ME, "cursor", () => true));
    const state = () => signIns.linkState(ME, signInId);
    const waiting = await until(state, "waiting", 20_000);
    expect(RemoteAgentSignInStateSchema.parse(waiting)).toMatchObject({ link: { provider: "cursor" } });
    const url = new URL((waiting as Extract<RemoteAgentSignInState, { state: "waiting" }>).link.url);
    expect(url.origin + url.pathname).toBe("https://cursor.com/loginDeepControl");
    await vi.waitFor(() => expect(backend.requests).toContain("POST /auth/poll"), { timeout: 10_000 });
    expect(signIns.cancelLink(ME, signInId)).toBe(true);
    expect(await until(state, "ended", 20_000)).toEqual({ state: "ended", outcome: "signed-out" });
    const polled = backend.requests.length;
    await new Promise(resolve => setTimeout(resolve, 2_500));
    expect(backend.requests.length).toBe(polled);
    expect(existsSync(join(home, ".cursor", "sdk", "auth.json"))).toBe(false);
    for (const secret of [url.searchParams.get("challenge")!, url.searchParams.get("uuid")!]) expect(log.join("\n")).not.toContain(secret);
    expect(recorded).toEqual([{ provider: "cursor", outcome: "signed-out" }]);
  }, 60_000);
});

const binary = await resolveCodexBinary({});
const live = process.env.CODEX_TEST !== "0" && binary.source !== "fallback" && existsSync(binary.path) && process.platform !== "win32";

/** A synthetic Codex issuer: a device code, then the outcome `token` names. */
async function issuer(token: "pending" | "refused" | "disabled"): Promise<{ url: string; requests: string[]; server: Server }> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.setHeader("content-type", "application/json");
    if (request.url?.endsWith("/deviceauth/usercode")) {
      response.statusCode = token === "disabled" ? 404 : 200;
      response.end(token === "disabled" ? "{}" : JSON.stringify({ device_auth_id: "device-fixture", user_code: "ABCD-1234", interval: "1" }));
      return;
    }
    // 403 is Codex's "not yet"; any other failure ends its login.
    response.statusCode = request.url?.endsWith("/deviceauth/token") && token === "pending" ? 403 : 500;
    response.end("{}");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, server };
}

describe.skipIf(!live)("link sign-ins with the pinned Codex", () => {
  const target = (home: string): HostSignInTarget => ({
    // The bundled `codex` is a Node script, pinned with its interpreter as an installed one is.
    runtime: { provider: "codex", source: "installed", executable: binary.path, sha256: "0".repeat(64), version: "0.175.0",
      ...(binary.path.endsWith(".js") ? { interpreter: { executable: process.execPath, sha256: "1".repeat(64) } } : {}) },
    // Nothing but the synthetic issuer is reachable.
    path: "/usr/bin:/bin", homes: { HOME: home, CODEX_HOME: home, HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1" },
  });

  it("answers its device code as Codex's own link, and retires the login on cancel", async () => {
    const synthetic = await issuer("pending");
    const home = folder("zeros-link-codex-");
    const { signIns, recorded } = registry(target(home), { links: { codex: codexDeviceCode({ issuer: synthetic.url }) } });
    const { signInId } = started(await signIns.openLink(ME, "codex", () => true));
    const state = () => signIns.linkState(ME, signInId);
    expect(await until(state, "waiting", 20_000)).toMatchObject({ link: CODEX_LINK });
    expect(synthetic.requests).toContain("POST /api/accounts/deviceauth/usercode");
    expect(signIns.cancelLink(ME, signInId)).toBe(true);
    expect(await until(state, "ended", 20_000)).toEqual({ state: "ended", outcome: "signed-out" });
    const polled = synthetic.requests.length;
    await new Promise(resolve => setTimeout(resolve, 2_500));
    expect(synthetic.requests.length).toBe(polled);
    expect(recorded).toEqual([{ provider: "codex", outcome: "signed-out" }]);
  }, 60_000);

  it("names a refused device code, before a link or after it", async () => {
    for (const token of ["disabled", "refused"] as const) {
      const synthetic = await issuer(token);
      const home = folder("zeros-link-codex-");
      const { signIns } = registry(target(home), { links: { codex: codexDeviceCode({ issuer: synthetic.url }) } });
      const { signInId } = started(await signIns.openLink(ME, "codex", () => true));
      expect(await until(() => signIns.linkState(ME, signInId), "ended", 30_000), token)
        .toEqual({ state: "ended", outcome: "device-code-unavailable" });
    }
  }, 90_000);
});
