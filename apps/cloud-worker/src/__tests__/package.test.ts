import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import WebSocket from "ws";
import { afterAll, beforeAll, expect, it } from "vitest";
import { workerChildEnvironment } from "../drivers/shared/agent-environment";
import { CLIENT_A, WORKSPACE_ID, browserFrame, config } from "./worker-fixtures";
import { GithubBroker, githubEnvironment } from "../credentials/github";
import { brokerRequest } from "../credentials/client";
import { githubAuthenticationError } from "../credentials/github-failure";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";

const exec = promisify(execFile);
const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
let directory: string, dist: string, runtime: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "worker-package-"));
  const built = join(directory, "build-output"); dist = join(directory, "relocated worker", "worker");
  await exec(process.execPath, [join(packageRoot, "scripts/build.mjs"), "--outdir", built], { cwd: packageRoot, env: workerChildEnvironment(), timeout: 90_000, maxBuffer: 1024 * 1024 });
  // Move out of the build location and away from every repository node_modules.
  runtime = join(dirname(dist), "runtime", "a".repeat(64));
  await mkdir(dirname(runtime), { recursive: true });
  await rename(built, runtime);
  await symlink(runtime, dist, "dir");
}, 100_000);
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

it("refuses to replace an existing output directory that is not a worker build", async () => {
  const other = join(directory, "unrelated"); await mkdir(other); await writeFile(join(other, "keep.txt"), "keep");
  await expect(exec(process.execPath, [join(packageRoot, "scripts/build.mjs"), "--outdir", other], { cwd: packageRoot, env: workerChildEnvironment(), timeout: 90_000 })).rejects.toThrow();
  expect(await readFile(join(other, "keep.txt"), "utf8")).toBe("keep");
});

it("ships a relocatable dependency graph and a complete SHA-256 inventory", async () => {
  expect((await lstat(dist)).isSymbolicLink()).toBe(true); expect(await realpath(dist)).toBe(runtime);
  const manifest = JSON.parse(await readFile(join(dist, "runtime-manifest.json"), "utf8"));
  expect(manifest).toMatchObject({ node: "24", platform: process.platform, arch: process.arch,
    pins: { "@openai/codex": "0.179.0", "@anthropic-ai/claude-agent-sdk": "0.3.356", "@cursor/sdk": "1.7.0", "node-pty": "1.1.0" } });
  const files: string[] = [];
  async function walk(relative = ""): Promise<void> {
    for (const entry of await readdir(join(dist, relative), { withFileTypes: true })) {
      expect(entry.isSymbolicLink()).toBe(false);
      const path = join(relative, entry.name);
      if (entry.isDirectory()) await walk(path); else if (path !== "runtime-manifest.json") files.push(path);
    }
  }
  await walk(); expect(Object.keys(manifest.files).sort()).toEqual(files.sort());
  for (const name of ["worker.mjs", "cursor-host.mjs", "git-askpass.mjs", "git-credential.mjs", "gh.mjs", "zeros.mjs", "bin/gh", "bin/git-askpass", "bin/git-credential", "bin/zeros"])
    expect(files).toContain(name);
  // Hash the native executables too, not only their package manifests.
  for (const name of files) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(join(dist, name))) hash.update(chunk);
    expect(hash.digest("hex"), name).toBe(manifest.files[name].sha256);
  }
  expect(files.some(name => name.includes("claude-agent-sdk-linux-") && name.endsWith("/claude"))).toBe(true);
  expect(files.some(name => name.includes("codex-linux-") && name.endsWith("/codex"))).toBe(true);
  expect(files.some(name => name.includes("@cursor/sdk-linux-") && name.endsWith("/rg"))).toBe(true);
}, 60_000);

it("ships worker-capabilities.json: exactly this worker's advertised features, sorted, inventoried by the runtime manifest", async () => {
  const { CLOUD_WORKER_FEATURES } = await import("../worker-features");
  const bytes = await readFile(join(dist, "worker-capabilities.json"));
  const capabilities = JSON.parse(bytes.toString("utf8"));
  expect(Object.keys(capabilities).sort()).toEqual(["features", "version"]);
  expect(capabilities).toEqual({ version: 1, features: [...new Set(CLOUD_WORKER_FEATURES.split(","))].sort() });
  for (const feature of capabilities.features) expect(feature).toMatch(/^[a-z][a-z0-9-]{0,63}$/);
  const manifest = JSON.parse(await readFile(join(dist, "runtime-manifest.json"), "utf8"));
  expect(manifest.files["worker-capabilities.json"]).toMatchObject({ sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length });
});

it("keeps the per-request Git helpers small enough to start like bare Node", async () => {
  // Git starts a helper process for every credential or askpass request; the
  // shared protocol schemas made each one 768 KB and three times slower.
  for (const name of ["git-credential.mjs", "git-askpass.mjs", "zeros.mjs"]) {
    const source = await readFile(join(dist, name), "utf8");
    expect(source.length, name).toBeLessThan(64 * 1024);
    expect(source, name).not.toContain("ZodError");
  }
});

it("loads pinned binaries and SDKs through the runtime symlink without the checkout or pnpm store", async () => {
  const script = `
    import { createRequire } from 'node:module';
    import { dirname, join } from 'node:path';
    import { realpathSync } from 'node:fs';
    import { fileURLToPath } from 'node:url';
    import { execFileSync } from 'node:child_process';
    import assert from 'node:assert/strict';
    const require = createRequire(new URL('./worker.mjs', import.meta.url));
    await import('@anthropic-ai/claude-agent-sdk');
    await import('@cursor/sdk');
    const root = dirname(fileURLToPath(import.meta.url));
    const codexManifest = require.resolve('@openai/codex/package.json');
    const codex = join(dirname(codexManifest), 'bin/codex.js');
    const claudeSdk = require.resolve('@anthropic-ai/claude-agent-sdk');
    const claude = createRequire(claudeSdk).resolve('@anthropic-ai/claude-agent-sdk-' + process.platform + '-' + process.arch + '/claude');
    for (const path of [codex, claude, require.resolve('@cursor/sdk')]) assert(realpathSync(path).startsWith(root + '/node_modules/'));
    assert.equal(require(codexManifest).version, '0.179.0');
    assert.equal(require(join(dirname(claudeSdk), 'package.json')).version, '0.3.356');
    assert.equal(require(join(dirname(claude), 'package.json')).version, '0.3.356');
    assert.match(execFileSync(process.execPath, [codex, '--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 }), /0\\.179\\.0/);
    assert.match(execFileSync(claude, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 }), /2\\.1\\.356 \\(Claude Code\\)/);
    const pty = require('node-pty').spawn('/bin/sh', ['-c', 'printf WORKER_NATIVE_OK'], {cwd:process.cwd(),env:{PATH:'/usr/bin:/bin'}});
    let output=''; pty.onData(data=>{output+=data});
    pty.onExit(({exitCode})=>{process.exitCode=exitCode===0&&output.includes('WORKER_NATIVE_OK')?0:1;});
  `;
  const path = join(dist, "native-smoke.mjs"); await writeFile(path, script);
  const result = await exec(process.execPath, [path], { cwd: directory, env: { ...workerChildEnvironment(), HOME: directory }, timeout: 25_000, maxBuffer: 1024 * 1024 });
  expect(result.stderr).toBe(""); await rm(path);
}, 30_000);

it("boots the relocated Cursor host with its real pinned SDK over IPC without contacting a provider", async () => {
  const child = spawn(process.execPath, [join(dist, "cursor-host.mjs")], { cwd: directory,
    env: { ...workerChildEnvironment(), CURSOR_API_KEY: "fixture-offline-key" }, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  try {
    const reply = new Promise((resolve, reject) => {
      child.once("message", resolve); child.once("error", reject);
      child.once("exit", () => reject(new Error("Cursor host exited before replying.")));
    });
    child.send({ id: 1, method: "unsupported-offline-probe", params: {} });
    await expect(reply).resolves.toEqual({ t: "reply", id: 1, error: "Unsupported Cursor host request." });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit"); child.kill("SIGTERM"); await exited;
    }
  }
});

it("resolves askpass and gh wrappers through a runtime symlink, including spaces", async () => {
  let requests = 0;
  const failures: string[] = [];
  const broker = new GithubBroker(`/tmp/zeros-github-${randomUUID()}/github.sock`, async (_purpose, failed) => { requests++; if (failed) failures.push(failed); return { token: "fixture-package-github", expiresAt: Date.now() + 60_000 }; });
  await broker.start();
  try {
    const executable = join(dist, "bin/git-askpass");
    const result = await exec(executable, ["Password for 'https://x-access-token@github.com': "], {
      cwd: directory, env: workerChildEnvironment(undefined, githubEnvironment(broker.socketPath, executable)), timeout: 10_000,
    });
    expect(result.stdout === "fixture-package-github\n").toBe(true); expect(result.stderr).toBe("");
    const git = spawn("git", ["credential", "fill"], { cwd: directory,
      env: { ...workerChildEnvironment(undefined, githubEnvironment(broker.socketPath, executable)), HOME: directory }, stdio: ["pipe", "pipe", "pipe"] });
    let credentials = "", errors = "";
    git.stdout.on("data", data => { credentials += data; }); git.stderr.on("data", data => { errors += data; });
    const closed = once(git, "close"); git.stdin.end("protocol=https\nhost=github.com\n\n");
    const [code] = await closed;
    expect(code).toBe(0); expect(errors).toBe("");
    expect(credentials.includes("password=fixture-package-github\n")).toBe(true);
    expect(credentials.includes("username=x-access-token\n")).toBe(true);
    const reject = spawn("git", ["credential", "reject"], { cwd: directory,
      env: { ...workerChildEnvironment(undefined, githubEnvironment(broker.socketPath, executable)), HOME: directory }, stdio: ["pipe", "pipe", "pipe"] });
    const rejected = once(reject, "close");
    reject.stdin.end("protocol=https\nhost=github.com\nusername=x-access-token\npassword=fixture-package-github\n\n");
    expect((await rejected)[0]).toBe(0);
    expect(failures).toEqual([createHash("sha256").update("fixture-package-github").digest("hex")]);
    // Only the final OS gh process is substituted: test hosts need not install
    // Boat's /usr/bin/gh, and this smoke must never contact GitHub.
    const gh = await exec(join(dist, "bin/gh"), ["--version"], {
      cwd: directory, env: { ...workerChildEnvironment(undefined, githubEnvironment(broker.socketPath, executable)),
        NODE_OPTIONS: `--import=${new URL("./fixtures/gh-launch.mjs", import.meta.url).href}` }, timeout: 10_000,
    });
    expect(gh.stdout.startsWith("gh version ")).toBe(true); expect(gh.stderr).toBe(""); expect(requests).toBe(4);
  } finally { await broker.dispose(); }
});

it("observes a packaged gh 401 after output, reports its token once and does not repeat a completed write", async () => {
  const failures: string[] = [];
  const broker = new GithubBroker(`/tmp/zeros-github-${randomUUID()}/github.sock`, async (_purpose, failed) => {
    if (failed) failures.push(failed);
    return { token: failed ? "fixture-fresh-user" : "fixture-rejected-user", expiresAt: Date.now() + 120_000 };
  });
  await broker.start();
  try {
    const result = await exec(join(dist, "bin/gh"), ["pr", "create"], { cwd: directory,
      env: { ...workerChildEnvironment(undefined, githubEnvironment(broker.socketPath, join(dist, "bin/git-askpass"))),
        NODE_OPTIONS: `--import=${new URL("./fixtures/gh-rejection-launch.mjs", import.meta.url).href}` }, timeout: 10_000 }).catch(error => error);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("fixture-write-completed\n");
    expect(result.stderr).toBe("gh: Bad credentials (HTTP 401)\n");
    expect(failures).toEqual([createHash("sha256").update("fixture-rejected-user").digest("hex")]);
  } finally { await broker.dispose(); }
});

it.each(["git-askpass", "gh"])("prints the broker's safe recovery guidance from the packaged %s entrypoint", async name => {
  const broker = new GithubBroker(`/tmp/zeros-github-${randomUUID()}/github.sock`, async () => { throw githubAuthenticationError("connection-expired"); });
  await broker.start();
  try {
    const args = name === "git-askpass" ? ["Password for 'https://x-access-token@github.com': "] : ["pr", "list"];
    const result = await exec(join(dist, "bin", name), args, { cwd: directory,
      env: workerChildEnvironment(undefined, githubEnvironment(broker.socketPath, join(dist, "bin/git-askpass"))), timeout: 10_000 }).catch(error => error);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("Reconnect GitHub in Zeros: your connection has expired.\n");
  } finally { await broker.dispose(); }
});

it.each(["git-askpass", "gh"])("rejects an unrelated socket from the packaged %s entrypoint", async name => {
  let requests = 0;
  const broker = new GithubBroker(join(directory, `${name}-unrelated.sock`), async () => {
    requests++; return { token: "fixture-unrelated", expiresAt: Date.now() + 60_000 };
  });
  await broker.start();
  try {
    const args = name === "git-askpass" ? ["Password for 'https://github.com': "] : ["pr", "list"];
    const result = await exec(join(dist, "bin", name), args, { cwd: directory,
      env: workerChildEnvironment(undefined, githubEnvironment(broker.socketPath, join(dist, "bin/git-askpass"))), timeout: 10_000 }).catch(error => error);
    expect(result.code).toBe(1); expect(result.stdout).toBe("");
    expect(result.stderr).toBe("GitHub authentication is unavailable. Try again shortly.\n");
    expect(requests).toBe(0);
  } finally { await broker.dispose(); }
});

it("boots through the runtime symlink, waits for a token, serves a dial-in PTY and mirrors over HTTP", async () => {
  const { root, scope, git } = await repositoryFixture();
  const origin = join(directory, "origin.git"); await git("clone", "--bare", root, origin); await git("remote", "add", "origin", origin);
  const tokenFile = join(directory, "token"), state = join(directory, "state");
  const keys = generateKeyPairSync("ed25519");
  const publicKeys = [keys.publicKey.export({ type: "spki", format: "pem" }).toString()];
  // Reserve an ephemeral test port; production has no bind-address override.
  const reservation = createServer(); await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as AddressInfo).port; await new Promise<void>(resolve => reservation.close(() => resolve()));
  const initialToken = "fixture-package-worker", rotatedToken = "fixture-rotated-package-worker";
  const messages: any[] = [], requests: Array<{ path: string; generation: "initial" | "rotated" | null; chatIds: string[] }> = [];
  let bootId = "";
  const server = createServer(async (request, response) => {
    const path = request.url!.split("/").at(-1)!;
    // A request may already be in flight while the credential file rotates.
    // Classify its actual header, then require the new history mutation below
    // to use the rotated token. A mutable expectation after reading the body
    // incorrectly marks an authenticated in-flight request as unauthenticated.
    const generation = request.headers.authorization === `Bearer ${initialToken}` ? "initial"
      : request.headers.authorization === `Bearer ${rotatedToken}` ? "rotated" : null;
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    requests.push({ path, generation, chatIds: (body.chats ?? []).map((chat: { id: string }) => chat.id) });
    if (!generation) { response.writeHead(401).end(); return; }
    if (path === "hello") bootId = body.bootId;
    const value = path === "hello" || path === "config" ? { config: { ...config, workspace: scope.workspace, agents: {} } }
      : path === "history" ? { sequence: body.sequence }
      : path === "activity" ? { state: "running", loginRevision: "0" }
      : { token: "fixture-package-github", expiresAt: Date.now() + 60_000 };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const harness = join(dist, "boot-smoke.mjs");
  const compileCache = join(directory, "compile-cache");
  await writeFile(harness, `import { startWorker, readBootEnvironment } from './worker.mjs';\nconst network = globalThis.fetch; globalThis.fetch = (url, options) => String(url) === 'https://api.github.com/user' ? Promise.resolve(new Response(null, { status: 200 })) : network(url, options);\nstartWorker({...readBootEnvironment(),tokenFile:${JSON.stringify(tokenFile)},directory:${JSON.stringify(state)},publicKeys:${JSON.stringify(publicKeys)},port:${port}});\n`);
  let child: ChildProcess | undefined, socket: WebSocket | undefined; let output = "";
  try {
    child = spawn(process.execPath, [harness], { cwd: directory, env: { ...workerChildEnvironment(), HOME: root, NODE_COMPILE_CACHE: compileCache,
      CLOUD_V2_API_URL: `http://127.0.0.1:${address.port}`, CLOUD_V2_RUNTIME_SHA256: "a".repeat(64), ZEROS_WORKSPACE_ID: WORKSPACE_ID }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout!.on("data", data => { output += data; }); child.stderr!.on("data", data => { output += data; });
    await expect.poll(() => output.includes("credential-unavailable")).toBe(true);
    expect(child.exitCode).toBeNull(); expect(requests).toEqual([]);
    await writeFile(tokenFile, initialToken, { mode: 0o600 }); await chmod(tokenFile, 0o600);
    await expect.poll(() => bootId, { timeout: 5000 }).not.toBe("");
    const now = Math.floor(Date.now() / 1000);
    const payload = `v1.${Buffer.from(JSON.stringify({ iss: "zeros-cp", aud: WORKSPACE_ID, boot: bootId, iat: now, exp: now + 60, jti: randomUUID() })).toString("base64url")}`;
    const grant = `${payload}.${sign(null, Buffer.from(payload), keys.privateKey).toString("base64url")}`;
    socket = new WebSocket(`ws://127.0.0.1:${port}/v2/worker/bridge`, "zeros.cloud.v2.worker", { headers: { "X-Zeros-Worker-Auth": grant, Cookie: "_port_auth=fixture-private-route-token" } });
    socket.on("message", raw => {
      const message = JSON.parse(raw.toString()); messages.push(message);
      if (message.t === "frame" && message.frame.type === "ENGINE_READY")
        socket!.send(JSON.stringify({ t: "frame", clientId: CLIENT_A, frame: browserFrame("PTY_CREATE", { sessionId: "package-shell" }) }));
      if (message.t === "frame" && message.frame.type === "PTY_CREATED" && message.frame.sessionId === "package-shell")
        socket!.send(JSON.stringify({ t: "frame", clientId: CLIENT_A, frame: browserFrame("PTY_WRITE", { sessionId: "package-shell",
          data: "printf 'BUNDLED_PTY_OK\\nBUNDLED_BROKER_PATH=%s\\n' \"$GH_ZEROS_BROKER_SOCKET\"\n" }) }));
    });
    await once(socket, "open");
    socket.send(JSON.stringify({ t: "open", clientId: CLIENT_A }));
    await expect.poll(() => messages.some(message => message.t === "frame" && message.frame.type === "PTY_DATA"
      && message.frame.data.includes("BUNDLED_PTY_OK")), { timeout: 5000 }).toBe(true);
    expect(requests.some(request => request.path === "hello" && request.generation === "initial")).toBe(true);
    expect(output).toMatch(/^cloud-worker boot loaded \d+$/m);
    await expect.poll(() => output).toMatch(/^cloud-worker boot connected \d+$/m);
    // Written while the worker still runs: a stopped VM may never give it a normal exit.
    const compiled = async () => (await readdir(compileCache, { recursive: true, withFileTypes: true }).catch(() => [])).filter(entry => entry.isFile()).length;
    await expect.poll(compiled).toBeGreaterThan(0); expect(child.exitCode).toBeNull();
    const publishedSocket = () => /BUNDLED_BROKER_PATH=(\/[^\r\n]+)/.exec(messages
      .filter(message => message.t === "frame" && message.frame.type === "PTY_DATA" && message.frame.sessionId === "package-shell")
      .map(message => message.frame.data).join(""))?.[1];
    await expect.poll(publishedSocket).toBeDefined();
    const brokerSocket = publishedSocket()!, askpassPath = join(dist, "bin/git-askpass");
    expect(await brokerRequest(brokerSocket, "token")).toMatchObject({ token: "fixture-package-github" });
    for (let i = 0; i < 3; i++) {
      const sessionId = `credential-shell-${i}`;
      socket.send(JSON.stringify({ t: "frame", clientId: CLIENT_A, frame: browserFrame("PTY_CREATE", { sessionId }) }));
      await expect.poll(() => messages.some(message => message.t === "frame" && message.frame.type === "PTY_CREATED" && message.frame.sessionId === sessionId)).toBe(true);
      socket.send(JSON.stringify({ t: "frame", clientId: CLIENT_A, frame: browserFrame("PTY_WRITE", { sessionId,
        data: `"$GIT_ASKPASS" "Password for 'https://x-access-token@github.com': " >/dev/null; printf 'BROKER_HELPER_%s_%s\\n' ${i} "$?"; exit\n`,
      }) }));
      await expect.poll(() => messages.filter(message => message.t === "frame" && message.frame.type === "PTY_DATA" && message.frame.sessionId === sessionId)
        .map(message => message.frame.data).join("")).toContain(`BROKER_HELPER_${i}_0`);
      await expect.poll(() => messages.some(message => message.t === "frame" && message.frame.type === "PTY_EXIT" && message.frame.sessionId === sessionId)).toBe(true);
      const result = await exec(askpassPath, ["Password for 'https://x-access-token@github.com': "], {
        cwd: root, env: workerChildEnvironment(undefined, githubEnvironment(brokerSocket, askpassPath)), timeout: 10_000,
      });
      expect(result.stdout === "fixture-package-github\n").toBe(true);
      expect(result.stderr).toBe("");
    }
    expect(requests.filter(request => request.path === "github-token")).toHaveLength(1);
    await writeFile(`${tokenFile}.next`, rotatedToken, { mode: 0o600 });
    await rename(`${tokenFile}.next`, tokenFile);
    socket.send(JSON.stringify({ t: "frame", clientId: CLIENT_A, frame: browserFrame("WORKSPACE_REQUEST", { op: "chats.upsert", params: {
      chat: { id: "package-chat", folder: root, agentId: "codex", title: "Fixture", createdAt: 100 },
    } }) }));
    await expect.poll(() => requests.find(request => request.path === "history" && request.chatIds.includes("package-chat"))?.generation).toBe("rotated");
    const imported = browserFrame("WORKSPACE_REQUEST", { op: "messages.import", params: { chatId: "package-chat",
      messages: [{ msgId: "package-message", kind: "text", payload: '{"text":"Bundled relay-core Café"}', createdAt: 100 }],
    } });
    socket.send(JSON.stringify({ t: "frame", clientId: CLIENT_A, frame: imported }));
    await expect.poll(() => messages.find(message => message.t === "frame" && message.frame.requestId === imported.id)?.frame.type)
      .toBe("WORKSPACE_RESPONSE");
    const searched = browserFrame("WORKSPACE_REQUEST", { op: "messages.search", params: { query: "relay-core cafe", chatId: "package-chat" } });
    socket.send(JSON.stringify({ t: "frame", clientId: CLIENT_A, frame: searched }));
    await expect.poll(() => messages.find(message => message.t === "frame" && message.frame.requestId === searched.id)?.frame.result)
      .toEqual({ hits: [{ chatId: "package-chat", msgId: "package-message", payload: '{"text":"Bundled relay-core Café"}', createdAt: 100 }] });
    expect(requests.every(request => request.generation !== null)).toBe(true);
    const exited = once(child, "exit"); child.kill("SIGTERM"); await exited;
    expect(child.exitCode).toBe(0);
    for (const secret of [initialToken, rotatedToken, "fixture-private-route-token", grant]) expect(output.includes(secret)).toBe(false);
  } finally {
    if (child?.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; }
    socket?.terminate(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(harness, { force: true });
  }
});

it("rejects invalid boot configuration without printing its contents", async () => {
  const result = await exec(process.execPath, [join(dist, "worker.mjs")], { cwd: directory,
    env: { ...workerChildEnvironment(), CLOUD_V2_API_URL: "https://fixture-login:fixture-secret@example.invalid", CLOUD_V2_RUNTIME_SHA256: "a".repeat(64), ZEROS_WORKSPACE_ID: WORKSPACE_ID }, timeout: 10_000,
  }).then(() => undefined, error => error as { code: number; stderr: string });
  expect(result).toMatchObject({ code: 1, stderr: "cloud-worker invalid-boot-configuration\n" });
});

it("imports its helpers when the calling process has no file entry", async () => {
  const source = `await import(${JSON.stringify(pathToFileURL(join(dist, "worker.mjs")).href)}); process.stdout.write('WORKER_IMPORT_OK');`;
  const result = await exec(process.execPath, ["--input-type=module", "-e", source, "-"], { cwd: directory, env: workerChildEnvironment(), timeout: 10_000 });
  expect(result.stdout).toBe("WORKER_IMPORT_OK"); expect(result.stderr).toBe("");
});

it("runs the packaged zeros CLI from PATH against the API it was given, without printing the token", async () => {
  const token = `zw2a_${"P".repeat(43)}`, seen: Array<{ url: string; authorization?: string; session?: string }> = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url!, authorization: req.headers.authorization, session: req.headers["x-zeros-session-id"] as string | undefined });
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ workspaceId: WORKSPACE_ID, status: "ready", state: "running", updatedAt: 1 }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = { ...workerChildEnvironment({ PATH: `${join(dist, "bin")}:${process.env.PATH}`, HOME: directory }), ZEROS_WORKSPACE_ID: WORKSPACE_ID };
    const disabled = await exec("zeros", ["cloud", "workspace", "status"], { cwd: directory, env: base, timeout: 10_000 }).catch(error => error);
    expect(disabled.code).toBe(3);
    expect(disabled.stderr).toContain("Zeros API access is not enabled");
    const result = await exec("zeros", ["cloud", "workspace", "status", "--json", "--debug"], { cwd: directory, timeout: 10_000,
      env: { ...base, ZEROS_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v0`, ZEROS_API_TOKEN: token, ZEROS_SESSION_ID: "chat-fixture" } });
    expect(JSON.parse(result.stdout)).toMatchObject({ workspaceId: WORKSPACE_ID, status: "ready" });
    expect(result.stdout + result.stderr).not.toContain(token);
    expect(seen).toEqual([{ url: `/api/v0/workspaces/${WORKSPACE_ID}/status`, authorization: `Bearer ${token}`, session: "chat-fixture" }]);
    const tools = await exec("zeros", ["cloud", "tools", "catalog", "--input", '{"name":"session.create"}'], {
      cwd: directory, timeout: 10_000,
      env: { ...base, ZEROS_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v0`, ZEROS_API_TOKEN: token },
    });
    expect(JSON.parse(tools.stdout)).toMatchObject({ placement: "cloud", data: { operations: [{ name: "session.create" }] } });
    expect(tools.stdout + tools.stderr).not.toContain(token);
    const local = await exec("zeros", ["local", "workspace", "list"], { cwd: directory, env: base, timeout: 10_000 }).catch(error => error);
    expect(local.code).toBe(2);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

it("exits quietly with 0 when the packaged zeros CLI's reader closes early, and makes no further requests", async () => {
  const token = `zw2a_${"Q".repeat(43)}`;
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    const body = req.url!.endsWith("/status") ? { workspaceId: WORKSPACE_ID, sessionId: "s", status: "working", updatedAt: 1 }
      : { userId: "u", email: "fixture@example.test", organizationId: "o", organizationName: "Org", credential: "workspace_token", padding: "x".repeat(256 * 1024) };
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const env = { ...workerChildEnvironment({ PATH: `${join(dist, "bin")}:${process.env.PATH}`, HOME: directory }),
      ZEROS_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v0`, ZEROS_API_TOKEN: token };
    const run = async (args: string[], closed: "stdout" | "stderr") => {
      const child = spawn("zeros", args, { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      // The reader goes away before the CLI writes, as `| head -c 0` does.
      if (closed === "stdout") child.stdout!.destroy(); else child.stderr!.destroy();
      if (closed === "stdout") child.stderr!.on("data", data => { stderr += data; }); else child.stdout!.resume();
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      const [code, signal] = await once(child, "close") as [number | null, string | null];
      clearTimeout(timer);
      return { code, signal, stderr };
    };
    const piped = await run(["cloud", "me", "--json"], "stdout");
    expect(piped).toEqual({ code: 0, signal: null, stderr: "" });
    const before = requests;
    const debug = await run(["cloud", "session", "wait", "s", "--debug", "--interval", "1", "--timeout", "30"], "stderr");
    expect(debug).toMatchObject({ code: 0, signal: null });
    expect(requests - before).toBe(1);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
