import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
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
    start({ code_challenge_method: "plain" }),
    start().replace("https://github.com/", "https://github.com.example/"),
    start().replace("https://github.com/", "https://user:pass@github.com/"),
    start().replace("/login/oauth/authorize", "/apps/zeros/installations/new"),
    `${start()}#fragment`,
    "not a url",
  ]) expect(githubAuthorization(link)).toBeNull();
});

const cleanup: Array<() => void> = [];
afterEach(() => { for (const step of cleanup.splice(0).reverse()) step(); });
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

it("replaces a socket a killed copy left behind", async () => {
  const file = socketPath();
  // A copy killed without closing its server leaves the socket file in place.
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["-e",
      `require("node:net").createServer().listen(${JSON.stringify(file)}, () => process.kill(process.pid, "SIGKILL"))`]);
    child.on("exit", () => resolve());
    child.on("error", reject);
  });
  await listenOnSocket(serve(), file);
  await expect(read(file)).resolves.toBe("live");
});

it("keeps a running copy's socket and fails as before", async () => {
  const file = socketPath();
  await listenOnSocket(serve(), file);
  await expect(listenOnSocket(serve(), file)).rejects.toMatchObject({ code: "EADDRINUSE" });
  await expect(read(file)).resolves.toBe("live");
});
