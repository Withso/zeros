import { spawn } from "node:child_process";
import fs, { existsSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { githubAuthorization } from "../dev-acceptance/external-links.cjs";
import { listenOnSocket } from "../dev-acceptance/hook-socket.cjs";

const state = `zgf_${"a".repeat(43)}`;
function start(overrides: Record<string, string | null> = {}) {
  const url = new URL("https://github.com/login/oauth/authorize");
  const params: Record<string, string | null> = {
    client_id: "Iv23li5iwHG6KPy64fvh",
    redirect_uri: "https://dev-api.zeros.build/v1/github/oauth/callback",
    state,
    code_challenge: "b".repeat(43),
    code_challenge_method: "S256",
    login: "zeros-dev-tester-1",
    prompt: "select_account",
    ...overrides,
  };
  for (const [key, value] of Object.entries(params)) if (value !== null) url.searchParams.set(key, value);
  return url.href;
}

it("holds only the Dev broker's GitHub OAuth start", () => {
  expect(githubAuthorization(start())).toBe(start());
  for (const link of [
    start({ redirect_uri: "https://api.zeros.build/v1/github/oauth/callback" }),
    start({ redirect_uri: null }),
    start({ state: "zeros-dev.state" }),
    start({ state: null }),
    start({ client_id: "" }),
    start({ client_id: null }),
    start({ client_id: "Iv23liOtherGitHubApp" }),
    start({ code_challenge: null }),
    start({ code_challenge: "" }),
    start({ code_challenge: "b".repeat(42) }),
    start({ code_challenge: "b".repeat(44) }),
    start({ code_challenge: `${"b".repeat(42)}=` }),
    start({ code_challenge: `${"b".repeat(42)}+` }),
    start({ code_challenge_method: null }),
    start({ code_challenge_method: "plain" }),
    start().replace("https://github.com/", "https://github.com.example/"),
    start().replace("https://github.com/", "https://user:pass@github.com/"),
    start().replace("/login/oauth/authorize", "/apps/zeros/installations/new"),
    `${start()}#fragment`,
    "not a url",
  ]) expect(githubAuthorization(link)).toBeNull();
});

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const step of cleanup.splice(0).reverse()) step();
});
function socketPath() {
  const dir = mkdtempSync(path.join(tmpdir(), "zeros-hook-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "a.sock");
}
function serve() {
  // The hook's own server drops broken connections, as a probe that only checks for a listener makes.
  const server = net.createServer(socket => socket.on("error", () => socket.destroy()).end("live"));
  cleanup.push(() => server.close());
  return server;
}
function read(file: string) {
  return new Promise<string>((resolve, reject) => {
    let out = "";
    net.connect(file).on("data", chunk => { out += chunk; }).on("end", () => resolve(out)).on("error", reject);
  });
}
const hookSocket = path.resolve(__dirname, "../dev-acceptance/hook-socket.cjs");
function child(script: string, file: string) {
  const proc = spawn(process.execPath, ["-e", script, hookSocket, file], { stdio: ["ignore", "pipe", "inherit"] });
  cleanup.push(() => proc.kill("SIGKILL"));
  return proc;
}
/** A copy that listened through the hook and was killed without closing its server. */
function killedCopy(file: string) {
  return new Promise<void>((resolve, reject) => {
    child(`const [hook, file] = process.argv.slice(1);
      require(hook).listenOnSocket(require("node:net").createServer(), file).then(() => process.kill(process.pid, "SIGKILL"));`, file)
      .on("exit", (_code, signal) => signal === "SIGKILL" ? resolve() : reject(new Error("The copy did not listen")))
      .on("error", reject);
  });
}
/** A socket file whose listener refuses connections, as a dead or saturated one does, left without any owner record. */
function refusingSocket(file: string) {
  return new Promise<void>((resolve, reject) => {
    child(`require("node:net").createServer().listen(process.argv[2], () => process.kill(process.pid, "SIGKILL"))`, file)
      .on("exit", () => resolve())
      .on("error", reject);
  });
}
/** A running copy that still owns its slot after its socket stopped answering. */
function runningCopyWithRefusingSocket(file: string) {
  return new Promise<void>((resolve, reject) => {
    const proc = child(`const [hook, file] = process.argv.slice(1);
      const server = require("node:net").createServer();
      require(hook).listenOnSocket(server, file).then(() => server.close(() => process.stdout.write("ready")));
      setInterval(() => {}, 1000);`, file);
    proc.stdout!.once("data", () => resolve());
    proc.on("exit", () => reject(new Error("The copy exited")));
    proc.on("error", reject);
  }).then(() => refusingSocket(file));
}

it("replaces a socket a killed copy left behind", async () => {
  const file = socketPath();
  await killedCopy(file);
  await listenOnSocket(serve(), file);
  await expect(read(file)).resolves.toBe("live");
});

it("keeps a running copy's socket and fails as before", async () => {
  const file = socketPath();
  await listenOnSocket(serve(), file);
  await expect(listenOnSocket(serve(), file)).rejects.toThrow();
  await expect(read(file)).resolves.toBe("live");
});

it("keeps the socket of a running copy that does not answer", async () => {
  const file = socketPath();
  await runningCopyWithRefusingSocket(file);
  await expect(listenOnSocket(serve(), file)).rejects.toThrow();
  expect(lstatSync(file).isSocket()).toBe(true);
});

it("keeps a socket with no proof that its owner exited", async () => {
  const file = socketPath();
  await refusingSocket(file);
  await expect(listenOnSocket(serve(), file)).rejects.toMatchObject({ code: "EADDRINUSE" });
  expect(lstatSync(file).isSocket()).toBe(true);
});

it("lets one of two simultaneous relaunches replace a killed copy's socket", async () => {
  const file = socketPath();
  await killedCopy(file);
  const results = await Promise.allSettled([listenOnSocket(serve(), file), listenOnSocket(serve(), file)]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  await expect(read(file)).resolves.toBe("live");
});

it("fails the launch when a stale socket cannot be removed", async () => {
  const file = socketPath();
  await killedCopy(file);
  const refuse = (target: unknown) => {
    if (target === file) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  };
  const { rmSync: rm, unlinkSync: unlink } = fs;
  vi.spyOn(fs, "rmSync").mockImplementation((target, options) => { refuse(target); rm(target, options); });
  vi.spyOn(fs, "unlinkSync").mockImplementation(target => { refuse(target); unlink(target); });
  await expect(listenOnSocket(serve(), file)).rejects.toMatchObject({ code: "EPERM" });
  expect(lstatSync(file).isSocket()).toBe(true);
  // The failed launch exits holding the slot record, so a later launch can still prove the owner gone.
  expect(existsSync(`${file}.lock`)).toBe(true);
});
